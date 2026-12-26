import { remoteHostOf } from "../../../shared/remote.js";
import { sleep as defaultSleep } from "../../backend/async.js";
import type { HookEventRecord, ReadHookEventsOptions } from "../../backend/hook-events.js";
import { liveForegroundPids } from "../../backend/hook-store.js";
import { readLocalProcessStartTimeMs } from "../../backend/process-start-time.js";
import { PaneProcessInfoResultSchema } from "../../backend/protocol.js";
import type { HookBrokerChangeEvent, HookPendingEntry } from "../../hook-decision-broker.js";
import type { HookDecisionConnection, HookWireRequest } from "../../hook-decision-protocol.js";
import type { MuxHarnessSession } from "../../session.js";
import { processInstanceId, type ProcessIdentityReadOptions } from "../process-identity.js";
import { parseDialog, type ParsedDialog } from "../tui-approval-dialog.js";
import { readVisibleScreen } from "../tui-approval-resolve.js";
import { createClaudeTuiDecisionSupport } from "./ask-user-question-support.js";
import type {
  ApprovalContext,
  ApprovalSnapshot,
  ConfigTarget,
  DecisionRecord,
  HarnessAdapter,
  HookApprovalRuntime,
  HookApprovalRuntimeDeps,
  PendingDecision,
} from "../types.js";
import { extractErrorCode } from "../../log.js";
import { claudeHookApprovalDetailSource, resolveClaudeHookSessionId } from "./hook-approval-detail.js";
import {
  findExternallyResolvedHookEntries,
  logHookConfirmationSettled,
  logHookExternalCancel,
  logHookProcessInfoFailed,
  logHookRequestFallback,
  logHookRequestReceived,
} from "./hook-approval-log.js";
import {
  DEFAULT_HOOK_APPROVAL_WAIT_SECONDS, DEFAULT_HOOK_CONFIRM_WINDOW_MS,
  HOOK_CANCELLED_WITHDRAW_NOTE, HOOK_DISCONNECTED_WITHDRAW_NOTE, HOOK_MAX_CLOCK_SKEW_MS, HOOK_REPLACED_TUI_WITHDRAW_NOTE,
  HOOK_TIMEOUT_WITHDRAW_NOTE, advanceMainThreadWatch, buildHookPendingApproval, checkClaudeHookToolEligibility,
  computeHookToolInputHash, evaluateConfirmationTransition, formatClaudeHookApprovalCard,
  isValidHookAncestors, readClaudeLifecycleEvents, resolveCandidateLocalTerminalIds, resolveHookWaitMs,
  verifyLiveHookIdentity, type LifecycleReadResult,
} from "./hook-approval-format.js";
import {
  createClaudeHookResolver,
  type ClaudeHookRequestMeta,
  type SessionHookState,
} from "./hook-approval-resolve.js";
import {
  extractHookScreenMatchTarget,
  resolveUniqueHookScreenBinding,
  type HookScreenBinding,
  type HookScreenCandidateEntry,
  type HookScreenMatchTarget,
} from "./hook-approval-screen-handoff.js";

export {
  DEFAULT_HOOK_APPROVAL_WAIT_SECONDS,
  DEFAULT_HOOK_CONFIRM_WINDOW_MS,
  HOOK_TIMEOUT_WITHDRAW_NOTE,
  checkClaudeHookToolEligibility,
  formatClaudeHookApprovalCard,
  resolveCandidateLocalTerminalIds,
  resolveHookWaitMs,
} from "./hook-approval-format.js";

