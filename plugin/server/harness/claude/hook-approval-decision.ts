import { remoteHostOf } from "../../../shared/remote.js";
import type { HookEventRecord, ReadHookEventsOptions } from "../../backend/hook-events.js";
import { liveForegroundPids } from "../../backend/hook-store.js";
import { readLocalProcessStartTimeMs } from "../../backend/process-start-time.js";
import { PaneProcessInfoResultSchema } from "../../backend/protocol.js";
import {
  HOOK_REQUEST_ID_PREFIX,
  type HookBrokerChangeEvent,
  type HookBrokerDecision,
  type HookBrokerVerifyResult,
  type HookPendingEntry,
} from "../../hook-decision-broker.js";
import type { HookDecisionConnection, HookWireRequest } from "../../hook-decision-protocol.js";
import type { MuxHarnessSession } from "../../session.js";
import { processInstanceId, type ProcessIdentityReadOptions } from "../process-identity.js";
import { parseDialog } from "../tui-approval-dialog.js";
import { readVisibleScreen } from "../tui-approval-resolve.js";
import { createTuiApprovalSupport } from "../tui-approvals.js";
import type {
  ApprovalContext,
  ApprovalSnapshot,
  ConfigTarget,
  Decision,
  DecisionRecord,
  HarnessAdapter,
  HookApprovalRuntime,
  HookApprovalRuntimeDeps,
  HookInterruptResult,
  PendingDecision,
  ResolveResult,
} from "../types.js";
import { extractErrorCode } from "../../log.js";
import { claudeHookApprovalDetailSource, resolveClaudeHookSessionId } from "./hook-approval-detail.js";
import {
  findExternallyResolvedHookEntries,
  logHookConfirmationPending,
  logHookConfirmationSettled,
  logHookExternalCancel,
  logHookInterruptResult,
  logHookProcessInfoFailed,
  logHookRequestFallback,
  logHookRequestReceived,
} from "./hook-approval-log.js";
import {
  DEFAULT_DENY_MESSAGE, DEFAULT_HOOK_APPROVAL_WAIT_SECONDS, DEFAULT_HOOK_CONFIRM_WINDOW_MS, DEFAULT_STOP_MESSAGE,
  HOOK_CANCELLED_WITHDRAW_NOTE, HOOK_DISCONNECTED_WITHDRAW_NOTE, HOOK_MAX_CLOCK_SKEW_MS, HOOK_REPLACED_TUI_WITHDRAW_NOTE,
  HOOK_TIMEOUT_WITHDRAW_NOTE, advanceMainThreadWatch, buildHookPendingApproval, checkClaudeHookToolEligibility,
  computeHookToolInputHash, evaluateConfirmationTransition, formatClaudeHookApprovalCard, hasResolvingLifecycleEvent,
  isValidHookAncestors, readClaudeLifecycleEvents, resolveCandidateLocalTerminalIds, resolveHookWaitMs,
  sanitizeDenyFeedback, verifyLiveHookIdentity, type HookCardTemplate, type HookConfirmationTracker,
  type LifecycleReadResult, type MainThreadWatchState,
} from "./hook-approval-format.js";

export {
  CLAUDE_HOOK_ALLOWED_TOOLS,
  CLAUDE_HOOK_INTERACTIVE_DENYLIST,
  DEFAULT_HOOK_APPROVAL_WAIT_SECONDS,
  DEFAULT_HOOK_CONFIRM_WINDOW_MS,
  HOOK_TIMEOUT_WITHDRAW_NOTE,
  MAX_HOOK_APPROVAL_WAIT_SECONDS,
  MIN_HOOK_APPROVAL_WAIT_SECONDS,
  SUBAGENT_MAX_HOOK_WAIT_MS,
  checkClaudeHookToolEligibility,
  formatClaudeHookApprovalCard,
  resolveCandidateLocalTerminalIds,
  resolveHookWaitMs,
  sanitizeDenyFeedback,
} from "./hook-approval-format.js";

const MAX_TRACKED_SESSIONS = 64;
const MAX_RETAINED_OUTCOMES = 64;

