import type { MuxHarnessSession } from "./session.js";

export interface SessionCounts {
  active: number;
  readonly: number;
  connected: number;
  disconnected: number;
}

function countLiveSessions(sessions: Iterable<MuxHarnessSession>): SessionCounts {
  let active = 0;
  let readonly = 0;
  let connected = 0;
  let disconnected = 0;
  for (const session of sessions) {
    if (session.isAborted) continue;
    if (session.state.outcome === "active") {
      active += 1;
      if (session.state.connected) connected += 1;
      else disconnected += 1;
    } else {
      readonly += 1;
    }
  }
  return { active, readonly, connected, disconnected };
}

/** Open sessions created by binding an existing agent, by terminal id; lets management RPCs reach them. */
export class BoundSessions {
  private readonly sessions = new Set<MuxHarnessSession>();
  add(session: MuxHarnessSession): void { this.sessions.add(session); }
  delete(session: MuxHarnessSession): void { this.sessions.delete(session); }
  /** Live read-only counts of open bound sessions by outcome and connectivity. */
  sessionCounts(): SessionCounts {
    return countLiveSessions(this.sessions);
  }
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
  /** Live read-only counts of every open session by outcome and connectivity. */
  sessionCounts(): SessionCounts {
    return countLiveSessions(this.sessions);
  }
  /** Active, connected open sessions bound to `terminalId` that belong to a Paseo agent. */
  activeForTerminal(terminalId: string): MuxHarnessSession[] {
    if (!terminalId) return [];
    const matched: MuxHarnessSession[] = [];
    for (const session of this.sessions) {
      if (
        !session.isAborted &&
        session.state.outcome === "active" &&
        session.state.connected &&
        Boolean(session.paseoAgentId) &&
        session.state.binding.terminalId === terminalId
      ) {
        matched.push(session);
      }
    }
    return matched;
  }
  /** First active open session's Paseo agent id bound to `terminalId`, or `null` when none exists. */
  activeAgentIdForTerminal(terminalId: string): string | null {
    if (!terminalId) return null;
    for (const session of this.sessions) {
      if (
        !session.isAborted &&
        session.state.outcome === "active" &&
        session.paseoAgentId &&
        session.state.binding.terminalId === terminalId
      ) {
        return session.paseoAgentId;
      }
    }
    return null;
  }
}
