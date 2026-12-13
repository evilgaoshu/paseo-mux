import type { BackendCapabilities, BackendRequestFn } from "./backend/pane-backend.js";
import { homedir } from "node:os";
import type { ProviderCommand, ProviderConfigChanges, ProviderConfigState, ProviderEvent, ProviderMetric, ProviderPrompt, ProviderSessionConfig, ProviderUsage } from "@getpaseo/plugin/server/provider";
import type { HarnessAdapter, HarnessHostContext, PaneObservation, QuotaSnapshot, RestoredPromptOutcome, TranscriptReader, TranscriptSnapshot, UnresolvableSessionRefPrediction } from "./harness/types.js";
import { adapterAcceptsKind } from "./harness/resolve.js";
import {
  PaneProcessIdentityResultSchema,
  PaneProcessInfoResultSchema,
  type AgentInfo,
  type AgentStatus,
  type PaneProcessIdentityResult,
  type PaneProcessInfo,
  type PaneProcessInfoResult,
} from "./backend/protocol.js";
import { chatTitle } from "../shared/labels.js";
import { remoteHostOf } from "../shared/remote.js";
import { BackendError, InputValidationFreezeError, type BackendSubscription, type SubscriptionDescriptor } from "./backend/types.js";
import { capSubmittedMessages, MAX_SUBMITTED_MESSAGES, persistenceOf, sameRef, sessionRefOf, type Binding } from "./binding.js";
import { emptyTimelineState, seedTimeline, type TimelineRow, type TimelineState } from "./timeline.js";
import { compactTimelineSnapshot } from "./compact-timeline.js";
import { TurnTracker, type TurnEffect } from "./turns.js";
import { PromptController } from "./prompt.js";
import { LiveSession, PENDING_STEER_IDLE_EXPIRE_MS } from "./live-session.js";
export { PENDING_STEER_IDLE_EXPIRE_MS };
import type { LaunchResult } from "./launch.js";
import { attachHint, connectivityTargetLabel, fillAttachPlaceholder } from "./backend/attach.js";
import { ConfigController, supportsConfigure, type ModelCache } from "./config.js";
import { ApprovalController, supportsApprovals } from "./approvals.js";
import { formatQuotaMetrics } from "./quota.js";
import type { PaseoSessionApi } from "./host.js";
import { isHerdrCoreBackendId, isRexBackendId, isTmuxBackendId } from "./backend/composite.js";
import { MUX_METADATA_VERSION, type MuxAgentMetadata } from "../shared/contracts.js";
import { MUX_BIND_OPTION, MUX_ORIGIN_OPTION, MUX_WORKSPACE_OPTION } from "../shared/model.js";
import { MetadataMirror } from "./metadata-mirror.js";
import { formatPendingSteerWireText } from "../shared/pending-steers.js";
import type { FinishedUnseenStore } from "./finished-unseen.js";
import type { PendingSteerStore } from "./pending-steers.js";
import type { SubmittedPrompt } from "./submitted-prompt.js";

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
  /**
   * New-work routing: whether the backend `agent` kind `kind` routes to this session's adapter (`resolver.select(kind) === adapter`).
   * Checked on the first validation of a binding (no occupant yet), so a pane detected as a specific kind
   * after it was listed is not driven by the fallback adapter. Absent = not checked.
   */
  routesNewWork?: (kind: string | null | undefined) => boolean;
  /** Create path: launch a new agent. Absent when the provider cannot create agents. */
  launch?(config: ProviderSessionConfig, signal: AbortSignal): Promise<LaunchResult>;
  /** Install-wide model list shared by every session of the provider (catalog source). */
  modelCache?: ModelCache;
  /** Bind path: fallback wait before re-sending history if the client never calls `flushHistory` (default {@link BIND_HISTORY_FALLBACK_MS}). */
  bindHistoryDelayMs?: number;
  /** Paseo API handle captured from a lifecycle hook, once one has fired. */
  getPaseo?: () => PaseoSessionApi | null;
  /** Shared finished-unseen state store (cleared on create/bind/prompt/turn-start; updated on turn completion). */
  finishedUnseen?: FinishedUnseenStore;
  /** Shared live pending-steer state store keyed by Paseo `agentId`. */
  pendingSteers?: PendingSteerStore;
  /** Tests: override idle grace window before expiring unmatched pending steers (default {@link PENDING_STEER_IDLE_EXPIRE_MS}). */
  pendingSteerIdleExpireMs?: number;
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
  /** Tests: clock for the passive quota read throttle (default `Date.now`). */
  now?: () => number;
  /** Optional daemon host paths/env forwarded to local adapter helpers (defaults to `os.homedir()` / `process.env`). */
  host?: HarnessHostContext;
}
/**
 * Paseo subscribes to a created session only after registering it, and drops rows emitted before that
 * (plugin-provider.ts:1116, agent-manager.ts:1320). The client calls `mux.chat.ready` once its create
 * resolves (so Paseo is listening), which flushes; this fallback covers a client that never does.
 */
export const BIND_HISTORY_FALLBACK_MS = 5000;
/**
 * Minimum spacing of passive quota disk reads (`adapter.readQuota`) driven by transcript snapshots. Quota is a display
 * row, not a correctness input: between reads the last result is re-shown, and a manual refresh always reads at once.
 */
export const PASSIVE_QUOTA_READ_INTERVAL_MS = 15_000;

/** An accepted mid-turn steer; its `text` is the full label, never the truncated wire preview. */
export interface PendingSteer extends SubmittedPrompt {
  /** Stable wire item id (`clientMessageId`, or a generated UUID if blank). */
  id: string;
  /** ISO-8601 timestamp recorded when the steer was accepted. */
  queuedAt: string;
  /** Epoch ms when the session was first observed idle/done with no active turn while still unmatched. */
  idleSince: number | null;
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
  reader: TranscriptReader | null;
  timeline: TimelineState;
  snapshot: TranscriptSnapshot | null;
  outcome: "active" | "readonly";
  connected: boolean;
  status: AgentStatus;
  generation: number;
  admitting: boolean;
  pending: SubmittedPrompt | null;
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
  staleWorking: { endId: string | undefined; echoed: boolean } | null;
  tracker: TurnTracker;
}
const CAPABILITIES = ["prompt.message", "prompt.image", "request.cancel", "session.can_stop_runtime", "session.list", "session.metrics", "session.persistence", "timeline.plugin"] as const;
/** Capabilities a session of this adapter supports; provider-level negotiation uses the same list. */
export function capabilitiesFor(adapter: HarnessAdapter): readonly string[] {
  return [
    ...CAPABILITIES,
    ...(adapter.supportsSteer ? ["prompt.steer"] : []),
    ...(typeof adapter.listCommands === "function" ? ["prompt.command"] : []),
    ...(supportsConfigure(adapter) ? ["session.configure"] : []),
    ...(supportsApprovals(adapter) ? ["permission"] : []),
  ];
}

function shortModelName(model: string): string {
  const slash = model.lastIndexOf("/");
  return slash >= 0 ? model.slice(slash + 1) : model;
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m.toFixed(0) : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    const k = tokens / 1_000;
    return `${tokens >= 100_000 ? Math.round(k) : k.toFixed(1)}k`;
  }
  return `${Math.round(tokens)}`;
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
  options?: { canConfigureModel?: boolean },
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
  };
}

