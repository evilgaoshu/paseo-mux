import type { BackendRequestFn } from "./backend/pane-backend.js";
import { homedir } from "node:os";
import type { ProviderCommand, ProviderConfigChanges, ProviderEvent, ProviderPrompt, ProviderSessionConfig, ProviderUsage } from "@getpaseo/plugin/server/provider";
import type { HarnessAdapter, PaneObservation, QuotaSnapshot, RestoredPromptOutcome, TranscriptReader, TranscriptSnapshot } from "./harness/types.js";
import { adapterAcceptsKind } from "./harness/resolve.js";
import { PaneProcessInfoResultSchema, type AgentInfo, type AgentStatus, type PaneProcessInfo, type PaneProcessInfoResult } from "./backend/protocol.js";
import { checkedShellForeground, type ShellForeground } from "./shell.js";
import type { ShellGate } from "../shared/settings.js";
import { chatTitle } from "../shared/labels.js";
import type { BackendSubscription, SubscriptionDescriptor } from "./backend/types.js";
import { persistenceOf, sameRef, sessionRefOf, type Binding } from "./binding.js";
import { emptyTimelineState, seedTimeline, type TimelineRow } from "./timeline.js";
import { TurnTracker, type TurnEffect } from "./turns.js";
import { PromptController } from "./prompt.js";
import { LiveSession } from "./live-session.js";
import type { LaunchResult } from "./launch.js";
import { attachCommand } from "./herdr-commands.js";
import { ConfigController, supportsConfigure, type ModelCache } from "./config.js";
import { ApprovalController, supportsApprovals } from "./approvals.js";
import { formatQuotaMetrics } from "./quota.js";
import type { PermissionResponder } from "./host.js";

/** Type-checked backend request runner (see `BackendParams`). */
export type HerdrRequest = BackendRequestFn;
export interface SessionDeps {
  adapter: HarnessAdapter;
  /** `includeShells` also lists plain shell panes; only a binding that opted into shell input asks for it. */
  listAgents(signal?: AbortSignal, options?: { includeShells?: boolean }): Promise<AgentInfo[]>;
  request: HerdrRequest;
  subscribe(subscriptions: SubscriptionDescriptor[], options?: { signal?: AbortSignal }): Promise<BackendSubscription>;
  emit(event: ProviderEvent): void;
  getHerdrSession?: () => string | null;
  /** Claim a validated terminal, releasing the previous terminal after a move. */
  claimPane?: (terminalId: string) => boolean;
  /**
   * New-work routing: whether Herdr `agent` kind `kind` routes to this session's adapter (`resolver.select(kind) === adapter`).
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
  /** P3.6: the Paseo API handle captured from a lifecycle hook, once one has fired. */
  getPaseo?: () => PermissionResponder | null;
  /**
   * Plugin-wide gate for shell input (the `allowShell` plugin setting, default off): the enable epoch the settings UI
   * stored when it last moved the switch on, or null while the gate is closed (setting off, or on without the UI's epoch).
   * Absent = closed. Rejects when the setting cannot be read, which refuses input but never revokes an opt-in. A binding is
   * flag-off unless it opted in under exactly this epoch, so turning the setting off and on again re-arms nothing. Read
   * fresh on each validation and before each shell write.
   */
  shellEpoch?: () => Promise<number | null>;
  /** Synchronous view of the same gate, kept current by the settings subscription and by every `shellEpoch` read; `"unknown"` = not read yet or unreadable. Checked between the last foreground look and each write, where no I/O is allowed. */
  shellEpochNow?: () => ShellGate;
  /** A management RPC turned shell input off for this Paseo agent while its conversation was closed; applied (and cleared) at open. */
  shellRevoked?: (agentId: string) => boolean;
  /** Tests: shorten the transcript-mode idle-settle safety valve (default 3000ms). */
  transcriptIdleSettleMs?: number;
  /** Tests: override settle delay after bracketed-paste image delivery (default 150ms / 120ms). */
  imagePasteSettleMs?: number;
  /** Capabilities negotiated on the provider connection (gates optional Paseo 0.19+ events like `session.metrics`). */
  negotiatedCapabilities?: readonly string[];
  /** Tests: replaces the real timer between approval polls. Must resolve on abort. */
  approvalSleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}
/**
 * Paseo subscribes to a created session only after registering it, and drops rows emitted before that
 * (plugin-provider.ts:1116, agent-manager.ts:1320). The client calls `herdr.chat.ready` once its create
 * resolves (so Paseo is listening), which flushes; this fallback covers a client that never does.
 */
export const BIND_HISTORY_FALLBACK_MS = 5000;

/** Placeholder binding for a session whose agent is still being launched. */
export function pendingBinding(adapter: HarnessAdapter, herdrSession: string | null, cwd: string): Binding {
  return { harness: adapter.id, herdrSession, terminalId: "", agentName: null, sessionRef: null, cwd, submittedMessages: {} };
}


