import { randomUUID } from "node:crypto";
import { remoteHostOf } from "../shared/remote.js";
import { processInstanceId, type ProcessIdentityReadOptions } from "./backend/process-instance.js";
import type { AgentInfo, AgentSessionRef } from "./backend/protocol.js";
import { PaneProcessIdentityResultSchema, PaneProcessInfoResultSchema, PaneReadResultSchema } from "./backend/protocol.js";
import { sameSession, sessionRefOf } from "./binding.js";
import { observeBackgroundShells } from "./background-shells.js";
import { tryArmDeferredLazyReset } from "./deferred-session-rebind.js";
import { panelOpenOnScreen } from "./harness/panel-look.js";
import { adapterAcceptsKind } from "./harness/resolve.js";
import type {
  InputTarget,
  PromptDelivery,
  PromptDeliveryContext,
  PromptErrorCode,
  PromptRejectionReason,
  SlashCommandEffect,
  TerminalOverlayState,
} from "./harness/types.js";
import type { EmitPromptResultMeta } from "./prompt.js";
import type { PromptResult } from "./prompt-idempotency.js";
import type { MuxHarnessSession } from "./session.js";

/** Default idle settle window for unknown slash commands before treating them as local. */
export const DEFAULT_SOFT_SLASH_SETTLE_MS = 1_500;
/** Default dwell time bare `working` must persist before graduating a soft-reserved unknown slash command. */
export const DEFAULT_SOFT_SLASH_WORKING_CONFIRM_MS = 200;
/** Default dwell time a fresh `status_changed_ms`-stamped idle->working pulse must persist before opening a terminal turn. */
export const DEFAULT_WORKING_PULSE_SETTLE_MS = 100;
/** Default timeout when polling for a session-switching slash command to confirm its new session ref. */
export const DEFAULT_SESSION_SWITCH_TIMEOUT_MS = 2_500;
const SESSION_SWITCH_POLL_MS = 100;

const softSlashTimers = new WeakMap<MuxHarnessSession, NodeJS.Timeout>();
const workingPulseStates = new WeakMap<
  MuxHarnessSession,
  { statusMs: number; seenAtMs: number; timer?: NodeJS.Timeout }
>();
const overlayCloseNoticeEmitted = new WeakSet<MuxHarnessSession>();

/** Record that a `"terminal-overlay-close"` notice was emitted so clearing the overlay dismisses it. */
export function markOverlayCloseNoticeEmitted(session: MuxHarnessSession): void {
  overlayCloseNoticeEmitted.add(session);
}

/** Clear any pending working-pulse dwell timer/state for `session`. */
export function clearWorkingPulseTimer(session: MuxHarnessSession): void {
  const existing = workingPulseStates.get(session);
  if (existing?.timer !== undefined) clearTimeout(existing.timer);
  workingPulseStates.delete(session);
}

/**
 * Guard passive idle->working detection against brief OSC 7501 `working -> idle` pulses (~7 ms on local/panel
 * commands that bump `status_changed_ms` without running a turn). While `agent.status_changed_ms` is present and
 * fresher than `workingPulseSettleMs`, defer opening a terminal-origin turn and re-reconcile after the dwell window.
 */
export function shouldDeferWorkingPulse(session: MuxHarnessSession, agent: AgentInfo): boolean {
  const state = session.state;
  if (
    state.tracker.activeTurn !== null ||
    state.staleWorking !== null ||
    agent.agent_status !== "working" ||
    typeof agent.status_changed_ms !== "number" ||
    !Number.isFinite(agent.status_changed_ms)
  ) {
    clearWorkingPulseTimer(session);
    return false;
  }
  const settleMs = Math.max(0, session.deps.workingPulseSettleMs ?? DEFAULT_WORKING_PULSE_SETTLE_MS);
  if (settleMs === 0) {
    clearWorkingPulseTimer(session);
    return false;
  }
  const now = session.now();
  let entry = workingPulseStates.get(session);
  if (!entry || entry.statusMs !== agent.status_changed_ms) {
    if (entry?.timer !== undefined) clearTimeout(entry.timer);
    entry = { statusMs: agent.status_changed_ms, seenAtMs: now };
    workingPulseStates.set(session, entry);
  }
  const dwellMs = Math.max(Math.max(0, now - agent.status_changed_ms), Math.max(0, now - entry.seenAtMs));
  const remaining = settleMs - dwellMs;
  if (remaining <= 0) {
    clearWorkingPulseTimer(session);
    return false;
  }
  if (entry.timer === undefined && !session.isAborted && state.outcome === "active") {
    const timer = setTimeout(() => {
      const current = workingPulseStates.get(session);
      if (current) current.timer = undefined;
      if (session.isAborted || session.state.outcome !== "active") return;
      void session.live.reconcile();
    }, remaining);
    timer.unref?.();
    entry.timer = timer;
  }
  return true;
}