export class MuxHarnessSession {
  readonly state: SessionState;
  readonly controller = new AbortController();
  private readonly prompts: PromptController;
  readonly live: LiveSession;
  readonly config: ConfigController;
  readonly approvals: ApprovalController;
  /** This session launched its agent (create path), so its open is not an import. */
  private launchedHere = false;
  /** Bind path: live timeline rows held back until the replayed history has been sent. */
  private heldRows: Array<Extract<ProviderEvent, { type: "timeline.item" }>> | null = null;
  private historyTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingHistory: TimelineRow[] | null = null;
  /** Pane-bound open: events emitted by the validation that runs before `session.opened`, replayed right after it. */
  private deferred: ProviderEvent[] | null = null;
  /**
   * `validateAgent` calls take a sequence number at the start. A call older than the last committed one never commits:
   * it returns that newer commit's agent instead (`committed`), so a caller does not read the overlap as "unavailable".
   */
  private validationSeq = 0;
  private committedSeq = 0;
  private committed: AgentInfo | null = null;
  /** Paseo's id for this agent (from the provider env at open); lets management RPCs reach the live session. */
  paseoAgentId: string | null = null;
  private emittedUsageKey: string | null = null;
  private emittedMetricsKey: string | null = null;
  private quotaError: string | null = null;
  /** Last passive quota read (`adapter.readQuota`) and when it finished; `null` until the first read. */
  private passiveQuota: { quota: QuotaSnapshot | null; readAt: number } | null = null;
  private passiveQuotaReading = false;
  private passiveQuotaRereadQueued = false;
  /** Base rows (Model/Thinking/Context) of the latest metrics that show the passive quota; `null` when they show another source. */
  private passiveMetricsBase: ProviderMetric[] | null = null;
  private lastPassiveSnapshot: TranscriptSnapshot | null = null;
  private commandsEmitted = false;
  private degraded = false;
  private degradedNoticeEmitted = false;
  private unresolvedSessionNoticeEmitted = false;
  private unresolvedSessionNoticeTitle: string | null = null;
  private lastUnresolvablePredictionKey: string | null = null;
  /** `agent.metadata.mux` mirror; armed once `session.opened` has been sent, so Paseo has the agent by then. */
  private readonly metadata: MetadataMirror;
  private metadataArmed = false;
  /** True once post-validation initial setup (`config.initialRead` + validated `muxOrigin`) has run. */
  private initialValidated = false;
  /** Live view of this session's pane for pane-bound adapters; it follows terminal and pane moves. */
  readonly observation: PaneObservation;

  constructor(readonly sessionId: string, binding: Binding, readonly deps: SessionDeps) {
    this.metadata = new MetadataMirror({
      agentId: () => this.paseoAgentId,
      ...(deps.getPaseo ? { getPaseo: deps.getPaseo } : {}),
      ...(deps.metadataRetryBaseMs !== undefined ? { retryBaseMs: deps.metadataRetryBaseMs } : {}),
    });
    const lazyNoRef = deps.adapter.binding === "native-ref" && deps.adapter.sessionRefTiming === "lazy" && binding.sessionRef === null;
    this.state = {
      binding, paneId: null, process: null, reader: null, timeline: emptyTimelineState(), snapshot: null,
      outcome: "active", connected: false, status: "unknown", generation: 0, admitting: false,
      pending: null, pendingSteers: [], turnBaselineEndId: null, workingSeen: false, staleWorking: null,
      tracker: new TurnTracker({
        mode: lazyNoRef ? "status" : deps.adapter.turnEvidence,
        thresholds: {
          ...(deps.connectivityNoticeDelayMs !== undefined ? { connectivityNoticeDelayMs: deps.connectivityNoticeDelayMs } : {}),
          ...(deps.connectivityNoticeCooldownMs !== undefined ? { connectivityNoticeCooldownMs: deps.connectivityNoticeCooldownMs } : {}),
        },
        onEffect: (effect) => this.applyEffect(effect),
      }),
    };
    const state = this.state;
    this.observation = {
      get terminalId() { return state.binding.terminalId; },
      paneId: () => state.paneId,
      request: deps.request,
      signal: this.controller.signal,
    };
    this.prompts = new PromptController(
      this,
      deps.promptResultCacheSize !== undefined ? { maxResultCache: deps.promptResultCacheSize } : undefined,
    );
    this.live = new LiveSession(this);
    this.config = new ConfigController(this);
    this.approvals = new ApprovalController(this);
  }
  get adapter(): HarnessAdapter { return this.deps.adapter; }
  /** True for native-ref adapters whose backend `agent_session` may arrive lazily after launch (e.g. on turn 1). */
  get lazySessionRef(): boolean { return this.adapter.binding === "native-ref" && this.adapter.sessionRefTiming === "lazy"; }
  get signal(): AbortSignal { return this.controller.signal; }
  get isAborted(): boolean { return this.signal.aborted; }
  get capabilities(): readonly string[] { return capabilitiesFor(this.adapter); }
  get compactTimeline(): boolean { return this.deps.compactTimeline !== false; }
  /** Apply Mode A timeline compaction when enabled and `timeline.plugin` is negotiated/supported. */
  transformSnapshot(snapshot: TranscriptSnapshot): TranscriptSnapshot {
    const activeCapabilities = this.deps.negotiatedCapabilities ?? this.capabilities;
    if (!this.compactTimeline || !activeCapabilities.includes("timeline.plugin")) return snapshot;
    return compactTimelineSnapshot(snapshot, { cwd: this.state.binding.cwd || undefined });
  }
  current(generation: number): boolean { return !this.isAborted && this.state.generation === generation; }
  emit(event: ProviderEvent): void {
    if (this.isAborted) return;
    if (this.deferred) { this.deferred.push(event); return; }
    if (this.heldRows && event.type === "timeline.item") this.heldRows.push(event);
    else this.deps.emit(event);
  }
  /** Called after every accepted transcript snapshot: terminal-made model/thinking/usage changes surface here. */
  onSnapshot(previous: TranscriptSnapshot | null, snapshot: TranscriptSnapshot): void {
    this.config.onSnapshot(previous, snapshot);
    this.publishSnapshotTelemetry(snapshot);
  }

  /** Re-read passive quota (or apply a freshly fetched snapshot or concise error) and push updated `session.metrics` immediately. */
  refreshQuotaMetrics(quota?: QuotaSnapshot | null, options?: { error?: string | null }): void {
    if (options && "error" in options) {
      this.quotaError = options.error?.trim() || null;
    } else if (quota) {
      this.quotaError = null;
    }
    this.publishTelemetry(this.state.snapshot, quota, quota === undefined && !(options && "error" in options));
  }

  /** Emit deduped `session.usage` (context window meter) and optional `session.metrics` (model/thinking/context/quota popover). */
  publishSnapshotTelemetry(snapshot: TranscriptSnapshot | null, explicitQuota?: QuotaSnapshot | null): void {
    this.publishTelemetry(snapshot, explicitQuota, false);
  }

