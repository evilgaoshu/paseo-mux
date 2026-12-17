import { remoteHostOf } from "../../../shared/remote.js";
import type { HookEventRecord, ReadHookEventsOptions } from "../../backend/hook-events.js";
import {
  HOOK_REQUEST_ID_PREFIX,
  type HookBrokerDecision,
  type HookBrokerVerifyResult,
  type HookPendingEntry,
} from "../../hook-decision-broker.js";
import type { ProcessIdentityReadOptions } from "../process-identity.js";
import type {
  ApprovalContext,
  ConfigTarget,
  Decision,
  DecisionRecord,
  HarnessAdapter,
  HookApprovalRuntime,
  HookApprovalRuntimeDeps,
  HookInterruptResult,
  ResolveResult,
} from "../types.js";
import { resolveClaudeHookSessionId } from "./hook-approval-detail.js";
import {
  DEFAULT_DENY_MESSAGE,
  DEFAULT_STOP_MESSAGE,
  HOOK_REPLACED_TUI_WITHDRAW_NOTE,
  hasResolvingLifecycleEvent,
  readClaudeLifecycleEvents,
  sanitizeDenyFeedback,
  verifyLiveHookIdentity,
  type HookCardTemplate,
  type HookConfirmationTracker,
  type MainThreadWatchState,
} from "./hook-approval-format.js";
import { logHookConfirmationPending, logHookInterruptResult } from "./hook-approval-log.js";

export interface ClaudeHookRequestMeta {
  readonly token: symbol;
  readonly terminalId: string;
  readonly instanceId: string;
  readonly pid: number;
  readonly card: HookCardTemplate;
  readonly toolInputHash?: string;
}

export interface SessionHookState {
  seq: number;
  tuiCursor: number | null;
  activeTuiPendingIds: string[];
  outcomes: DecisionRecord[];
  readonly mainThreadTrackers: Map<string, MainThreadWatchState>;
  readonly confirmations: Map<string, HookConfirmationTracker>;
}

export interface ClaudeHookResolverDeps {
  readonly broker: HookApprovalRuntimeDeps["broker"];
  readonly host?: HookApprovalRuntimeDeps["host"];
  readonly now: () => number;
  readonly readProcessInstanceId: (pid: number, opts?: ProcessIdentityReadOptions) => Promise<string>;
  readonly readProcessStartTimeMs: (pid: number) => Promise<number | null>;
  readonly readHookEvents?: (opts: ReadHookEventsOptions) => Promise<HookEventRecord[] | null>;
  readonly tuiSupport: Pick<HarnessAdapter, "snapshotApprovals" | "resolveApproval">;
  readonly getMeta: (entry: HookPendingEntry<unknown>) => ClaudeHookRequestMeta | null;
  readonly stateForKey: (terminalId: string, instanceId: string) => SessionHookState;
  readonly pushOutcome: (state: SessionHookState, record: DecisionRecord) => void;
}

/**
 * Create the decision-delivery and Stop-interrupt half of Claude's synchronous hook approval runtime.
 *
 * Enforces pre-delivery live PID / `processInstanceId(pid, { fresh: true })` / `session_id` / lifecycle
 * checks, records pending confirmation trackers on delivery, and routes non-hook IDs to TUI support.
 */
