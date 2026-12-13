import type { MuxHarnessSession } from "./session.js";

/** Live chats share pane ownership across providers and connections. */
class PaneClaims {
  private readonly sessions = new Map<string, MuxHarnessSession>();

  claim(socketPath: string, terminalId: string, session: MuxHarnessSession): (() => void) | null {
    const key = JSON.stringify([socketPath, terminalId]);
    const owner = this.sessions.get(key);
    // Read-only history doesn't prevent a fresh chat from binding the running agent.
    if (owner && owner !== session && !owner.isAborted && owner.state.outcome === "active") return null;
    this.sessions.set(key, session);
    return () => { if (this.sessions.get(key) === session) this.sessions.delete(key); };
  }

  move(socketPath: string, oldTerminalId: string, terminalId: string, session: MuxHarnessSession): (() => void) | null {
    const release = this.claim(socketPath, terminalId, session);
    if (!release) return null;
    const oldKey = JSON.stringify([socketPath, oldTerminalId]);
    if (oldTerminalId !== terminalId && this.sessions.get(oldKey) === session) this.sessions.delete(oldKey);
    return release;
  }

  /**
   * Freeze any still-active session claiming `terminalId` for an older process after an in-place
   * restart confirmed a replacement `newPid`. Releases the pane claim synchronously before
   * `mux.agent.restart` returns so the client's immediate rebind never races the old session's 2s poll.
   */
  freezeRestarted(terminalId: string, newPid: number): void {
    for (const owner of this.sessions.values()) {
      if (owner.isAborted || owner.state.outcome !== "active") continue;
      if (owner.state.binding.terminalId !== terminalId) continue;
      if (owner.state.binding.occupant?.pid === newPid) continue;
      owner.freeze(
        "The bound agent was restarted",
        "This conversation is read-only; open or attach to the restarted agent from the Mux screen.",
        { reason: "agent_restarted", nextPid: newPid },
      );
    }
  }
}

export const paneClaims = new PaneClaims();
