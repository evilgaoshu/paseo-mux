import type { BackendCapabilities, BackendRequestFn } from "./backend/pane-backend.js";
import type { ProcessIdentityReadOptions } from "./backend/process-instance.js";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type {
  HarnessAdapter,
  HarnessCommand,
  HarnessHostContext,
  TerminalOverlayState,
  TranscriptLocator,
  TranscriptReader,
  TranscriptSnapshot,
} from "./harness/types.js";
import type { AgentInfo, AgentStatus, PaneProcessInfo } from "./backend/protocol.js";
import type { BackendSubscription, SubscriptionDescriptor } from "./backend/types.js";
import type { Binding } from "./binding.js";
import type { TimelineState } from "./timeline.js";
import type { TurnTracker } from "./turns.js";
import type { LaunchResult } from "./launch.js";
import { configureCapabilitiesOf, supportsConfigure, type ModelCache } from "./config.js";
import { supportsApprovals } from "./approvals.js";
import type { PaseoSessionApi } from "./host.js";
import type { PastSessionDeps } from "./past-sessions.js";
import { isHerdrCoreBackendId, isRexBackendId, isTmuxBackendId } from "./backend/composite.js";
import { MUX_METADATA_VERSION, type MuxAgentMetadata } from "../shared/contracts.js";
import { NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { remoteHostOf } from "../shared/remote.js";
import type { GoalStatus } from "../shared/goal.js";
import type { FinishedUnseenStore } from "./finished-unseen.js";
import type { SettledHeadStore } from "./settled-head-store.js";
import type { PendingSteerStore } from "./pending-steers.js";
import type { SubmittedPrompt } from "./submitted-prompt.js";
import type { StaleWorkingGuard } from "./busy-verdict.js";
import type { PendingSessionSwitch } from "./deferred-session-rebind.js";
import type { SubsessionRegistry } from "./subsession-registry.js";

export interface SessionDeps {
  adapter: HarnessAdapter;
  listAgents(signal?: AbortSignal, terminalId?: string): Promise<AgentInfo[]>;
  request: BackendRequestFn;
  /** Backend capabilities for this session's pane(s). Absent on legacy/minimal test harnesses (fail-closed for remote panes). */
  capabilities?: (paneId?: string) => BackendCapabilities;
  subscribe(subscriptions: SubscriptionDescriptor[], options?: { signal?: AbortSignal }): Promise<BackendSubscription>;
  emit(event: ProviderEvent): void;
  /** Claim a validated terminal, releasing the previous terminal after a move. */
  claimPane?: (terminalId: string) => boolean;
  /** Create and resume: launch an agent. Absent when the provider cannot create agents. */
  launch?(config: ProviderSessionConfig, signal: AbortSignal): Promise<LaunchResult>;
  /** Whether this agent is turned on in the plugin settings; asked before a chat resumes its session. */
  isEnabled?: () => Promise<boolean>;
  /** Install-wide model list shared by every session of the provider (catalog source). */
  modelCache?: ModelCache;
  /** Bind path: fallback wait before re-sending history if the client never calls `flushHistory` (default {@link BIND_HISTORY_FALLBACK_MS}). */
  bindHistoryDelayMs?: number;
  /** Paseo API handle captured from a lifecycle hook, once one has fired. */
  getPaseo?: () => PaseoSessionApi | null;
  /** Shared finished-unseen state store (cleared on create/bind/prompt/turn-start; updated on turn completion). */
  finishedUnseen?: FinishedUnseenStore;
  /** Heads of turns that ended with no native end record, kept across a plugin reload. Absent: in memory only. */
  settledHeads?: SettledHeadStore;
  /** Shared live pending-steer state store keyed by Paseo `agentId`. */
  pendingSteers?: PendingSteerStore;
  /** Tests: override idle grace window before expiring unmatched pending steers (default `PENDING_STEER_IDLE_EXPIRE_MS`). */
  pendingSteerIdleExpireMs?: number;
  /** Tests: override idle grace window before expiring unmatched settled prompts once a transcript snapshot exists (default `UNCORRELATED_PROMPT_IDLE_EXPIRE_MS`). */
  uncorrelatedPromptIdleExpireMs?: number;
  /** Tests: shorten the transcript-mode idle-settle safety valve (default 3000ms). */
  transcriptIdleSettleMs?: number;
  /** Tests: first retry delay of a failed or deferred `agent.metadata.mux` write (default 1000ms, doubling). */
  metadataRetryBaseMs?: number;
  /** Tests: override settle delay after bracketed-paste image delivery (default 150ms / 120ms). */
  imagePasteSettleMs?: number;
  /** Tests: override settle delay between pasting prompt text and verifying the screen before Enter (default 120ms). */
  promptSettleMs?: number;
  /** Capabilities negotiated on the provider connection (gates optional Paseo 0.19+ events like `session.metrics`). */
  negotiatedCapabilities?: readonly string[];
  /** Collapse consecutive thinking and exploratory/command tool calls into compact plugin activity groups (default `true`). */
  compactTimeline?: boolean;
  /** Tests: replaces the real timer between approval polls. Must resolve on abort. */
  approvalSleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Optional callback fired when a session's pending approval/question card state changes. */
  onApprovalChange?: () => void;
  /** Optional callback fired when an open session transitions to read-only (`freeze`). */
  onSessionFreeze?: () => void;
  /** Optional callback fired when a session's non-blocking terminal overlay state changes. */
  onOverlayChange?: () => void;
  /** Tests: override settle delay (ms) after Close panel sends Esc before re-inspecting overlay (default 250ms). */
  closePanelSettleMs?: number;
  /** Tests: override how long a disconnect must persist before emitting a warning notice (default 5000ms). */
  connectivityNoticeDelayMs?: number;
  /** Tests: override minimum cooldown between repeated disconnect notices (default 5m). */
  connectivityNoticeCooldownMs?: number;
  /** Tests: override max cached prompt results per session (default {@link MAX_PROMPT_RESULT_CACHE}). */
  promptResultCacheSize?: number;
  /** Tests: override how long Stop watches a non-nativeInterrupt backend before emitting `still_working` (default 3000ms). */
  interruptConfirmMs?: number;
  /** Tests: override poll cadence while watching a non-nativeInterrupt Stop (default 500ms). */
  interruptPollMs?: number;
  /** Tests: clock for the passive quota read throttle and the pending-confirmation bound (default `Date.now`). */
  now?: () => number;
  /** Optional daemon host paths/env forwarded to local adapter helpers (defaults to `os.homedir()` / `process.env`). */
  host?: HarnessHostContext;
  /** Tests: host paths and process table for the check that a parked chat's session is free (as `LaunchDeps.resume`). */
  resumeCheck?: PastSessionDeps & { host?: HarnessHostContext };
  /** Tests: override idle settle delay for unknown slash commands before treating them as local (default 1500ms). */
  softSlashSettleMs?: number;
  /** Tests: override pulse-coalescing delay for transient `working` status events (default 100ms). */
  workingPulseSettleMs?: number;
  /** Tests: override dwell time required for bare `working` to graduate an unknown soft-slash command (default 200ms). */
  softSlashWorkingConfirmMs?: number;
  /** Tests: override timeout when waiting for a session-switching slash command to confirm ref change (default 2500ms). */
  sessionSwitchTimeoutMs?: number;
  /** Tests: override timeout when waiting for a TUI slash configure command to confirm (default 3000ms). */
  configureTimeoutMs?: number;
  /** Tests: override poll cadence when waiting for a TUI slash configure command to confirm (default 120ms). */
  configurePollMs?: number;
  /** Tests: override live local process identity reader (default `processInstanceId`). */
  readProcessInstanceId?: (pid: number, options?: ProcessIdentityReadOptions) => Promise<string>;
  /** Connection-scoped read-only subsession registry shared with `provider.ts`. */
  subsessionRegistry?: SubsessionRegistry;
  /** Returns true when `id` is an active main session on the provider connection. */
  isMainSession?: (id: string) => boolean;
  /** Tests: override max sub-agents admitted per parent session (default `DEFAULT_MAX_SUBAGENTS`). */
  subsessionMaxCount?: number;
  /** Tests: override max timeline items emitted per subsession (default `DEFAULT_MAX_SUBAGENT_ITEMS`). */
  subsessionMaxItems?: number;
  /** Tests: override max serialized bytes emitted per subsession (default `DEFAULT_MAX_SUBAGENT_BYTES`). */
  subsessionMaxBytes?: number;
}

/**
 * Paseo subscribes to a created session only after registering it, and drops rows emitted before that
 * (plugin-provider.ts:1116, agent-manager.ts:1320). The client calls `mux.chat.ready` once its create
 * resolves (so Paseo is listening), which flushes; this fallback covers a client that never does.
 */
export const BIND_HISTORY_FALLBACK_MS = 5000;
/** How long after `session.ready` Paseo surely listens to a chat's events (it subscribes a few awaits later). */
export const CONFIG_ANNOUNCE_DELAY_MS = 2000;

/** Active-turn prompt awaiting acceptance or transcript user-row correlation. */
export interface PendingPrompt extends SubmittedPrompt {
  /** True once `TurnTracker` started a turn for this prompt (not a rejected or failed-uncertain send). */
  accepted?: boolean;
  /** Transcript chain head observed when the prompt was reserved (guards `checkEarlyAbort`). */
  baselineChainHead?: string | null;
  /** Transcript turn state observed when the prompt was reserved (guards `checkEarlyAbort`). */
  baselineTurnState?: TranscriptSnapshot["turnState"] | null;
  /** Set for unknown slash commands started as a normal send so they can settle silently as local if no turn starts. */
  softSlashCommand?: { readonly commandLabel: string; readonly startedAtMs: number; workingSinceMs?: number };
}

/** An accepted prompt whose turn settled before its transcript user row was correlated. */
export interface UncorrelatedPrompt extends SubmittedPrompt {
  /** Epoch ms when the session was first observed cleanly idle with a transcript snapshot while still unmatched. */
  idleSince: number | null;
}

/** An accepted mid-turn steer; its `text` is the full label, never the truncated wire preview. */
export interface PendingSteer extends SubmittedPrompt {
  /** Stable wire item id (`clientMessageId`, or a generated UUID if blank). */
  id: string;
  /** ISO-8601 timestamp recorded when the steer was accepted. */
  queuedAt: string;
  /** Epoch ms when the session was first observed idle/done with no active turn while still unmatched. */
  idleSince: number | null;
  /** Active turn id when this steer was queued. */
  queuedTurnId?: string;
}

/** Placeholder binding for a session whose agent is still being launched. */
export function pendingBinding(adapter: HarnessAdapter, cwd: string): Binding {
  return { harness: adapter.id, terminalId: "", agentName: null, sessionRef: null, cwd, submittedMessages: {} };
}

/** One owner for control and observation. Helpers hold only scheduling resources. */
export interface SessionState {
  binding: Binding;
  paneId: string | null;
  /** Foreground process of the pane as last validated; the pane half of an adapter's input target. */
  process: PaneProcessInfo | null;
  locator: TranscriptLocator | null;
  reader: TranscriptReader | null;
  timeline: TimelineState;
  snapshot: TranscriptSnapshot | null;
  outcome: "active" | "readonly";
  connected: boolean;
  status: AgentStatus;
  /** Backend epoch ms when `status` last changed, when reported (e.g. `herdr-core` `status_ms` or hook event timestamp). */
  statusChangedMs?: number | null;
  generation: number;
  admitting: boolean;
  pending: PendingPrompt | null;
  /** Accepted prompts whose turn settled before transcript correlation (e.g. lazy-ref Turn 1 or idle-settle). */
  uncorrelatedPrompts: UncorrelatedPrompt[];
  /** Accepted mid-turn steers awaiting transcript echo correlation to prevent duplicate user bubbles. */
  pendingSteers: PendingSteer[];
  turnBaselineEndId: string | null;
  /** The backend reported `working`/`blocked` while the current Paseo turn was open. */
  workingSeen: boolean;
  /**
   * Set when the transcript ended a Paseo turn before the backend ever reported it working (a Stop that aborts the turn
   * within milliseconds). The backend's late `working` for that finished turn must not open a new turn: its end is already
   * consumed, so a phantom turn could never end.
   */
  staleWorking: StaleWorkingGuard | null;
  /**
   * Transcript `chainHead` of an unanswered trailing user prompt whose turn was already settled via confirmed backend
   * idle/done (e.g. an early Stop before the harness wrote any assistant reply or turn-end record).
   * Releases `nativeBusy` ONLY for this exact `chainHead` while `turnState === "working"` (never for `"unknown"`),
   * and is cleared immediately on any `working`/`blocked` status, new delivery, or transcript head change.
   */
  settledWorkingHead: string | null;
  /** Raw slash commands discovered for this session via `adapter.listCommands` (used for slash classification). */
  discoveredCommands: readonly HarnessCommand[];
  /** Non-blocking interactive terminal panel/overlay state (separate from TurnTracker). */
  terminalOverlay: TerminalOverlayState;
  /**
   * Background shells the adapter last read from the live footer. `null` = unknown (never read, read failed, footer not
   * recognised, or the adapter cannot tell); never coerced to 0. Display-only: nothing gates on it.
   * Neutral and count-only on purpose: it maps onto Paseo's native background work items (kind "shell") once the
   * provider protocol can report them; a per-item list can join it later without renaming.
   */
  backgroundShellCount: number | null;
  /** Total of mixed background tasks (agents, shells, monitors) when the footer names only that; same `null` rule, display-only. */
  backgroundTaskCount: number | null;
  /** True while an in-place session-switch slash command is polling for a new session ref (defers reconcile). */
  switchingSession?: boolean;
  /** Single-shot deferred rebind armed after an accepted lazy-reset slash command whose ref only switches on the next turn. */
  pendingSessionSwitch?: PendingSessionSwitch | null;
  /** True while a TUI slash runtime configure command is executing and polling for confirmation (defers reconcile). */
  configuring?: boolean;
  tracker: TurnTracker;
}

const CAPABILITIES = ["prompt.message", "prompt.image", "request.cancel", "session.can_stop_runtime", "session.list", "session.metrics", "session.persistence", "timeline.plugin"] as const;

/**
 * Capabilities a session of this adapter supports; provider-level negotiation uses the same list.
 *
 * Adapters that expose `permissionModes` also advertise `session.configure` even when
 * `supportsConfigure(adapter)` is false so Paseo dispatches runtime mode/model/thinking changes to
 * `ConfigController.configure()`, which refuses them with actionable user-facing guidance instead
 * of Paseo rejecting upfront with the raw protocol error `Provider does not support session.configure`.
 */
export function capabilitiesFor(adapter: HarnessAdapter): readonly string[] {
  return [
    ...CAPABILITIES,
    ...(adapter.supportsSteer ? ["prompt.steer"] : []),
    ...(typeof adapter.listCommands === "function" ? ["prompt.command"] : []),
    ...(supportsConfigure(adapter) || Boolean(adapter.permissionModes) ? ["session.configure"] : []),
    ...(supportsApprovals(adapter) ? ["permission"] : []),
    ...(adapter.subagents ? ["session.subsession"] : []),
  ];
}

export function backendOfTerminalId(terminalId: string): MuxAgentMetadata["backend"] | null {
  if (isHerdrCoreBackendId(terminalId)) return "herdr-core";
  if (isRexBackendId(terminalId)) return "rex";
  if (isTmuxBackendId(terminalId)) return "tmux";
  return null;
}

/**
 * Pure builder for the `agent.metadata.mux` payload mirrored onto a Paseo agent.
 * Intentionally excludes live polled runtime state (`inputReady`, working/idle, `canSteer`, `canRestart`).
 * Optional `canConfigureModel` records whether this validated session supports live model/thinking switching
 * from Paseo (fixed for the lifetime of a validated active session; flips to `false` on freeze).
 * Returns `null` when `binding.terminalId` does not carry a recognized backend prefix.
 */
export function buildMuxAgentMetadata(
  binding: Pick<Binding, "harness" | "terminalId" | "sessionRef">,
  pane: Pick<AgentInfo, "pane_id" | "workspace_id"> | null,
  outcome: MuxAgentMetadata["outcome"],
  options?: {
    canConfigureModel?: boolean;
    canConfigureThinking?: boolean;
    terminalOverlay?: TerminalOverlayState;
    backgroundShellCount?: number | null;
    backgroundTaskCount?: number | null;
    goalStatus?: GoalStatus | null;
  },
): MuxAgentMetadata | null {
  const backend = backendOfTerminalId(binding.terminalId);
  if (!backend) return null;
  return {
    version: MUX_METADATA_VERSION,
    backend,
    terminalId: binding.terminalId,
    paneId: pane?.pane_id || null,
    workspaceId: pane?.workspace_id || null,
    harness: binding.harness,
    outcome,
    sessionRef: binding.sessionRef ? { kind: binding.sessionRef.kind, value: binding.sessionRef.value } : null,
    ...(typeof options?.canConfigureModel === "boolean" ? { canConfigureModel: options.canConfigureModel } : {}),
    ...(typeof options?.canConfigureThinking === "boolean"
      ? { canConfigureThinking: options.canConfigureThinking }
      : {}),
    ...(options?.terminalOverlay !== undefined ? { terminalOverlay: options.terminalOverlay } : {}),
    ...(options?.backgroundShellCount !== undefined ? { backgroundShellCount: options.backgroundShellCount } : {}),
    ...(options?.backgroundTaskCount !== undefined ? { backgroundTaskCount: options.backgroundTaskCount } : {}),
    ...(options?.goalStatus !== undefined ? { goalStatus: options.goalStatus } : {}),
  };
}

export type MuxOriginOptionValue = {
  terminalId: string;
  paneId?: string;
  agentId: string;
  model?: string;
  thinkingOption?: string;
  mode?: string;
};

export function originOptionValue(params: {
  terminalId: string;
  paneId: string | null;
  paseoAgentId: string | null;
  outcome: SessionState["outcome"];
  adapter: Pick<HarnessAdapter, "launch">;
  model?: string | null;
  thinkingOption?: string | null;
  mode?: string | null;
}): MuxOriginOptionValue | null {
  if (
    !params.paseoAgentId ||
    !params.adapter.launch ||
    params.outcome !== "active" ||
    !params.terminalId ||
    remoteHostOf(params.terminalId) !== null
  ) {
    return null;
  }
  const rawModel = typeof params.model === "string" ? params.model.trim() : "";
  const model = rawModel && rawModel !== NATIVE_DEFAULT_MODEL ? rawModel : undefined;
  const rawThinking = typeof params.thinkingOption === "string" ? params.thinkingOption.trim() : "";
  const thinkingOption = rawThinking || undefined;
  const rawMode = typeof params.mode === "string" ? params.mode.trim() : "";
  const mode = rawMode || undefined;
  return {
    terminalId: params.terminalId,
    ...(params.paneId ? { paneId: params.paneId } : {}),
    agentId: params.paseoAgentId,
    ...(model ? { model } : {}),
    ...(thinkingOption ? { thinkingOption } : {}),
    ...(mode ? { mode } : {}),
  };
}

interface CanConfigureParams {
  binding: Pick<Binding, "terminalId" | "occupant">;
  paneId: string | null;
  outcome: SessionState["outcome"];
  adapter: HarnessAdapter;
  degraded: boolean;
  capabilities?: BackendCapabilities;
}

function canConfigureField(params: CanConfigureParams, field: "model" | "thinking"): boolean {
  const { binding, outcome } = params;
  const occupant = binding.occupant;
  const caps = configureCapabilitiesOf(params.adapter);
  const supported = field === "model" ? caps.model : caps.thinking;
  const transportOk =
    caps.transport !== "tui-slash" || Boolean(params.capabilities && params.capabilities.guardedWrite !== "none");
  return (
    outcome === "active" &&
    supported &&
    transportOk &&
    Boolean(occupant) &&
    !params.degraded &&
    !occupant!.instanceId.startsWith("backend:") &&
    remoteHostOf(binding.terminalId) === null &&
    (!params.paneId || remoteHostOf(params.paneId) === null)
  );
}

/**
 * True only when this validated session can live-switch model from Paseo:
 * active session, adapter supports live model configure, local pane, non-degraded control channel, and guarded writes for TUI slash.
 */
export function canConfigureModel(params: CanConfigureParams): boolean {
  return canConfigureField(params, "model");
}

/**
 * True only when this validated session can live-switch thinking/effort level from Paseo:
 * active session, adapter supports live thinking configure, local pane, and non-degraded control channel.
 */
export function canConfigureThinking(params: CanConfigureParams): boolean {
  return canConfigureField(params, "thinking");
}

export function messageOf(error: unknown): string { return error instanceof Error ? error.message : String(error); }