  private publishTelemetry(snapshot: TranscriptSnapshot | null, explicitQuota: QuotaSnapshot | null | undefined, forceQuotaRead: boolean): void {
    if (this.isAborted) return;
    const raw = snapshot?.usage;
    const usage: ProviderUsage = {};
    if (raw) {
      if (typeof raw.inputTokens === "number" && Number.isFinite(raw.inputTokens) && raw.inputTokens >= 0) usage.inputTokens = raw.inputTokens;
      if (typeof raw.cachedInputTokens === "number" && Number.isFinite(raw.cachedInputTokens) && raw.cachedInputTokens >= 0) usage.cachedInputTokens = raw.cachedInputTokens;
      if (typeof raw.outputTokens === "number" && Number.isFinite(raw.outputTokens) && raw.outputTokens >= 0) usage.outputTokens = raw.outputTokens;
      if (typeof raw.totalCostUsd === "number" && Number.isFinite(raw.totalCostUsd) && raw.totalCostUsd >= 0) usage.totalCostUsd = raw.totalCostUsd;
      if (typeof raw.contextWindowUsedTokens === "number" && Number.isFinite(raw.contextWindowUsedTokens) && raw.contextWindowUsedTokens >= 0) {
        usage.contextWindowUsedTokens = raw.contextWindowUsedTokens;
      }
      if (typeof raw.contextWindowMaxTokens === "number" && Number.isFinite(raw.contextWindowMaxTokens) && raw.contextWindowMaxTokens > 0) {
        usage.contextWindowMaxTokens = raw.contextWindowMaxTokens;
      }
    }
    // Fall back to the cached/live model contextWindow only when the transcript already reports usage.
    if (Object.keys(usage).length > 0 && usage.contextWindowMaxTokens === undefined && snapshot?.model) {
      const cached = this.config.contextWindowForModel(snapshot.model);
      if (cached !== undefined) {
        usage.contextWindowMaxTokens = cached;
      }
    }
    if (Object.keys(usage).length > 0) {
      const usageKey = JSON.stringify(usage);
      if (usageKey !== this.emittedUsageKey) {
        this.emittedUsageKey = usageKey;
        this.emit({ type: "session.usage", sessionId: this.sessionId, usage });
      }
    }
    if (this.deps.negotiatedCapabilities?.includes("session.metrics")) {
      const baseMetrics: ProviderMetric[] = [];
      if (snapshot?.model) baseMetrics.push({ label: "Model", value: shortModelName(snapshot.model) });
      if (snapshot?.thinkingLevel !== undefined) {
        baseMetrics.push({ label: "Thinking", value: snapshot.thinkingLevel === null ? "off" : snapshot.thinkingLevel });
      }
      if (usage.contextWindowUsedTokens !== undefined) {
        if (usage.contextWindowMaxTokens !== undefined && usage.contextWindowMaxTokens > 0) {
          const pct = Math.min(100, Math.round((usage.contextWindowUsedTokens / usage.contextWindowMaxTokens) * 100));
          const tone: ProviderMetric["tone"] = pct >= 90 ? "danger" : pct >= 75 ? "warning" : "default";
          baseMetrics.push({
            label: "Context",
            value: `${formatTokenCount(usage.contextWindowUsedTokens)} / ${formatTokenCount(usage.contextWindowMaxTokens)} (${pct}%)`,
            tone,
          });
        } else {
          // Unknown/proxy models without a reliable upper bound still surface used token count in the
          // Context Window popover without fabricating a max limit.
          baseMetrics.push({
            label: "Context",
            value: `${formatTokenCount(usage.contextWindowUsedTokens)} tokens`,
          });
        }
      }
      const directQuota = explicitQuota ?? snapshot?.quota;
      const inlineQuota = directQuota ? formatQuotaMetrics(directQuota) : null;
      if (inlineQuota && inlineQuota.length > 0) {
        this.quotaError = null;
        this.passiveMetricsBase = null;
        // A fetched snapshot is the freshest quota there is; later snapshot-driven rows start from it.
        if (explicitQuota) this.passiveQuota = { quota: explicitQuota, readAt: this.now() };
        this.emitMetrics(baseMetrics, inlineQuota);
      } else if (explicitQuota === null && this.quotaError) {
        this.passiveMetricsBase = null;
        this.emitMetrics(baseMetrics, this.fallbackQuotaRows());
      } else if (typeof this.adapter.readQuota === "function") {
        // Model/Thinking/Context go out at once with the last passive quota rows, so streaming emits one
        // `session.metrics` per real change instead of a base-only event and then base+quota for every snapshot.
        this.passiveMetricsBase = baseMetrics;
        this.lastPassiveSnapshot = snapshot;
        this.emitMetrics(baseMetrics, this.passiveQuotaRows());
        this.readPassiveQuota(forceQuotaRead);
      } else {
        this.passiveMetricsBase = null;
        this.emitMetrics(baseMetrics, []);
      }
    }
  }

  now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** Publish the current pending steer queue for this session's `paseoAgentId` to the shared store. */
  publishPendingSteers(): void {
    const store = this.deps.pendingSteers;
    const agentId = this.paseoAgentId;
    if (!store || !agentId) return;
    if (this.isAborted || this.state.outcome !== "active" || this.state.pendingSteers.length === 0) {
      store.clear(agentId, this);
      return;
    }
    store.set(
      agentId,
      {
        agentId,
        harness: this.adapter.id,
        harnessLabel: this.adapter.label,
        items: this.state.pendingSteers.map((steer) => ({
          id: steer.id,
          text: formatPendingSteerWireText(steer.text),
          queuedAt: steer.queuedAt,
        })),
        terminalEditHint: this.adapter.steerEditHint ?? null,
      },
      this,
    );
  }

  /** Clear this session's pending steers and publish an empty snapshot. */
  clearPendingSteers(force = false): void {
    this.state.pendingSteers = [];
    const store = this.deps.pendingSteers;
    const agentId = this.paseoAgentId;
    if (!store || !agentId) return;
    if (force) store.clear(agentId);
    else store.clear(agentId, this);
  }

  private fallbackQuotaRows(): ProviderMetric[] {
    if (this.quotaError) return [{ label: "Quota", value: this.quotaError, tone: "warning" }];
    return this.adapter.quotaEmptyHint ? [{ label: "Quota", value: this.adapter.quotaEmptyHint }] : [];
  }

  /** Rows for the last passive read, re-formatted now so expired windows drop out; none before the first read. */
  private passiveQuotaRows(): ProviderMetric[] {
    if (!this.passiveQuota) return [];
    const rows = formatQuotaMetrics(this.passiveQuota.quota);
    return rows.length > 0 ? rows : this.fallbackQuotaRows();
  }

  private emitMetrics(baseMetrics: ProviderMetric[], quotaRows: ProviderMetric[]): void {
    const metrics = [...baseMetrics, ...quotaRows];
    if (metrics.length === 0) return;
    const metricsKey = JSON.stringify(metrics);
    if (metricsKey !== this.emittedMetricsKey) {
      this.emittedMetricsKey = metricsKey;
      this.emit({ type: "session.metrics", sessionId: this.sessionId, metrics });
    }
  }

  /**
   * Passive quota disk read, at most one in flight and at most one per {@link PASSIVE_QUOTA_READ_INTERVAL_MS} unless
   * forced (manual refresh). When it lands, the metrics are re-emitted with the newest base rows if they still show the
   * passive quota.
   */
  private readPassiveQuota(force: boolean): void {
    const readQuota = this.adapter.readQuota;
    if (typeof readQuota !== "function") return;
    if (this.passiveQuotaReading) {
      if (force) this.passiveQuotaRereadQueued = true;
      return;
    }
    if (!force && this.passiveQuota && this.now() - this.passiveQuota.readAt < PASSIVE_QUOTA_READ_INTERVAL_MS) return;
    this.passiveQuotaReading = true;
    const generation = this.state.generation;
    const host = { home: homedir(), env: process.env };
    const snapshot = this.lastPassiveSnapshot;
    const settle = (quota: QuotaSnapshot | null) => {
      if (!this.current(generation)) return;
      this.passiveQuota = { quota, readAt: this.now() };
      if (formatQuotaMetrics(quota).length > 0) this.quotaError = null;
      if (this.passiveMetricsBase) this.emitMetrics(this.passiveMetricsBase, this.passiveQuotaRows());
    };
    void Promise.resolve()
      .then(() => readQuota.call(this.adapter, { snapshot, host }))
      .then((quota) => settle(quota ?? null), () => settle(null))
      .finally(() => {
        this.passiveQuotaReading = false;
        if (this.passiveQuotaRereadQueued && !this.isAborted) {
          this.passiveQuotaRereadQueued = false;
          this.readPassiveQuota(true);
        }
      });
  }

  /** Advertise harness slash commands & local skills to Paseo's composer `/` autocomplete. */
  private async publishCommands(cwd: string): Promise<void> {
    if (
      this.commandsEmitted ||
      this.isAborted ||
      typeof this.adapter.listCommands !== "function"
    ) {
      return;
    }
    try {
      const listed = await this.adapter.listCommands({ cwd, host: { home: homedir(), env: process.env } });
      if (this.isAborted) return;
      const seen = new Set<string>();
      const commands: ProviderCommand[] = [];
      for (const cmd of listed) {
        const name = cmd.name.trim().replace(/^\/+/, "");
        const description = cmd.description.trim();
        if (!name || !description || seen.has(name)) continue;
        seen.add(name);
        commands.push({
          name,
          description,
          ...(cmd.argumentHint?.trim() ? { argumentHint: cmd.argumentHint.trim() } : {}),
          ...(cmd.kind ? { kind: cmd.kind } : {}),
        });
      }
      if (commands.length > 0) {
        this.commandsEmitted = true;
        this.emit({ type: "session.commands", sessionId: this.sessionId, commands });
      }
    } catch {
      // Command discovery is best-effort UX and must never block session open.
    }
  }
  persist(): void {
    if (Object.keys(this.state.binding.submittedMessages).length > MAX_SUBMITTED_MESSAGES) {
      this.state.binding.submittedMessages = capSubmittedMessages(this.state.binding.submittedMessages);
    }
    this.emit({ type: "session.persistence", sessionId: this.sessionId, persistence: persistenceOf(this.state.binding) });
  }