export interface ClassifiedSlashInput {
  readonly effect: SlashCommandEffect;
  readonly commandLabel: string;
}

/** Extract a concise display label (e.g. `"/diff"`, `"/swarm board"`, `"/resume id"`) from slash input. */
export function extractSlashCommandLabel(rawText: string): string {
  const firstLine = rawText.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  const tokens = firstLine.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return "/";
  const head = tokens[0]!;
  let label = head;
  if (tokens.length === 2 && tokens[1]!.length <= 24 && /^[a-z0-9:._-]+$/i.test(tokens[1]!)) {
    label = `${head} ${tokens[1]!}`;
  }
  return label.length > 48 ? `${label.slice(0, 47)}…` : label;
}

/** Classify `rawText` via the session adapter's optional slash classifier, using discovered commands. */
export function classifySessionSlashInput(
  session: MuxHarnessSession,
  rawText: string,
): ClassifiedSlashInput | null {
  const effect =
    session.adapter.classifySlashInput?.(rawText, {
      discoveredCommands: session.state.discoveredCommands,
    }) ?? null;
  if (effect === null) return null;
  return { effect, commandLabel: extractSlashCommandLabel(rawText) };
}

/** User-facing send-gate refusal message while a terminal overlay is open or unreadable, or `null` when closed. */
export function terminalOverlayBlockMessage(overlay: TerminalOverlayState): string | null {
  if (overlay === "open") {
    return "A panel is open in the terminal; click Close panel or close it in the terminal, then send again.";
  }
  if (overlay === "unknown") {
    return "A panel may still be open in the terminal (the screen could not be read); click Close panel or check the terminal before sending.";
  }
  return null;
}

/** Transition `session.state.terminalOverlay` and emit/dismiss the deduped `"terminal-overlay"` notice. */
export function applyTerminalOverlayState(session: MuxHarnessSession, next: TerminalOverlayState): void {
  const prev = session.state.terminalOverlay;
  const hadCloseNotice = next === "closed" && overlayCloseNoticeEmitted.delete(session);
  if (prev === next) {
    if (hadCloseNotice && !session.isAborted) {
      session.emit({
        type: "session.notice",
        sessionId: session.sessionId,
        notice: {
          id: "terminal-overlay-close",
          severity: "info",
          title: "Close panel",
          dismissed: true,
        },
      });
    }
    return;
  }
  session.state.terminalOverlay = next;
  if (session.isAborted) return;
  session.onTerminalOverlayChanged();
  if (next === "open") {
    session.emit({
      type: "session.notice",
      sessionId: session.sessionId,
      notice: {
        id: "terminal-overlay",
        severity: "info",
        title: "A panel is open in the terminal",
        description: "Click Close panel to send Esc, or close the panel in the terminal.",
      },
    });
  } else if (next === "unknown") {
    // Never treat an unreadable screen as closed. If an "open" notice is already visible, keep it;
    // otherwise raise the notice so the user knows a panel may be open.
    if (prev === "closed") {
      session.emit({
        type: "session.notice",
        sessionId: session.sessionId,
        notice: {
          id: "terminal-overlay",
          severity: "info",
          title: "A panel may be open in the terminal",
          description: "The terminal screen could not be read; click Close panel to send Esc or check the terminal.",
        },
      });
    }
  } else {
    session.emit({
      type: "session.notice",
      sessionId: session.sessionId,
      notice: {
        id: "terminal-overlay",
        severity: "info",
        title: "A panel is open in the terminal",
        dismissed: true,
      },
    });
    if (hadCloseNotice) {
      session.emit({
        type: "session.notice",
        sessionId: session.sessionId,
        notice: {
          id: "terminal-overlay-close",
          severity: "info",
          title: "Close panel",
          dismissed: true,
        },
      });
    }
  }
}

