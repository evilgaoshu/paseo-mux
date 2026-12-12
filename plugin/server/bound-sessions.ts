import type { MuxHarnessSession } from "./session.js";

/** Open sessions created by binding an existing agent, by terminal id; lets management RPCs reach them. */
export class BoundSessions {
  private readonly sessions = new Set<MuxHarnessSession>();
  add(session: MuxHarnessSession): void { this.sessions.add(session); }
  delete(session: MuxHarnessSession): void { this.sessions.delete(session); }
  /** Send any held history for chats bound to this agent (`mux.chat.ready`). */
  flushHistory(terminalId: string): number {
    let flushed = 0;
    for (const session of this.sessions) {
      if (session.isAborted) {
        this.delete(session);
        continue;
      }
      const { binding } = session.state;
      if (binding.terminalId === terminalId) {
        session.flushHistory();
        flushed++;
      }
    }
    return flushed;
  }
}

/** Every open session, so a management RPC can reach a live conversation by its Paseo agent id. */
export class OpenSessions {
  private readonly sessions = new Set<MuxHarnessSession>();
  add(session: MuxHarnessSession): void { this.sessions.add(session); }
  delete(session: MuxHarnessSession): void { this.sessions.delete(session); }
  /** The open, not yet closed sessions of Paseo agent `agentId` (a reopened chat may briefly have two). */
  byAgentId(agentId: string): MuxHarnessSession[] {
    return [...this.sessions].filter((session) => !session.isAborted && session.paseoAgentId === agentId);
  }
  /** Whether Paseo agent `agentId` (and optionally a specific session owner) still has an active open session. */
  hasActive(agentId: string, owner?: object): boolean {
    for (const session of this.sessions) {
      if (
        !session.isAborted &&
        session.paseoAgentId === agentId &&
        session.state.outcome === "active" &&
        (owner === undefined || session === owner)
      ) {
        return true;
      }
    }
    return false;
  }
  /** Every open, not yet closed session managed by this plugin. */
  all(): MuxHarnessSession[] {
    return [...this.sessions].filter((session) => !session.isAborted);
  }
}
