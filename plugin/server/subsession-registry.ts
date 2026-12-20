import type { ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";

interface SubsessionEntry {
  readonly parentSessionId: string;
  readonly canonicalId: string;
  close: () => boolean;
}

/**
 * Connection-scoped registry for read-only subsessions.
 * Reuses deterministic `canonicalId` across reopens while disambiguating live collisions,
 * and refuses mutating inputs targeting subsession IDs with zero backend/terminal writes.
 */
export class SubsessionRegistry {
  private readonly entries = new Map<string, SubsessionEntry>();
  private readonly byParentKey = new Map<string, string>();

  has(sessionId: string): boolean { return this.entries.has(sessionId); }

  allocate(
    parentSessionId: string,
    canonicalId: string,
    close: () => boolean,
    isMainSession: (id: string) => boolean = () => false,
  ): string {
    const key = `${parentSessionId}\0${canonicalId}`;
    const existing = this.byParentKey.get(key);
    if (existing && this.entries.has(existing)) { this.entries.get(existing)!.close = close; return existing; }
    let id = canonicalId;
    if (this.entries.has(id) || isMainSession(id)) {
      id = `${parentSessionId}:${canonicalId}`;
      for (let n = 2; this.entries.has(id) || isMainSession(id); n++) id = `${parentSessionId}:${canonicalId}:${n}`;
    }
    this.entries.set(id, { parentSessionId, canonicalId, close });
    this.byParentKey.set(key, id);
    return id;
  }

  release(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    this.entries.delete(sessionId);
    const key = `${entry.parentSessionId}\0${entry.canonicalId}`;
    if (this.byParentKey.get(key) === sessionId) this.byParentKey.delete(key);
  }

  /** Handle any input targeting a registered subsession ID with zero backend/terminal writes. */
  handleInput(input: ProviderInput, emit: (event: ProviderEvent) => void): boolean {
    if (!("sessionId" in input)) return false;
    const entry = this.entries.get(input.sessionId);
    if (!entry) return false;
    if (input.type === "session.prompt") {
      emit({
        type: "session.prompt_result", sessionId: input.sessionId, clientMessageId: input.prompt.clientMessageId,
        result: { type: "failed", error: { message: "Sub-agent sessions are read-only; send prompts to the parent session instead.", code: "not_written" } },
      });
      return true;
    }
    if (input.type === "session.permission") return true;
    if (input.type === "session.can_stop_runtime") {
      emit({ type: "session.can_stop_runtime", requestId: input.requestId, sessionId: input.sessionId, canStop: true });
      return true;
    }
    if (input.type === "session.close") {
      const alreadyClosed = entry.close();
      this.release(input.sessionId);
      if (!alreadyClosed) emit({ type: "session.closed", sessionId: input.sessionId });
      emit({ type: "request.completed", requestId: input.requestId });
      return true;
    }
    if ("requestId" in input) {
      const message = input.type === "session.interrupt" ? "Sub-agent sessions are read-only; stop the parent session instead."
        : input.type === "session.configure" ? "Sub-agent sessions are read-only and cannot be configured."
          : "Sub-agent sessions are read-only.";
      emit({ type: "request.failed", requestId: input.requestId, error: { message } });
    }
    return true;
  }

  clear(): void { this.entries.clear(); this.byParentKey.clear(); }
}