  /**
   * Create path: launch a new agent, bind to it, then run the normal open flow.
   * Closing the session aborts the launch; whatever was launched stays running.
   */
  async create(config: ProviderSessionConfig, history: "replay" | "skip", requestId?: string): Promise<void> {
    if (!this.deps.launch) throw new Error("Creating agents is not supported");
    const launched = await this.deps.launch(config, this.signal);
    if (this.isAborted) return;
    this.launchedHere = true;
    this.state.binding = {
      harness: this.adapter.id,
      terminalId: launched.terminalId,
      agentName: launched.agentName,
      sessionRef: launched.sessionRef ? { kind: launched.sessionRef.kind, value: launched.sessionRef.value } : null,
      cwd: launched.cwd,
      submittedMessages: {},
      // Created chats already get their title from Paseo; never synthesize an import title row if reopened before occupant validation.
      importTitled: true,
    };
    this.deps.finishedUnseen?.clearTerminal(launched.terminalId);
    try {
      await this.open(config, history, requestId);
    } catch (error) {
      // The launch succeeded, so the agent is running; the request fails but must say where it is.
      if (this.isAborted) throw error;
      const attach = attachHint(this.state.binding.terminalId);
      if (!this.state.binding.agentName || !attach) throw error;
      const text = messageOf(error);
      throw new Error(`${/[.!?]$/.test(text) ? text : `${text}.`} The agent keeps running in its terminal; attach with: ${attach}`);
    }
    if (this.isAborted) return;
    const readonly = this.state.outcome === "readonly";
    const attach = attachHint(launched.terminalId);
    this.emit({ type: "session.notice", sessionId: this.sessionId, notice: {
      id: "attach", severity: "info", title: `${this.adapter.label} agent running in its terminal`,
      description: `The agent ${launched.agentName} is running in its terminal and keeps running if you close this conversation.${attach ? ` Attach from a terminal with: ${attach}` : ""}`
        + (readonly ? ". This conversation is read-only." : ""),
    } });
  }

  /**
   * Bind path: attach to an agent that is already running (the binding was set at construction), then
   * open it like an import. Paseo opens creates without history, so the earlier conversation is re-sent as live rows.
   */
  async bind(config: ProviderSessionConfig, requestId?: string): Promise<void> {
    if (this.state.binding.terminalId) this.deps.finishedUnseen?.clearTerminal(this.state.binding.terminalId);
    // Bound chats already receive their title from Paseo's create call; never synthesize an import title row if reopened before occupant validation.
    this.state.binding.importTitled = true;
    await this.open(config, "replay-live", requestId);
    if (this.isAborted) return;
    const attach = attachHint(this.state.binding.terminalId);
    const readonly = this.state.outcome === "readonly";
    this.emit({ type: "session.notice", sessionId: this.sessionId, notice: {
      id: "attach", severity: "info", title: `Opened a running ${this.adapter.label} agent`,
      description: `This conversation is attached to an agent that keeps running in its terminal if you close it. Earlier messages are shown with the time this conversation was opened.`
        + (attach ? ` Attach from a terminal with: ${attach}` : "")
        + (readonly ? ". This conversation is read-only." : ""),
    } });
  }

  async open(config: ProviderSessionConfig, history: "replay" | "skip" | "replay-live", requestId?: string): Promise<void> {
    let live: TimelineRow[] = [];
    this.approvals.begin(config);
    this.paseoAgentId = config.env?.PASEO_AGENT_ID || null;
    if (this.state.pendingSteers.length === 0) this.clearPendingSteers(true);
    else this.publishPendingSteers();
    const paneBound = this.adapter.binding === "pane";
    // An import replays a binding no occupant was ever validated for (discovery builds it that way), and is not
    // this session's own launch. Read before validation, which records the occupant; `importTitled` guards later
    // resumes of chats that never validated an occupant.
    const imported = history === "replay" && !this.launchedHere && !this.state.binding.occupant && !this.state.binding.importTitled;
    let openValidation: { validated: boolean; disconnectReason?: string } = { validated: false };
    if (paneBound) {
      // A pane reader needs the validated pane, so validate first. Its events (a freeze notice, persistence) must
      // not reach the host before `session.opened`: hold them and replay them right after it.
      this.deferred = [];
      openValidation = await this.validateOnOpen();
      if (this.isAborted) { this.deferred = null; return; }
    }
    const generation = this.state.generation;
    const emitOpened = () => {
      const held = this.deferred ?? [];
      this.deferred = null;
      this.emit({ type: "session.opened", requestId, sessionId: this.sessionId, restoration: "core",
        capabilities: this.capabilities, persistence: persistenceOf(this.state.binding),
        cwd: this.state.binding.cwd || config.cwd, title: this.state.binding.agentName ?? config.title });
      for (const event of held) this.emit(event);
      this.metadataArmed = true;
      this.syncAgentMetadata();
    };
    // A pane-bound session that failed validation (frozen or transiently disconnected) has no validated pane to read yet.
    const locator = paneBound && !openValidation.validated ? null
      : await this.adapter.resolveTranscript(this.state.binding.sessionRef, { cwd: this.state.binding.cwd, ...(paneBound ? { pane: this.observation } : {}) });
    if (!this.current(generation)) { this.deferred = null; return; }
    const persistedTitleRow = history === "replay" && this.state.binding.importTitle
      ? this.persistedImportTitleRow(this.state.binding.importTitle)
      : null;
    if (locator) {
      this.state.reader = this.adapter.openTranscript(locator);
      const snapshot = await this.state.reader.snapshot(this.signal);
      if (!this.current(generation)) { this.deferred = null; return; }
      this.state.snapshot = snapshot;
      this.state.turnBaselineEndId = snapshot.lastTurnEndId ?? null;
      const titleRow = persistedTitleRow ?? (imported && !snapshot.items.some((item) => item.type === "user_message" && item.text.trim())
        ? await this.importTitleRow(snapshot.title) : null);
      if (!this.current(generation)) { this.deferred = null; return; }
      if (titleRow && !persistedTitleRow && titleRow.item.type === "user_message") {
        this.state.binding.importTitled = true;
        this.state.binding.importTitle = { id: titleRow.item.id, text: titleRow.item.text };
      }
      const seeded = seedTimeline(this.transformSnapshot(snapshot), this.state.binding.submittedMessages);
      this.state.timeline = seeded.state;
      emitOpened();
      if (titleRow) this.emit(titleRow);
      if (history === "replay-live") live = seeded.rows;
      if (history === "replay") for (const row of seeded.rows) {
        this.emit({ type: "timeline.item", sessionId: this.sessionId, item: row.item, timestamp: row.timestamp });
      }
    } else {
      const titleRow = persistedTitleRow ?? (imported ? await this.importTitleRow() : null);
      if (!this.current(generation)) { this.deferred = null; return; }
      if (titleRow && !persistedTitleRow && titleRow.item.type === "user_message") {
        this.state.binding.importTitled = true;
        this.state.binding.importTitle = { id: titleRow.item.id, text: titleRow.item.text };
      }
      emitOpened();
      if (titleRow) this.emit(titleRow);
      // A lazy-ref adapter may legitimately have no `agent_session` until turn 1: stay active and wait for it.
      // A pane-bound adapter whose initial validation failed transiently also stays active until reconcile validates its pane.
      const deferPaneReader = paneBound && this.state.outcome === "active" && !openValidation.validated;
      if (!(this.lazySessionRef && this.state.binding.sessionRef === null) && !deferPaneReader) {
        const missingRef = this.adapter.binding === "native-ref" && this.state.binding.sessionRef === null;
        this.freeze(
          "History unavailable",
          missingRef
            ? "The terminal backend did not report a native session reference for this agent; the conversation is read-only. Install or reload the agent's session hook, then open a new chat from the Mux screen."
            : "This agent has no readable native history; the conversation is read-only.",
        );
      }
    }
    if (history === "replay") this.approvals.replay();
    if (this.state.outcome === "active" && !paneBound) {
      openValidation = await this.validateOnOpen();
    }
    if (this.isAborted) return;
    const clearMuxBind = config.providerOptions?.[MUX_BIND_OPTION] !== undefined && config.providerOptions?.[MUX_BIND_OPTION] !== null;
    const clearMuxWorkspace = config.providerOptions?.[MUX_WORKSPACE_OPTION] !== undefined && config.providerOptions?.[MUX_WORKSPACE_OPTION] !== null;
    const rawOrigin = config.providerOptions?.[MUX_ORIGIN_OPTION];
    const hasForeignIncomingOrigin =
      rawOrigin !== undefined &&
      rawOrigin !== null &&
      (!this.paseoAgentId ||
        typeof rawOrigin !== "object" ||
        (rawOrigin as { agentId?: unknown }).agentId !== this.paseoAgentId);
    const originValue = openValidation.validated ? this.originOptionValue() : null;
    const optionsPatch: Record<string, NonNullable<ProviderConfigState["providerOptions"]>[string]> = {};
    if (clearMuxBind) optionsPatch[MUX_BIND_OPTION] = null;
    if (clearMuxWorkspace) optionsPatch[MUX_WORKSPACE_OPTION] = null;
    if (originValue !== null) {
      optionsPatch[MUX_ORIGIN_OPTION] = originValue;
    } else if (hasForeignIncomingOrigin) {
      optionsPatch[MUX_ORIGIN_OPTION] = null;
    }
    const hasOptionsPatch = Object.keys(optionsPatch).length > 0;
    let optionsPublished = false;
    // Only a validated occupant is asked for its live model/thinking state.
    if (this.state.outcome === "active" && openValidation.validated) {
      optionsPublished = await this.config.initialRead(hasOptionsPatch ? { providerOptions: optionsPatch } : undefined);
      if (this.isAborted) return;
    } else if (this.state.outcome !== "active") {
      // Readonly sessions do not start `live.start()`, so emit any replayed snapshot usage/metrics now.
      this.publishSnapshotTelemetry(this.state.snapshot);
    }
    if (hasOptionsPatch && !optionsPublished) {
      // `muxBind` and `muxWorkspaceId` are one-shot attach/launch directives (cleared before `session.ready`),
      // while `muxOrigin` records the validated pane + Paseo agent id so Paseo's `/clear` and `/new` draft
      // can reset the original pane in place.
      this.config.publishProviderOptions(optionsPatch);
    }
    await this.publishCommands(this.state.binding.cwd || config.cwd);
    if (this.isAborted) return;
    const active = this.state.outcome === "active";
    if (active && openValidation.validated) {
      this.state.connected = true;
      this.initialValidated = true;
      // Before `session.ready`: Paseo replays what a session emits while opening, but then copies the pending permissions
      // and subscribes a few awaits later, so a card sent right after ready can fall in between and never show.
      // Also before the live loop: it must know whether approvals are on when it first sees a blocked agent.
      await this.approvals.initialPoll();
      if (this.isAborted) return;
    } else if (active) {
      this.state.connected = false;
    }
    this.emit({ type: "session.ready", requestId, sessionId: this.sessionId });
    if (active) {
      // Live loop's initial reconcile emits `session.usage` / `session.metrics` after `session.ready`,
      // once Paseo's AgentManager has attached its live subscriber.
      this.live.start(
        openValidation.validated
          ? undefined
          : { initialDisconnectReason: openValidation.disconnectReason },
      );
    }
    if (live.length) this.replayLive(live);
  }

