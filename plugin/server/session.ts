import type { ProviderConfigChanges, ProviderConfigState, ProviderEvent, ProviderPrompt, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { HarnessAdapter, PaneObservation, QuotaSnapshot, TranscriptSnapshot } from "./harness/types.js";
import type { AgentInfo, AgentSessionRef } from "./backend/protocol.js";
import { chatTitle, terminalTitleOf } from "../shared/labels.js";
import { capSubmittedMessages, MAX_SUBMITTED_MESSAGES, persistenceOf, sameRef, type Binding } from "./binding.js";
import { diffTimeline, emptyTimelineState, seedTimeline, type TimelineEntry, type TimelineRow } from "./timeline.js";
import { compactTimelineSnapshot } from "./compact-timeline.js";
import { TurnTracker, type TurnEffect } from "./turns.js";
import { PromptController } from "./prompt.js";
import { LiveSession } from "./live-session.js";
import { attachHint } from "./backend/attach.js";
import { PaneProcessInfoResultSchema } from "./backend/protocol.js";
import { remoteHostOf } from "../shared/remote.js";
import { ConfigController } from "./config.js";
import { ApprovalController } from "./approvals.js";
import { MUX_BIND_OPTION, MUX_ORIGIN_OPTION, MUX_RESUME_OPTION, MUX_WORKSPACE_OPTION } from "../shared/model.js";
import { MetadataMirror } from "./metadata-mirror.js";
import { formatPendingSteerWireText } from "../shared/pending-steers.js";
import {
  BIND_HISTORY_FALLBACK_MS,
  CONFIG_ANNOUNCE_DELAY_MS,
  buildMuxAgentMetadata,
  canConfigureModel,
  canConfigureThinking,
  capabilitiesFor,
  messageOf,
  originOptionValue,
  type SessionDeps,
  type SessionState,
} from "./session-types.js";
import { SessionTelemetry } from "./session-telemetry.js";
import { SessionValidator } from "./session-validation.js";
import { applyTurnEffect, discardRestoredPromptForSession } from "./session-effects.js";
import { setSettledWorkingHead } from "./settled-head.js";
import { applyTerminalOverlayState, clearSoftSlashTimer } from "./slash-commands.js";
import { closeTerminalOverlayForSession } from "./close-panel.js";
import { SendNowController } from "./send-now.js";
import { GoalMode } from "./goal-mode.js";
import { ChatResume } from "./resume-chat.js";
import { OpeningNotices } from "./opening-notices.js";
import type { SendNowResult } from "../shared/pending-steers.js";
import type { ChatClosePanelOutput } from "../shared/close-panel.js";
import { annotateSubagentToolItems, SubsessionManager } from "./subsessions.js";
import { discoverProviderCommands } from "./provider-commands.js";
import { createLogger } from "./log.js";
import { observability } from "./observability.js";

const log = createLogger("session");
const transcriptLog = createLogger("transcript");

export interface FreezeMeta {
  reason?: string;
  paneId?: string | null;
  prevPid?: number | null;
  nextPid?: number | null;
  ttyChanged?: boolean;
  instanceChanged?: boolean;
  refChanged?: boolean;
  hasRef?: boolean;
}

function inferFreezeReason(title: string): string {
  if (title === "The bound agent was restarted") return "agent_restarted";
  if (title === "The native session changed") return "session_changed";
  if (title === "The bound agent was replaced") return "agent_replaced";
  if (title === "Remote pane cannot be validated locally") return "remote_unsupported";
  if (title === "History unavailable") return "transcript_unresolvable";
  if (title === "The native conversation branched") return "conversation_branched";
  if (title.endsWith("agent unavailable")) return "agent_unavailable";
  if (title.includes("already open in another conversation")) return "already_claimed";
  if (title.includes("transcript is too large")) return "transcript_oversized";
  if (title.includes("transcript cannot be read safely")) return "transcript_unsafe";
  return "unknown";
}

export class MuxHarnessSession {
  readonly state: SessionState;
  readonly controller = new AbortController();
  private readonly prompts: PromptController;
  readonly live: LiveSession;
  readonly config: ConfigController;
  readonly approvals: ApprovalController;
  private readonly sendNow = new SendNowController(this);
  readonly goal = new GoalMode(this, () => this.syncAgentMetadata());
  readonly subsessions: SubsessionManager;
  /** Resumes a reopened chat's native session in a new pane (see {@link ChatResume}). */
  readonly resume: ChatResume;
  private readonly telemetry: SessionTelemetry;
  private readonly validator: SessionValidator;
  /** This session launched its agent (create path), so its open is not an import. */
  private launchedHere = false;
  /** A carried-over model the launch left out (`LaunchResult.omittedModel`), told while opening. */
  private omittedModel: string | undefined;
  /** Bind path: live timeline/subsession events held back until the replayed history has been sent. */
  private heldEvents: ProviderEvent[] | null = null;
  /** Model and thinking Paseo opened this chat with, until {@link announceConfig} compared them with the real ones. */
  private recordedConfig: Pick<ProviderSessionConfig, "model" | "thinkingOption"> | null = null;
  private announceTimer: NodeJS.Timeout | null = null;
  private readonly openingNotices = new OpeningNotices((event) => this.emit(event));
  private historyTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingHistory: TimelineRow[] | null = null;
  /** Paseo's id for this agent (from the provider env at open); lets management RPCs reach the live session. */
  paseoAgentId: string | null = null;
  /** The command list last sent to Paseo, and what it was read for: the chat's folder and its transcript's listing. */
  private commandsSent = "";
  private commandsCwd: string | null = null;
  private commandsListing: TranscriptSnapshot["commands"];
  private commandsRead = 0;
  /** `agent.metadata.mux` mirror; armed once `session.opened` has been sent, so Paseo has the agent by then. */
  private readonly metadata: MetadataMirror;
  private metadataArmed = false;
  /** True once post-validation initial setup (`config.initialRead` + validated `muxOrigin`) has run. */
  private initialValidated = false;
  /** The bound session and process {@link persist} last saw. */
  private savedIdentity = "";
  /** Live view of this session's pane; it follows terminal and pane moves. */
  readonly observation: PaneObservation;

  constructor(readonly sessionId: string, binding: Binding, readonly deps: SessionDeps) {
    this.metadata = new MetadataMirror({
      agentId: () => this.paseoAgentId,
      ...(deps.getPaseo ? { getPaseo: deps.getPaseo } : {}),
      ...(deps.metadataRetryBaseMs !== undefined ? { retryBaseMs: deps.metadataRetryBaseMs } : {}),
    });
    const lazyNoRef = deps.adapter.sessionRefTiming === "lazy" && binding.sessionRef === null;
    this.state = {
      binding, paneId: null, process: null, locator: null, reader: null, timeline: emptyTimelineState(), snapshot: null,
      outcome: "active", connected: false, status: "unknown", generation: 0, admitting: false,
      pending: null, uncorrelatedPrompts: [], pendingSteers: [], turnBaselineEndId: null, workingSeen: false, staleWorking: null, settledWorkingHead: null,
      discoveredCommands: [], terminalOverlay: "closed", backgroundShellCount: null, backgroundTaskCount: null,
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
    this.subsessions = new SubsessionManager(this);
    this.telemetry = new SessionTelemetry(this);
    this.validator = new SessionValidator(this, {
      originOptionValue: () => this.originOptionValue(),
      syncAgentMetadata: () => this.syncAgentMetadata(),
    });
    this.resume = new ChatResume(this, {
      validate: () => this.validator.validateOnOpen(),
      awaitLaunchedInput: (paneId) => this.awaitLaunchedInput(paneId),
      syncAgentMetadata: () => this.syncAgentMetadata(),
    });
  }
  get adapter(): HarnessAdapter { return this.deps.adapter; }
  /** True for native-ref adapters whose backend `agent_session` may arrive lazily after launch (e.g. on turn 1). */
  get lazySessionRef(): boolean { return this.adapter.sessionRefTiming === "lazy"; }
  get signal(): AbortSignal { return this.controller.signal; }
  get isAborted(): boolean { return this.signal.aborted; }
  get capabilities(): readonly string[] { return capabilitiesFor(this.adapter); }
  get compactTimeline(): boolean { return this.deps.compactTimeline !== false; }
  /** Apply Mode A timeline compaction (when enabled/negotiated) and retain admitted `childSessionId` links. */
  transformSnapshot(snapshot: TranscriptSnapshot): TranscriptSnapshot {
    const activeCapabilities = this.deps.negotiatedCapabilities ?? this.capabilities;
    const compacted =
      this.compactTimeline && activeCapabilities.includes("timeline.plugin")
        ? compactTimelineSnapshot(snapshot, { cwd: this.state.binding.cwd || undefined })
        : snapshot;
    return annotateSubagentToolItems(compacted, this.subsessions.rootChildLinks);
  }
  current(generation: number): boolean { return !this.isAborted && this.state.generation === generation; }
  emit(event: ProviderEvent): void {
    if (this.isAborted) return;
    this.openingNotices.note(event);
    if (
      this.heldEvents &&
      (event.type === "timeline.item" || ("sessionId" in event && event.sessionId !== this.sessionId))
    ) {
      this.heldEvents.push(event);
    } else {
      this.deps.emit(event);
    }
  }
  /** Called after every accepted transcript snapshot: terminal-made model/thinking/usage and live sub-agent changes surface here. */
  onSnapshot(previous: TranscriptSnapshot | null, snapshot: TranscriptSnapshot): void {
    this.config.onSnapshot(previous, snapshot);
    this.publishSnapshotTelemetry(snapshot);
    this.goal.sync();
    this.subsessions.onParentSnapshot(this.state.locator, snapshot);
    if (this.commandsCwd !== null && snapshot.commands && snapshot.commands !== this.commandsListing) {
      void this.publishCommands(this.commandsCwd);
    }
  }

  /** Re-diff the current parent snapshot so newly linked live `childSessionId` values upsert parent `sub_agent` cards. */
  refreshParentSubagentItems(): void {
    const snap = this.state.snapshot;
    if (!snap || this.isAborted || this.state.outcome !== "active") return;
    const updated: Array<{ id: string; entry: TimelineEntry }> = [];
    const rows = diffTimeline(this.transformSnapshot(snap), this.state.timeline, this.state.binding.submittedMessages, {
      onEntry: (id, entry) => { updated.push({ id, entry }); },
    });
    for (const row of rows) {
      this.emit({ type: "timeline.item", sessionId: this.sessionId, item: row.item, timestamp: row.timestamp });
    }
    for (const { id, entry } of updated) this.state.timeline.set(id, entry);
  }

  /** Re-read passive quota (or apply a freshly fetched snapshot or concise error) and push updated `session.metrics` immediately. */
  refreshQuotaMetrics(quota?: QuotaSnapshot | null, options?: { error?: string | null }): void {
    this.telemetry.refreshQuotaMetrics(quota, options);
  }

  /** Emit deduped `session.usage` (context window meter) and optional `session.metrics` (model/thinking/context/quota popover). */
  publishSnapshotTelemetry(snapshot: TranscriptSnapshot | null, explicitQuota?: QuotaSnapshot | null): void {
    this.telemetry.publishSnapshotTelemetry(snapshot, explicitQuota);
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
        ...(this.sendNow.available ? { canSendNow: true } : {}),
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

  /**
   * Advertise harness slash commands & skills to Paseo's composer `/` autocomplete: on open, and again when the
   * transcript lists other ones. Paseo keeps the latest list; an unchanged one is not re-sent.
   */
  private async publishCommands(cwd: string): Promise<void> {
    if (this.isAborted) return;
    this.commandsCwd = cwd;
    this.commandsListing = this.state.snapshot?.commands;
    const read = ++this.commandsRead;
    const remote = remoteHostOf(this.state.paneId ?? "") !== null || remoteHostOf(this.state.binding.terminalId) !== null;
    const found = await discoverProviderCommands(this.adapter, cwd, this.deps.host, {
      ...(this.commandsListing ? { session: this.commandsListing } : {}),
      ...(remote ? { remote } : {}),
    });
    // A read started later knows more.
    if (!found || this.isAborted || read !== this.commandsRead) return;
    this.state.discoveredCommands = found.listed;
    const sent = JSON.stringify(found.commands);
    if (found.commands.length === 0 || sent === this.commandsSent) return;
    this.commandsSent = sent;
    this.emit({ type: "session.commands", sessionId: this.sessionId, commands: found.commands });
  }
  persist(): void {
    if (Object.keys(this.state.binding.submittedMessages).length > MAX_SUBMITTED_MESSAGES) {
      this.state.binding.submittedMessages = capSubmittedMessages(this.state.binding.submittedMessages);
    }
    this.emit({ type: "session.persistence", sessionId: this.sessionId, persistence: persistenceOf(this.state.binding) });
    // Paseo saves persistence to its record of the chat only on some events, a config event among them. `/clear` reads
    // that record to learn which conversation the chat owns (`origin-owner.ts`), so a new identity is saved at once.
    const identity = JSON.stringify([this.state.binding.sessionRef, this.state.binding.occupant]);
    if (identity === this.savedIdentity) return;
    this.savedIdentity = identity;
    const origin = this.initialValidated ? this.originOptionValue() : null;
    if (origin) this.config.publishProviderOptions({ [MUX_ORIGIN_OPTION]: origin });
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
    this.omittedModel = launched.omittedModel;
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
    await this.awaitLaunchedInput(launched.paneId);
    if (this.isAborted) return;
    // Paseo opens creates without history, so a resumed session's earlier conversation is re-sent as live rows.
    const resumed = (config.providerOptions?.[MUX_RESUME_OPTION] ?? null) !== null;
    try {
      await this.open(config, resumed ? "replay-live" : history, requestId);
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
      description: `The agent ${launched.agentName} is running in its terminal and keeps running if you close this conversation.${resumed ? " Earlier messages are shown with the time this conversation was opened." : ""}${attach ? ` Attach from a terminal with: ${attach}` : ""}`
        + (readonly ? ". This conversation is read-only." : ""),
    } });
  }

  /**
   * Launch paths only: give the adapter a bounded chance to see its input channel on the process it just launched before
   * the first validation records the occupant identity. Best effort: a failed read is unknown and `open` validates from
   * scratch either way, so this never freezes, binds or writes anything itself.
   */
  private async awaitLaunchedInput(paneId: string): Promise<void> {
    const wait = this.adapter.awaitLaunchedInput;
    if (!wait || remoteHostOf(paneId) !== null) return;
    try {
      const { process_info: process } = PaneProcessInfoResultSchema.parse(
        await this.deps.request("pane.process_info", { pane_id: paneId }, { signal: this.signal }),
      );
      const pid = process.foreground_process_group_id;
      if (process.foreground_unknown || !pid || !this.adapter.isOccupant(process)) return;
      await wait.call(this.adapter, pid, this.signal);
    } catch {
      // Unknown: fall through to the normal open flow, which validates the binding with its own fresh reads.
    }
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
    this.config.seedInitialConfig(config, { seedMode: this.launchedHere });
    this.recordedConfig = { model: config.model, thinkingOption: config.thinkingOption };
    this.approvals.begin(config);
    this.paseoAgentId = config.env?.PASEO_AGENT_ID || null;
    if (this.state.pendingSteers.length === 0) this.clearPendingSteers(true);
    else this.publishPendingSteers();
    // An import replays a binding no occupant was ever validated for (discovery builds it that way), and is not
    // this session's own launch. Read before validation, which records the occupant; `importTitled` guards later
    // resumes of chats that never validated an occupant.
    const imported = history === "replay" && !this.launchedHere && !this.state.binding.occupant && !this.state.binding.importTitled;
    // Paseo replays history only for an import or a reopen, and keeps what an import says itself.
    if (history === "replay" && !imported) this.openingNotices.collect();
    let openValidation: { validated: boolean; disconnectReason?: string; disconnectReasonCode?: string } = { validated: false };
    const generation = this.state.generation;
    const emitOpened = () => {
      this.emit({ type: "session.opened", requestId, sessionId: this.sessionId, restoration: "core",
        capabilities: this.capabilities, persistence: persistenceOf(this.state.binding),
        cwd: this.state.binding.cwd || config.cwd, title: this.state.binding.agentName ?? config.title });
      this.metadataArmed = true;
      this.syncAgentMetadata();
    };
    const remote = (this.state.paneId !== null && remoteHostOf(this.state.paneId) !== null) || remoteHostOf(this.state.binding.terminalId) !== null;
    const locator = await this.adapter.resolveTranscript(this.state.binding.sessionRef, { cwd: this.state.binding.cwd, remote });
    if (!this.current(generation)) return;
    const persistedTitleRow = history === "replay" && this.state.binding.importTitle
      ? this.persistedImportTitleRow(this.state.binding.importTitle)
      : null;
    if (locator) {
      this.state.locator = locator;
      this.state.reader = this.adapter.openTranscript(locator);
      const snapshot = await this.state.reader.snapshot(this.signal);
      if (!this.current(generation)) return;
      this.state.snapshot = snapshot;
      this.state.turnBaselineEndId = snapshot.lastTurnEndId ?? null;
      const titleRow = persistedTitleRow ?? (imported && !snapshot.items.some((item) => item.type === "user_message" && item.text.trim())
        ? await this.importTitleRow(snapshot.title) : null);
      if (!this.current(generation)) return;
      if (titleRow && !persistedTitleRow && titleRow.item.type === "user_message") {
        this.state.binding.importTitled = true;
        this.state.binding.importTitle = { id: titleRow.item.id, text: titleRow.item.text };
      }
      if (history === "replay" || history === "replay-live") {
        await this.subsessions.prepareReplay(locator, snapshot);
      }
      if (!this.current(generation)) {
        this.subsessions.discardPrepared();
        return;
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
      if (!this.current(generation)) return;
      if (titleRow && !persistedTitleRow && titleRow.item.type === "user_message") {
        this.state.binding.importTitled = true;
        this.state.binding.importTitle = { id: titleRow.item.id, text: titleRow.item.text };
      }
      emitOpened();
      if (titleRow) this.emit(titleRow);
      // A lazy-ref adapter may legitimately have no `agent_session` until turn 1: stay active and wait for it.
      if (!(this.lazySessionRef && this.state.binding.sessionRef === null)) {
        const missingRef = this.state.binding.sessionRef === null;
        this.freeze(
          "History unavailable",
          missingRef
            ? "The terminal backend did not report a native session reference for this agent; the conversation is read-only. Install or reload the agent's session hook, then open a new chat from the Mux screen."
            : "This agent has no readable native history; the conversation is read-only.",
          { reason: missingRef ? "missing_session_ref" : "transcript_unresolvable" },
        );
      }
    }
    if (history === "replay") this.approvals.replay();
    if (this.state.outcome === "active") {
      openValidation = await this.validator.validateOnOpen();
    }
    this.resume.seal();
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
    // Paseo copies options into the draft of `/clear`; a session is never resumed twice from one pick.
    if ((config.providerOptions?.[MUX_RESUME_OPTION] ?? null) !== null) optionsPatch[MUX_RESUME_OPTION] = null;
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
      // The mode and model on the screen of a chat without messages go out before `session.ready` too: Paseo reads the
      // mode once and listens a few awaits later, and an unchanged config is not sent again.
      const agent = this.validator.committedAgent;
      if (agent) await this.config.refreshScreenConfigIfIdle(agent, generation, { opening: true });
      if (this.isAborted) return;
      // Before `session.ready`: Paseo replays what a session emits while opening, but then copies the pending permissions
      // and subscribes a few awaits later, so a card sent right after ready can fall in between and never show.
      // Also before the live loop: it must know whether approvals are on when it first sees a blocked agent.
      await this.approvals.initialPoll();
      if (this.isAborted) return;
    } else if (active) {
      this.state.connected = false;
    }
    if (history === "replay") this.subsessions.emitPreparedReplay();
    // Before `session.ready`: Paseo keeps a notice from the opening, but can miss one sent right after it.
    if (this.omittedModel) {
      this.emit({ type: "session.notice", sessionId: this.sessionId, notice: {
        id: "omitted-model", severity: "info", title: `${this.adapter.label} started without the old model name`,
        description: `The model name in its replies (${this.omittedModel}) may not be one it can be started with, so Mux did not pass it.`,
      } });
    }
    this.emit({ type: "session.ready", requestId, sessionId: this.sessionId });
    this.openingNotices.sendLater();
    if (active) {
      this.announceTimer = setTimeout(() => this.announceConfig(), CONFIG_ANNOUNCE_DELAY_MS);
      this.announceTimer.unref();
      // Live loop's initial reconcile emits `session.usage` / `session.metrics` after `session.ready`,
      // once Paseo's AgentManager has attached its live subscriber.
      this.live.start(
        openValidation.validated
          ? undefined
          : {
              initialDisconnectReason: openValidation.disconnectReason,
              initialDisconnectReasonCode: openValidation.disconnectReasonCode,
            },
      );
    }
    if (live.length || this.subsessions.hasPreparedReplay) this.replayLive(live);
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
      terminalTitle: isShellPane ? undefined : terminalTitleOf(agent),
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
    this.heldEvents = [];
    this.pendingHistory = rows;
    const delayMs = this.deps.bindHistoryDelayMs ?? BIND_HISTORY_FALLBACK_MS;
    this.historyTimer = setTimeout(() => this.flushHistory("fallback_timer"), delayMs);
  }

  /** Bind path: send the held history now (the host is subscribed). Idempotent; a no-op for other sessions. */
  flushHistory(source: "chat_ready" | "fallback_timer" = "chat_ready"): void {
    if (this.historyTimer) clearTimeout(this.historyTimer);
    this.historyTimer = null;
    const rows = this.pendingHistory;
    const held = this.heldEvents ?? [];
    this.pendingHistory = null;
    this.heldEvents = null;
    this.announceConfig();
    if (!rows || this.isAborted) return;
    if (source === "fallback_timer") {
      observability.recordTranscriptEvent("bind_fallback_flush");
      transcriptLog.warn("bind_history_fallback_flushed", {
        paneId: this.state.paneId,
        terminalId: this.state.binding.terminalId,
        adapter: this.adapter.id,
        delayMs: this.deps.bindHistoryDelayMs ?? BIND_HISTORY_FALLBACK_MS,
      });
    }
    for (const row of rows) this.emit({ type: "timeline.item", sessionId: this.sessionId, item: row.item, timestamp: row.timestamp });
    this.subsessions.emitPreparedReplay();
    for (const event of held) this.emit(event);
  }

  /**
   * Once per open, when Paseo listens: send the model and thinking level again if they differ from what it opened the
   * chat with. What a session reports before `session.ready` only reaches Paseo's runtime info; the chat's own model,
   * which `/clear` and `/new` copy into the new draft, changes only on a live event and would stay `native-default`.
   */
  private announceConfig(): void {
    if (this.announceTimer) clearTimeout(this.announceTimer);
    this.announceTimer = null;
    const recorded = this.recordedConfig;
    this.recordedConfig = null;
    if (recorded && !this.isAborted && this.state.outcome === "active") this.config.reannounce(recorded);
  }

  /**
   * After an early-abort cancel the harness may have restored the prompt into its input box. Ask it once to drop that
   * text; keep anything else. Never retried; uncertainty is reported to the user rather than resolved by guessing.
   */
  discardRestoredPrompt(text: string, generation: number): Promise<void> {
    return discardRestoredPromptForSession(this, text, generation);
  }

  prompt(prompt: ProviderPrompt): Promise<void> {
    // A parked chat still names its old pane, which may be another conversation's now.
    if (this.state.binding.terminalId && !this.resume.parked) this.deps.finishedUnseen?.clearTerminal(this.state.binding.terminalId);
    this.announceConfig();
    // A message resumes a parked chat or says why not, so "sending a message resumes it" is not news any more.
    this.openingNotices.forget("resume-chat");
    return this.prompts.prompt(prompt);
  }
  /** A `session.prompt` dispatch to this session threw; its prompt controller settles the result (see `PromptController.promptFailed`). */
  promptFailed(prompt: ProviderPrompt, message: string): Promise<void> { return this.prompts.promptFailed(prompt, message); }
  waitForInFlightPrompt(): Promise<void> { return this.prompts.waitForInFlight(); }
  interrupt(requestId: string): Promise<void> {
    this.goal.noteStop();
    return this.sendNow.stop(() => this.resume.stop(requestId) ?? this.prompts.interrupt(requestId));
  }
  sendQueuedNow(): Promise<SendNowResult> { return this.sendNow.run(); }
  closeTerminalOverlay(): Promise<ChatClosePanelOutput> { return closeTerminalOverlayForSession(this); }
  configure(requestId: string, changes: ProviderConfigChanges): Promise<void> { return this.config.configure(requestId, changes); }
  close(): void {
    this.subsessions.close();
    this.controller.abort();
    clearSoftSlashTimer(this);
    this.metadata.close();
    if (this.historyTimer) clearTimeout(this.historyTimer);
    this.historyTimer = null;
    if (this.announceTimer) clearTimeout(this.announceTimer);
    this.announceTimer = null;
    this.openingNotices.close();
    this.heldEvents = null;
    this.pendingHistory = null;
    this.prompts.close();
    this.config.close();
    this.approvals.close();
    this.state.generation++;
    this.live.stop();
    this.state.pending = null;
    this.state.pendingSessionSwitch = null;
    this.state.uncorrelatedPrompts = [];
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
  validateAgent(moveRetry = false, seq?: number): Promise<AgentInfo | null> {
    return this.validator.validateAgent(moveRetry, seq);
  }

  /** True once initial validation completed, so active config updates (including reconnect snapshots) refresh `muxOrigin`. */
  isOriginPublishable(): boolean {
    return this.initialValidated;
  }

  originOptionValue(): ReturnType<typeof originOptionValue> {
    const effective = this.config.effectiveConfig();
    return originOptionValue({
      terminalId: this.state.binding.terminalId,
      paneId: this.state.paneId,
      paseoAgentId: this.paseoAgentId,
      outcome: this.state.outcome,
      adapter: this.adapter,
      model: effective.model,
      thinkingOption: effective.thinkingOption,
      mode: effective.mode,
    });
  }

  freeze(title: string, description: string, meta?: FreezeMeta): void {
    if (this.isAborted || this.state.outcome === "readonly") return;
    const paneId = meta?.paneId ?? this.state.paneId ?? (this.state.binding.terminalId || "unknown");
    const terminalId = this.state.binding.terminalId || "unknown";
    const reason = meta?.reason ?? inferFreezeReason(title);
    const prevPid = meta?.prevPid !== undefined ? meta.prevPid : (this.state.binding.occupant?.pid ?? null);
    const hasRef = meta?.hasRef ?? (this.state.binding.sessionRef !== null);
    log.warn("session_frozen", {
      paneId,
      terminalId,
      adapter: this.adapter.id,
      reason,
      prevPid,
      nextPid: meta?.nextPid,
      ttyChanged: meta?.ttyChanged,
      instanceChanged: meta?.instanceChanged,
      refChanged: meta?.refChanged,
      hasRef,
    });
    observability.recordFreeze({ paneId, adapter: this.adapter.id, reason });
    this.state.outcome = "readonly";
    this.state.connected = false;
    this.state.generation++;
    clearSoftSlashTimer(this);
    applyTerminalOverlayState(this, "closed");
    this.prompts.cancelInterruptWatch();
    this.state.tracker.bindingLost(description, this.prompts.pendingBindingLoss(description));
    this.state.pending = null;
    this.state.pendingSessionSwitch = null;
    this.state.uncorrelatedPrompts = [];
    this.clearPendingSteers();
    this.live.stop();
    this.state.reader?.close();
    this.state.reader = null;
    this.state.locator = null;
    this.subsessions.onParentFreeze(description);
    this.approvals.withdrawAll(title);
    this.openingNotices.clear();
    this.emit({ type: "session.notice", sessionId: this.sessionId, notice: {
      id: "history-or-agent-unavailable", severity: "warning", title, description,
    } });
    this.goal.sync();
    this.syncAgentMetadata();
    this.deps.onSessionFreeze?.();
  }

  /** Rebind this active session in place after an in-process session switch (`/clear`, `/new`, `/resume`). */
  async rebindSessionRef(newRef: AgentSessionRef | null, newInstanceId?: string): Promise<void> {
    if (this.isAborted || this.state.outcome !== "active") return;
    const generation = this.state.generation;
    const prevReader = this.state.reader;
    this.state.reader = null;
    this.state.locator = null;
    prevReader?.close();
    this.live.onReaderReplaced();
    setSettledWorkingHead(this, null);
    if (newInstanceId && this.state.binding.occupant) {
      this.state.binding.occupant = { ...this.state.binding.occupant, instanceId: newInstanceId };
    }
    this.state.binding.sessionRef = newRef ? { kind: newRef.kind, value: newRef.value } : null;
    this.state.pendingSessionSwitch = null;
    this.state.binding.submittedMessages = {};
    this.state.snapshot = null;
    this.state.timeline = emptyTimelineState();
    this.state.staleWorking = null;
    this.state.turnBaselineEndId = null;
    this.state.workingSeen = false;
    this.state.uncorrelatedPrompts = [];
    this.clearPendingSteers();
    this.subsessions.onParentRebind();
    if (newRef === null && this.lazySessionRef) {
      this.state.tracker.setEvidenceMode("status");
    } else if (newRef !== null) {
      this.state.tracker.setEvidenceMode(this.adapter.turnEvidence);
    }
    this.persist();
    this.syncAgentMetadata();
    if (newRef === null) return;
    const locator = await this.adapter.resolveTranscript(newRef, {
      cwd: this.state.binding.cwd,
      remote: (this.state.paneId !== null && remoteHostOf(this.state.paneId) !== null) || remoteHostOf(this.state.binding.terminalId) !== null,
    }).catch(() => null);
    if (!locator || !this.current(generation) || this.state.outcome !== "active") return;
    if (!sameRef(this.state.binding.sessionRef, newRef)) return;
    const reader = this.adapter.openTranscript(locator);
    this.state.locator = locator;
    this.state.reader = reader;
    this.live.onReaderReplaced();
    const snap = await reader.snapshot(this.signal).catch(() => null);
    if (!snap || !this.current(generation) || this.state.outcome !== "active" || this.state.reader !== reader) return;
    this.state.snapshot = snap;
    this.state.turnBaselineEndId = snap.lastTurnEndId ?? null;
    const seeded = seedTimeline(this.transformSnapshot(snap), this.state.binding.submittedMessages);
    this.state.timeline = seeded.state;
    for (const row of seeded.rows) {
      this.emit({ type: "timeline.item", sessionId: this.sessionId, item: row.item, timestamp: row.timestamp });
    }
    this.onSnapshot(null, snap);
  }

  /** Mirror overlay (and background shell count) changes into `agent.metadata.mux` and mark overview subscribers dirty. */
  onTerminalOverlayChanged(): void {
    this.syncAgentMetadata();
    this.deps.onOverlayChange?.();
  }

  /** Best-effort wait for any in-flight `agent.metadata.mux` mirror write to settle (never throws or hangs). */
  flushAgentMetadata(): Promise<void> {
    return this.metadata.flush({ signal: this.signal });
  }

  /** Mirror the binding onto `agent.metadata.mux` (best-effort; see {@link MetadataMirror}). */
  private syncAgentMetadata(): void {
    if (this.isAborted || !this.metadataArmed || !this.paseoAgentId) return;
    // "active" means a validated pane; until one is committed only a freeze has anything to report. (A native-ref
    // session is armed at `session.opened` but validates after it.)
    if (this.state.outcome === "active" && !this.validator.committedAgent) return;
    const configureParams = {
      binding: this.state.binding,
      paneId: this.state.paneId,
      outcome: this.state.outcome,
      adapter: this.adapter,
      degraded: this.validator.isDegraded,
      capabilities: this.deps.capabilities?.(this.state.paneId ?? undefined),
    };
    const payload = buildMuxAgentMetadata(this.state.binding, this.validator.committedAgent, this.state.outcome, {
      canConfigureModel: canConfigureModel(configureParams),
      canConfigureThinking: canConfigureThinking(configureParams),
      terminalOverlay: this.state.outcome === "active" ? this.state.terminalOverlay : "closed",
      // Only adapters that can read the count report it; a frozen or readonly chat's count is unknown.
      ...(this.adapter.parseBackgroundShellCount
        ? { backgroundShellCount: this.state.outcome === "active" ? this.state.backgroundShellCount : null }
        : {}),
      ...(this.adapter.parseBackgroundTaskCount
        ? { backgroundTaskCount: this.state.outcome === "active" ? this.state.backgroundTaskCount : null }
        : {}),
      ...this.goal.metadata,
    });
    if (payload) this.metadata.update(payload);
  }

  private applyEffect(effect: TurnEffect): void {
    applyTurnEffect(this, effect, {
      noteTurnEnded: (turnId, state, error) => this.prompts.noteTurnEnded(turnId, state, error),
      emitPromptResult: (clientMessageId, result) => this.prompts.emitResult(clientMessageId, result),
      emitUnresolvedSessionNotice: (notice) => this.validator.emitUnresolvedSessionNotice(notice),
    });
    if (effect.type === "turn") this.goal.onTurn(effect.state);
  }
}