export function createClaudeHookResolver(
  deps: ClaudeHookResolverDeps,
): Pick<HookApprovalRuntime["approvalSupport"], "resolveApproval" | "interruptPendingHookApprovals"> {
  const verifyBeforeDelivery = async (
    entry: HookPendingEntry<unknown>,
    target: ConfigTarget,
    ctx: ApprovalContext,
    signal?: AbortSignal,
    onVerified?: (verifiedAt: number) => void,
  ): Promise<HookBrokerVerifyResult> => {
    const paneId = ctx.pane.paneId();
    const terminalId = ctx.pane.terminalId;
    if (!paneId || remoteHostOf(paneId) !== null || remoteHostOf(terminalId) !== null) {
      return {
        ok: false,
        code: "unavailable",
        cancelAction: "fallback",
        cancelReason: "remote_pane",
        message: "The terminal pane is not a local pane.",
      };
    }
    if (entry.paneId !== terminalId) {
      return {
        ok: false,
        code: "identity_mismatch",
        cancelAction: "fallback",
        cancelReason: "pane_mismatch",
        message: "The terminal pane does not match this hook approval request.",
      };
    }
    const boundSessionId = resolveClaudeHookSessionId(target.ref);
    if (!boundSessionId || boundSessionId !== entry.sessionId) {
      return {
        ok: false,
        code: "identity_mismatch",
        cancelAction: "fallback",
        cancelReason: "session_mismatch",
        message: "The bound Claude Code session changed.",
      };
    }

    const identity = await verifyLiveHookIdentity({
      paneId,
      request: ctx.pane.request,
      signal,
      expectedPid: target.pid,
      expectedInstanceId: target.instanceId,
      ancestors: entry.ancestors,
      ts: entry.ts,
      checkSymmetricSkew: false,
      readProcessInstanceId: deps.readProcessInstanceId,
      readProcessStartTimeMs: deps.readProcessStartTimeMs,
      now: deps.now,
    });
    if (!identity.ok) {
      return {
        ok: false,
        code: identity.code,
        cancelAction: "fallback",
        cancelReason: identity.reason,
        message: identity.message,
      };
    }

    const lifecycle = await readClaudeLifecycleEvents({
      target,
      ctx,
      paneId,
      boundSessionId,
      livePids: identity.livePids,
      defaultHost: deps.host,
      readHookEvents: deps.readHookEvents,
      readProcessStartTimeMs: deps.readProcessStartTimeMs,
      now: deps.now,
    });
    const toolInputHash = deps.getMeta(entry)?.toolInputHash;
    if (
      lifecycle.readable &&
      hasResolvingLifecycleEvent(lifecycle.events, {
        agentId: entry.agentId,
        toolName: entry.toolName,
        ...(toolInputHash ? { toolInputHash } : {}),
        minTs: entry.ts,
      })
    ) {
      return {
        ok: false,
        code: "already_resolved",
        cancelAction: "cancelled",
        cancelReason: "resolved_in_terminal",
        message: "The request was already resolved in the terminal.",
      };
    }
    onVerified?.(deps.now());
    return { ok: true };
  };

  const recordDeliveredHookDecision = (
    state: SessionHookState,
    entry: HookPendingEntry<unknown> | undefined,
    requestId: string,
    action: "allow" | "deny",
    deliveredAt: number,
    writeStartedAt: number,
    ctx: ApprovalContext,
    watchBeforeResolve?: MainThreadWatchState,
  ): DecisionRecord => {
    const outcome: DecisionRecord = {
      seq: ++state.seq,
      id: requestId,
      kind: "tool",
      outcome: action === "allow" ? "approved" : "denied",
      source: "paseo",
      optionScope: action === "allow" ? "once" : "deny",
      transport: "hook",
      confirmation: "pending",
      at: new Date(deliveredAt).toISOString(),
    };
    deps.pushOutcome(state, outcome);
    if (entry) {
      const watch = watchBeforeResolve ?? state.mainThreadTrackers.get(entry.requestId);
      const terminalResolvedBeforeWrite = Boolean(
        !entry.agentId && watch?.sawBlocked && ctx.status !== "blocked" && ctx.status !== "unknown",
      );
      state.mainThreadTrackers.delete(entry.requestId);
      const toolInputHash = deps.getMeta(entry)?.toolInputHash;
      state.confirmations.set(entry.requestId, {
        requestId: entry.requestId,
        action,
        outcome: outcome.outcome as "approved" | "denied",
        optionScope: outcome.optionScope!,
        agentId: entry.agentId,
        toolName: entry.toolName,
        ...(toolInputHash ? { toolInputHash } : {}),
        entryTs: entry.ts,
        writeStartedAt,
        deliveredAt,
        terminalResolvedBeforeWrite,
        leftBlocked: false,
      });
      logHookConfirmationPending(entry.requestId, ctx.pane.terminalId, action, entry.toolName);
    }
    return outcome;
  };

  return {
    async resolveApproval(
      target: ConfigTarget,
      id: string,
      decision: Decision,
      signal?: AbortSignal,
      ctx?: ApprovalContext,
    ): Promise<ResolveResult> {
      if (!ctx?.pane) {
        return { type: "rejected", code: "unavailable", message: "Terminal observation is unavailable." };
      }
      const state = deps.stateForKey(ctx.pane.terminalId, target.instanceId);

      if (!id.startsWith(HOOK_REQUEST_ID_PREFIX)) {
        const boundSessionId = resolveClaudeHookSessionId(target.ref);
        if (
          boundSessionId &&
          deps.broker
            .listPending({ paneId: ctx.pane.terminalId, sessionId: boundSessionId })
            .some((e) => deps.getMeta(e) !== null && !e.agentId)
        ) {
          return { type: "rejected", code: "not_pending", message: HOOK_REPLACED_TUI_WITHDRAW_NOTE };
        }
        if (!deps.tuiSupport.resolveApproval) {
          return { type: "rejected", code: "unavailable", message: "Terminal approval support is unavailable." };
        }
        const tuiResult = await deps.tuiSupport.resolveApproval(target, id, decision, signal, ctx);
        if (tuiResult.type === "resolved") {
          state.activeTuiPendingIds = state.activeTuiPendingIds.filter((activeId) => activeId !== id);
          state.tuiCursor = Math.max(state.tuiCursor ?? 0, tuiResult.outcome.seq);
          const remapped: DecisionRecord = { ...tuiResult.outcome, seq: ++state.seq };
          deps.pushOutcome(state, remapped);
          return { ...tuiResult, outcome: remapped };
        }
        return tuiResult;
      }

      if (decision.type !== "allow" && decision.type !== "deny") {
        return { type: "rejected", code: "invalid_decision", message: "Only Allow and Deny are supported for hook approvals." };
      }

      const existing = deps.broker.get(id);
      if (existing && existing.paneId !== ctx.pane.terminalId) {
        return { type: "rejected", code: "identity_mismatch", message: "This approval request does not belong to this terminal." };
      }

      if (decision.type === "allow" && decision.option && (decision.option.scope !== "once" || decision.option.workspaceTrust === true)) {
        if (existing && deps.getMeta(existing) === null) {
          return { type: "rejected", code: "not_pending", message: "Approval request is not pending." };
        }
        const boundSessionId = resolveClaudeHookSessionId(target.ref);
        if (existing && (!boundSessionId || existing.sessionId !== boundSessionId)) {
          return { type: "rejected", code: "identity_mismatch", message: "The bound Claude Code session changed." };
        }
        const fb = await deps.broker.fallback(id, "non_once_option");
        if (fb.type === "rejected") {
          return { type: "rejected", code: fb.code, message: fb.message };
        }
        return {
          type: "rejected",
          code: "unsafe_selection",
          message: "Hook approvals only support one-time allow; falling back to the terminal dialog.",
        };
      }

      const brokerDecision: HookBrokerDecision =
        decision.type === "allow"
          ? { type: "allow" }
          : { type: "deny", message: sanitizeDenyFeedback(decision.feedback) || DEFAULT_DENY_MESSAGE };

      const watchBeforeResolve = state.mainThreadTrackers.get(id);
      let writeStartedAt: number | undefined;
      const res = await deps.broker.resolve(id, brokerDecision, {
        verify: (entry) =>
          verifyBeforeDelivery(entry, target, ctx, signal, (ts) => {
            writeStartedAt = ts;
          }),
      });

      if (res.type === "resolved") {
        const outcome = recordDeliveredHookDecision(
          state,
          deps.broker.get(id) ?? existing,
          res.requestId,
          res.action,
          res.deliveredAt,
          writeStartedAt ?? res.deliveredAt,
          ctx,
          watchBeforeResolve,
        );
        return { type: "resolved", outcome };
      }

      if (res.type === "rejected") return { type: "rejected", code: res.code, message: res.message };
      return { type: "uncertain", message: res.message };
    },

    async interruptPendingHookApprovals(
      target: ConfigTarget,
      signal?: AbortSignal,
      ctx?: ApprovalContext,
    ): Promise<HookInterruptResult> {
      if (!ctx?.pane) return { type: "none" };
      const terminalId = ctx.pane.terminalId;
      const boundSessionId = resolveClaudeHookSessionId(target.ref);
      if (!boundSessionId) return { type: "none" };

      const waiting = deps.broker
        .listPending({ paneId: terminalId, sessionId: boundSessionId })
        .filter((entry) => entry.state === "waiting" && deps.getMeta(entry) !== null);
      if (waiting.length === 0) return { type: "none" };

      const state = deps.stateForKey(terminalId, target.instanceId);
      const outcomes: DecisionRecord[] = [];
      const uncertainMessages: string[] = [];
      const rejectedMessages: string[] = [];

      for (const entry of waiting) {
        const watchBeforeResolve = state.mainThreadTrackers.get(entry.requestId);
        let writeStartedAt: number | undefined;
        const res = await deps.broker.resolve(
          entry.requestId,
          { type: "deny", message: DEFAULT_STOP_MESSAGE, interrupt: true },
          {
            verify: (pending) =>
              verifyBeforeDelivery(pending, target, ctx, signal, (ts) => {
                writeStartedAt = ts;
              }),
          },
        );
        if (res.type === "resolved") {
          outcomes.push(
            recordDeliveredHookDecision(
              state,
              entry,
              res.requestId,
              "deny",
              res.deliveredAt,
              writeStartedAt ?? res.deliveredAt,
              ctx,
              watchBeforeResolve,
            ),
          );
        } else if (res.type === "uncertain") {
          uncertainMessages.push(res.message);
        } else {
          rejectedMessages.push(res.message);
        }
      }

      if (uncertainMessages.length > 0) {
        logHookInterruptResult(terminalId, "uncertain", outcomes.length);
        return { type: "uncertain", message: uncertainMessages[0]! };
      }
      if (outcomes.length > 0) {
        logHookInterruptResult(terminalId, "interrupted", outcomes.length);
        return { type: "interrupted", outcomes };
      }
      logHookInterruptResult(terminalId, "rejected", 0);
      return { type: "rejected", message: rejectedMessages[0] ?? "Pending hook approval was rejected before delivery." };
    },
  };
}