  /**
   * Run `validateAgent()` during `open()`: only explicit permanent rejections (`InputValidationFreezeError`)
   * freeze the session read-only; transient backend, timeout, or process-check errors leave it `active` and
   * disconnected so `LiveSession` retries automatically.
   */
  private async validateOnOpen(): Promise<{ validated: boolean; disconnectReason?: string }> {
    try {
      const agent = await this.validateAgent();
      if (agent) return { validated: true };
      if (!this.isAborted && this.state.outcome === "active") {
        return { validated: false, disconnectReason: "pane moved during validation" };
      }
      return { validated: false };
    } catch (error) {
      if (this.isAborted || this.state.outcome !== "active") return { validated: false };
      if (error instanceof InputValidationFreezeError) {
        this.freeze(error.title, error.message);
        return { validated: false };
      }
      return { validated: false, disconnectReason: messageOf(error) };
    }
  }

  /**
   * Complete one-time post-validation setup (`config.initialRead` and `muxOrigin` with validated `paneId`)
   * on the first successful `reconcile()` after an unverified/disconnected `open()`.
   */
  async completeInitialValidation(generation: number): Promise<void> {
    if (
      this.initialValidated ||
      !this.current(generation) ||
      this.state.outcome !== "active" ||
      !this.state.connected
    ) {
      return;
    }
    this.initialValidated = true;
    const originValue = this.originOptionValue();
    const optionsPatch = originValue !== null ? { [MUX_ORIGIN_OPTION]: originValue } : undefined;
    const published = await this.config.initialRead(optionsPatch ? { providerOptions: optionsPatch } : undefined);
    if (!this.current(generation) || this.state.outcome !== "active") return;
    if (optionsPatch && !published) {
      this.config.publishProviderOptions(optionsPatch);
    }
  }

  private persistedImportTitleRow(title: { id: string; text: string }): Extract<ProviderEvent, { type: "timeline.item" }> {
    return { type: "timeline.item", sessionId: this.sessionId, item: { id: title.id, type: "user_message", text: title.text } };
  }

  /**
   * Paseo titles an imported chat from the first user message in the replayed history and from nothing else a plugin
   * can set, so a history without one leaves the tab blank. This row supplies it: its first line is the title.
   */
  private async importTitleRow(transcriptTitle?: string): Promise<Extract<ProviderEvent, { type: "timeline.item" }>> {
    const { terminalId, agentName } = this.state.binding;
    let agent: AgentInfo | undefined;
    // The name is cosmetic: an unreadable pane list falls back to what the binding already knows.
    try { agent = (await this.deps.listAgents(this.signal)).find((candidate) => candidate.terminal_id === terminalId); }
    catch { agent = undefined; }
    // Skip live terminal titles on plain shell panes so preexec/PROMPT_COMMAND strings (which can include
    // command-line arguments or secrets) are not persisted into durable chat history.
    const isShellPane = Boolean(agent && !agent.agent);
    const title = chatTitle({
      terminalTitle: isShellPane ? undefined : (agent?.terminal_title_stripped ?? agent?.terminal_title),
      transcriptTitle,
      agentName: agent?.name ?? agentName,
      harnessLabel: this.adapter.label,
      paneId: agent?.pane_id,
    });
    return { type: "timeline.item", sessionId: this.sessionId, item: { id: `mux-import-title:${terminalId}`, type: "user_message",
      text: `${title}\n(Title added by the Mux plugin on import. Nothing was sent to the pane.)` } };
  }

  /** Re-send history as live rows once the host is listening; rows that arrive meanwhile queue behind it. */
  private replayLive(rows: TimelineRow[]): void {
    this.heldRows = [];
    this.pendingHistory = rows;
    this.historyTimer = setTimeout(() => this.flushHistory(), this.deps.bindHistoryDelayMs ?? BIND_HISTORY_FALLBACK_MS);
  }

  /** Bind path: send the held history now (the host is subscribed). Idempotent; a no-op for other sessions. */
  flushHistory(): void {
    if (this.historyTimer) clearTimeout(this.historyTimer);
    this.historyTimer = null;
    const rows = this.pendingHistory;
    const held = this.heldRows ?? [];
    this.pendingHistory = null;
    this.heldRows = null;
    if (!rows || this.isAborted) return;
    for (const row of rows) this.emit({ type: "timeline.item", sessionId: this.sessionId, item: row.item, timestamp: row.timestamp });
    for (const event of held) this.emit(event);
  }

