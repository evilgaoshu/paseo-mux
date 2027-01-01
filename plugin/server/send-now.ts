import type { PluginServerContext } from "@getpaseo/plugin/server";
import { muxSteersSendNowRpc, type SendNowResult } from "../shared/pending-steers.js";
import { remoteHostOf } from "../shared/remote.js";
import type { OpenSessions } from "./bound-sessions.js";
import { createLogger, extractErrorCode } from "./log.js";
import { callerCanReadChat, CHAT_ACCESS_REFUSAL } from "./rpc-support.js";
import type { MuxHarnessSession } from "./session.js";

const log = createLogger("session");
const refused = (reason: string): SendNowResult => ({ result: "refused", reason });

/**
 * "Send now" for a chat's queued messages. It holds `state.admitting` (messages, mode/model switches, slash commands and
 * panel closes) and makes Stop wait until the keys are written, so nothing else types in the middle.
 */
export class SendNowController {
  private running = false;
  private stops = 0;
  private writing: Promise<void> | null = null;

  constructor(private readonly session: MuxHarnessSession) {}

  /** Whether this chat's pane can ever offer the action; each press still runs every check. */
  get available(): boolean {
    const { adapter, state, deps } = this.session;
    if (!adapter.sendQueuedNow || state.outcome !== "active" || this.isRemote()) return false;
    const capabilities = deps.capabilities?.(state.paneId ?? state.binding.terminalId);
    return capabilities !== undefined && capabilities.guardedWrite !== "none";
  }

  private isRemote(): boolean {
    const { state } = this.session;
    return (
      remoteHostOf(state.paneId ?? "") !== null ||
      remoteHostOf(state.binding.terminalId) !== null ||
      /^(?:backend:)?remote:/.test(state.binding.occupant?.instanceId ?? "")
    );
  }

  /** Run a Stop: at once, or after the keys of a Send now that is being written. */
  stop(interrupt: () => Promise<void>): Promise<void> {
    this.stops += 1;
    const run = this.writing ? this.writing.then(interrupt) : interrupt();
    return run.finally(() => { this.stops -= 1; });
  }

  /** The chat's own conditions: checked on the press, and again right before the keys. */
  private blocked(): string | null {
    const { session } = this;
    const { state } = session;
    if (!this.available) return "Send now is not available for this chat.";
    if (session.isAborted || !state.connected) return "This chat is not connected to its terminal.";
    if (this.stops > 0 || state.tracker.isStopPending) return "A Stop is in progress.";
    if (state.configuring || state.switchingSession) return "Another action is in progress.";
    if (state.terminalOverlay !== "closed") return "A panel is open in the terminal.";
    // Open or resolving, including a hook decision being handed over to the screen.
    if (session.approvals.hasOpenCards()) return "A question or approval is waiting.";
    if (!state.tracker.isActive) return "No turn is running.";
    if (state.pendingSteers.length === 0) return "Nothing is queued.";
    return null;
  }

  async run(): Promise<SendNowResult> {
    const { session } = this;
    const { state } = session;
    if (this.running) return refused("Send now is already in progress.");
    if (state.admitting) return refused("Another action is in progress.");
    const reason = this.blocked();
    if (reason) return refused(reason);
    let release!: () => void;
    this.writing = new Promise<void>((resolve) => { release = resolve; });
    this.running = true;
    state.admitting = true;
    let held = true;
    const onWritten = () => {
      if (!held) return;
      held = false;
      state.admitting = false;
      this.writing = null;
      release();
    };
    try {
      await session.live.drain();
      const generation = state.generation;
      const agent = await session.validateAgent();
      const occupant = state.binding.occupant;
      if (!agent || !occupant || !session.current(generation) || state.outcome !== "active") {
        return refused("The terminal session changed.");
      }
      // A Stop that arrived meanwhile is waiting for us: let it have the terminal.
      if (this.stops > 0) return refused("A Stop is in progress.");
      const result = await session.adapter.sendQueuedNow!({
        paneId: agent.pane_id,
        terminalId: agent.terminal_id,
        target: { pid: occupant.pid, instanceId: occupant.instanceId },
        request: session.deps.request,
        capabilities: session.deps.capabilities?.(agent.pane_id),
        readTranscript: async () => {
          await session.live.readTranscript();
          return state.snapshot;
        },
        blocked: () => (session.current(generation) ? this.blocked() : "The terminal session changed."),
        onWritten,
        signal: session.signal,
      });
      return result.type === "sent" ? { result: "sent" } : { result: result.type, reason: result.reason };
    } catch (error) {
      log.warn("send_now_failed", { adapter: session.adapter.id, backendErrorCode: extractErrorCode(error) });
      // Every failure after a key may have been written is reported by the adapter, not thrown.
      return refused("The terminal could not be checked.");
    } finally {
      onWritten();
      this.running = false;
    }
  }
}

export function registerSteersSendNowRpc(
  server: Pick<PluginServerContext, "handle">,
  openSessions: Pick<OpenSessions, "byAgentId"> | undefined,
  isStopped: () => boolean,
): void {
  server.handle(muxSteersSendNowRpc, async ({ agentId }, { paseo }) => {
    // Asked before anything is held or read, so no network wait sits between the live checks and the keys.
    const readable = !isStopped() && (await callerCanReadChat(paseo, agentId));
    if (isStopped()) return refused("Mux plugin is stopping.");
    if (!readable) return refused(CHAT_ACCESS_REFUSAL);
    const active = openSessions?.byAgentId(agentId).find((session) => session.state.outcome === "active");
    return active ? active.sendQueuedNow() : refused("This chat is not connected to a live terminal session.");
  });
}
