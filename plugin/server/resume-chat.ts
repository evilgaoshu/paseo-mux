import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { attachHint } from "./backend/attach.js";
import { backendKindOfBackendId } from "./backend/composite.js";
import { PaneListResultSchema, type AgentSessionRef } from "./backend/protocol.js";
import { sameSession, sessionRefOf } from "./binding.js";
import { isUnrequestableModel } from "./config-capabilities.js";
import { adapterAcceptsKind } from "./harness/resolve.js";
import { LaunchError, type LaunchResult } from "./launch.js";
import { createLogger } from "./log.js";
import { isSessionFree } from "./past-sessions.js";
import { setSettledWorkingHead } from "./settled-head.js";
import { messageOf } from "./session-types.js";
import type { MuxHarnessSession } from "./session.js";
import { MUX_BACKEND_OPTION, MUX_BIND_OPTION, MUX_ORIGIN_OPTION, MUX_RESUME_OPTION, MUX_WORKSPACE_OPTION, NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { remoteHostOf } from "../shared/remote.js";

/**
 * A reopened chat whose agent is confirmed gone, or whose pane provably moved on to another session while its own is
 * open nowhere, waits read-only ("parked": no process, no polling, no writes), and the next prompt resumes the same
 * native session in a new pane and rebinds the chat to it. This is the only way a read-only chat becomes writable again.
 */

const log = createLogger("session");

/** After these the agent may be running, or about to start, in the pane the launch made. */
const UNSETTLED_CODES: ReadonlySet<LaunchError["code"]> = new Set(["timeout", "not_ready", "unreachable", "aborted"]);

type Pane = NonNullable<LaunchError["resources"]>;

/**
 * Panes of earlier attempts with no clear result, by adapter and native session. The 60 s start hold expires while a
 * typed command may still run, so nothing more is started while such a pane exists. Outlives the chat that made it.
 */
const unsettled = new Map<string, Pane>();

/**
 * Chats parked while their pane runs another conversation, by Paseo agent and pane. Paseo copies the chat's `muxOrigin`
 * into a `/clear` draft, which must not reset that pane (see `resolveEligibleOrigin`).
 */
const movedOn = new Set<string>();
export const paneMovedOn = (agentId: string, terminalId: string): boolean => movedOn.has(`${agentId}\0${terminalId}`);

export interface ResumeHooks {
  validate(): Promise<{ validated: boolean; disconnectReason?: string; disconnectReasonCode?: string }>;
  awaitLaunchedInput(paneId: string): Promise<void>;
  syncAgentMetadata(): void;
}

interface Refusal {
  readonly message: string;
  readonly reason: string;
}

interface Task {
  /** Stop was pressed before the message was delivered: resume, but do not send. */
  stopped: boolean;
}

const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

export class ChatResume {
  /** The config Paseo reopened the chat with; null for chats that were not reopened from persistence. */
  private config: ProviderSessionConfig | null = null;
  private opening = false;
  private waiting = false;
  private task: Task | null = null;
  /** A resumed agent has not named its session yet; until it does, a missing ref proves nothing. */
  awaitingRef = false;

  constructor(private readonly session: MuxHarnessSession, private readonly hooks: ResumeHooks) {}

  /** The next prompt resumes the session. */
  get parked(): boolean { return this.waiting; }
  /** A resume is in progress. */
  get busy(): boolean { return this.task !== null; }

  /** Reopen path only, before `open`: the validation during this open may park the chat. */
  allow(config: ProviderSessionConfig): void {
    this.config = config;
    this.opening = true;
  }

  /** The open-time validation is over; an agent that disappears from now on freezes the chat as usual. */
  seal(): void { this.opening = false; }

  /** The check made now may park the chat: it is being reopened, and its session could be resumed. */
  get canPark(): boolean {
    const { adapter, state, deps } = this.session;
    return Boolean(
      this.opening && state.outcome === "active" && state.binding.sessionRef && remoteHostOf(state.binding.terminalId) === null &&
      adapter.launch && adapter.resumeArgs && adapter.pastSessions && deps.launch,
    );
  }

  /** The chat's saved session is open nowhere (see `isSessionFree`). */
  sessionIsFree(): Promise<boolean> {
    const { adapter, state, deps, signal } = this.session;
    return isSessionFree(adapter, state.binding.sessionRef!, state.binding.cwd || this.config!.cwd, { ...deps.resumeCheck, request: deps.request, signal });
  }

  /**
   * A successful live read found no agent in the bound pane or anywhere with its session ("agent_gone"), or the same
   * process there on another session while the chat's own is free ("session_moved"). False: freeze as usual.
   */
  park(reason: "agent_gone" | "session_moved"): boolean {
    if (!this.canPark) return false;
    const { session } = this;
    const { adapter, state } = session;
    this.waiting = true;
    state.outcome = "readonly";
    state.connected = false;
    log.info("session_resumable", { terminalId: state.binding.terminalId, adapter: adapter.id, reason });
    if (reason === "agent_gone") {
      this.notice(`${adapter.label} is not running`, "No terminal pane is running it. Sending a message resumes this session in a new pane.");
    } else {
      if (session.paseoAgentId) movedOn.add(`${session.paseoAgentId}\0${state.binding.terminalId}`);
      this.notice(`${adapter.label} moved to another conversation`, "Its terminal pane now runs another conversation. Sending a message resumes this one in a new pane.");
    }
    this.hooks.syncAgentMetadata();
    return true;
  }

  /** Stop while a resume runs: answer at once (nothing is in the terminal yet) and keep the message from being sent. */
  stop(requestId: string): Promise<void> | null {
    if (!this.task) return null;
    this.task.stopped = true;
    this.session.emit({ type: "request.completed", requestId });
    return Promise.resolve();
  }

  /** Resume, then `send` through the normal admission. A refusal means no byte of the message was written. */
  async run(fail: (message: string, code: "not_written", reason: string) => void, send: () => Promise<void>): Promise<void> {
    const { session } = this;
    const task: Task = { stopped: false };
    this.task = task;
    // Taken synchronously, so a second prompt or a configure is refused and only one launch happens.
    session.state.admitting = true;
    let refusal: Refusal | null;
    try {
      refusal = await this.resume(task);
    } catch (error) {
      refusal = this.launchRefusal(error);
    } finally {
      this.task = null;
      session.state.admitting = false;
    }
    if (session.isAborted) return;
    if (refusal) return fail(`${sentence(refusal.message)} Your message was not sent.`, "not_written", refusal.reason);
    await send();
  }

  private async resume(task: Task): Promise<Refusal | null> {
    const { session } = this;
    const { adapter, deps, state } = session;
    if (deps.isEnabled && !(await deps.isEnabled())) {
      return { message: `${adapter.label} is turned off in the Mux plugin settings`, reason: "resume_disabled" };
    }
    const ref = state.binding.sessionRef!;
    const key = `${adapter.id}\0${adapter.nativeSessionKey(ref)}`;
    const mode = this.modeChoice();
    const droppedModel = this.unrequestableModel();
    let launched: LaunchResult | null = null;
    const pending = unsettled.get(key);
    if (pending) {
      const adopted = await this.adopt(pending, ref);
      if (adopted && "reason" in adopted) return adopted;
      launched = adopted;
    }
    if (!launched) {
      const config = await this.launchConfig(ref, mode.launch, droppedModel !== null);
      if (session.isAborted) return null;
      if (task.stopped) return { message: "Stopped before the session was resumed", reason: "resume_stopped" };
      try {
        launched = await deps.launch!(config, session.signal);
      } catch (error) {
        if (error instanceof LaunchError && error.resources && UNSETTLED_CODES.has(error.code)) unsettled.set(key, error.resources);
        throw error;
      }
    }
    unsettled.delete(key);
    if (session.isAborted) return null;
    this.rebind(launched, ref);
    await this.connect(launched, mode.replacedBy, droppedModel);
    if (session.isAborted) return null;
    if (state.outcome !== "active") return { message: "The resumed session could not be used; this conversation is read-only", reason: "session_readonly" };
    if (task.stopped) return { message: "Stopped while the session was being resumed in a new pane", reason: "resume_stopped" };
    if (!state.connected) {
      return { message: "The session was resumed in a new pane, but Mux could not confirm it yet; send the message again shortly", reason: "resume_unconfirmed" };
    }
    return null;
  }

  private launchRefusal(error: unknown): Refusal {
    const message = messageOf(error);
    if (!(error instanceof LaunchError)) return { message: `Couldn't resume this session: ${message}`, reason: "resume_failed" };
    // Refusals about the session itself already read as a whole explanation.
    if (error.code === "resume_refused") return { message, reason: "resume_refused" };
    return { message: `Couldn't resume this session in a new pane: ${message}`, reason: `resume_${error.code}` };
  }

  /**
   * An earlier attempt had no clear result. Its agent is used if it now runs this session; its pane must be gone before
   * anything else is started (null); otherwise refuse.
   */
  private async adopt(pending: Pane, ref: AgentSessionRef): Promise<LaunchResult | Refusal | null> {
    const { session } = this;
    const { adapter, deps } = session;
    const backend = backendKindOfBackendId(pending.paneId);
    const { panes } = PaneListResultSchema.parse(
      await deps.request("pane.list", backend ? { backend, fresh: true } : { fresh: true }, { signal: session.signal }),
    );
    if (!panes.some((pane) => pane.terminal_id === pending.terminalId)) return null;
    const agent = (await deps.listAgents(session.signal, pending.terminalId)).find((candidate) => {
      const reported = sessionRefOf(candidate);
      return candidate.terminal_id === pending.terminalId && adapterAcceptsKind(adapter, candidate.agent) &&
        reported !== null && (adapter.nativeSessionKey(reported) === adapter.nativeSessionKey(ref) || sameSession(adapter, reported, ref));
    });
    if (!agent) {
      return {
        message: `An earlier attempt to resume this session in pane ${pending.paneId} had no clear result, so nothing more was started. Check that pane, or close it to try again`,
        reason: "resume_unsettled",
      };
    }
    return {
      agentName: agent.name ?? pending.agentName ?? "",
      terminalId: agent.terminal_id,
      paneId: agent.pane_id,
      tabId: pending.tabId,
      workspaceId: pending.workspaceId,
      createdWorkspace: false,
      cwd: session.state.binding.cwd,
      sessionRef: sessionRefOf(agent),
    };
  }

  /**
   * A session is never resumed into a mode that skips approvals: not one Paseo stored, nor one the transcript shows.
   * `replacedBy` is the agent's default mode when it takes such a mode's place.
   */
  private modeChoice(): { launch: string | undefined; replacedBy: string | null } {
    const modes = this.session.adapter.permissionModes;
    const modeOf = (id: unknown) => modes?.modes.find((mode) => mode.id === id);
    const stored = modeOf(this.config!.mode);
    const last = stored ?? modeOf(this.session.state.snapshot?.mode);
    if (last?.isUnattended !== true) return { launch: stored?.id, replacedBy: null };
    const fallback = modeOf(modes?.defaultMode);
    // Named explicitly, so the CLI's own settings cannot bring the skipped mode back.
    const id = fallback && fallback.isUnattended !== true ? fallback.id : undefined;
    return { launch: id, replacedBy: id ?? null };
  }

  /** The chat's model when it is a reply name that cannot be asked for (see `isUnrequestableModel`), else null. */
  private unrequestableModel(): string | null {
    const { session } = this;
    const model = typeof this.config!.model === "string" ? this.config!.model.trim() : "";
    if (!model || model !== session.state.snapshot?.model) return null;
    return isUnrequestableModel(session.adapter, model, session.config.cache.models) ? model : null;
  }

  /** What `+ New` → Resume session would launch with, on the old pane's backend where it still answers. */
  private async launchConfig(ref: AgentSessionRef, mode: string | undefined, dropModel: boolean): Promise<ProviderSessionConfig> {
    const { session } = this;
    const { binding } = session.state;
    const config: ProviderSessionConfig = { ...this.config!, cwd: binding.cwd || this.config!.cwd };
    if (mode === undefined) delete config.mode;
    else config.mode = mode;
    if (dropModel || (typeof config.model === "string" && config.model.trim() === NATIVE_DEFAULT_MODEL)) delete config.model;
    const options = { ...config.providerOptions };
    for (const key of [MUX_BIND_OPTION, MUX_WORKSPACE_OPTION, MUX_ORIGIN_OPTION, MUX_BACKEND_OPTION]) delete options[key];
    options[MUX_RESUME_OPTION] = { kind: ref.kind, value: ref.value };
    const backend = backendKindOfBackendId(binding.terminalId);
    if (backend) {
      try {
        await session.deps.request("pane.list", { backend }, { signal: session.signal });
        options[MUX_BACKEND_OPTION] = backend;
      } catch {
        // That backend is off or not answering: the launch makes its usual choice.
      }
    }
    return { ...config, providerOptions: options };
  }

  /** Point the chat at the new pane and save that before anything else can fail. History and message ids are kept. */
  private rebind(launched: LaunchResult, ref: AgentSessionRef): void {
    const { session } = this;
    const { state } = session;
    this.waiting = false;
    this.awaitingRef = launched.sessionRef === null;
    state.binding.terminalId = launched.terminalId;
    state.binding.agentName = launched.agentName || null;
    // Keep the binding's own way of writing it when the launch only names that session another way: row ids follow it.
    const named = launched.sessionRef && !sameSession(session.adapter, launched.sessionRef, ref) ? launched.sessionRef : ref;
    state.binding.sessionRef = { kind: named.kind, value: named.value };
    delete state.binding.occupant;
    state.paneId = null;
    state.process = null;
    state.status = "unknown";
    state.outcome = "active";
    session.deps.finishedUnseen?.clearTerminal(launched.terminalId);
    session.persist();
  }

  /** The rest of a normal open: validate the new occupant, read what is new, and start following it. */
  private async connect(launched: LaunchResult, replacedMode: string | null, droppedModel: string | null): Promise<void> {
    const { session } = this;
    const { adapter, state } = session;
    await this.hooks.awaitLaunchedInput(launched.paneId);
    if (session.isAborted) return;
    const validation = await this.hooks.validate();
    if (session.isAborted || state.outcome !== "active") return;
    const generation = state.generation;
    if (validation.validated) {
      state.connected = true;
      // The transcript still records the old mode; the launch decides what the new process runs with.
      if (replacedMode) session.config.adoptIdleScreenMode(replacedMode);
      await session.completeInitialValidation(generation);
      if (!session.current(generation)) return;
      try {
        await session.live.readTranscript();
      } catch {
        // Unknown: the delivery reads it again and reports what it finds.
      }
      if (!session.current(generation) || state.outcome !== "active") return;
      const { snapshot } = state;
      if (snapshot && (state.status === "idle" || state.status === "done")) {
        // The old process is gone and the new one is idle, so a turn the transcript left open has ended.
        if (snapshot.turnState === "working") setSettledWorkingHead(session, snapshot.chainHead);
        state.turnBaselineEndId = snapshot.lastTurnEndId ?? null;
      }
      await session.approvals.initialPoll();
      if (session.isAborted) return;
    }
    session.live.start(
      validation.validated
        ? undefined
        : { initialDisconnectReason: validation.disconnectReason, initialDisconnectReasonCode: validation.disconnectReasonCode },
    );
    const attach = attachHint(launched.terminalId);
    const label = (id: string) => adapter.permissionModes?.modes.find((mode) => mode.id === id)?.label ?? id;
    this.notice(
      `${adapter.label} resumed in a new pane`,
      `This session now runs in a new terminal pane and keeps running if you close this conversation.`
        + (replacedMode ? ` The chat was in a mode that skips approvals, so it was resumed in ${label(replacedMode)} mode instead.` : "")
        + (droppedModel ? ` The model name in its replies (${droppedModel}) may not be one it can be started with, so it uses its default model.` : "")
        + (attach ? ` Attach from a terminal with: ${attach}` : ""),
    );
  }

  private notice(title: string, description: string): void {
    this.session.emit({ type: "session.notice", sessionId: this.session.sessionId, notice: { id: "resume-chat", severity: "info", title, description } });
  }
}