  /**
   * After an early-abort cancel the harness may have restored the prompt into its input box. Ask it once to drop that
   * text; keep anything else. Never retried; uncertainty is reported to the user rather than resolved by guessing.
   */
  async discardRestoredPrompt(text: string, generation: number): Promise<void> {
    const occupant = this.state.binding.occupant;
    const ref = this.state.binding.sessionRef;
    const label = this.adapter.label;
    let outcome: RestoredPromptOutcome = "unsupported";
    try {
      if (this.adapter.discardRestoredPrompt && occupant && (this.adapter.binding === "pane" || ref)) {
        const { paneId, process } = this.state;
        outcome = await this.adapter.discardRestoredPrompt({ pid: occupant.pid, ref, instanceId: occupant.instanceId,
          ...(paneId && process ? { pane: { paneId, terminalId: this.state.binding.terminalId, process } } : {}) }, text, this.signal);
      }
    } catch { /* the adapter could not tell: same as unsupported */ }
    if (outcome === "cleared" || !this.current(generation)) return;
    if (!this.adapter.discardRestoredPrompt) {
      // This harness cannot discard text, and it submits by typing into the terminal: the message may have been typed and
      // may still be in the input box, or the harness may have recorded it late. Deny nothing.
      this.emit({ type: "session.notice", sessionId: this.sessionId, notice: {
        id: "restored-prompt", severity: "info",
        title: `${label} may not have received your message`,
        description: "The message may have been typed into the terminal and may still be in the input box. Check the terminal before sending it again.",
      } });
      return;
    }
    // "kept" is a companion's authenticated answer that the input box still holds text, which need not be ours;
    // anything else (unknown, unsupported, a throw) says nothing about the input box.
    const kept = outcome === "kept";
    this.emit({ type: "session.notice", sessionId: this.sessionId, notice: {
      id: "restored-prompt", severity: "info",
      title: kept ? `${label} kept text in its input box` : `${label} may have kept your message in its input box`,
      description: `${kept ? "The input box was not cleared, and the text in it may not be your message." : "If the message was not sent, it may still be in the input box."} To remove it, clear the input box in the terminal (Mux screen, then ⋯, then Open in terminal).`,
    } });
  }

  prompt(prompt: ProviderPrompt): Promise<void> {
    if (this.state.binding.terminalId) this.deps.finishedUnseen?.clearTerminal(this.state.binding.terminalId);
    return this.prompts.prompt(prompt);
  }
  /** A `session.prompt` dispatch to this session threw; its prompt controller settles the result (see `PromptController.promptFailed`). */
  promptFailed(prompt: ProviderPrompt, message: string): Promise<void> { return this.prompts.promptFailed(prompt, message); }
  interrupt(requestId: string): Promise<void> { return this.prompts.interrupt(requestId); }
  configure(requestId: string, changes: ProviderConfigChanges): Promise<void> { return this.config.configure(requestId, changes); }
  close(): void {
    this.controller.abort();
    this.metadata.close();
    if (this.historyTimer) clearTimeout(this.historyTimer);
    this.historyTimer = null;
    this.heldRows = null;
    this.pendingHistory = null;
    this.prompts.close();
    this.config.close();
    this.approvals.close();
    this.state.generation++;
    this.live.stop();
    this.state.pending = null;
    this.clearPendingSteers();
    this.state.tracker.close();
    const reader = this.state.reader;
    this.state.reader = null;
    reader?.close();
  }