/** Apply `terminalOverlay` state from a machine-readable panel/unrecognised-screen refusal reason. */
export function applyTerminalOverlayFromRejection(
  session: MuxHarnessSession,
  rejection: { readonly reason?: PromptRejectionReason },
): boolean {
  if (rejection.reason === "terminal_panel_open") {
    applyTerminalOverlayState(session, "open");
    return true;
  }
  if (rejection.reason === "terminal_screen_unrecognised") {
    applyTerminalOverlayState(session, "unknown");
    return true;
  }
  return false;
}

export async function inspectOverlayOnce(
  session: MuxHarnessSession,
  agent: Pick<AgentInfo, "pane_id" | "terminal_id">,
): Promise<TerminalOverlayState | null> {
  const inspect = session.adapter.inspectTerminalOverlay;
  if (!inspect) return null;
  const pid =
    session.state.binding.occupant?.pid ??
    session.state.process?.foreground_process_group_id ??
    undefined;
  try {
    return await inspect.call(
      session.adapter,
      {
        paneId: agent.pane_id,
        terminalId: agent.terminal_id,
        ...(typeof pid === "number" && Number.isFinite(pid) && pid > 0 ? { pid } : {}),
      },
      {
        request: session.deps.request,
        signal: session.signal,
        ...(session.deps.capabilities ? { capabilities: session.deps.capabilities } : {}),
        onScreen: (screenText) => observeBackgroundShells(session, screenText),
      },
    );
  } catch {
    return "unknown";
  }
}

/** Inspect overlay once right after a local (or soft-settled local) slash command; unreadable enters `"unknown"`. */
export async function inspectOverlayAfterLocalCommand(
  session: MuxHarnessSession,
  agent: Pick<AgentInfo, "pane_id" | "terminal_id">,
  generation: number,
  options?: { requirePanelMarkers?: boolean },
): Promise<void> {
  const observed = await inspectOverlayOnce(session, agent);
  if (!session.current(generation) || session.state.outcome !== "active") return;
  if (options?.requirePanelMarkers) {
    if (observed === "open") {
      applyTerminalOverlayState(session, "open");
    } else if (observed === "closed" && typeof session.adapter.detectTerminalPanelMarker === "function") {
      applyTerminalOverlayState(session, "closed");
    } else {
      applyTerminalOverlayState(session, "unknown");
    }
    return;
  }
  if (observed === null) return;
  applyTerminalOverlayState(session, observed);
}

/**
 * Reconcile non-blocking terminal overlay state during `LiveSession.reconcile()` / `resync()`.
 * Runs only while `idle`/`done` so active turns (`working`), approvals (`blocked`), and `unknown`
 * status screens are never mistaken for non-blocking panels.
 * Never transitions `"open"` to `"closed"` on an unreadable (`"unknown"`) screen, and never lets
 * passive reconcile silently clear `"unknown"` on an adapter without panel markers (`manualResync` does).
 */