const MAX_TRACKED_SESSIONS = 64;
const MAX_RETAINED_OUTCOMES = 64;
const DEFAULT_VIEWER_RECHECK_INTERVAL_MS = 1_000;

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
  /** Interval in ms for periodic re-verification of waiting hooks while any are waiting (default `1_000`). */
  readonly viewerRecheckIntervalMs?: number;
  /** Injectable TUI approval fallback support for tests; defaults to Claude `createTuiApprovalSupport`. */
  readonly tuiSupport?: Pick<HarnessAdapter, "snapshotApprovals" | "resolveApproval">;
  /** Injectable sleep override for tests; defaults to `backend/async.js` sleep. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Injectable settle delays (ms) for verified screen-handoff option navigation in tests. */
  readonly navSettleDelaysMs?: readonly number[];
  /** Injectable env map (for `PASEO_MUX_HOOK_WAIT_MS`); defaults to `host?.env ?? process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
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
  const sleep = deps.sleep ?? defaultSleep;
  const env = deps.env ?? deps.host?.env ?? process.env;
  const confirmWindowMs = Math.max(1, deps.confirmWindowMs ?? DEFAULT_HOOK_CONFIRM_WINDOW_MS);
  const viewerRecheckIntervalMs = Math.max(1, deps.viewerRecheckIntervalMs ?? DEFAULT_VIEWER_RECHECK_INTERVAL_MS);
  const readProcInstanceId =
    deps.readProcessInstanceId ?? ((pid: number, opts?: ProcessIdentityReadOptions) => processInstanceId(pid, opts));
  const readProcStartTimeMs = deps.readProcessStartTimeMs ?? ((pid: number) => readLocalProcessStartTimeMs(pid));
  const tuiSupport =
    deps.tuiSupport ??
    createClaudeTuiDecisionSupport({
      hookDetailSource: claudeHookApprovalDetailSource,
      sleep,
      ...(deps.navSettleDelaysMs ? { navSettleDelaysMs: deps.navSettleDelaysMs } : {}),
      // Screen cards resolved through the hook runtime bind session/persistent actions 1:1 too.
      allowNonOnceOptionTargets: true,
    });

  const sessions = new Map<string, SessionHookState>();
  // Runtime-private raw match targets for live screen binding (NEVER stored on broker `meta` or retained after exit).
  const screenMatchTargets = new Map<string, HookScreenMatchTarget>();

  const getMeta = (entry: HookPendingEntry<unknown>): ClaudeHookRequestMeta | null => {
    const meta = entry.meta as Partial<ClaudeHookRequestMeta> | undefined;
    return meta && meta.token === runtimeToken ? (meta as ClaudeHookRequestMeta) : null;
  };

  const peekStateForKey = (terminalId: string, instanceId: string): SessionHookState | undefined =>
    sessions.get(`${terminalId}\0${instanceId}`);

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
        confirmationAliasCardIds: new Map(),
        hookCards: new Map(),
        handoffInFlight: 0,
        handoffResolvedDialog: null,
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

  let stopped = false;
  let viewerRecheckTimer: ReturnType<typeof setTimeout> | null = null;
  const hasOwnedWaiting = (): boolean =>
    deps.broker.listPending().some((entry) => entry.state === "waiting" && getMeta(entry) !== null);
  const stopViewerRecheckTimer = (): void => {
    if (viewerRecheckTimer !== null) {
      clearTimeout(viewerRecheckTimer);
      viewerRecheckTimer = null;
    }
  };
  const recheckWaitingHooks = (): void => {
    for (const entry of deps.broker.listPending()) {
      if (entry.state !== "waiting") continue;
      const meta = getMeta(entry);
      if (!meta) continue;
      const matchingConnected = deps.openSessions
        .activeForTerminal(entry.paneId)
        .filter(
          (session) =>
            isEligibleClaudeSession(session) &&
            resolveClaudeHookSessionId(session.state.binding.sessionRef) === entry.sessionId &&
            session.state.binding.occupant?.instanceId === meta.instanceId,
        );
      if (matchingConnected.length === 0) {
        const hasDisconnected = deps.openSessions.all().some(
          (s) =>
            s.state.outcome === "active" &&
            !s.state.connected &&
            s.adapter.id === "claude" &&
            s.state.binding.terminalId === entry.paneId &&
            resolveClaudeHookSessionId(s.state.binding.sessionRef) === entry.sessionId &&
            s.state.binding.occupant?.instanceId === meta.instanceId,
        );
        deps.broker.cancel(entry.requestId, hasDisconnected ? "session_disconnected" : "no_active_session", "fallback");
        continue;
      }
      if (!matchingConnected.some((session) => deps.hasActiveViewer(entry.paneId, session.paseoAgentId))) {
        deps.broker.cancel(entry.requestId, "no_active_viewer", "fallback");
      }
    }
  };
  const syncViewerRecheckTimer = (): void => {
    if (stopped || !hasOwnedWaiting()) {
      stopViewerRecheckTimer();
      return;
    }
    if (viewerRecheckTimer !== null) return;
    viewerRecheckTimer = setTimeout(() => {
      viewerRecheckTimer = null;
      if (stopped) return;
      recheckWaitingHooks();
      syncViewerRecheckTimer();
    }, viewerRecheckIntervalMs);
    viewerRecheckTimer.unref?.();
  };
  const unsubscribeViewerLease = deps.onViewerLeaseChange?.(() => {
    if (stopped) return;
    recheckWaitingHooks();
    syncViewerRecheckTimer();
  });

  const unsubscribeBroker = deps.broker.onChange((event: HookBrokerChangeEvent<unknown>) => {
    if (event.type === "admitted") {
      if (getMeta(event.entry)) syncViewerRecheckTimer();
      return;
    }
    screenMatchTargets.delete(event.requestId);
    const meta = getMeta(event.entry);
    if (!meta) return;
    const state = stateForKey(meta.terminalId, meta.instanceId);
    const activeCardId = state.hookCards.get(event.requestId)?.cardId ?? event.requestId;
    state.hookCards.delete(event.requestId);

    if (event.type === "expired") {
      state.mainThreadTrackers.delete(event.requestId);
      pushWithdrawn(state, activeCardId, "hook", HOOK_TIMEOUT_WITHDRAW_NOTE);
      wakeSessionsForPane(event.paneId, event.sessionId);
    } else if (event.type === "disconnected") {
      state.mainThreadTrackers.delete(event.requestId);
      pushWithdrawn(state, activeCardId, "hook", HOOK_DISCONNECTED_WITHDRAW_NOTE);
      wakeSessionsForPane(event.paneId, event.sessionId);
    } else if (event.type === "cancelled") {
      state.mainThreadTrackers.delete(event.requestId);
      if (event.reason !== "non_once_option") {
        // Non-once handoff / fallback handles outcome emission and wake explicitly so `tuiSupport`
        // cannot race in mid-navigation or poison `card.outcomeSeen`; every non-success exit after
        // `broker.fallback` emits a withdrawn outcome with the real reason.
        if (event.reason !== "resolved_in_terminal") {
          pushWithdrawn(state, activeCardId, "hook", HOOK_CANCELLED_WITHDRAW_NOTE);
        }
        wakeSessionsForPane(event.paneId, event.sessionId);
      }
    } else if (event.type === "resolved" || event.type === "uncertain") {
      state.mainThreadTrackers.delete(event.requestId);
    }
    syncViewerRecheckTimer();
  });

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
      // Retain runtime-private match targets for ALL admitted main-thread hooks (including truncated ones)
      // so uniqueness checks stay fail-closed when a truncated and non-truncated request target the same screen dialog.
      const matchTarget = !agentId
        ? extractHookScreenMatchTarget(eligibility.toolName, request.toolInput, session.state.binding.cwd || undefined)
        : null;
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
      if (admitted.admitted) {
        if (matchTarget) screenMatchTargets.set(admitted.entry.requestId, matchTarget);
        syncViewerRecheckTimer();
        wakeSession(session);
      }
    } catch (error) {
      await fallback("internal_error", undefined, extractErrorCode(error));
    }
  };

  const listOwnedMainThreadEntries = (terminalId: string, sessionId: string): HookScreenCandidateEntry[] => {
    const entries: HookScreenCandidateEntry[] = [];
    for (const entry of deps.broker.listPending({ paneId: terminalId, sessionId })) {
      if (entry.agentId) continue;
      const meta = getMeta(entry);
      if (!meta) continue;
      entries.push({
        requestId: entry.requestId,
        state: entry.state,
        truncated: Boolean(entry.truncated || meta.card.truncated),
      });
    }
    return entries;
  };

  const hasHandoffInFlight = (terminalId: string): boolean => {
    const prefix = `${terminalId}\0`;
    for (const [key, state] of sessions.entries()) {
      if (key.startsWith(prefix) && state.handoffInFlight > 0) return true;
    }
    return false;
  };

  const resolver = createClaudeHookResolver({
    broker: deps.broker,
    host: deps.host,
    now,
    confirmWindowMs,
    sleep,
    ...(deps.navSettleDelaysMs ? { navSettleDelaysMs: deps.navSettleDelaysMs } : {}),
    readProcessInstanceId: readProcInstanceId,
    readProcessStartTimeMs: readProcStartTimeMs,
    readHookEvents: deps.readHookEvents,
    tuiSupport,
    getMeta,
    getScreenMatchTarget: (requestId) => screenMatchTargets.get(requestId),
    listOwnedMainThreadEntries,
    hasHandoffInFlight,
    peekStateForKey,
    stateForKey,
    pushOutcome,
    pushWithdrawn,
    wakeSessionsForPane,
  });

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

      if (
        state.handoffResolvedDialog !== null &&
        (ctx.status !== "blocked" ||
          now() >= state.handoffResolvedDialog.expiresAt ||
          state.handoffResolvedDialog.remainingPolls <= 0)
      ) {
        state.handoffResolvedDialog = null;
      }

      let activeHookEntries = listOwned();
      const waitingHookEntries = activeHookEntries.filter((entry) => entry.state === "waiting");
      let lifecycle: LifecycleReadResult = { readable: false, events: [] };
      let parsedScreenDialog: ParsedDialog | undefined;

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
          // Read and parse the visible screen whenever a main-thread hook is waiting (even before
          // backend status catches up to `"blocked"`) so matched screen options bind immediately;
          // keep `advanceMainThreadWatch` strictly gated on `ctx.status === "blocked"`.
          try {
            parsedScreenDialog = parseDialog(await readVisibleScreen(ctx, paneId, signal), "Claude Code", "claude");
          } catch {
            parsedScreenDialog = undefined;
          }
          const parsedScreenKey = ctx.status === "blocked" && parsedScreenDialog ? parsedScreenDialog.key : undefined;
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
            const aliasCardId = state.confirmationAliasCardIds.get(requestId);
            state.confirmationAliasCardIds.delete(requestId);
            if (settled === "confirmed" || settled === "unconfirmed" || settled === "contradicted") {
              logHookConfirmationSettled(tracker, terminalId, settled, nowMs);
            }
            const primaryCardId = tracker.cardId ?? tracker.requestId;
            const settledBase = {
              kind: "tool" as const,
              outcome: tracker.outcome,
              source: "paseo" as const,
              ...(tracker.optionLabel ? { optionLabel: tracker.optionLabel } : {}),
              optionScope: tracker.optionScope,
              transport: tracker.transport ?? ("hook" as const),
              confirmation: settled,
              at: new Date(nowMs).toISOString(),
            };
            pushOutcome(state, { seq: ++state.seq, id: primaryCardId, ...settledBase });
            if (aliasCardId && aliasCardId !== primaryCardId) {
              pushOutcome(state, { seq: ++state.seq, id: aliasCardId, ...settledBase });
            }
          }
        }
      }

      activeHookEntries = listOwned();
      const activeIdSet = new Set(activeHookEntries.map((entry) => entry.requestId));
      for (const trackedId of [...state.mainThreadTrackers.keys()]) {
        if (!activeIdSet.has(trackedId)) state.mainThreadTrackers.delete(trackedId);
      }
      for (const cardReqId of [...state.hookCards.keys()]) {
        if (!activeIdSet.has(cardReqId)) state.hookCards.delete(cardReqId);
      }

      const activeMainEntries: HookScreenCandidateEntry[] = [];
      for (const entry of activeHookEntries) {
        if (entry.agentId) continue;
        const meta = getMeta(entry);
        if (!meta) continue;
        activeMainEntries.push({
          requestId: entry.requestId,
          state: entry.state,
          truncated: Boolean(entry.truncated || meta.card.truncated),
        });
      }
      const uniqueMatch =
        parsedScreenDialog !== undefined
          ? resolveUniqueHookScreenBinding(parsedScreenDialog, activeMainEntries, (id) => screenMatchTargets.get(id))
          : undefined;

      const hookPending: PendingDecision[] = [];
      let hasActiveMainThreadHook = false;
      for (const entry of activeHookEntries) {
        const meta = getMeta(entry);
        if (!meta) continue;
        const isSubagent = entry.agentId.length > 0;
        if (!isSubagent) hasActiveMainThreadHook = true;
        const waitMs = Math.max(0, entry.expiresAt - entry.admittedAt);

        let matchedBinding: HookScreenBinding | null | undefined;
        if (entry.state !== "waiting") {
          // Leave in-flight (`verifying` / `delivering`) entries untouched so card identity stays stable.
          matchedBinding = undefined;
        } else if (!isSubagent && !meta.card.truncated) {
          matchedBinding =
            uniqueMatch === undefined
              ? undefined
              : uniqueMatch && uniqueMatch.requestId === entry.requestId
                ? uniqueMatch.binding
                : null;
        } else {
          matchedBinding = null;
        }

        let cardState = state.hookCards.get(entry.requestId);
        if (!cardState) {
          cardState = {
            cardId: entry.requestId,
            rev: 0,
            binding: matchedBinding ?? null,
          };
          state.hookCards.set(entry.requestId, cardState);
        } else if (matchedBinding !== undefined) {
          const prev = cardState.binding;
          const bindingChanged =
            prev === null
              ? matchedBinding !== null
              : matchedBinding !== null
                ? prev.dialogKey !== matchedBinding.dialogKey || prev.optionsKey !== matchedBinding.optionsKey
                : Boolean(parsedScreenDialog && parsedScreenDialog.key !== null);
          if (bindingChanged) {
            const prevCardId = cardState.cardId;
            cardState.rev += 1;
            cardState.cardId = `${entry.requestId}#${cardState.rev}`;
            cardState.supersedes = prevCardId;
            cardState.binding = matchedBinding;
          }
        }

        hookPending.push(
          buildHookPendingApproval(cardState.cardId, entry.admittedAt, meta.card, {
            subagent: isSubagent,
            waitMs,
            ...(cardState.supersedes ? { supersedes: cardState.supersedes } : {}),
            ...(cardState.binding
              ? {
                  screenOptions: {
                    options: cardState.binding.options,
                    optionsKey: cardState.binding.optionsKey,
                    optionsNavigable: true,
                  },
                }
              : {}),
          }),
        );
      }

      let suppressTuiAfterHandoff = false;
      if (!hasActiveMainThreadHook && state.handoffInFlight === 0 && state.handoffResolvedDialog !== null) {
        const resolved = state.handoffResolvedDialog;
        if (ctx.status !== "blocked" || now() >= resolved.expiresAt || resolved.remainingPolls <= 0 || !paneId) {
          state.handoffResolvedDialog = null;
        } else {
          resolved.remainingPolls -= 1;
          try {
            const liveDialog = parseDialog(await readVisibleScreen(ctx, paneId, signal), "Claude Code", "claude");
            if (liveDialog.key !== null && liveDialog.key === resolved.key) {
              suppressTuiAfterHandoff = true;
            } else if (liveDialog.key !== null && state.handoffResolvedDialog === resolved) {
              state.handoffResolvedDialog = null;
            }
          } catch {
            // Failed or unparsable screen read is `unknown`: do NOT suppress and do NOT extend the window.
          }
          if (state.handoffResolvedDialog === resolved && resolved.remainingPolls <= 0) {
            state.handoffResolvedDialog = null;
          }
        }
      }

      let tuiPending: PendingDecision[] = [];
      let tuiLost = false;
      if (hasActiveMainThreadHook || state.handoffInFlight > 0) {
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
      } else if (!suppressTuiAfterHandoff && tuiSupport.snapshotApprovals) {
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

    resolveApproval: resolver.resolveApproval,
    interruptPendingHookApprovals: resolver.interruptPendingHookApprovals,

    cancelPendingHookApprovals(terminalId: string, reason: string, action: "cancelled" | "fallback" = "fallback"): void {
      deps.broker.cancelAllForPane(terminalId, reason, action);
    },
  };

  return {
    handleRequest,
    approvalSupport,
    stop() {
      stopped = true;
      stopViewerRecheckTimer();
      unsubscribeViewerLease?.();
      unsubscribeBroker();
      screenMatchTargets.clear();
    },
  };
}