  /**
   * Refresh terminal, native session, foreground leader and process-local nonce.
   * Always queries live backend state (never cached) so a stale pre-restart `sessionRef`
   * or `pid` can never falsely freeze the chat or hide a process replacement.
   */
  async validateAgent(moveRetry = false, seq = ++this.validationSeq): Promise<AgentInfo | null> {
    const generation = this.state.generation;
    const binding = this.state.binding;
    const stale = () => seq < this.committedSeq;
    const remoteIdentityCapable = (paneId: string): boolean =>
      this.deps.capabilities ? this.deps.capabilities(paneId).processIdentity.remote : false;
    const freezeRemote = (host: string, reason?: string): AgentInfo | null => {
      if (stale()) return this.committed;
      this.freeze(
        "Remote pane cannot be validated locally",
        reason
          ? `This pane runs on remote host ${host}. ${reason}; this conversation is read-only.`
          : `This pane runs on remote host ${host}. Local process identity verification is not supported for remote panes; this conversation is read-only.`,
      );
      return null;
    };
    const bindingRemoteHost = remoteHostOf(binding.terminalId);
    if (bindingRemoteHost && !remoteIdentityCapable(binding.terminalId)) {
      return freezeRemote(bindingRemoteHost);
    }
    const agents = await this.deps.listAgents(this.signal, binding.terminalId || undefined);
    if (!this.current(generation) || this.state.outcome !== "active") return null;
    let agent = agents.find((candidate) => candidate.terminal_id === binding.terminalId);
    const nativeRef = this.adapter.binding === "native-ref";
    const awaitingLazyRef = this.lazySessionRef && binding.sessionRef === null;
    const reportedRef = agent ? sessionRefOf(agent) : null;
    if (agent && (!adapterAcceptsKind(this.adapter, agent.agent) || (nativeRef && !awaitingLazyRef && !sameRef(reportedRef, binding.sessionRef)))) {
      if (stale()) return this.committed;
      const changedSession = adapterAcceptsKind(this.adapter, agent.agent) && nativeRef && !sameRef(reportedRef, binding.sessionRef);
      this.freeze(changedSession ? "The native session changed" : "The bound agent was replaced",
        changedSession ? "The old conversation is frozen. Open Import session, choose the Mux provider and import the current native conversation separately. Do not import it through the native provider: that creates a second process." : "The bound foreground agent changed; no input will be sent to its replacement.");
      return null;
    }
    // First validation of a binding (an import or bind never validated): new-work routing decides the adapter.
    // An existing occupant binding keeps `adapterAcceptsKind`, so a saved fallback chat survives a later detection.
    if (agent && !binding.occupant && this.deps.routesNewWork && !this.deps.routesNewWork(agent.agent)) {
      if (stale()) return this.committed;
      this.freeze(`This pane is handled by another provider`,
        `The terminal backend detects ${agent.agent ? `a ${agent.agent} agent` : "another agent"} in this pane, so ${this.adapter.label} will not drive it. This conversation is read-only; import the pane again to use the matching provider.`);
      return null;
    }
    if (!agent) {
      // Recovery by native ref only exists for native-ref bindings with a known ref; a null ref cannot disambiguate panes.
      // Never cross host boundaries (local <-> remote or remote host A <-> remote host B).
      const matches = nativeRef && binding.sessionRef !== null
        ? agents.filter((candidate) =>
          remoteHostOf(candidate.terminal_id) === bindingRemoteHost &&
          remoteHostOf(candidate.pane_id) === bindingRemoteHost &&
          adapterAcceptsKind(this.adapter, candidate.agent) &&
          sameRef(sessionRefOf(candidate), binding.sessionRef))
        : [];
      // Recovery never trusts a native path alone; require retained process evidence below.
      if (matches.length !== 1 || !binding.occupant) {
        if (stale()) return this.committed;
        this.freeze(`${this.adapter.label} agent unavailable`, "The bound agent is no longer present or recovery is ambiguous; this conversation is read-only.");
        return null;
      }
      agent = matches[0];
    }
    if (nativeRef && !binding.sessionRef && !this.lazySessionRef) {
      if (stale()) return this.committed;
      this.freeze(
        "History unavailable",
        "The terminal backend did not report a native session reference for this agent; the conversation is read-only. Install or reload the agent's session hook, then open a new chat from the Mux screen.",
      );
      return null;
    }
    const remoteHost = remoteHostOf(agent.terminal_id) ?? remoteHostOf(agent.pane_id);
    if (remoteHost && !remoteIdentityCapable(agent.pane_id)) {
      return freezeRemote(remoteHost);
    }
    const result: PaneProcessInfoResult = PaneProcessInfoResultSchema.parse(
      await this.deps.request("pane.process_info", { pane_id: agent.pane_id }, { signal: this.signal }),
    );
    if (!this.current(generation) || this.state.outcome !== "active") return null;
    const process = result.process_info;
    const pid = process.foreground_process_group_id;
    if (process.pane_id !== agent.pane_id) {
      // The backend resolves an old pane id to its new location after a move. The move
      // can happen between agent.list and process_info; re-read both identities
      // instead of treating an alias response as a replaced process.
      if (!moveRetry) return this.validateAgent(true, seq);
      // A newer commit already proved the pane reachable: this older observation must not mark it disconnected.
      if (stale()) return this.committed;
      this.state.connected = false;
      this.state.tracker.observeConnectivityLost("pane moved during validation");
      this.live.scheduleConnectivityNotice();
      return null;
    }
    if (process.foreground_unknown) {
      throw new BackendError("unavailable", "Could not verify the foreground process in the terminal");
    }
    if (!pid || !this.adapter.isOccupant(process)) {
      if (stale()) return this.committed;
      this.freeze("The bound agent was replaced", "The foreground process is not the bound harness; input is disabled.");
      return null;
    }
    const previous = binding.occupant;
    // Remote panes must use the contract. A backend that can identify remote processes is also asked about panes
    // whose id carries no host (it may still report them remote). Otherwise local panes keep the single
    // `pane.process_info` probe: the adapter reads the local start time itself, so asking too would probe twice.
    let procIdentity: PaneProcessIdentityResult | null = null;
    if (remoteHost !== null || remoteIdentityCapable(agent.pane_id)) {
      procIdentity = PaneProcessIdentityResultSchema.parse(
        await this.deps.request("pane.process_identity", { pane_id: agent.pane_id }, { signal: this.signal }),
      );
      if (!this.current(generation) || this.state.outcome !== "active") return null;
    }
    const isRemote = remoteHost !== null || procIdentity?.remote === true || procIdentity?.host != null;
    const effectiveRemoteHost = procIdentity?.host ?? remoteHost;
    if (isRemote) {
      if (!procIdentity?.supported || !procIdentity.remote || !effectiveRemoteHost || !procIdentity.instanceId) {
        return freezeRemote(effectiveRemoteHost ?? "unknown", procIdentity?.reason);
      }
      if (procIdentity.pid !== pid) {
        if (stale()) return this.committed;
        this.freeze("The bound agent was replaced", "The foreground process identity changed; no input will be sent to the replacement.");
        return null;
      }
    }
    const nextTty = (procIdentity?.tty?.trim() || null) ?? (process.tty?.trim() || null);
    const ttyChanged = previous !== undefined && previous.tty !== null && nextTty !== null && previous.tty !== nextTty;
    if (previous && (previous.pid !== pid || ttyChanged)) {
      if (stale()) return this.committed;
      this.freeze("The bound agent was replaced", "The foreground process identity changed; no input will be sent to the replacement.");
      return null;
    }
    let effectiveRef = binding.sessionRef ?? (awaitingLazyRef ? reportedRef : null);
    if (awaitingLazyRef && effectiveRef === null && !isRemote && typeof this.adapter.readPidSessionRef === "function") {
      // If a local PID-bound session source (e.g. an input companion) finished starting between `listAgents` and
      // `pane.process_info`, resolve it once here before `inspectInput` so a startup race never freezes the chat.
      effectiveRef = await this.adapter.readPidSessionRef(pid).catch(() => null);
      if (!this.current(generation) || this.state.outcome !== "active") return null;
    }
    let identity: { pid: number; instanceId: string; degraded?: { title?: string; description: string } };
    try {
      if (isRemote && procIdentity?.supported && procIdentity.instanceId) {
        // Lift #26's blanket remote freeze ONLY when the backend supplies a verified remote identity.
        // Companion-backed adapters (e.g. Pi) still enforce adapter-level constraints with `processIdentity`
        // without ever reading local `/proc`; non-companion adapters use the remote `instanceId` directly.
        if (typeof this.adapter.inputCompanionStatus === "function") {
          identity = await this.adapter.inspectInput(
            {
              pid,
              ref: effectiveRef,
              pane: { paneId: agent.pane_id, terminalId: agent.terminal_id, process },
              processIdentity: procIdentity,
            },
            this.signal,
          );
        } else {
          identity = { pid: procIdentity.pid ?? pid, instanceId: procIdentity.instanceId };
        }
      } else {
        identity = await this.adapter.inspectInput(
          {
            pid,
            ref: effectiveRef,
            pane: { paneId: agent.pane_id, terminalId: agent.terminal_id, process },
            ...(procIdentity ? { processIdentity: procIdentity } : {}),
          },
          this.signal,
        );
      }
    } catch (error) {
      if (error instanceof InputValidationFreezeError && stale()) return this.committed;
      throw error;
    }
    if (!this.current(generation) || this.state.outcome !== "active") return null;
    if (identity.pid !== pid || (previous && previous.instanceId !== identity.instanceId)) {
      if (stale()) return this.committed;
      this.freeze("The bound agent was replaced", "The process-local input identity changed; no input will be sent to the replacement.");
      return null;
    }
    const resolvedTty = nextTty ?? previous?.tty ?? null;
    const committed = this.commitValidated(
      agent,
      process,
      { pid, tty: resolvedTty, instanceId: identity.instanceId },
      seq,
      effectiveRef,
      Boolean(identity.degraded),
    );
    if (committed && identity.degraded && !this.degradedNoticeEmitted) {
      this.degradedNoticeEmitted = true;
      this.emit({
        type: "session.notice",
        sessionId: this.sessionId,
        notice: {
          id: "degraded-input",
          severity: "warning",
          title: identity.degraded.title ?? `${this.adapter.label} input is degraded`,
          description: identity.degraded.description,
        },
      });
    }
    if (
      committed &&
      !stale() &&
      this.lazySessionRef &&
      this.state.binding.sessionRef === null &&
      !this.unresolvedSessionNoticeEmitted &&
      typeof this.adapter.predictUnresolvableSessionRef === "function"
    ) {
      const caps = this.deps.capabilities?.(committed.pane_id);
      const predictionKey = `${pid}:${String(caps?.liveSessionRef)}`;
      if (this.lastUnresolvablePredictionKey !== predictionKey) {
        this.lastUnresolvablePredictionKey = predictionKey;
        const leader = process.foreground_processes.find((p) => p.pid === pid);
        const argv = leader?.argv ?? [];
        let prediction: UnresolvableSessionRefPrediction = "unknown";
        try {
          prediction = await this.adapter.predictUnresolvableSessionRef(argv, caps, {
            isRemote,
            ...(this.deps.host ? { host: this.deps.host } : {}),
            signal: this.signal,
          });
        } catch {
          prediction = "unknown";
        }
        if (
          this.current(generation) &&
          this.state.outcome === "active" &&
          this.state.binding.sessionRef === null &&
          !this.unresolvedSessionNoticeEmitted
        ) {
          if (prediction === true && this.adapter.unresolvedSessionNotice) {
            this.emitUnresolvedSessionNotice(this.adapter.unresolvedSessionNotice);
          } else if (typeof prediction === "object" && prediction !== null && prediction.unresolvable) {
            const notice = prediction.notice ?? this.adapter.unresolvedSessionNotice;
            if (notice) this.emitUnresolvedSessionNotice(notice);
          }
        }
      }
    }
    return committed;
  }

  /**
   * Commit a validated observation. A validation that started earlier but finished after a later one must not move the
   * claim or state back: it returns what the later one committed (the session is still active here, so that commit did not freeze it).
   */
  private commitValidated(
    agent: AgentInfo,
    process: PaneProcessInfo,
    occupant: NonNullable<Binding["occupant"]>,
    seq: number,
    discoveredRef?: Binding["sessionRef"],
    degraded = false,
  ): AgentInfo | null {
    const binding = this.state.binding;
    const previous = binding.occupant;
    if (seq < this.committedSeq) return this.committed;
    this.committedSeq = seq;
    if (this.deps.claimPane && !this.deps.claimPane(agent.terminal_id)) {
      this.freeze(`This ${this.adapter.label} agent is already open in another conversation`,
        "This conversation is read-only; the other conversation keeps control of the running agent.");
      return null;
    }
    const moved = binding.terminalId !== agent.terminal_id || this.state.paneId !== agent.pane_id;
    const candidateRef = sessionRefOf(agent) ?? discoveredRef ?? null;
    const adoptedRef = this.lazySessionRef && binding.sessionRef === null && candidateRef !== null;
    if (adoptedRef) {
      binding.sessionRef = candidateRef;
      if (this.unresolvedSessionNoticeEmitted) {
        const dismissTitle = this.unresolvedSessionNoticeTitle ?? this.adapter.unresolvedSessionNotice?.title;
        this.unresolvedSessionNoticeEmitted = false;
        this.unresolvedSessionNoticeTitle = null;
        if (dismissTitle) {
          this.emit({
            type: "session.notice",
            sessionId: this.sessionId,
            notice: {
              id: "unresolved-session-ref",
              severity: "warning",
              title: dismissTitle,
              dismissed: true,
            },
          });
        }
      }
    }
    binding.occupant = occupant;
    binding.terminalId = agent.terminal_id;
    this.degraded = degraded;
    this.state.paneId = agent.pane_id;
    this.state.process = process;
    this.state.status = agent.agent_status;
    if (!previous || moved || adoptedRef) this.persist();
    if (moved) {
      this.live.paneChanged();
      if (this.state.connected) {
        const nextOrigin = this.originOptionValue();
        if (nextOrigin) this.config.publishProviderOptions({ [MUX_ORIGIN_OPTION]: nextOrigin });
      }
    }
    this.committed = agent;
    this.syncAgentMetadata();
    return agent;
  }

