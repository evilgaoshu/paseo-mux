import { remoteHostOf } from "../../../shared/remote.js";
import type { HookEventRecord, ReadHookEventsOptions } from "../../backend/hook-events.js";
import {
  HOOK_REQUEST_ID_PREFIX,
  type HookBrokerDecision,
  type HookBrokerVerifyResult,
  type HookPendingEntry,
} from "../../hook-decision-broker.js";
import { isModeChangingOptionLabel } from "../approval-options.js";
import type { ProcessIdentityReadOptions } from "../process-identity.js";
import type {
  ApprovalContext,
  ApprovalOptionScope,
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
import {
  HANDOFF_GHOST_SUPPRESS_MAX_POLLS,
  HANDOFF_GHOST_SUPPRESS_WINDOW_MS,
  executeHookScreenHandoff,
  hasBoundTargetOption,
  isUniqueHookScreenMatchForPostFallback,
  parseHookCardId,
  resolveUniqueHookScreenBinding,
  verifyHookScreenHandoffPreconditions,
  type HookCardBindingState,
  type HookScreenCandidateEntry,
  type HookScreenMatchTarget,
} from "./hook-approval-screen-handoff.js";

export interface ClaudeHookRequestMeta {
  readonly token: symbol;
  readonly terminalId: string;
  readonly instanceId: string;
  readonly pid: number;
  readonly card: HookCardTemplate;
  readonly toolInputHash?: string;
}

export interface HandoffResolvedDialogState {
  readonly key: string;
  readonly expiresAt: number;
  remainingPolls: number;
}

export interface SessionHookState {
  seq: number;
  tuiCursor: number | null;
  activeTuiPendingIds: string[];
  outcomes: DecisionRecord[];
  readonly mainThreadTrackers: Map<string, MainThreadWatchState>;
  readonly confirmations: Map<string, HookConfirmationTracker>;
  /** Secondary active card ID to settle alongside `tracker.cardId` when a prior revision resolved the hook. */
  readonly confirmationAliasCardIds: Map<string, string>;
  /** Active emitted card identity & optional live screen binding per broker `requestId`. */
  readonly hookCards: Map<string, HookCardBindingState>;
  /** Non-zero while a verified hook->screen handoff is executing; suppresses concurrent TUI snapshots. */
  handoffInFlight: number;
  /** Bounded ghost-TUI suppression state for a dialog just resolved via hook->screen handoff. */
  handoffResolvedDialog: HandoffResolvedDialogState | null;
}

export interface ClaudeHookResolverDeps {
  readonly broker: HookApprovalRuntimeDeps["broker"];
  readonly host?: HookApprovalRuntimeDeps["host"];
  readonly now: () => number;
  readonly confirmWindowMs: number;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly navSettleDelaysMs?: readonly number[];
  readonly readProcessInstanceId: (pid: number, opts?: ProcessIdentityReadOptions) => Promise<string>;
  readonly readProcessStartTimeMs: (pid: number) => Promise<number | null>;
  readonly readHookEvents?: (opts: ReadHookEventsOptions) => Promise<HookEventRecord[] | null>;
  readonly tuiSupport: Pick<HarnessAdapter, "snapshotApprovals" | "resolveApproval">;
  readonly getMeta: (entry: HookPendingEntry<unknown>) => ClaudeHookRequestMeta | null;
  readonly getScreenMatchTarget: (requestId: string) => HookScreenMatchTarget | undefined;
  readonly listOwnedMainThreadEntries: (terminalId: string, sessionId: string) => HookScreenCandidateEntry[];
  readonly hasHandoffInFlight: (terminalId: string) => boolean;
  readonly peekStateForKey?: (terminalId: string, instanceId: string) => SessionHookState | undefined;
  readonly stateForKey: (terminalId: string, instanceId: string) => SessionHookState;
  readonly pushOutcome: (state: SessionHookState, record: DecisionRecord) => void;
  readonly pushWithdrawn: (state: SessionHookState, id: string, transport: "hook" | "screen", note: string) => void;
  readonly wakeSessionsForPane: (terminalId: string, sessionId?: string) => void;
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
  const interruptInFlight = new Map<string, number>();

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
      readProcessInstanceId: ctx.readProcessInstanceId ?? deps.readProcessInstanceId,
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
    cardId: string,
    action: "allow" | "deny",
    deliveredAt: number,
    writeStartedAt: number,
    ctx: ApprovalContext,
    watchBeforeResolve?: MainThreadWatchState,
    extra?: {
      readonly transport?: "hook" | "screen";
      readonly optionLabel?: string;
      readonly optionScope?: ApprovalOptionScope;
      readonly aliasCardId?: string;
      readonly interrupt?: boolean;
    },
  ): DecisionRecord => {
    const transport = extra?.transport ?? "hook";
    const optionScope = extra?.optionScope ?? (action === "allow" ? "once" : "deny");
    const outcome: DecisionRecord = {
      seq: ++state.seq,
      id: cardId,
      kind: "tool",
      outcome: action === "allow" ? "approved" : "denied",
      source: "paseo",
      ...(extra?.optionLabel ? { optionLabel: extra.optionLabel } : {}),
      optionScope,
      transport,
      confirmation: "pending",
      at: new Date(deliveredAt).toISOString(),
    };
    deps.pushOutcome(state, outcome);
    const aliasCardId = extra?.aliasCardId && extra.aliasCardId !== cardId ? extra.aliasCardId : undefined;
    if (aliasCardId) {
      deps.pushOutcome(state, { ...outcome, seq: ++state.seq, id: aliasCardId });
    }
    if (entry) {
      const watch = watchBeforeResolve ?? state.mainThreadTrackers.get(entry.requestId);
      // On verified screen handoff (`transport === "screen"`), live `agent.get === "blocked"` and the
      // guarded `approval_dialog` write just succeeded, so a stale cached `ctx.status` flap must not
      // mark the decision as resolved in the terminal before write.
      const terminalResolvedBeforeWrite = Boolean(
        transport === "hook" && !entry.agentId && watch?.sawBlocked && ctx.status !== "blocked" && ctx.status !== "unknown",
      );
      state.mainThreadTrackers.delete(entry.requestId);
      const toolInputHash = deps.getMeta(entry)?.toolInputHash;
      state.confirmations.set(entry.requestId, {
        requestId: entry.requestId,
        cardId,
        action,
        outcome: outcome.outcome as "approved" | "denied",
        ...(extra?.optionLabel ? { optionLabel: extra.optionLabel } : {}),
        optionScope,
        transport,
        ...(extra?.interrupt ? { interrupt: true } : {}),
        sessionId: entry.sessionId,
        agentId: entry.agentId,
        toolName: entry.toolName,
        ...(toolInputHash ? { toolInputHash } : {}),
        entryTs: entry.ts,
        writeStartedAt,
        deliveredAt,
        terminalResolvedBeforeWrite,
        leftBlocked: false,
      });
      if (aliasCardId) state.confirmationAliasCardIds.set(entry.requestId, aliasCardId);
      else state.confirmationAliasCardIds.delete(entry.requestId);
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
          state.handoffInFlight > 0 ||
          (boundSessionId &&
            deps.broker
              .listPending({ paneId: ctx.pane.terminalId, sessionId: boundSessionId })
              .some((e) => deps.getMeta(e) !== null && !e.agentId))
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

      const { requestId, rev } = parseHookCardId(id);
      const existing = deps.broker.get(requestId);
      if (existing && existing.paneId !== ctx.pane.terminalId) {
        return { type: "rejected", code: "identity_mismatch", message: "This approval request does not belong to this terminal." };
      }

      const isSecondaryOption =
        decision.type === "allow" &&
        Boolean(decision.option && (decision.option.scope !== "once" || decision.option.workspaceTrust === true));

      const cardState = state.hookCards.get(requestId);
      if (rev < 0 || (cardState ? (isSecondaryOption ? cardState.cardId !== id : rev > cardState.rev) : rev !== 0)) {
        return {
          type: "rejected",
          code: "not_pending",
          message: "This approval request is no longer active.",
          ...(cardState ? { superseded: true } : {}),
        };
      }
      const activeCardId = cardState?.cardId ?? id;

      if (isSecondaryOption) {
        const targetOption = decision.option!;
        // A mode change (auto mode, accept edits, bypass, ...) is never a card action: refuse before anything else, with
        // no broker fallback and no keys, so a stale or crafted target cannot even release the hook.
        if (targetOption.workspaceTrust !== true && isModeChangingOptionLabel(targetOption.label)) {
          return {
            type: "rejected",
            code: "unsafe_selection",
            message: `"${targetOption.label.slice(0, 80)}" changes how the agent asks for approval; choose it in the terminal.`,
            stillPending: true,
          };
        }
        const meta = existing ? deps.getMeta(existing) : null;
        if (existing && meta === null) {
          return { type: "rejected", code: "not_pending", message: "Approval request is not pending." };
        }
        if (meta && meta.instanceId !== target.instanceId) {
          return { type: "rejected", code: "identity_mismatch", message: "The foreground process instance changed." };
        }
        const boundSessionId = resolveClaudeHookSessionId(target.ref);
        if (existing && (!boundSessionId || existing.sessionId !== boundSessionId)) {
          return { type: "rejected", code: "identity_mismatch", message: "The bound Claude Code session changed." };
        }

        const binding = cardState?.binding ?? null;
        const paneId = ctx.pane.paneId();
        const isLocalPane = Boolean(paneId && remoteHostOf(paneId) === null && remoteHostOf(ctx.pane.terminalId) === null);
        const canHandoffToScreen = Boolean(
          existing &&
            existing.state === "waiting" &&
            !existing.agentId &&
            binding &&
            hasBoundTargetOption(binding, targetOption) &&
            isLocalPane,
        );

        if (!canHandoffToScreen) {
          const fb = await deps.broker.fallback(requestId, "non_once_option");
          if (fb.type === "rejected") {
            return { type: "rejected", code: fb.code, message: fb.message };
          }
          const message = "Hook approvals only support one-time allow; falling back to the terminal dialog.";
          deps.pushWithdrawn(state, activeCardId, "hook", message);
          deps.wakeSessionsForPane(ctx.pane.terminalId, boundSessionId ?? undefined);
          return {
            type: "rejected",
            code: "unsafe_selection",
            message,
          };
        }

        const selfMatchTarget = deps.getScreenMatchTarget(requestId);
        if (!selfMatchTarget) {
          deps.wakeSessionsForPane(ctx.pane.terminalId, boundSessionId ?? undefined);
          return {
            type: "rejected",
            code: "unsafe_selection",
            message: "Could not verify the live terminal dialog match before handing off to the terminal; no keys were sent.",
            stillPending: true,
          };
        }

        const listMainCandidates = () =>
          boundSessionId ? deps.listOwnedMainThreadEntries(ctx.pane.terminalId, boundSessionId) : [];

        // Phase A (side-effect-free): verify per-request hook identity & lifecycle events (ancestors,
        // process start time vs entry.ts, fresh processInstanceId, PostToolUse/Stop), then live terminal
        // state, dialog integrity, target option, and unique 1:1 match BEFORE releasing via `broker.fallback`.
        if (signal?.aborted) {
          return {
            type: "rejected",
            code: "unavailable",
            message: "Approval was cancelled before handing off to the terminal; no keys were sent.",
            stillPending: true,
          };
        }
        const preHookIdentity = await verifyBeforeDelivery(existing!, target, ctx, signal);
        if (!preHookIdentity.ok) {
          if (preHookIdentity.code === "already_resolved") {
            return {
              type: "rejected",
              code: preHookIdentity.code,
              message: preHookIdentity.message,
            };
          }
          return {
            type: "rejected",
            code: preHookIdentity.code,
            message: `${preHookIdentity.message} The hook approval was not handed off and no keys were sent.`,
            stillPending: true,
          };
        }

        const preCheck = await verifyHookScreenHandoffPreconditions({
          phase: "pre_fallback",
          cardId: id,
          binding: binding!,
          targetOption,
          paneId: paneId!,
          target,
          ctx,
          signal,
          readProcessInstanceId: deps.readProcessInstanceId,
          verifyUniqueMatch: (live) => {
            const unique = resolveUniqueHookScreenBinding(live, listMainCandidates(), deps.getScreenMatchTarget);
            return unique !== null && unique.requestId === requestId;
          },
        });
        if (!preCheck.ok) {
          if (
            preCheck.response.type === "rejected" &&
            (preCheck.response.code === "dialog_changed" ||
              preCheck.response.code === "truncated_dialog" ||
              preCheck.response.code === "unsafe_selection")
          ) {
            deps.wakeSessionsForPane(ctx.pane.terminalId, boundSessionId ?? undefined);
          }
          return preCheck.response;
        }

        // Re-check card revision and broker waiting state after async preflight (still zero side effects).
        const latestCardState = state.hookCards.get(requestId);
        if (!latestCardState || latestCardState.cardId !== id) {
          return {
            type: "rejected",
            code: "not_pending",
            message: "This approval request is no longer active.",
            ...(latestCardState ? { superseded: true } : {}),
          };
        }
        const latestEntry = deps.broker.get(requestId);
        if (latestEntry?.state !== "waiting") {
          return {
            type: "rejected",
            code: latestEntry?.state === "resolved" ? "already_resolved" : "not_pending",
            message: "This approval request is no longer pending.",
          };
        }

        // Phase B: release hook via `broker.fallback`, then re-verify per-request hook identity/lifecycle
        // and live terminal state before sending any key. Every non-success exit after `broker.fallback`
        // pushes a withdrawn outcome with the real reason so sibling sessions never show a generic note.
        const watchBeforeResolve = state.mainThreadTrackers.get(requestId);
        let fallbackReleased = false;
        let handoffSucceeded = false;
        let withdrawNote: string | null = null;
        let shouldWakeFallback = false;
        state.handoffInFlight += 1;
        try {
          const fb = await deps.broker.fallback(requestId, "non_once_option");
          if (fb.type === "rejected") {
            return { type: "rejected", code: fb.code, message: fb.message };
          }
          fallbackReleased = true;

          const postHookIdentity = await verifyBeforeDelivery(existing!, target, ctx, signal);
          if (!postHookIdentity.ok) {
            const message =
              postHookIdentity.code === "already_resolved"
                ? postHookIdentity.message
                : `${postHookIdentity.message} The decision was handed back to the terminal and no keys were sent.`;
            withdrawNote = message;
            shouldWakeFallback = true;
            return { type: "rejected", code: postHookIdentity.code, message };
          }

          const handoff = await executeHookScreenHandoff({
            cardId: id,
            binding: binding!,
            targetOption,
            paneId: paneId!,
            target,
            ctx,
            signal,
            sleep: deps.sleep,
            navSettleDelaysMs: deps.navSettleDelaysMs,
            readProcessInstanceId: deps.readProcessInstanceId,
            verifyUniqueMatch: (live) =>
              isUniqueHookScreenMatchForPostFallback(
                live,
                requestId,
                selfMatchTarget,
                listMainCandidates(),
                deps.getScreenMatchTarget,
              ),
            now: deps.now,
          });
          if (handoff.ok) {
            handoffSucceeded = true;
            state.handoffResolvedDialog = {
              key: handoff.dialogKey,
              expiresAt: handoff.deliveredAt + HANDOFF_GHOST_SUPPRESS_WINDOW_MS,
              remainingPolls: HANDOFF_GHOST_SUPPRESS_MAX_POLLS,
            };
            const outcome = recordDeliveredHookDecision(
              state,
              existing,
              id,
              "allow",
              handoff.deliveredAt,
              handoff.writeStartedAt,
              ctx,
              watchBeforeResolve,
              {
                transport: "screen",
                optionLabel: handoff.matched.label,
                optionScope: handoff.matched.scope ?? targetOption.scope,
              },
            );
            return { type: "resolved", outcome, mode: handoff.writeResult.mode };
          }
          withdrawNote =
            (handoff.response.type !== "resolved" ? handoff.response.message : undefined) ||
            (handoff.response.type === "uncertain"
              ? "Your decision could not be confirmed; check the terminal."
              : "The decision was handed back to the terminal and no keys were sent.");
          shouldWakeFallback = true;
          return handoff.response;
        } catch (error) {
          if (fallbackReleased && !handoffSucceeded) {
            withdrawNote = "Your decision could not be confirmed; check the terminal.";
            shouldWakeFallback = true;
          }
          throw error;
        } finally {
          if (fallbackReleased && !handoffSucceeded) {
            deps.pushWithdrawn(
              state,
              activeCardId,
              "hook",
              withdrawNote ?? "The decision was handed back to the terminal and no keys were sent.",
            );
          }
          state.handoffInFlight = Math.max(0, state.handoffInFlight - 1);
          if (shouldWakeFallback) {
            deps.wakeSessionsForPane(ctx.pane.terminalId, boundSessionId ?? undefined);
          }
        }
      }

      const aliasCardId = activeCardId !== id ? activeCardId : undefined;
      const brokerDecision: HookBrokerDecision =
        decision.type === "allow"
          ? { type: "allow" }
          : { type: "deny", message: sanitizeDenyFeedback(decision.feedback) || DEFAULT_DENY_MESSAGE };

      const watchBeforeResolve = state.mainThreadTrackers.get(requestId);
      let writeStartedAt: number | undefined;
      const res = await deps.broker.resolve(requestId, brokerDecision, {
        verify: (entry) =>
          verifyBeforeDelivery(entry, target, ctx, signal, (ts) => {
            writeStartedAt = ts;
          }),
      });

      if (res.type === "resolved") {
        const outcome = recordDeliveredHookDecision(
          state,
          deps.broker.get(requestId) ?? existing,
          id,
          res.action,
          res.deliveredAt,
          writeStartedAt ?? res.deliveredAt,
          ctx,
          watchBeforeResolve,
          aliasCardId ? { aliasCardId } : undefined,
        );
        if (aliasCardId) {
          deps.wakeSessionsForPane(ctx.pane.terminalId, resolveClaudeHookSessionId(target.ref) ?? undefined);
        }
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
      const handoffPendingResult = (): HookInterruptResult => {
        logHookInterruptResult(terminalId, "pending", 0);
        return {
          type: "pending",
          message:
            "An approval handoff to the terminal is in progress; no interrupt key was sent. Check the terminal and try Stop again if needed.",
        };
      };
      if (deps.hasHandoffInFlight(terminalId)) return handoffPendingResult();
      const boundSessionId = resolveClaudeHookSessionId(target.ref);
      if (!boundSessionId) return { type: "none" };

      const inflightKey = `${terminalId}\0${boundSessionId}`;
      const listOwnedPending = () =>
        deps.broker
          .listPending({ paneId: terminalId, sessionId: boundSessionId })
          .filter((entry) => deps.getMeta(entry) !== null);
      const hasPendingInterruptConfirmation = (): boolean => {
        const existingState = deps.peekStateForKey
          ? deps.peekStateForKey(terminalId, target.instanceId)
          : deps.stateForKey(terminalId, target.instanceId);
        if (!existingState || existingState.confirmations.size === 0) return false;
        const nowMs = deps.now();
        for (const tracker of existingState.confirmations.values()) {
          if (
            tracker.action === "deny" &&
            tracker.interrupt === true &&
            tracker.sessionId === boundSessionId &&
            nowMs - tracker.deliveredAt < deps.confirmWindowMs
          ) {
            return true;
          }
        }
        return false;
      };
      const pendingResult = (hasInFlight: boolean, hasPendingConfirm: boolean): HookInterruptResult => {
        logHookInterruptResult(terminalId, "pending", 0);
        return {
          type: "pending",
          message:
            hasPendingConfirm && !hasInFlight
              ? "A hook interrupt was already sent and is awaiting confirmation; no interrupt key was sent. Check the terminal and try Stop again if needed."
              : "A hook approval decision is already in progress; no interrupt key was sent. Check the terminal and try Stop again if needed.",
        };
      };

      const owned = listOwnedPending();
      const waiting = owned.filter((entry) => entry.state === "waiting");
      if (waiting.length === 0) {
        const hasInFlight =
          owned.some((entry) => entry.state === "verifying" || entry.state === "delivering") ||
          (interruptInFlight.get(inflightKey) ?? 0) > 0;
        const hasPendingConfirm = hasPendingInterruptConfirmation();
        if (hasInFlight || hasPendingConfirm) {
          return pendingResult(hasInFlight, hasPendingConfirm);
        }
        return { type: "none" };
      }

      const state = deps.stateForKey(terminalId, target.instanceId);
      const outcomes: DecisionRecord[] = [];
      const uncertainMessages: string[] = [];
      const rejectedMessages: string[] = [];

      interruptInFlight.set(inflightKey, (interruptInFlight.get(inflightKey) ?? 0) + 1);
      try {
        for (const entry of waiting) {
          const activeCardId = state.hookCards.get(entry.requestId)?.cardId ?? entry.requestId;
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
                activeCardId,
                "deny",
                res.deliveredAt,
                writeStartedAt ?? res.deliveredAt,
                ctx,
                watchBeforeResolve,
                { interrupt: true },
              ),
            );
          } else if (res.type === "uncertain") {
            uncertainMessages.push(res.message);
          } else {
            rejectedMessages.push(res.message);
          }
        }
      } finally {
        const remaining = (interruptInFlight.get(inflightKey) ?? 1) - 1;
        if (remaining > 0) interruptInFlight.set(inflightKey, remaining);
        else interruptInFlight.delete(inflightKey);
      }

      if (uncertainMessages.length > 0) {
        logHookInterruptResult(terminalId, "uncertain", outcomes.length);
        return { type: "uncertain", message: uncertainMessages[0]! };
      }
      if (outcomes.length > 0) {
        logHookInterruptResult(terminalId, "interrupted", outcomes.length);
        return { type: "interrupted", outcomes };
      }
      if (deps.hasHandoffInFlight(terminalId)) return handoffPendingResult();
      const postOwned = listOwnedPending();
      const hasInFlight =
        postOwned.some((entry) => entry.state === "verifying" || entry.state === "delivering") ||
        (interruptInFlight.get(inflightKey) ?? 0) > 0;
      const hasPendingConfirm = hasPendingInterruptConfirmation();
      if (hasInFlight || hasPendingConfirm) {
        return pendingResult(hasInFlight, hasPendingConfirm);
      }
      if (waiting.some((entry) => deps.broker.get(entry.requestId)?.state === "uncertain")) {
        logHookInterruptResult(terminalId, "uncertain", 0);
        return {
          type: "uncertain",
          message: "A hook interrupt write could not be confirmed; no interrupt key was sent. Check the terminal.",
        };
      }
      logHookInterruptResult(terminalId, "rejected", 0);
      return { type: "rejected", message: rejectedMessages[0] ?? "Pending hook approval was rejected before delivery." };
    },
  };
}