export async function reconcileTerminalOverlay(
  session: MuxHarnessSession,
  agent: AgentInfo,
  generation: number,
  options?: { manualResync?: boolean },
): Promise<void> {
  const state = session.state;
  if (session.isAborted || state.outcome !== "active") return;
  if (agent.agent_status !== "idle" && agent.agent_status !== "done") return;
  if (!session.adapter.inspectTerminalOverlay) {
    if (options?.manualResync && state.terminalOverlay === "unknown") {
      applyTerminalOverlayState(session, "closed");
    }
    return;
  }
  const requireRecognisedBox =
    session.deps.capabilities?.(agent.pane_id)?.requireRecognisedInputBox === true;
  if (state.terminalOverlay === "closed" && !requireRecognisedBox) {
    // Backends without `requireRecognisedInputBox` (e.g. tmux, Rex) cannot treat arbitrary
    // unrecognised screens as open panels, so run a marker-only passive check when idle and
    // transition `"closed" -> "open"` only on an explicit panel marker (never `"unknown"`).
    if (
      typeof session.adapter.detectTerminalPanelMarker !== "function" ||
      state.tracker.isActive ||
      state.tracker.isUncertain ||
      state.admitting ||
      state.configuring ||
      state.switchingSession
    ) {
      return;
    }
    let raw: unknown;
    try {
      raw = await session.deps.request(
        "pane.read",
        { pane_id: agent.pane_id, source: "visible", strip_ansi: true },
        { signal: session.signal },
      );
    } catch {
      if (session.current(generation)) observeBackgroundShells(session, null);
      return;
    }
    if (!session.current(generation) || state.outcome !== "active" || state.terminalOverlay !== "closed") return;
    const parsed = PaneReadResultSchema.safeParse(raw);
    observeBackgroundShells(session, parsed.success ? parsed.data.read.text : null);
    if (!parsed.success) return;
    const open = await panelOpenOnScreen(parsed.data.read.text, session.adapter, {
      request: session.deps.request,
      paneId: agent.pane_id,
      signal: session.signal,
      capabilities: session.deps.capabilities?.(agent.pane_id),
    });
    if (open && session.current(generation) && state.outcome === "active" && state.terminalOverlay === "closed") {
      applyTerminalOverlayState(session, "open");
    }
    return;
  }
  const observed = await inspectOverlayOnce(session, agent);
  if (observed === null || !session.current(generation) || state.outcome !== "active") return;
  if (observed === "open") {
    applyTerminalOverlayState(session, "open");
  } else if (observed === "closed") {
    if (
      !options?.manualResync &&
      state.terminalOverlay === "unknown" &&
      typeof session.adapter.detectTerminalPanelMarker !== "function"
    ) {
      return;
    }
    applyTerminalOverlayState(session, "closed");
  } else if (state.terminalOverlay !== "closed") {
    applyTerminalOverlayState(session, "unknown");
  }
}

/** Clear any pending soft-slash settle timer for `session`. */
export function clearSoftSlashTimer(session: MuxHarnessSession): void {
  const timer = softSlashTimers.get(session);
  if (timer !== undefined) {
    clearTimeout(timer);
    softSlashTimers.delete(session);
  }
}

function armSoftSlashTimer(session: MuxHarnessSession, delayMs: number): void {
  clearSoftSlashTimer(session);
  if (session.isAborted || session.state.outcome !== "active") return;
  const timer = setTimeout(() => {
    softSlashTimers.delete(session);
    if (session.isAborted || session.state.outcome !== "active") return;
    void session.live.reconcile();
  }, Math.max(delayMs, 0));
  timer.unref?.();
  softSlashTimers.set(session, timer);
}

function emitLocalCommandRow(session: MuxHarnessSession, commandLabel: string): void {
  if (session.isAborted) return;
  session.emit({
    type: "timeline.item",
    sessionId: session.sessionId,
    item: {
      type: "notification",
      id: `local-cmd:${randomUUID()}`,
      level: "info",
      message: `Ran ${commandLabel} in the terminal`,
    },
  });
}

/**
 * Evaluate a soft-reserved unknown slash command during reconcile:
 * - Graduates to a real turn as soon as backend reports `working`/`blocked`, `workingSeen`, or a new `user_message`.
 * - Settles silently as local once `softSlashSettleMs` elapses while idle/done, then inspects terminal overlay once.
 * Returns `true` when it settled and already ran `inspectTerminalOverlay`.
 */