  private originOptionValue(): { terminalId: string; paneId?: string; agentId: string } | null {
    const { terminalId } = this.state.binding;
    if (
      !this.paseoAgentId ||
      !this.adapter.launch ||
      this.state.outcome !== "active" ||
      !terminalId ||
      remoteHostOf(terminalId) !== null
    ) {
      return null;
    }
    return {
      terminalId,
      ...(this.state.paneId ? { paneId: this.state.paneId } : {}),
      agentId: this.paseoAgentId,
    };
  }

  freeze(title: string, description: string): void {
    if (this.isAborted || this.state.outcome === "readonly") return;
    this.state.outcome = "readonly";
    this.state.connected = false;
    this.state.generation++;
    this.prompts.cancelInterruptWatch();
    this.state.tracker.bindingLost(description, this.prompts.pendingBindingLoss(description));
    this.state.pending = null;
    this.clearPendingSteers();
    this.live.stop();
    this.state.reader?.close();
    this.state.reader = null;
    this.approvals.withdrawAll(title);
    this.emit({ type: "session.notice", sessionId: this.sessionId, notice: {
      id: "history-or-agent-unavailable", severity: "warning", title, description,
    } });
    this.syncAgentMetadata();
  }

  /**
   * True only when this validated session can live-switch model/thinking from Paseo:
   * active session, adapter implements `configure` + `readConfig`, local pane, and non-degraded control channel.
   */
  private canConfigureModel(): boolean {
    const { binding, outcome } = this.state;
    const occupant = binding.occupant;
    return (
      outcome === "active" &&
      supportsConfigure(this.adapter) &&
      Boolean(occupant) &&
      !this.degraded &&
      !occupant!.instanceId.startsWith("backend:") &&
      remoteHostOf(binding.terminalId) === null &&
      (!this.state.paneId || remoteHostOf(this.state.paneId) === null)
    );
  }

  /** Mirror the binding onto `agent.metadata.mux` (best-effort; see {@link MetadataMirror}). */
  private syncAgentMetadata(): void {
    if (this.isAborted || !this.metadataArmed || !this.paseoAgentId) return;
    // "active" means a validated pane; until one is committed only a freeze has anything to report. (A native-ref
    // session is armed at `session.opened` but validates after it.)
    if (this.state.outcome === "active" && !this.committed) return;
    const payload = buildMuxAgentMetadata(this.state.binding, this.committed, this.state.outcome, {
      canConfigureModel: this.canConfigureModel(),
    });
    if (payload) this.metadata.update(payload);
  }

  private applyEffect(effect: TurnEffect): void {
    if (effect.type === "turn") {
      this.live.observeTurn(effect.turnId, effect.state);
      const { terminalId, sessionRef } = this.state.binding;
      if (terminalId) {
        if (effect.state === "completed") {
          this.deps.finishedUnseen?.markTurnCompleted(terminalId, sessionRef, this.paseoAgentId);
        } else if (effect.state === "started") {
          this.deps.finishedUnseen?.clearTerminal(terminalId);
        }
      }
      if (effect.state !== "started") this.prompts.noteTurnEnded(effect.turnId, effect.state, effect.error);
      this.emit({ type: "session.turn", sessionId: this.sessionId, turnId: effect.turnId, state: effect.state,
        ...(effect.error ? { error: { message: effect.error, ...(effect.code ? { code: effect.code } : {}) } } : {}) });
      if (
        effect.state === "completed" &&
        this.lazySessionRef &&
        sessionRef === null &&
        !this.unresolvedSessionNoticeEmitted &&
        this.adapter.unresolvedSessionNotice
      ) {
        this.emitUnresolvedSessionNotice(this.adapter.unresolvedSessionNotice);
      }
    } else if (effect.type === "prompt_failed") {
      const code = effect.code ?? "delivery_uncertain";
      this.prompts.emitResult(effect.clientMessageId, { type: "failed", error: { message: effect.message, code } });
    } else if (effect.type === "prompt_accepted" || effect.type === "prompt_uncertain") {
      this.prompts.emitResult(effect.clientMessageId, { type: "turn", turnId: effect.turnId });
      if (effect.type === "prompt_uncertain") this.emit({ type: "session.notice", sessionId: this.sessionId,
        notice: { id: "prompt-uncertain", severity: "warning", title: "Prompt delivery is uncertain",
          description: `${effect.message ? `${effect.message}${/[.!?]$/.test(effect.message) ? "" : "."} ` : ""}The prompt may still reach the agent; it was not resubmitted. Check the attached terminal.` } });
    } else if (effect.type === "notice") {
      // With approvals on, the cards replace the "needs approval in the terminal" notice; dismissals always pass.
      if (effect.id === "blocked" && !effect.dismissed && this.approvals.enabled === "on") return;
      const { type: _type, reason, ...noticeBase } = effect;
      if (effect.id === "connectivity") {
        const title = `Disconnected from ${connectivityTargetLabel(this.state.binding.terminalId)}`;
        if (effect.dismissed) {
          this.emit({ type: "session.notice", sessionId: this.sessionId, notice: {
            id: effect.id, severity: effect.severity, title, dismissed: true,
          } });
          return;
        }
        const summary = summarizeDisconnectReason(reason);
        const description = summary
          ? `${summary}. Reconnecting automatically; input is paused until restored.`
          : "Reconnecting automatically; input is paused until restored.";
        this.emit({ type: "session.notice", sessionId: this.sessionId, notice: {
          id: effect.id, severity: effect.severity, title, description,
        } });
        return;
      }
      this.emit({ type: "session.notice", sessionId: this.sessionId, notice: {
        ...noticeBase, ...(effect.id === "blocked" ? { description: this.blockedDescription() } : {}),
      } });
    }
  }

  private emitUnresolvedSessionNotice(notice: { readonly title: string; readonly description: string }): void {
    if (this.unresolvedSessionNoticeEmitted) return;
    this.unresolvedSessionNoticeEmitted = true;
    this.unresolvedSessionNoticeTitle = notice.title;
    this.emit({
      type: "session.notice",
      sessionId: this.sessionId,
      notice: {
        id: "unresolved-session-ref",
        severity: "warning",
        title: notice.title,
        description: notice.description,
      },
    });
  }

  /** Resolve backend-aware attach instructions for the fallback blocked-approval notice. */
  private blockedDescription(): string {
    return fillAttachPlaceholder(this.adapter.blockedHint, this.state.binding.terminalId);
  }

}

export function summarizeDisconnectReason(raw?: string | null): string | null {
  const cleaned = raw?.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  if (/timed?\s*out/i.test(cleaned)) return "Request timed out";
  if (/\bENOENT\b|socket .*not found|no such file/i.test(cleaned)) return "Backend socket unavailable";
  if (/\bECONNREFUSED\b|connection refused/i.test(cleaned)) return "Backend refused connection";
  if (/socket closed|\bECONNRESET\b|\bEPIPE\b|stream ended|exited/i.test(cleaned)) return "Connection closed";
  if (/events?_lost|fell behind/i.test(cleaned)) return "Event stream fell behind";
  const stripped = cleaned.replace(/^(?:herdr-core|rex|tmux)\s+/i, "").replace(/\.+$/, "");
  if (!stripped) return null;
  const capped = stripped.length > 96 ? `${stripped.slice(0, 95).trimEnd()}…` : stripped;
  return capped.charAt(0).toUpperCase() + capped.slice(1);
}

export function messageOf(error: unknown): string { return error instanceof Error ? error.message : String(error); }