export interface ClaudeHookApprovalRuntimeDeps extends HookApprovalRuntimeDeps {
  /** Injectable fresh process-instance reader for tests; defaults to `processInstanceId`. */
  readonly readProcessInstanceId?: (pid: number, opts?: ProcessIdentityReadOptions) => Promise<string>;
  /** Injectable process start-time reader (epoch ms) for tests; defaults to `readLocalProcessStartTimeMs`. */
  readonly readProcessStartTimeMs?: (pid: number) => Promise<number | null>;
  /**
   * Injectable validated hook-event reader for tests; defaults to `readValidatedHookEvents`.
   * Returning `null` (or throwing) signals an unreadable lifecycle store so Deny never falsely confirms.
   */
  readonly readHookEvents?: (opts: ReadHookEventsOptions) => Promise<HookEventRecord[] | null>;
  /** Confirmation window in ms before pending hook decisions settle (default `15_000`). */
  readonly confirmWindowMs?: number;
  /** Injectable TUI approval fallback support for tests; defaults to Claude `createTuiApprovalSupport`. */
  readonly tuiSupport?: Pick<HarnessAdapter, "snapshotApprovals" | "resolveApproval">;
  /** Injectable env map (for `PASEO_MUX_HOOK_WAIT_MS`); defaults to `host?.env ?? process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

interface ClaudeHookRequestMeta {
  readonly token: symbol;
  readonly terminalId: string;
  readonly instanceId: string;
  readonly pid: number;
  readonly card: HookCardTemplate;
  readonly toolInputHash?: string;
}

interface SessionHookState {
  seq: number;
  tuiCursor: number | null;
  activeTuiPendingIds: string[];
  outcomes: DecisionRecord[];
  readonly mainThreadTrackers: Map<string, MainThreadWatchState>;
  readonly confirmations: Map<string, HookConfirmationTracker>;
}

async function sendFallback(connection: HookDecisionConnection, reason: string): Promise<void> {
  if (!connection.isOpen || connection.hasReplied) return;
  try {
    await connection.send({ action: "fallback", reason });
  } catch {
    connection.destroy();
  }
}

function wakeSession(session: MuxHarnessSession): void {
  session.approvals.wake();
}

function isEligibleClaudeSession(session: MuxHarnessSession): boolean {
  return (
    !session.isAborted &&
    session.state.outcome === "active" &&
    session.state.connected &&
    session.adapter.id === "claude" &&
    session.approvals.enabled !== "off" &&
    Boolean(session.state.binding.occupant)
  );
}

/**
 * Create the per-runtime Claude Code synchronous `PermissionRequest` hook approval runtime.
 *
 * Composes `HookDecisionBroker` with `createTuiApprovalSupport` under a unified per-session monotonic
 * outcome `seq` counter, enforces 4-rule + fresh `processInstanceId(pid, { fresh: true })` identity checks
 * on both arrival and delivery, suppresses duplicate TUI cards while a main-thread hook is active, and
 * tracks lifecycle confirmation (`pending` -> `confirmed` | `contradicted` | `unconfirmed`).
 */
export function createClaudeHookApprovalRuntime(deps: ClaudeHookApprovalRuntimeDeps): HookApprovalRuntime {
  const runtimeToken = Symbol("claude-hook-approval-runtime");
  const now = deps.now ?? Date.now;
  const env = deps.env ?? deps.host?.env ?? process.env;
  const confirmWindowMs = Math.max(1, deps.confirmWindowMs ?? DEFAULT_HOOK_CONFIRM_WINDOW_MS);
  const readProcInstanceId =
    deps.readProcessInstanceId ?? ((pid: number, opts?: ProcessIdentityReadOptions) => processInstanceId(pid, opts));
  const readProcStartTimeMs = deps.readProcessStartTimeMs ?? ((pid: number) => readLocalProcessStartTimeMs(pid));
  const tuiSupport =
    deps.tuiSupport ??
    createTuiApprovalSupport({
      label: "Claude Code",
      harness: "claude",
      hookDetailSource: claudeHookApprovalDetailSource,
    });

  const sessions = new Map<string, SessionHookState>();

  const getMeta = (entry: HookPendingEntry<unknown>): ClaudeHookRequestMeta | null => {
    const meta = entry.meta as Partial<ClaudeHookRequestMeta> | undefined;
    return meta && meta.token === runtimeToken ? (meta as ClaudeHookRequestMeta) : null;
  };

  const stateForKey = (terminalId: string, instanceId: string): SessionHookState => {
    const key = `${terminalId}\0${instanceId}`;
    let state = sessions.get(key);
    if (!state) {
      if (sessions.size >= MAX_TRACKED_SESSIONS) {
        const oldest = sessions.keys().next().value;
        if (oldest !== undefined) sessions.delete(oldest);
      }
      state = {
        seq: 0,
        tuiCursor: null,
        activeTuiPendingIds: [],
        outcomes: [],
        mainThreadTrackers: new Map(),
        confirmations: new Map(),
      };
      sessions.set(key, state);
    }
    return state;
  };

  const pushOutcome = (state: SessionHookState, record: DecisionRecord): void => {
    state.outcomes.push(record);
    if (state.outcomes.length > MAX_RETAINED_OUTCOMES) {
      state.outcomes.splice(0, state.outcomes.length - MAX_RETAINED_OUTCOMES);
    }
  };

  const outcomesAfter = (
    state: SessionHookState,
    cursor: number | null,
  ): { outcomes: DecisionRecord[]; lost: boolean } => {
    if (cursor === null) return { outcomes: [...state.outcomes], lost: false };
    const lost = state.outcomes.length >= MAX_RETAINED_OUTCOMES && state.outcomes[0]!.seq > cursor + 1;
    return { outcomes: state.outcomes.filter((record) => record.seq > cursor), lost };
  };

  const wakeSessionsForPane = (terminalId: string, sessionId?: string): void => {
    for (const session of deps.openSessions.activeForTerminal(terminalId)) {
      if (!isEligibleClaudeSession(session)) continue;
      if (sessionId) {
        const boundId = resolveClaudeHookSessionId(session.state.binding.sessionRef);
        if (boundId && boundId !== sessionId) continue;
      }
      wakeSession(session);
    }
  };

  const pushWithdrawn = (
    state: SessionHookState,
    id: string,
    transport: "hook" | "screen",
    note: string,
  ): void => {
    pushOutcome(state, {
      seq: ++state.seq,
      id,
      kind: "tool",
      outcome: "withdrawn",
      source: "system",
      transport,
      note,
      at: new Date(now()).toISOString(),
    });
  };

  const unsubscribeBroker = deps.broker.onChange((event: HookBrokerChangeEvent<unknown>) => {
    const meta = getMeta(event.entry);
    if (!meta) return;
    const state = stateForKey(meta.terminalId, meta.instanceId);

    if (event.type === "expired") {
      state.mainThreadTrackers.delete(event.requestId);
      pushWithdrawn(state, event.requestId, "hook", HOOK_TIMEOUT_WITHDRAW_NOTE);
      wakeSessionsForPane(event.paneId, event.sessionId);
      return;
    }

    if (event.type === "disconnected") {
      state.mainThreadTrackers.delete(event.requestId);
      pushWithdrawn(state, event.requestId, "hook", HOOK_DISCONNECTED_WITHDRAW_NOTE);
      wakeSessionsForPane(event.paneId, event.sessionId);
      return;
    }

    if (event.type === "cancelled") {
      state.mainThreadTrackers.delete(event.requestId);
      if (event.reason !== "resolved_in_terminal") {
        pushWithdrawn(state, event.requestId, "hook", HOOK_CANCELLED_WITHDRAW_NOTE);
      }
      wakeSessionsForPane(event.paneId, event.sessionId);
      return;
    }

    if (event.type === "resolved" || event.type === "uncertain") {
      state.mainThreadTrackers.delete(event.requestId);
    }
  });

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
      return { ok: false, code: "unavailable", cancelAction: "fallback", cancelReason: "remote_pane", message: "The terminal pane is not a local pane." };
    }
    if (entry.paneId !== terminalId) {
      return { ok: false, code: "identity_mismatch", cancelAction: "fallback", cancelReason: "pane_mismatch", message: "The terminal pane does not match this hook approval request." };
    }
    const boundSessionId = resolveClaudeHookSessionId(target.ref);
    if (!boundSessionId || boundSessionId !== entry.sessionId) {
      return { ok: false, code: "identity_mismatch", cancelAction: "fallback", cancelReason: "session_mismatch", message: "The bound Claude Code session changed." };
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
      readProcessInstanceId: readProcInstanceId,
      readProcessStartTimeMs: readProcStartTimeMs,
      now,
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
      readProcessStartTimeMs: readProcStartTimeMs,
      now,
    });
    const toolInputHash = getMeta(entry)?.toolInputHash;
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
    onVerified?.(now());
    return { ok: true };
  };

  const handleRequest = async (request: HookWireRequest, connection: HookDecisionConnection): Promise<void> => {
    const isSubagent = Boolean(request.agentId?.trim());
    const fallback = (reason: string, paneId?: string, errorCode?: string, wireReason: string = reason) => {
      logHookRequestFallback(reason, { paneId, toolName: request.toolName, isSubagent, errorCode });
      return sendFallback(connection, wireReason);
    };
    logHookRequestReceived(request);
    try {
      const eligibility = checkClaudeHookToolEligibility(request);
      if (!eligibility.ok) {
        await fallback(eligibility.reason);
        return;
      }

      const agentId = request.agentId?.trim() ?? "";
      const cardResult = formatClaudeHookApprovalCard(eligibility.toolName, request.toolInput, agentId, request.agentType);
      if (!cardResult.ok) {
        await fallback(cardResult.reason);
        return;
      }

      let configuredSeconds: number;
      try {
        configuredSeconds = await deps.getWaitSeconds();
      } catch {
        configuredSeconds = DEFAULT_HOOK_APPROVAL_WAIT_SECONDS;
      }
      const waitMs = resolveHookWaitMs({
        configuredSeconds,
        isSubagent: agentId.length > 0,
        requestMaxWaitMs: request.maxWaitMs,
        env,
      });
      if (waitMs === null) {
        await fallback("disabled");
        return;
      }

      const candidates = resolveCandidateLocalTerminalIds(request.pane, deps.host);
      if (!candidates.ok) {
        await fallback(candidates.reason);
        return;
      }

      if (!isValidHookAncestors(request.ancestors)) {
        await fallback("invalid_ancestors", candidates.terminalIds[0]);
        return;
      }
      if (
        typeof request.ts !== "number" ||
        !Number.isSafeInteger(request.ts) ||
        request.ts <= 0 ||
        Math.abs(now() - request.ts) > HOOK_MAX_CLOCK_SKEW_MS
      ) {
        await fallback("invalid_timestamp", candidates.terminalIds[0]);
        return;
      }
      const requestSessionId = typeof request.sessionId === "string" ? request.sessionId.trim() : "";
      if (!requestSessionId) {
        await fallback("session_mismatch", candidates.terminalIds[0]);
        return;
      }

      const activeMatches: Array<{ readonly terminalId: string; readonly session: MuxHarnessSession }> = [];
      for (const terminalId of candidates.terminalIds) {
        for (const session of deps.openSessions.activeForTerminal(terminalId)) {
          if (isEligibleClaudeSession(session)) activeMatches.push({ terminalId, session });
        }
      }
      if (activeMatches.length === 0) {
        const candidateSet = new Set(candidates.terminalIds);
        const hasDisconnectedSession = deps.openSessions
          .all()
          .some(
            (s) =>
              s.state.outcome === "active" &&
              s.adapter.id === "claude" &&
              !s.state.connected &&
              candidateSet.has(s.state.binding.terminalId),
          );
        await fallback(
          hasDisconnectedSession ? "session_disconnected" : "session_not_bound",
          candidates.terminalIds[0],
          undefined,
          "no_active_session",
        );
        return;
      }

      const sessionMatches = activeMatches.filter(
        ({ session }) => resolveClaudeHookSessionId(session.state.binding.sessionRef) === requestSessionId,
      );
      if (sessionMatches.length === 0) {
        await fallback("session_mismatch", activeMatches[0]?.terminalId);
        return;
      }

      const viewedMatch = sessionMatches.find(({ terminalId, session }) =>
        deps.hasActiveViewer(terminalId, session.paseoAgentId),
      );
      if (!viewedMatch) {
        await fallback("no_active_viewer", sessionMatches[0]?.terminalId);
        return;
      }

      const { terminalId, session } = viewedMatch;
      const occupant = session.state.binding.occupant;
      const paneId = session.observation.paneId();
      if (!occupant || !paneId || remoteHostOf(paneId) !== null || remoteHostOf(terminalId) !== null) {
        await fallback("remote_pane", terminalId);
        return;
      }

      const identity = await verifyLiveHookIdentity({
        paneId,
        request: session.observation.request,
        signal: session.signal,
        expectedPid: occupant.pid,
        expectedInstanceId: occupant.instanceId,
        ancestors: request.ancestors,
        ts: request.ts,
        checkSymmetricSkew: true,
        readProcessInstanceId: readProcInstanceId,
        readProcessStartTimeMs: readProcStartTimeMs,
        now,
      });
      if (!identity.ok) {
        await fallback(identity.reason, terminalId);
        return;
      }

      if (!connection.isOpen || connection.hasReplied) return;
      if (
        !isEligibleClaudeSession(session) ||
        session.state.binding.occupant?.instanceId !== occupant.instanceId ||
        session.state.binding.occupant?.pid !== occupant.pid
      ) {
        await fallback(!session.state.connected ? "session_disconnected" : "no_active_session", terminalId, undefined, "no_active_session");
        return;
      }
      if (resolveClaudeHookSessionId(session.state.binding.sessionRef) !== requestSessionId) {
        await fallback("session_mismatch", terminalId);
        return;
      }
      if (!deps.hasActiveViewer(terminalId, session.paseoAgentId)) {
        await fallback("no_active_viewer", terminalId);
        return;
      }

      const toolInputHash = computeHookToolInputHash(requestSessionId, eligibility.toolName, request.toolInput);
      const meta: ClaudeHookRequestMeta = {
        token: runtimeToken,
        terminalId,
        instanceId: occupant.instanceId,
        pid: occupant.pid,
        card: cardResult.card,
        ...(toolInputHash ? { toolInputHash } : {}),
      };
      const admitted = deps.broker.admit({
        connection,
        paneId: terminalId,
        sessionId: requestSessionId,
        ...(agentId ? { agentId } : {}),
        ...(request.agentType ? { agentType: request.agentType } : {}),
        toolName: eligibility.toolName,
        ts: request.ts,
        ancestors: request.ancestors,
        truncated: cardResult.card.truncated,
        allowScope: cardResult.card.allowScope,
        waitMs,
        meta,
      });
      if (admitted.admitted) wakeSession(session);
    } catch (error) {
      await fallback("internal_error", undefined, extractErrorCode(error));
    }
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
    pushOutcome(state, outcome);
    if (entry) {
      const watch = watchBeforeResolve ?? state.mainThreadTrackers.get(entry.requestId);
      const terminalResolvedBeforeWrite = Boolean(
        !entry.agentId && watch?.sawBlocked && ctx.status !== "blocked" && ctx.status !== "unknown",
      );
      state.mainThreadTrackers.delete(entry.requestId);
      const toolInputHash = getMeta(entry)?.toolInputHash;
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

  const approvalSupport: HookApprovalRuntime["approvalSupport"] = {
    async snapshotApprovals(
      target: ConfigTarget,
      cursor: number | null,
      signal?: AbortSignal,
      ctx?: ApprovalContext,
    ): Promise<ApprovalSnapshot | "unsupported"> {
      if (!ctx?.pane) return "unsupported";
      const terminalId = ctx.pane.terminalId;
      const paneId = ctx.pane.paneId();
      const state = stateForKey(terminalId, target.instanceId);
      const boundSessionId = resolveClaudeHookSessionId(target.ref);

      const listOwned = () =>
        boundSessionId
          ? deps.broker.listPending({ paneId: terminalId, sessionId: boundSessionId }).filter((e) => getMeta(e) !== null)
          : [];

      let activeHookEntries = listOwned();
      const waitingHookEntries = activeHookEntries.filter((entry) => entry.state === "waiting");
      let lifecycle: LifecycleReadResult = { readable: false, events: [] };

      if (
        (waitingHookEntries.length > 0 || state.confirmations.size > 0) &&
        paneId &&
        boundSessionId &&
        remoteHostOf(paneId) === null &&
        remoteHostOf(terminalId) === null
      ) {
        let livePids: ReadonlySet<number> | null = null;
        try {
          const raw = await ctx.pane.request("pane.process_info", { pane_id: paneId }, { signal });
          const parsed = PaneProcessInfoResultSchema.safeParse(raw);
          if (parsed.success && !parsed.data.process_info.foreground_unknown) {
            const procInfo = parsed.data.process_info;
            if (procInfo.foreground_process_group_id !== target.pid) {
              for (const entry of waitingHookEntries) deps.broker.cancel(entry.requestId, "process_changed", "fallback");
            } else {
              livePids = liveForegroundPids(procInfo);
              if (livePids) {
                for (const entry of waitingHookEntries) {
                  if (!entry.ancestors.includes(target.pid) || !entry.ancestors.some((pid) => livePids!.has(pid))) {
                    deps.broker.cancel(entry.requestId, "process_changed", "fallback");
                  }
                }
              }
            }
          }
        } catch (error) {
          // Failed process_info read is `unknown`.
          logHookProcessInfoFailed(terminalId, error);
        }

        if (livePids) {
          lifecycle = await readClaudeLifecycleEvents({
            target,
            ctx,
            paneId,
            boundSessionId,
            livePids,
            defaultHost: deps.host,
            readHookEvents: deps.readHookEvents,
            readProcessStartTimeMs: readProcStartTimeMs,
            now,
          });
        }

        if (lifecycle.readable && lifecycle.events.length > 0) {
          const stillWaiting = listOwned()
            .filter((entry) => entry.state === "waiting")
            .map((entry) => ({
              requestId: entry.requestId,
              agentId: entry.agentId,
              toolName: entry.toolName,
              toolInputHash: getMeta(entry)?.toolInputHash,
              ts: entry.ts,
            }));
          for (const resolved of findExternallyResolvedHookEntries(stillWaiting, lifecycle.events)) {
            if (deps.broker.cancel(resolved.requestId, "resolved_in_terminal", "cancelled")) {
              logHookExternalCancel(resolved.requestId, terminalId, resolved.source);
            }
          }
        }

        const remainingMainWaiting = listOwned().filter((entry) => entry.state === "waiting" && !entry.agentId);
        if (remainingMainWaiting.length > 0) {
          let parsedScreenKey: string | null | undefined;
          if (ctx.status === "blocked") {
            try {
              parsedScreenKey = parseDialog(await readVisibleScreen(ctx, paneId, signal), "Claude Code", "claude").key;
            } catch {
              parsedScreenKey = undefined;
            }
          }
          for (const entry of remainingMainWaiting) {
            if (advanceMainThreadWatch(state.mainThreadTrackers, entry.requestId, ctx.status, parsedScreenKey)) {
              if (deps.broker.cancel(entry.requestId, "resolved_in_terminal", "cancelled")) {
                logHookExternalCancel(entry.requestId, terminalId, "screen_watch");
              }
            }
          }
        }
      }

      if (state.confirmations.size > 0) {
        const nowMs = now();
        for (const [requestId, tracker] of [...state.confirmations.entries()]) {
          const settled = evaluateConfirmationTransition(tracker, {
            status: ctx.status,
            lifecycle,
            nowMs,
            confirmWindowMs,
          });
          if (settled !== null) {
            state.confirmations.delete(requestId);
            if (settled === "confirmed" || settled === "unconfirmed" || settled === "contradicted") {
              logHookConfirmationSettled(tracker, terminalId, settled, nowMs);
            }
            pushOutcome(state, {
              seq: ++state.seq,
              id: tracker.requestId,
              kind: "tool",
              outcome: tracker.outcome,
              source: "paseo",
              optionScope: tracker.optionScope,
              transport: "hook",
              confirmation: settled,
              at: new Date(nowMs).toISOString(),
            });
          }
        }
      }

      activeHookEntries = listOwned();
      const activeIdSet = new Set(activeHookEntries.map((entry) => entry.requestId));
      for (const trackedId of [...state.mainThreadTrackers.keys()]) {
        if (!activeIdSet.has(trackedId)) state.mainThreadTrackers.delete(trackedId);
      }

      const hookPending: PendingDecision[] = [];
      let hasActiveMainThreadHook = false;
      for (const entry of activeHookEntries) {
        const meta = getMeta(entry);
        if (!meta) continue;
        if (!entry.agentId) hasActiveMainThreadHook = true;
        const waitMs = Math.max(0, entry.expiresAt - entry.admittedAt);
        hookPending.push(
          buildHookPendingApproval(entry.requestId, entry.admittedAt, meta.card, {
            subagent: entry.agentId.length > 0,
            waitMs,
          }),
        );
      }

      let tuiPending: PendingDecision[] = [];
      let tuiLost = false;
      if (hasActiveMainThreadHook) {
        if (state.activeTuiPendingIds.length > 0) {
          if (tuiSupport.snapshotApprovals) {
            const resetSnap = await tuiSupport.snapshotApprovals(target, state.tuiCursor, signal, {
              ...ctx,
              status: "working",
            });
            if (resetSnap !== "unsupported") {
              state.tuiCursor = resetSnap.cursor;
              for (const rec of [...resetSnap.outcomes].sort((a, b) => a.seq - b.seq)) {
                pushOutcome(state, { ...rec, seq: ++state.seq });
              }
            }
          }
          for (const priorId of state.activeTuiPendingIds) {
            pushWithdrawn(state, priorId, "screen", HOOK_REPLACED_TUI_WITHDRAW_NOTE);
          }
          state.activeTuiPendingIds = [];
        }
      } else if (tuiSupport.snapshotApprovals) {
        const tuiSnap = await tuiSupport.snapshotApprovals(target, state.tuiCursor, signal, ctx);
        if (tuiSnap !== "unsupported") {
          state.tuiCursor = tuiSnap.cursor;
          tuiLost = tuiSnap.lost;
          for (const rec of [...tuiSnap.outcomes].sort((a, b) => a.seq - b.seq)) {
            pushOutcome(state, { ...rec, seq: ++state.seq });
          }
          tuiPending = tuiSnap.pending;
          state.activeTuiPendingIds = tuiPending.map((item) => item.id);
        }
      }

      const { outcomes, lost } = outcomesAfter(state, cursor);
      return { pending: [...hookPending, ...tuiPending], outcomes, cursor: state.seq, lost: lost || tuiLost };
    },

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
      const state = stateForKey(ctx.pane.terminalId, target.instanceId);

      if (!id.startsWith(HOOK_REQUEST_ID_PREFIX)) {
        const boundSessionId = resolveClaudeHookSessionId(target.ref);
        if (boundSessionId && deps.broker.listPending({ paneId: ctx.pane.terminalId, sessionId: boundSessionId }).some((e) => getMeta(e) !== null && !e.agentId)) {
          return { type: "rejected", code: "not_pending", message: HOOK_REPLACED_TUI_WITHDRAW_NOTE };
        }
        if (!tuiSupport.resolveApproval) {
          return { type: "rejected", code: "unavailable", message: "Terminal approval support is unavailable." };
        }
        const tuiResult = await tuiSupport.resolveApproval(target, id, decision, signal, ctx);
        if (tuiResult.type === "resolved") {
          state.activeTuiPendingIds = state.activeTuiPendingIds.filter((activeId) => activeId !== id);
          state.tuiCursor = Math.max(state.tuiCursor ?? 0, tuiResult.outcome.seq);
          const remapped: DecisionRecord = { ...tuiResult.outcome, seq: ++state.seq };
          pushOutcome(state, remapped);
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

      const brokerDecision: HookBrokerDecision =
        decision.type === "allow"
          ? { type: "allow" }
          : { type: "deny", message: sanitizeDenyFeedback(decision.feedback) || DEFAULT_DENY_MESSAGE };

      const watchBeforeResolve = state.mainThreadTrackers.get(id);
      let writeStartedAt: number | undefined;
      const res = await deps.broker.resolve(id, brokerDecision, {
        verify: (entry) => verifyBeforeDelivery(entry, target, ctx, signal, (ts) => { writeStartedAt = ts; }),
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
        .filter((entry) => entry.state === "waiting" && getMeta(entry) !== null);
      if (waiting.length === 0) return { type: "none" };

      const state = stateForKey(terminalId, target.instanceId);
      const outcomes: DecisionRecord[] = [];
      const uncertainMessages: string[] = [];
      const rejectedMessages: string[] = [];

      for (const entry of waiting) {
        const watchBeforeResolve = state.mainThreadTrackers.get(entry.requestId);
        let writeStartedAt: number | undefined;
        const res = await deps.broker.resolve(
          entry.requestId,
          { type: "deny", message: DEFAULT_STOP_MESSAGE, interrupt: true },
          { verify: (pending) => verifyBeforeDelivery(pending, target, ctx, signal, (ts) => { writeStartedAt = ts; }) },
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

    cancelPendingHookApprovals(terminalId: string, reason: string, action: "cancelled" | "fallback" = "fallback"): void {
      deps.broker.cancelAllForPane(terminalId, reason, action);
    },
  };

  return {
    handleRequest,
    approvalSupport,
    stop() {
      unsubscribeBroker();
    },
  };
}