export async function checkSoftSlashSettle(
  session: MuxHarnessSession,
  agent: AgentInfo,
  generation: number,
): Promise<boolean> {
  const state = session.state;
  const pending = state.pending;
  const soft = pending?.softSlashCommand;
  if (!soft || !state.tracker.isActive || session.isAborted || state.outcome !== "active") {
    clearSoftSlashTimer(session);
    return false;
  }
  const hasNewUserRow = Boolean(
    state.snapshot?.items.some(
      (item) => item.type === "user_message" && !pending.previousUserIds.has(item.id),
    ),
  );
  if (
    agent.agent_status === "blocked" ||
    state.status === "blocked" ||
    state.workingSeen ||
    hasNewUserRow
  ) {
    pending.softSlashCommand = undefined;
    if (agent.agent_status === "blocked" || state.status === "blocked") {
      state.workingSeen = true;
    }
    clearSoftSlashTimer(session);
    return false;
  }
  if (agent.agent_status === "working" || state.status === "working") {
    const confirmMs = Math.max(0, session.deps.softSlashWorkingConfirmMs ?? DEFAULT_SOFT_SLASH_WORKING_CONFIRM_MS);
    const now = session.now();
    soft.workingSinceMs ??= now;
    const remaining = confirmMs - (now - soft.workingSinceMs);
    if (remaining > 0) {
      armSoftSlashTimer(session, remaining);
      return false;
    }
    pending.softSlashCommand = undefined;
    state.workingSeen = true;
    clearSoftSlashTimer(session);
    return false;
  }
  soft.workingSinceMs = undefined;
  if (state.status !== "idle" && state.status !== "done") {
    clearSoftSlashTimer(session);
    return false;
  }
  const settleMs = Math.max(0, session.deps.softSlashSettleMs ?? DEFAULT_SOFT_SLASH_SETTLE_MS);
  const remaining = settleMs - (session.now() - soft.startedAtMs);
  if (remaining > 0) {
    armSoftSlashTimer(session, remaining);
    return false;
  }
  clearSoftSlashTimer(session);
  const { commandLabel } = soft;
  if (!state.tracker.settleSoftLocal()) return false;
  state.pending = null;
  state.workingSeen = false;
  emitLocalCommandRow(session, commandLabel);
  await inspectOverlayAfterLocalCommand(session, agent, generation, { requirePanelMarkers: true });
  return true;
}

type SubmitTarget = InputTarget & { instanceId: string; paneId: string; terminalId: string };
type FailFn = (message: string, code?: PromptErrorCode, reason?: string, backendErrorCode?: string) => void;
type EmitResultFn = (clientMessageId: string, result: PromptResult, meta?: EmitPromptResultMeta) => void;

function settleNonAcceptedDelivery(
  outcome: Exclude<PromptDelivery, { type: "accepted" }>,
  fail: FailFn,
): void {
  if (outcome.type === "rejected") {
    fail(outcome.message, "not_written", "adapter_rejected");
  } else if (outcome.type === "written_not_submitted") {
    fail(outcome.message, "written_not_submitted", "adapter_written_not_submitted");
  } else {
    fail(outcome.message, "delivery_uncertain", "adapter_uncertain");
  }
}