/** One owner for control and observation. Helpers hold only scheduling resources. */
export interface SessionState {
  binding: Binding;
  paneId: string | null;
  /** Foreground process of the pane as last validated; the pane half of an adapter's input target. */
  process: PaneProcessInfo | null;
  reader: TranscriptReader | null;
  timeline: ReadonlyMap<string, string>;
  snapshot: TranscriptSnapshot | null;
  outcome: "active" | "readonly";
  connected: boolean;
  status: AgentStatus;
  generation: number;
  admitting: boolean;
  pending: { clientMessageId: string; text: string; previousUserIds: Set<string> } | null;
  /** Accepted mid-turn steers awaiting transcript echo correlation to prevent duplicate user bubbles. */
  pendingSteers: Array<{ clientMessageId: string; text: string; previousUserIds: Set<string> }>;
  turnBaselineEndId: string | null;
  /** Herdr reported `working`/`blocked` while the current Paseo turn was open. */
  workingSeen: boolean;
  /**
   * Set when the transcript ended a Paseo turn before Herdr ever reported it working (a Stop that aborts the turn
   * within milliseconds). Herdr's late `working` for that finished turn must not open a new turn: its end is already
   * consumed, so a phantom turn could never end.
   */
  staleWorking: { endId: string | undefined; echoed: boolean } | null;
  tracker: TurnTracker;
}
const CAPABILITIES = ["prompt.message", "prompt.image", "session.can_stop_runtime", "session.list", "session.metrics", "session.persistence"] as const;
/** Capabilities a session of this adapter supports; provider-level negotiation uses the same list. */
export function capabilitiesFor(adapter: HarnessAdapter): readonly string[] {
  return [
    ...CAPABILITIES,
    ...(adapter.supportsSteer ? ["prompt.steer"] : []),
    ...(typeof adapter.listCommands === "function" ? ["prompt.command"] : []),
    ...(supportsConfigure(adapter) ? ["session.configure"] : []),
    ...(supportsApprovals(adapter) ? ["permission", "timeline.plugin"] : []),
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

type SessionMetric = { label: string; value: string; tone?: "default" | "ok" | "warning" | "danger" };

function attachHintFor(terminalId: string, herdrSession: string | null, agentName: string): string {
  if (terminalId.startsWith("hc:")) return `herdr-core attach ${terminalId.slice(3)}`;
  if (terminalId.startsWith("tmux:")) return `tmux attach-session ; select-pane -t ${terminalId.slice(5)}`;
  if (terminalId.startsWith("rex:")) return `rex --autostart=false block focus ${terminalId.slice(4)}`;
  return attachCommand(herdrSession, agentName);
}

export class HerdrHarnessSession {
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
  /**
   * A shell binding has no Herdr agent status: its status and counters are derived from the foreground process.
   * `seq` moves on every working/idle change and `completion` on every return to the shell, so the turn tracker reads
   * them like Herdr's own counters.
   */
  private shellTrack: { status: "idle" | "working" | null; seq: number; completion: number } = { status: null, seq: 0, completion: 0 };
  /**
   * A shell delivery of unknown outcome (typing or Enter failed or timed out) may have left text on the command line or
   * run it. Shell input stays blocked for this session, whatever Stop or the settle window does to the turn, until the
   * user reopens the conversation (a new session) or acknowledges it (`acknowledgeShell`).
   */
  private shellUncertainFlag = false;
  private emittedUsageKey: string | null = null;
  private emittedMetricsKey: string | null = null;
  private quotaError: string | null = null;
  private commandsEmitted = false;
  /** Live view of this session's pane for pane-bound adapters; it follows terminal and pane moves. */
  readonly observation: PaneObservation;

  constructor(readonly sessionId: string, binding: Binding, readonly deps: SessionDeps) {
    const lazyNoRef = deps.adapter.binding === "native-ref" && deps.adapter.sessionRefTiming === "lazy" && binding.sessionRef === null;
    this.state = {
      binding, paneId: null, process: null, reader: null, timeline: emptyTimelineState(), snapshot: null,
      outcome: "active", connected: false, status: "unknown", generation: 0, admitting: false,
      pending: null, pendingSteers: [], turnBaselineEndId: null, workingSeen: false, staleWorking: null,
      tracker: new TurnTracker({
        mode: binding.allowShell && binding.occupant?.shell ? "process" : lazyNoRef ? "status" : deps.adapter.turnEvidence,
        onEffect: (effect) => this.applyEffect(effect),
      }),
    };
    const state = this.state;
    this.observation = {
      get terminalId() { return state.binding.terminalId; },
      get herdrSession() { return state.binding.herdrSession; },
      paneId: () => state.paneId,
      request: deps.request,
      signal: this.controller.signal,
    };
    this.prompts = new PromptController(this);
    this.live = new LiveSession(this);
    this.config = new ConfigController(this);
    this.approvals = new ApprovalController(this);
  }
  get adapter(): HarnessAdapter { return this.deps.adapter; }
  /** True for native-ref adapters whose Herdr `agent_session` may arrive lazily after launch (e.g. on turn 1). */
  get lazySessionRef(): boolean { return this.adapter.binding === "native-ref" && this.adapter.sessionRefTiming === "lazy"; }
  get signal(): AbortSignal { return this.controller.signal; }
  get isAborted(): boolean { return this.signal.aborted; }
  get capabilities(): readonly string[] { return capabilitiesFor(this.adapter); }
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
    this.publishSnapshotTelemetry(this.state.snapshot, quota);
  }

  /** Emit deduped `session.usage` (context window meter) and optional `session.metrics` (model/thinking/context/quota popover). */
  publishSnapshotTelemetry(snapshot: TranscriptSnapshot | null, explicitQuota?: QuotaSnapshot | null): void {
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
    // Fall back to the companion's cached model contextWindow only when the transcript already reports usage.
    if (Object.keys(usage).length > 0 && usage.contextWindowMaxTokens === undefined && snapshot?.model) {
      const cached = this.config.cache.models?.find((m) => m.id === snapshot.model)?.contextWindow;
      if (typeof cached === "number" && Number.isFinite(cached) && cached > 0) {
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
      const baseMetrics: SessionMetric[] = [];
      if (snapshot?.model) baseMetrics.push({ label: "Model", value: shortModelName(snapshot.model) });
      if (snapshot?.thinkingLevel !== undefined) {
        baseMetrics.push({ label: "Thinking", value: snapshot.thinkingLevel === null ? "off" : snapshot.thinkingLevel });
      }
      if (
        usage.contextWindowUsedTokens !== undefined &&
        usage.contextWindowMaxTokens !== undefined &&
        usage.contextWindowMaxTokens > 0
      ) {
        const pct = Math.min(100, Math.round((usage.contextWindowUsedTokens / usage.contextWindowMaxTokens) * 100));
        const tone: SessionMetric["tone"] = pct >= 90 ? "danger" : pct >= 75 ? "warning" : "default";
        baseMetrics.push({
          label: "Context",
          value: `${formatTokenCount(usage.contextWindowUsedTokens)} / ${formatTokenCount(usage.contextWindowMaxTokens)} (${pct}%)`,
          tone,
        });
      }
      const fallbackQuotaRows = (): SessionMetric[] => {
        if (this.quotaError) return [{ label: "Quota", value: this.quotaError, tone: "warning" }];
        return this.adapter.quotaEmptyHint ? [{ label: "Quota", value: this.adapter.quotaEmptyHint }] : [];
      };
      const emitMetrics = (quotaRows: SessionMetric[]) => {
        const metrics = [...baseMetrics, ...quotaRows];
        if (metrics.length === 0) return;
        const metricsKey = JSON.stringify(metrics);
        if (metricsKey !== this.emittedMetricsKey) {
          this.emittedMetricsKey = metricsKey;
          this.emit({ type: "session.metrics", sessionId: this.sessionId, metrics } as unknown as ProviderEvent);
        }
      };

      const directQuota = explicitQuota ?? snapshot?.quota;
      const inlineQuota = directQuota ? formatQuotaMetrics(directQuota) : null;
      if (inlineQuota && inlineQuota.length > 0) {
        this.quotaError = null;
        emitMetrics(inlineQuota);
      } else if (explicitQuota === null && this.quotaError) {
        emitMetrics(fallbackQuotaRows());
      } else if (typeof this.adapter.readQuota === "function") {
        // Emit base metrics immediately so Model/Thinking/Context never wait for passive disk reads.
        emitMetrics([]);
        const generation = this.state.generation;
        const host = { home: homedir(), env: process.env };
        void Promise.resolve(this.adapter.readQuota({ snapshot, host }))
          .then((quota) => {
            if (!this.current(generation) || this.isAborted) return;
            const rows = formatQuotaMetrics(quota);
            if (rows.length > 0) this.quotaError = null;
            emitMetrics(rows.length > 0 ? rows : fallbackQuotaRows());
          })
          .catch(() => {
            if (!this.current(generation) || this.isAborted) return;
            emitMetrics(fallbackQuotaRows());
          });
      } else {
        emitMetrics([]);
      }
    }
  }

  /** Advertise harness slash commands & local skills to Paseo's composer `/` autocomplete. */
  private async publishCommands(cwd: string): Promise<void> {
    if (
      this.commandsEmitted ||
      this.isAborted ||
      this.state.binding.allowShell ||
      this.state.binding.occupant?.shell ||
      typeof this.adapter.listCommands !== "function"
    ) {
      return;
    }
    try {
      const listed = await this.adapter.listCommands({ cwd, host: { home: homedir(), env: process.env } });
      if (this.isAborted) return;
      const seen = new Set<string>();
      const commands: Array<ProviderCommand & { kind?: "command" | "skill" }> = [];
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
        this.emit({ type: "session.commands", sessionId: this.sessionId, commands: commands as ProviderCommand[] });
      }
    } catch {
      // Command discovery is best-effort UX and must never block session open.
    }
  }
  persist(): void { this.emit({ type: "session.persistence", sessionId: this.sessionId, persistence: persistenceOf(this.state.binding) }); }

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
      herdrSession: this.deps.getHerdrSession?.() ?? null,
      terminalId: launched.terminalId,
      agentName: launched.agentName,
      sessionRef: launched.sessionRef ? { kind: launched.sessionRef.kind, value: launched.sessionRef.value } : null,
      cwd: launched.cwd,
      submittedMessages: {},
    };
    try {
      await this.open(config, history, requestId);
    } catch (error) {
      // The launch succeeded, so the agent is running; the request fails but must say where it is.
      if (this.isAborted) throw error;
      const { herdrSession, agentName, terminalId } = this.state.binding;
      if (!agentName) throw error;
      const text = messageOf(error);
      throw new Error(`${/[.!?]$/.test(text) ? text : `${text}.`} The agent keeps running in Herdr; attach with: ${attachHintFor(terminalId, herdrSession, agentName)}`);
    }
    if (this.isAborted) return;
    const readonly = this.state.outcome === "readonly";
    const attach = attachHintFor(launched.terminalId, this.state.binding.herdrSession, launched.agentName);
    this.emit({ type: "session.notice", sessionId: this.sessionId, notice: {
      id: "attach", severity: "info", title: `${this.adapter.label} agent running in Herdr`,
      description: `The agent ${launched.agentName} is running in Herdr and keeps running if you close this conversation. Attach from a terminal with: ${attach}`
        + (readonly ? ". This conversation is read-only." : ""),
    } });
  }

  /**
   * Bind path: attach to an agent that is already running (the binding was set at construction), then
   * open it like an import. Paseo opens creates without history, so the earlier conversation is re-sent as live rows.
   */
  async bind(config: ProviderSessionConfig, requestId?: string): Promise<void> {
    await this.open(config, "replay-live", requestId);
    if (this.isAborted) return;
    const { herdrSession, agentName } = this.state.binding;
    const readonly = this.state.outcome === "readonly";
    this.emit({ type: "session.notice", sessionId: this.sessionId, notice: {
      id: "attach", severity: "info", title: `Opened a running ${this.adapter.label} agent`,
      description: `This conversation is attached to an agent that keeps running in Herdr if you close it. Earlier messages are shown with the time this conversation was opened.`
        + (agentName ? ` Attach from a terminal with: ${attachCommand(herdrSession, agentName)}` : "")
        + (readonly ? ". This conversation is read-only." : ""),
    } });
  }

  async open(config: ProviderSessionConfig, history: "replay" | "skip" | "replay-live", requestId?: string): Promise<void> {
    let live: TimelineRow[] = [];
    this.approvals.begin(config);
    this.paseoAgentId = config.env?.PASEO_AGENT_ID || null;
    const paneBound = this.adapter.binding === "pane";
    // An import replays a binding no occupant was ever validated for (discovery builds it that way), and is not
    // this session's own launch. Read before validation, which records the occupant; `importTitled` guards later
    // resumes of chats that never validated an occupant.
    const imported = history === "replay" && !this.launchedHere && !this.state.binding.occupant && !this.state.binding.importTitled;
    if (paneBound) {
      // A pane reader needs the validated pane, so validate first. Its events (a freeze notice, persistence) must
      // not reach the host before `session.opened`: hold them and replay them right after it.
      this.deferred = [];
      try { await this.validateAgent(); }
      catch (error) {
        if (!this.isAborted) this.freeze("Input companion unavailable", messageOf(error));
      }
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
    };
    // A pane-bound session that failed validation has no pane to read.
    const locator = paneBound && this.state.outcome !== "active" ? null
      : await this.adapter.resolveTranscript(this.state.binding.sessionRef, { cwd: this.state.binding.cwd, ...(paneBound ? { pane: this.observation } : {}) });
    if (!this.current(generation)) { this.deferred = null; return; }
    if (locator) {
      this.state.reader = this.adapter.openTranscript(locator);
      const snapshot = await this.state.reader.snapshot();
      if (!this.current(generation)) { this.deferred = null; return; }
      this.state.snapshot = snapshot;
      this.state.turnBaselineEndId = snapshot.lastTurnEndId ?? null;
      const titleRow = imported && !snapshot.items.some((item) => item.type === "user_message" && item.text.trim())
        ? await this.importTitleRow(snapshot.title) : null;
      if (!this.current(generation)) { this.deferred = null; return; }
      if (titleRow) this.state.binding.importTitled = true;
      const seeded = seedTimeline(snapshot, this.state.binding.submittedMessages);
      this.state.timeline = seeded.state;
      emitOpened();
      if (titleRow) this.emit(titleRow);
      if (history === "replay-live") live = seeded.rows;
      if (history === "replay") for (const row of seeded.rows) {
        this.emit({ type: "timeline.item", sessionId: this.sessionId, item: row.item, timestamp: row.timestamp });
      }
    } else {
      const titleRow = imported ? await this.importTitleRow() : null;
      if (!this.current(generation)) { this.deferred = null; return; }
      if (titleRow) this.state.binding.importTitled = true;
      emitOpened();
      if (titleRow) this.emit(titleRow);
      // A lazy-ref adapter may legitimately have no `agent_session` until turn 1: stay active and wait for it.
      if (!(this.lazySessionRef && this.state.binding.sessionRef === null)) {
        this.freeze("History unavailable", "This agent has no readable native history; the conversation is read-only.");
      }
    }
    if (history === "replay") this.approvals.replay();
    if (this.state.outcome === "active" && !paneBound) {
      try { await this.validateAgent(); }
      catch (error) {
        if (!this.isAborted) this.freeze("Input companion unavailable", messageOf(error));
      }
    }
    if (this.isAborted) return;
    // Only a validated occupant is asked for its live model/thinking state.
    if (this.state.outcome === "active") {
      await this.config.initialRead();
      if (this.isAborted) return;
    } else {
      // Readonly sessions do not start `live.start()`, so emit any replayed snapshot usage/metrics now.
      this.publishSnapshotTelemetry(this.state.snapshot);
    }
    await this.publishCommands(this.state.binding.cwd || config.cwd);
    if (this.isAborted) return;
    this.emit({ type: "session.ready", requestId, sessionId: this.sessionId });
    if (this.state.binding.allowShell && this.adapter.shell) this.shellNotice("shell-enabled", "Shell input is on");
    if (this.state.outcome === "active") {
      this.state.connected = true;
      // Before the live loop: it must know whether approvals are on when it first sees a blocked agent.
      await this.approvals.initialPoll();
      if (this.isAborted) return;
      // Live loop's initial reconcile emits `session.usage` / `session.metrics` after `session.ready`,
      // once Paseo's AgentManager has attached its live subscriber.
      this.live.start();
    }
    if (live.length) this.replayLive(live);
  }

  /**
   * Paseo titles an imported chat from the first user message in the replayed history and from nothing else a plugin
   * can set, so a history without one leaves the tab blank. This row supplies it: its first line is the title.
   */
  private async importTitleRow(transcriptTitle?: string): Promise<Extract<ProviderEvent, { type: "timeline.item" }>> {
    const { terminalId, agentName } = this.state.binding;
    let agent: AgentInfo | undefined;
    // The name is cosmetic: an unreadable pane list falls back to what the binding already knows.
    try { agent = (await this.deps.listAgents(this.signal, { includeShells: true })).find((candidate) => candidate.terminal_id === terminalId); }
    catch { agent = undefined; }
    // Skip live terminal titles on plain shell panes so preexec/PROMPT_COMMAND strings (which can include
    // command-line arguments or secrets) are not persisted into durable chat history.
    const isShellPane = Boolean(this.state.binding.allowShell || this.state.binding.occupant?.shell || (agent && !agent.agent));
    const title = chatTitle({
      terminalTitle: isShellPane ? undefined : (agent?.terminal_title_stripped ?? agent?.terminal_title),
      transcriptTitle,
      agentName: agent?.name ?? agentName,
      harnessLabel: this.adapter.label,
      paneId: agent?.pane_id,
    });
    return { type: "timeline.item", sessionId: this.sessionId, item: { id: `herdr-import-title:${terminalId}`, type: "user_message",
      text: `${title}\n(Title added by the Herdr plugin on import. Nothing was sent to the pane.)` } };
  }

  /**
   * Refuse a prompt whose text can never be typed, without failing the conversation: a `failed` result makes Paseo mark
   * the chat as errored. The turn completes empty, and an `error` row (shown in the app and in `paseo logs`) says why.
   */
  refusePrompt(clientMessageId: string, message: string): void {
    this.flushHistory();
    this.emit({ type: "timeline.item", sessionId: this.sessionId, item: { id: `herdr-refused:${clientMessageId}`, type: "error", message } });
    this.emit({ type: "session.prompt_result", sessionId: this.sessionId, clientMessageId, result: { type: "completed" } });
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
      description: `${kept ? "The input box was not cleared, and the text in it may not be your message." : "If the message was not sent, it may still be in the input box."} To remove it, clear the input box in the terminal (Herdr screen, then ⋯, then Open in terminal).`,
    } });
  }

  prompt(prompt: ProviderPrompt): Promise<void> { return this.prompts.prompt(prompt); }
  interrupt(requestId: string): Promise<void> { return this.prompts.interrupt(requestId); }
  configure(requestId: string, changes: ProviderConfigChanges): Promise<void> { return this.config.configure(requestId, changes); }
  close(): void {
    this.controller.abort();
    if (this.historyTimer) clearTimeout(this.historyTimer);
    this.historyTimer = null;
    this.heldRows = null;
    this.pendingHistory = null;
    this.config.close();
    this.approvals.close();
    this.state.generation++;
    this.live.stop();
    this.state.reader?.close();
    this.state.reader = null;
    this.state.pending = null;
    this.state.pendingSteers = [];
    this.state.tracker.close();
  }

  /** Raise the shell notice: text typed in this conversation runs as commands. */
  private shellNotice(id: string, title: string): void {
    const shell = this.adapter.shell;
    if (!shell) return;
    this.emit({ type: "session.notice", sessionId: this.sessionId, notice: { id, severity: "warning", title, description: shell.notice } });
  }

  /** The notice shown with every prompt delivered to a shell. */
  shellPromptNotice(): void { this.shellNotice("shell-prompt", "Prompt text runs as shell commands."); }

  /**
   * Turn shell input on or off for this binding and persist it. Off: the next validation freezes a conversation bound to a
   * shell (as without the flag). On: allowed unless the pane is bound to an agent; a read-only conversation keeps the flag
   * for when it is reopened. Turning it on records `epoch`, the plugin setting's enable epoch the caller just read; the
   * opt-in is valid only while the setting still holds that epoch. Returns whether the change acts on this live conversation now.
   */
  setAllowShell(enabled: boolean, epoch?: number): { applied: boolean } {
    const binding = this.state.binding;
    if (enabled && epoch === undefined) throw new Error("Turning shell input on needs the plugin setting's enable epoch");
    if (enabled && !this.adapter.shell) throw new Error(`${this.adapter.label} conversations cannot take shell input`);
    if (enabled && this.state.outcome === "active" && binding.occupant && !binding.occupant.shell) {
      throw new Error("This conversation is bound to an agent, not a plain shell; shell input cannot be turned on for it");
    }
    const wasOn = binding.allowShell === true;
    if (wasOn === enabled && (!enabled || binding.allowShellEpoch === epoch)) return { applied: this.state.outcome === "active" };
    if (enabled) { binding.allowShell = true; binding.allowShellEpoch = epoch; } else { delete binding.allowShell; delete binding.allowShellEpoch; }
    this.persist();
    if (this.state.outcome !== "active") return { applied: false };
    if (enabled) { if (!wasOn) this.shellNotice("shell-enabled", "Shell input is on"); }
    // Off: freeze now, not at the next poll. This bumps the generation, so a prompt already being delivered stops before its write.
    else if (binding.occupant?.shell) this.freeze("Shell input is turned off", "Shell input is turned off for this conversation; no input will be sent to the shell.");
    void this.live.reconcile();
    return { applied: true };
  }

  get shellUncertain(): boolean { return this.shellUncertainFlag; }
  markShellUncertain(): void { this.shellUncertainFlag = true; }
  /** The user checked the terminal after an unconfirmed shell delivery: shell input may continue. Returns whether anything was blocked. */
  acknowledgeShell(): boolean {
    const was = this.shellUncertainFlag;
    this.shellUncertainFlag = false;
    return was;
  }

  /** The gate as read now: null when revoked while the conversation was closed or the setting is off or has no epoch, `"unknown"` when the setting could not be read. */
  private async shellGate(): Promise<ShellGate> {
    if (this.chatShellRevoked()) return null;
    try { return (await this.deps.shellEpoch?.()) ?? null; } catch { return "unknown"; }
  }

  /**
   * What a gate reading means for this binding. A binding is armed only by the epoch it opted in under; a missing epoch on
   * either side is flag-off. `revoke`: the setting was read and is off or holds another epoch. `unknown`: it could not be read
   * (or not yet): input is refused, but the opt-in is kept, because a failed read says nothing about the setting.
   */
  private gateVerdict(gate: ShellGate): "open" | "revoke" | "unknown" {
    if (gate === "unknown") return "unknown";
    return gate !== null && this.state.binding.allowShellEpoch === gate ? "open" : "revoke";
  }

  /** True while the last validation could not read the plugin setting: shell input is refused, but it was not turned off and no opt-in was forgotten. */
  shellSettingUnreadable = false;

  /** True when this chat's flag was turned off through `herdr.chat.allow-shell` while it was closed (the plugin setting may still be on). */
  private chatShellRevoked(): boolean {
    const agentId = this.paseoAgentId;
    return Boolean(agentId && this.deps.shellRevoked?.(agentId));
  }

  /**
   * Cut the shell opt-in off for good: forget the persisted flag and its epoch (turning the setting back on re-arms nothing) and freeze.
   * `cause` names what was turned off in the notice: only this chat's flag, or the plugin setting.
   */
  private revokeShell(cause: "chat" | "setting"): void {
    const binding = this.state.binding;
    if (binding.allowShell || binding.allowShellEpoch !== undefined) {
      delete binding.allowShell;
      delete binding.allowShellEpoch;
      this.persist();
    }
    if (binding.occupant?.shell) this.freeze("Shell input is turned off", `Shell input is turned off ${cause === "chat" ? "for this conversation" : "in the Herdr plugin settings"}; no input will be sent to the shell.`);
  }

  /** The conversation is the one that admitted the prompt and its flag is still on. The kill switch and every revocation clear the flag and bump the generation synchronously, so this sees them. */
  private shellFlagOn(generation: number): boolean {
    return this.current(generation) && this.state.outcome === "active" && this.state.binding.allowShell === true;
  }

  /**
   * Synchronous last look before a shell write, no I/O: {@link shellFlagOn} and the cached plugin setting still holds the
   * binding's epoch. A closed or foreign epoch revokes; an unreadable (or not yet read) setting only refuses.
   */
  shellAllowedNow(generation: number): boolean {
    if (!this.shellFlagOn(generation)) return false;
    const cached = this.deps.shellEpochNow;
    if (!cached) return true;
    const verdict = this.gateVerdict(cached());
    if (verdict === "revoke") this.revokeShell("setting");
    return verdict === "open";
  }

  /** Async check before the first shell write: a fresh read of the plugin setting says the binding's opt-in is still valid, then {@link shellAllowedNow}. */
  async shellStillAllowed(generation: number): Promise<boolean> {
    if (!this.shellFlagOn(generation)) return false;
    const verdict = this.gateVerdict(await this.shellGate());
    if (verdict === "revoke" && this.current(generation)) this.revokeShell(this.chatShellRevoked() ? "chat" : "setting");
    return verdict === "open" && this.shellAllowedNow(generation);
  }

  /** Refresh terminal, native session, foreground leader and process-local nonce. */
  async validateAgent(moveRetry = false, seq = ++this.validationSeq): Promise<AgentInfo | null> {
    const generation = this.state.generation;
    // The plugin setting is the global kill switch: closed, every binding counts as flag-off, persisted ones included. A
    // persisted flag with no epoch (stored before epochs existed) or an epoch the setting no longer holds is flag-off too.
    let settingUnreadable = false;
    if (this.state.binding.allowShell && this.adapter.shell) {
      const verdict = this.gateVerdict(await this.shellGate());
      if (verdict === "revoke") {
        if (!this.current(generation)) return null;
        this.revokeShell(this.chatShellRevoked() ? "chat" : "setting");
      }
      settingUnreadable = verdict === "unknown";
    }
    this.shellSettingUnreadable = settingUnreadable;
    // Only a binding that opted in lists plain shell panes; everything else sees `agent.list` exactly as it always did.
    const shell = this.state.binding.allowShell && this.adapter.shell ? this.adapter.shell : null;
    if (this.state.binding.occupant?.shell && !shell) {
      this.freeze("Shell input is turned off", "Shell input is turned off for this conversation; no input will be sent to the shell.");
      return null;
    }
    const agents = await (shell ? this.deps.listAgents(this.signal, { includeShells: true }) : this.deps.listAgents(this.signal));
    if (!this.current(generation) || this.state.outcome !== "active") return null;
    const binding = this.state.binding;
    let agent = agents.find((candidate) => candidate.terminal_id === binding.terminalId);
    const nativeRef = this.adapter.binding === "native-ref";
    const awaitingLazyRef = this.lazySessionRef && binding.sessionRef === null;
    const reportedRef = agent ? sessionRefOf(agent) : null;
    if (agent && (!adapterAcceptsKind(this.adapter, agent.agent) || (nativeRef && !awaitingLazyRef && !sameRef(reportedRef, binding.sessionRef)))) {
      const changedSession = adapterAcceptsKind(this.adapter, agent.agent) && nativeRef && !sameRef(reportedRef, binding.sessionRef);
      this.freeze(changedSession ? "The native session changed" : "The bound agent was replaced",
        changedSession ? "The old conversation is frozen. Open Import session, choose the Herdr provider and import the current native conversation separately. Do not import it through the native provider: that creates a second process." : "The bound foreground agent changed; no input will be sent to its replacement.");
      return null;
    }
    // First validation of a binding (an import or bind never validated): new-work routing decides the adapter.
    // An existing occupant binding keeps `adapterAcceptsKind`, so a saved fallback chat survives a later detection.
    if (agent && !binding.occupant && this.deps.routesNewWork && !this.deps.routesNewWork(agent.agent)) {
      this.freeze(`This pane is handled by another provider`,
        `Herdr detects ${agent.agent ? `a ${agent.agent} agent` : "another agent"} in this pane, so ${this.adapter.label} will not drive it. This conversation is read-only; import the pane again to use the matching provider.`);
      return null;
    }
    if (!agent) {
      // Recovery by native ref only exists for native-ref bindings with a known ref; a null ref cannot disambiguate panes.
      const matches = nativeRef && binding.sessionRef !== null
        ? agents.filter((candidate) => adapterAcceptsKind(this.adapter, candidate.agent) && sameRef(sessionRefOf(candidate), binding.sessionRef))
        : [];
      // Recovery never trusts a native path alone; require retained process evidence below.
      if (matches.length !== 1 || !binding.occupant) {
        this.freeze(`${this.adapter.label} agent unavailable`, "The bound agent is no longer present or recovery is ambiguous; this conversation is read-only.");
        return null;
      }
      agent = matches[0];
    }
    if (nativeRef && !binding.sessionRef && !this.lazySessionRef) {
      this.freeze("History unavailable", "This agent has no readable native history; the conversation is read-only.");
      return null;
    }
    let result: PaneProcessInfoResult;
    try {
      result = PaneProcessInfoResultSchema.parse(await this.deps.request("pane.process_info", { pane_id: agent.pane_id }, { signal: this.signal }));
    } catch (error) {
      // A shell binding reads a failed process lookup as "unknown": prompts are refused and no turn ends early.
      if (shell && binding.occupant?.shell && !this.isAborted) return this.shellUnknown(agent, seq);
      throw error;
    }
    if (!this.current(generation) || this.state.outcome !== "active") return null;
    const process = result.process_info;
    const pid = process.foreground_process_group_id;
    if (process.pane_id !== agent.pane_id) {
      // Herdr resolves an old pane id to its new location after a move. The move
      // can happen between agent.list and process_info; re-read both identities
      // instead of treating an alias response as a replaced process.
      if (!moveRetry) return this.validateAgent(true, seq);
      // A newer commit already proved the pane reachable: this older observation must not mark it disconnected.
      if (seq < this.committedSeq) return this.committed;
      this.state.connected = false;
      this.state.tracker.observeConnectivityLost();
      return null;
    }
    // The plugin setting could not be read: nothing is committed or ended, prompts are refused, and the opt-in is kept.
    if (shell && settingUnreadable) return this.shellUnknown(agent, seq);
    // A shell binding (or a first validation that finds an idle shell under the flag) takes the shell path; anything else is the agent path.
    const firstForeground = shell && !binding.occupant ? await checkedShellForeground(shell, process) : null;
    if (firstForeground !== null && (!this.current(generation) || this.state.outcome !== "active")) return null;
    if (shell && (binding.occupant?.shell || firstForeground === "idle")) {
      return this.validateShell(agent, process, seq, generation, firstForeground);
    }
    // A flagged binding to a pane with no detected agent is meant for a shell: anything but an idle prompt is not it,
    // and must not be bound as an "agent" (the foreground program, e.g. `vim`) with shell input switched on.
    if (shell && !binding.occupant && !agent.agent) {
      if (firstForeground === "unknown") return this.shellUnknown(agent, seq);
      this.freeze("The shell is not at an idle prompt", "Shell input needs the shell at an idle prompt when the conversation opens; another program holds the pane's foreground. Open the conversation again once the command has finished.");
      return null;
    }
    if (!pid || !this.adapter.isOccupant(process)) {
      this.freeze("The bound agent was replaced", "The foreground process is not the bound harness; input is disabled.");
      return null;
    }
    const previous = binding.occupant;
    if (previous && (previous.pid !== pid || previous.tty !== (process.tty ?? null))) {
      this.freeze("The bound agent was replaced", "The foreground process identity changed; no input will be sent to the replacement.");
      return null;
    }
    const identity = await this.adapter.inspectInput({ pid, ref: binding.sessionRef,
      pane: { paneId: agent.pane_id, terminalId: agent.terminal_id, process } }, this.signal);
    if (!this.current(generation) || this.state.outcome !== "active") return null;
    if (identity.pid !== pid || (previous && previous.instanceId !== identity.instanceId)) {
      this.freeze("The bound agent was replaced", "The process-local input identity changed; no input will be sent to the replacement.");
      return null;
    }
    return this.commitValidated(agent, process, { pid, tty: process.tty ?? null, instanceId: identity.instanceId }, seq);
  }

  /** A failed or unreadable process lookup for a shell binding: status `unknown`, nothing committed, nothing ended. */
  private shellUnknown(agent: AgentInfo, seq: number): AgentInfo {
    // A late, older validation must not overwrite the status a newer one committed.
    if (seq >= this.committedSeq) this.state.status = "unknown";
    // The tracker's own counters, never the listing's synthetic ones: moving them backwards would read the next real observation as an advance.
    return { ...agent, agent_status: "unknown", state_change_seq: this.shellTrack.seq, completion_seq: this.shellTrack.completion };
  }

  /**
   * Validation of a shell binding. The occupant is the shell itself (pid = Herdr's `shell_pid`, start time from `ps`):
   * the shell exiting, being replaced by another program or by another process freezes it. Idle = the shell owns the foreground;
   * working = a child owns it. Anything unreadable is `unknown`, which rejects prompts and ends nothing.
   */
  private async validateShell(agent: AgentInfo, process: PaneProcessInfo, seq: number, generation: number, known: ShellForeground | null = null): Promise<AgentInfo | null> {
    const shell = this.adapter.shell!;
    const binding = this.state.binding;
    const previous = binding.occupant;
    const shellPid = process.shell_pid ?? null;
    const replaced = (description: string) => { this.freeze("The bound shell was replaced", description); return null; };
    if (agent.agent) return replaced(`Herdr now detects ${agent.agent} in this pane, so it is no longer a plain shell; no input will be sent.`);
    if (!shellPid) return replaced("The bound shell has exited; no input will be sent.");
    if (previous && (previous.pid !== shellPid || previous.tty !== (process.tty ?? null))) {
      return replaced("The pane's shell process changed; no input will be sent to the replacement.");
    }
    // `idle` needs `ps` to agree that the shell is alone in its group; it also sees the root processes Herdr hides.
    const foreground = known ?? await checkedShellForeground(shell, process);
    if (!this.current(generation) || this.state.outcome !== "active") return null;
    if (foreground === "exec") return replaced("The shell's process now runs another program; no input will be sent to it.");
    if (foreground === "unknown") return this.shellUnknown(agent, seq);
    let identity: { pid: number; instanceId: string };
    try {
      identity = await this.adapter.inspectInput({ pid: shellPid, ref: null,
        pane: { paneId: agent.pane_id, terminalId: agent.terminal_id, process } }, this.signal);
    } catch (error) {
      // `ps` failing means the identity cannot be checked, never that the shell was replaced. Before the first commit it fails the open.
      if (!previous) throw error;
      return this.isAborted ? null : this.shellUnknown(agent, seq);
    }
    if (!this.current(generation) || this.state.outcome !== "active") return null;
    if (identity.pid !== shellPid || (previous && previous.instanceId !== identity.instanceId)) {
      return replaced("The shell's start time changed, so it is a different process; no input will be sent to it.");
    }
    if (!previous) this.state.tracker.setEvidenceMode("process");
    const track = this.shellTrack;
    const status = foreground === "idle" ? "idle" : "working";
    // The tracker moves only for the observation that commits: an older validation that finished late must not flip it.
    const observe = (): AgentInfo => {
      if (track.status !== status) {
        if (track.status !== null) { track.seq++; if (status === "idle") track.completion++; }
        track.status = status;
      }
      return { ...agent, agent_status: status, state_change_seq: track.seq, completion_seq: track.completion };
    };
    return this.commitValidated(observe, process, { pid: shellPid, tty: process.tty ?? null, instanceId: identity.instanceId, shell: true }, seq);
  }

  /**
   * Commit a validated observation. A validation that started earlier but finished after a later one must not move the
   * claim or state back: it returns what the later one committed (the session is still active here, so that commit did not freeze it).
   */
  private commitValidated(observed: AgentInfo | (() => AgentInfo), process: PaneProcessInfo, occupant: NonNullable<Binding["occupant"]>, seq: number): AgentInfo | null {
    const binding = this.state.binding;
    const previous = binding.occupant;
    if (seq < this.committedSeq) return this.committed;
    this.committedSeq = seq;
    const agent = typeof observed === "function" ? observed() : observed;
    if (this.deps.claimPane && !this.deps.claimPane(agent.terminal_id)) {
      this.freeze(`This ${this.adapter.label} agent is already open in another conversation`,
        "This conversation is read-only; the other conversation keeps control of the running agent.");
      return null;
    }
    const moved = binding.terminalId !== agent.terminal_id || this.state.paneId !== agent.pane_id;
    const reportedRef = sessionRefOf(agent);
    const adoptedRef = this.lazySessionRef && binding.sessionRef === null && reportedRef !== null;
    if (adoptedRef) binding.sessionRef = reportedRef;
    binding.occupant = occupant;
    binding.terminalId = agent.terminal_id;
    this.state.paneId = agent.pane_id;
    this.state.process = process;
    this.state.status = agent.agent_status;
    if (!previous || moved || adoptedRef) this.persist();
    if (moved) this.live.paneChanged();
    this.committed = agent;
    return agent;
  }

  freeze(title: string, description: string): void {
    if (this.isAborted || this.state.outcome === "readonly") return;
    this.state.outcome = "readonly";
    this.state.connected = false;
    this.state.generation++;
    this.state.tracker.bindingLost(description);
    this.state.pending = null;
    this.state.pendingSteers = [];
    this.live.stop();
    this.state.reader?.close();
    this.state.reader = null;
    this.approvals.withdrawAll(title);
    this.emit({ type: "session.notice", sessionId: this.sessionId, notice: {
      id: "history-or-agent-unavailable", severity: "warning", title, description,
    } });
  }

  private applyEffect(effect: TurnEffect): void {
    if (effect.type === "turn") {
      this.live.observeTurn(effect.turnId, effect.state);
      this.emit({ type: "session.turn", sessionId: this.sessionId, turnId: effect.turnId, state: effect.state,
        ...(effect.error ? { error: { message: effect.error } } : {}) });
    } else if (effect.type === "prompt_failed") {
      this.emit({ type: "session.prompt_result", sessionId: this.sessionId, clientMessageId: effect.clientMessageId,
        result: { type: "failed", error: { message: effect.message } } });
    } else if (effect.type === "prompt_accepted" || effect.type === "prompt_uncertain") {
      this.emit({ type: "session.prompt_result", sessionId: this.sessionId, clientMessageId: effect.clientMessageId,
        result: { type: "turn", turnId: effect.turnId } });
      if (effect.type === "prompt_uncertain") this.emit({ type: "session.notice", sessionId: this.sessionId,
        notice: { id: "prompt-uncertain", severity: "warning", title: "Prompt delivery is uncertain",
          description: `${effect.message ? `${effect.message}${/[.!?]$/.test(effect.message) ? "" : "."} ` : ""}The prompt may still reach the agent; it was not resubmitted. Check the attached terminal.` } });
    } else if (effect.type === "notice") {
      // With approvals on, the cards replace the "needs approval in the terminal" notice; dismissals always pass.
      if (effect.id === "blocked" && !effect.dismissed && this.approvals.enabled === "on") return;
      this.emit({ type: "session.notice", sessionId: this.sessionId, notice: {
        ...effect, ...(effect.id === "blocked" ? { description: this.blockedDescription() } : {}),
      } });
    }
  }

  /** Resolve backend-aware attach instructions for the fallback blocked-approval notice. */
  private blockedDescription(): string {
    const hint = this.adapter.blockedHint;
    if (!hint.includes("herdr agent attach <target>")) return hint;
    const { terminalId, herdrSession, agentName } = this.state.binding;
    let cmd: string | null = null;
    if (terminalId.startsWith("hc:") && terminalId.length > 3) {
      cmd = `herdr-core attach ${terminalId.slice(3)}`;
    } else if (terminalId.startsWith("tmux:") && terminalId.length > 5) {
      cmd = `tmux select-pane -t ${terminalId.slice(5)}`;
    } else if (terminalId.startsWith("rex:") && terminalId.length > 4) {
      cmd = `rex --autostart=false block focus ${terminalId.slice(4)}`;
    } else {
      const target = agentName ?? this.state.paneId ?? (terminalId || null);
      if (target) cmd = attachCommand(herdrSession, target);
    }
    return cmd ? hint.replace("herdr agent attach <target>", cmd) : hint;
  }
}
export function messageOf(error: unknown): string { return error instanceof Error ? error.message : String(error); }