/** Deliver an idle `local` slash command without reserving a turn or adding to `pendingSteers`. */
export async function deliverLocalSlashCommand(params: {
  session: MuxHarnessSession;
  generation: number;
  clientMessageId: string;
  commandLabel: string;
  activeAgent: AgentInfo;
  target: SubmitTarget;
  text: string;
  ctx: PromptDeliveryContext;
  progress: { deliveryStarted: boolean };
  fail: FailFn;
  emitResult: EmitResultFn;
}): Promise<void> {
  const { session, generation, clientMessageId, commandLabel, activeAgent, target, text, ctx, progress, fail, emitResult } = params;
  progress.deliveryStarted = true;
  const outcome = await session.adapter.submitPrompt(target, text, ctx);
  if (!session.current(generation)) {
    if (!session.isAborted) {
      if (outcome.type === "accepted") {
        fail("The conversation changed while the command was being delivered", "delivery_uncertain", "conversation_changed");
      } else {
        settleNonAcceptedDelivery(outcome, fail);
      }
    }
    return;
  }
  if (outcome.type !== "accepted") {
    if (outcome.type === "rejected" || outcome.type === "written_not_submitted") {
      applyTerminalOverlayFromRejection(session, outcome);
    }
    settleNonAcceptedDelivery(outcome, fail);
    return;
  }
  // Work reported from here on is the command's own (Pi's `/compact`), not a late echo of the turn before it.
  session.state.staleWorking = null;
  emitResult(clientMessageId, { type: "completed" }, { delivery: "auto" });
  emitLocalCommandRow(session, commandLabel);
  await inspectOverlayAfterLocalCommand(session, activeAgent, generation);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function verifySameOccupantPid(
  session: MuxHarnessSession,
  updated: AgentInfo,
  expectedPid: number,
  newRef: AgentSessionRef | null,
): Promise<{ ok: true; refreshedInstanceId?: string } | { ok: false; changed?: boolean }> {
  const paneId = updated.pane_id;
  let rawProc: unknown;
  try {
    rawProc = await session.deps.request("pane.process_info", { pane_id: paneId }, { signal: session.signal });
  } catch {
    return { ok: false };
  }
  const parsed = PaneProcessInfoResultSchema.safeParse(rawProc);
  if (!parsed.success || parsed.data.process_info.foreground_unknown) return { ok: false };
  const liveProc = parsed.data.process_info;
  if (
    liveProc.pane_id !== paneId ||
    !liveProc.foreground_process_group_id ||
    liveProc.foreground_process_group_id !== expectedPid ||
    !session.adapter.isOccupant(liveProc)
  ) {
    return { ok: false, changed: true };
  }

  const occupant = session.state.binding.occupant;
  const oldInstanceId = occupant?.instanceId ?? "";
  if (!oldInstanceId) return { ok: false, changed: true };
  const oldTty = occupant?.tty ?? null;
  const liveTty = liveProc.tty?.trim() || null;
  if (oldTty !== null && liveTty !== null && oldTty !== liveTty) {
    return { ok: false, changed: true };
  }

  const isRemote =
    remoteHostOf(paneId) !== null ||
    remoteHostOf(updated.terminal_id) !== null ||
    remoteHostOf(session.state.binding.terminalId) !== null;
  const caps = session.deps.capabilities?.(paneId);

  if (isRemote) {
    if (caps?.processIdentity.remote) {
      let rawIdentity: unknown;
      try {
        rawIdentity = await session.deps.request("pane.process_identity", { pane_id: paneId }, { signal: session.signal });
      } catch {
        return { ok: false };
      }
      const parsedIdentity = PaneProcessIdentityResultSchema.safeParse(rawIdentity);
      if (
        !parsedIdentity.success ||
        !parsedIdentity.data.supported ||
        !parsedIdentity.data.remote ||
        !parsedIdentity.data.instanceId
      ) {
        return { ok: false };
      }
      const idTty = parsedIdentity.data.tty?.trim() || null;
      if (oldTty !== null && idTty !== null && oldTty !== idTty) {
        return { ok: false, changed: true };
      }
      if (parsedIdentity.data.pid !== expectedPid) {
        return { ok: false, changed: true };
      }
      const expectedRemoteId = oldInstanceId.startsWith("backend:")
        ? oldInstanceId.slice("backend:".length)
        : oldInstanceId;
      if (parsedIdentity.data.instanceId !== expectedRemoteId) {
        return { ok: false, changed: true };
      }
    }
    return { ok: true };
  }

  const readInstanceId =
    session.deps.readProcessInstanceId ??
    ((pid: number, opts?: ProcessIdentityReadOptions) => processInstanceId(pid, opts));
  let liveProcessId: string;
  try {
    liveProcessId = await readInstanceId(expectedPid, { fresh: true });
  } catch {
    return { ok: false };
  }

  const isCompanionOwned = oldInstanceId.startsWith("companion:") || oldInstanceId.includes("|");
  if (isCompanionOwned) {
    if (oldInstanceId.includes("|")) {
      const oldProcessPart = oldInstanceId.slice(0, oldInstanceId.lastIndexOf("|"));
      if (liveProcessId !== oldProcessPart) {
        return { ok: false, changed: true };
      }
    }
    if (typeof session.adapter.inspectInput === "function") {
      let inspected: { pid: number; instanceId: string };
      try {
        inspected = await session.adapter.inspectInput(
          {
            pid: expectedPid,
            ref: newRef,
            pane: { paneId, terminalId: updated.terminal_id, process: liveProc },
            ...(caps ? { capabilities: caps } : {}),
          },
          session.signal,
        );
      } catch {
        return { ok: false };
      }
      if (inspected.pid !== expectedPid) {
        return { ok: false, changed: true };
      }
      if (inspected.instanceId.includes("|")) {
        const inspectedProcessPart = inspected.instanceId.slice(0, inspected.instanceId.lastIndexOf("|"));
        if (inspectedProcessPart !== liveProcessId) {
          return { ok: false, changed: true };
        }
      }
      return { ok: true, refreshedInstanceId: inspected.instanceId };
    }
    return { ok: true };
  }

  if (oldInstanceId.startsWith("backend:")) {
    const expectedProcessId = oldInstanceId.slice("backend:".length);
    if (liveProcessId !== expectedProcessId) {
      return { ok: false, changed: true };
    }
    return { ok: true, refreshedInstanceId: oldInstanceId };
  }

  if (liveProcessId !== oldInstanceId) {
    return { ok: false, changed: true };
  }
  return { ok: true, refreshedInstanceId: liveProcessId };
}

/**
 * Deliver an idle `session` slash command (`/clear`, `/new`, `/resume <id>`), poll for session ref change
 * on the same process instance (e.g. OSC 7577), and rebind in place without freezing.
 */
export async function deliverSessionSlashCommand(params: {
  session: MuxHarnessSession;
  generation: number;
  clientMessageId: string;
  commandLabel: string;
  occupantPid: number;
  target: SubmitTarget;
  rawText: string;
  text: string;
  ctx: PromptDeliveryContext;
  progress: { deliveryStarted: boolean };
  fail: FailFn;
  emitResult: EmitResultFn;
}): Promise<void> {
  const {
    session,
    generation,
    clientMessageId,
    commandLabel,
    occupantPid,
    target,
    rawText,
    text,
    ctx,
    progress,
    fail,
    emitResult,
  } = params;
  const state = session.state;
  const oldRef = state.binding.sessionRef;
  const trimmedLower = rawText.trim().toLowerCase();
  const matchesResetCmd = Boolean(
    session.adapter.inProcessResetCommand &&
      trimmedLower === session.adapter.inProcessResetCommand.toLowerCase(),
  );

  if (matchesResetCmd) {
    const checkInput =
      session.adapter.checkResetInput?.bind(session.adapter) ??
      (session.adapter.checkPromptInput
        ? (t: SubmitTarget, c: PromptDeliveryContext) => session.adapter.checkPromptInput!(t, rawText, c)
        : null);
    if (checkInput) {
      const preCheck = await checkInput(target, ctx);
      if (!session.current(generation) || !state.connected || state.outcome !== "active") {
        if (!session.isAborted) {
          fail("The conversation changed before delivery; input was not sent", "not_written", "conversation_changed");
        }
        return;
      }
      if (preCheck) {
        applyTerminalOverlayFromRejection(session, preCheck);
        fail(preCheck.message, "not_written", "pre_send_check_rejected");
        return;
      }
    }
  }

  const failInterrupted = (): void => {
    if (!session.isAborted) {
      fail(
        "The conversation changed while switching sessions; check the terminal.",
        "delivery_uncertain",
        "session_switch_interrupted",
      );
    }
  };

  state.switchingSession = true;
  try {
    await session.live.drain();
    if (!session.current(generation) || !state.connected || state.outcome !== "active") {
      if (!session.isAborted) {
        fail("The conversation changed before delivery; input was not sent", "not_written", "conversation_changed");
      }
      return;
    }

    progress.deliveryStarted = true;
    const previousSwitch = state.pendingSessionSwitch ?? null;
    state.pendingSessionSwitch = null;
    const submittedAtMs = session.now();
    const resetTarget = { ...target, ref: null };
    const outcome =
      matchesResetCmd && session.adapter.submitInProcessReset
        ? await session.adapter.submitInProcessReset(target, ctx)
        : await session.adapter.submitPrompt(resetTarget, text, ctx);
    if (!session.current(generation) || state.outcome !== "active") {
      if (!session.isAborted) {
        if (outcome.type === "accepted") {
          fail("The conversation changed while the command was being delivered", "delivery_uncertain", "conversation_changed");
        } else {
          settleNonAcceptedDelivery(outcome, fail);
        }
      }
      return;
    }
    // Only `rejected` and `written_not_submitted` return immediately; `uncertain` may still have
    // submitted the command, so poll for a confirmed session switch before reporting uncertainty.
    if (outcome.type !== "accepted" && outcome.type !== "uncertain") {
      // Nothing was written, so an earlier `/clear` still waiting for its new session keeps waiting.
      if (outcome.type === "rejected") state.pendingSessionSwitch = previousSwitch;
      applyTerminalOverlayFromRejection(session, outcome);
      settleNonAcceptedDelivery(outcome, fail);
      return;
    }

    const timeoutMs = Math.max(0, session.deps.sessionSwitchTimeoutMs ?? DEFAULT_SESSION_SWITCH_TIMEOUT_MS);
    const pollMs = Math.min(SESSION_SWITCH_POLL_MS, Math.max(10, timeoutMs));
    const maxPolls = Math.max(1, Math.ceil(timeoutMs / pollMs) + 2);
    const deadline = session.now() + timeoutMs;
    let confirmed: { kind: "rebind"; ref: AgentSessionRef | null; refreshedInstanceId?: string } | null = null;

    for (let attempt = 0; attempt < maxPolls; attempt++) {
      if (!session.current(generation) || state.outcome !== "active") {
        failInterrupted();
        return;
      }
      const agents = await session.deps
        .listAgents(session.signal, state.binding.terminalId || undefined)
        .catch(() => [] as AgentInfo[]);
      if (!session.current(generation) || state.outcome !== "active") {
        failInterrupted();
        return;
      }
      const updated = agents.find((candidate) => candidate.terminal_id === state.binding.terminalId);
      // An unreadable ref is unknown and proves neither a new ref nor a cleared lazy ref.
      if (updated && adapterAcceptsKind(session.adapter, updated.agent) && updated.agent_session_unreadable !== true) {
        const newRef = sessionRefOf(updated);
        const switchedToNewRef = newRef !== null && !sameSession(session.adapter, newRef, oldRef);
        // After an `uncertain` delivery, a cleared `null` ref is too weak to prove the command ran
        // (hooks/probes can drop to null without a reset); require a concrete new ref instead.
        const clearedLazyRef =
          outcome.type === "accepted" && newRef === null && oldRef !== null && session.lazySessionRef;
        if (switchedToNewRef || clearedLazyRef) {
          const pidCheck = await verifySameOccupantPid(session, updated, occupantPid, newRef);
          if (!session.current(generation) || state.outcome !== "active") {
            failInterrupted();
            return;
          }
          if (pidCheck.ok) {
            confirmed = {
              kind: "rebind",
              ref: newRef,
              ...(pidCheck.refreshedInstanceId ? { refreshedInstanceId: pidCheck.refreshedInstanceId } : {}),
            };
            break;
          }
          if (pidCheck.changed) break;
        }
      }
      const remaining = deadline - session.now();
      if (remaining <= 0) break;
      await sleepAbortable(Math.min(pollMs, remaining), session.signal);
    }

    if (!session.current(generation) || state.outcome !== "active") {
      failInterrupted();
      return;
    }
    if (confirmed) {
      await session.rebindSessionRef(confirmed.ref, confirmed.refreshedInstanceId);
      if (!session.current(generation) || state.outcome !== "active") {
        failInterrupted();
        return;
      }
      emitResult(clientMessageId, { type: "completed" }, { delivery: "auto" });
      emitLocalCommandRow(session, commandLabel);
      return;
    }
    if (outcome.type === "uncertain") {
      settleNonAcceptedDelivery(outcome, fail);
      return;
    }
    const deferredArm = await tryArmDeferredLazyReset({
      session,
      generation,
      rawText,
      submittedAtMs,
      oldRef,
      occupantPid,
      verifySameOccupantPid,
    });
    if (deferredArm === "interrupted") {
      failInterrupted();
      return;
    }
    if (deferredArm === "armed") {
      emitResult(clientMessageId, { type: "completed" }, { delivery: "auto" });
      emitLocalCommandRow(session, commandLabel);
      return;
    }
    emitResult(clientMessageId, { type: "completed" }, { delivery: "auto" });
    session.emit({
      type: "session.notice",
      sessionId: session.sessionId,
      notice: {
        id: "session-switch-unconfirmed",
        severity: "info",
        title: "Session switch unconfirmed",
        description: `Sent ${commandLabel} to the terminal; session switch could not be confirmed automatically. Check the terminal or use Sync status.`,
      },
    });
  } finally {
    state.switchingSession = false;
  }
}
