import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { createLogger } from "./log.js";
import { observability } from "./observability.js";
import type { MuxHarnessSession } from "./session.js";

const log = createLogger("prompt");

export type PromptResult = Extract<ProviderEvent, { type: "session.prompt_result" }>["result"];

/** Maximum settled `clientMessageId` outcomes retained per session for idempotent deduplication (FIFO eviction). */
export const MAX_PROMPT_RESULT_CACHE = 64;

/** How a turn named by a recorded `turn`/`steer` result ended. */
export interface TurnEnd {
  readonly state: "completed" | "failed" | "canceled";
  readonly message?: string;
}

/** The idempotency record of one `clientMessageId`: its settled result and, for a turn or steer, how that turn ended. */
export interface PromptRecord {
  readonly result: PromptResult;
  end?: TurnEnd;
}

export interface InFlightEntry {
  readonly promise: Promise<PromptRecord | null>;
  resolve(record: PromptRecord | null): void;
  settled: boolean;
}

/**
 * The replay for a duplicate of a prompt whose turn ended other than `completed` (or whose end was never observed).
 * The text was (or may have been) written, so this is never `not_written`: the daemon must not send it again.
 */
function endedTurnReplay(end: TurnEnd | undefined): PromptResult {
  const what = end === undefined ? "its turn ended with an unknown outcome"
    : end.state === "canceled" ? "its turn was canceled" : "its turn failed";
  const detail = end?.message?.trim().replace(/[.!?]+$/, "");
  return { type: "failed", error: {
    message: `This message was already handled and ${what}${detail ? `: ${detail}` : ""}. It was not sent again.`,
    code: "delivery_uncertain",
  } };
}

export function dedupKey(clientMessageId: string | undefined | null): string | null {
  if (typeof clientMessageId !== "string" || clientMessageId.trim().length === 0) return null;
  return clientMessageId;
}

/**
 * Cache every settled delivery outcome where bytes may have reached the terminal (`turn`, `steer`,
 * `completed`, and `failed` with `written_not_submitted` or `delivery_uncertain`). `{ type: "completed" }`
 * is cached directly for immediate local/session slash commands and also synthesized on replay when a
 * cached `turn`/`steer` refers to a turn that has already ended `completed` (any other end replays `delivery_uncertain`).
 *
 * Intentionally do NOT cache `failed` with `code: "not_written"`: nothing was written, so legitimate
 * daemon retries using the same `clientMessageId` (e.g. `steer` → `auto` fallback or queued `handBack`
 * retries after transient `busy`/`blocked`) must be allowed to proceed.
 */
function shouldCachePromptResult(result: PromptResult): boolean {
  if (result.type === "turn" || result.type === "steer" || result.type === "completed") return true;
  return result.type === "failed" &&
    (result.error.code === "written_not_submitted" || result.error.code === "delivery_uncertain");
}

/**
 * Deduplicates incoming prompts by non-empty `clientMessageId` before admission checks run.
 *
 * Scope & retention:
 * - Bounded FIFO cache (`MAX_PROMPT_RESULT_CACHE`, default 64 entries) valid only within one
 *   in-memory session instance: never persisted across session reopen/restart, retained across
 *   `freeze()`, and cleared on `close()`.
 * - Settled cache hits re-emit `session.prompt_result` only (no extra `session.turn` or
 *   `session.notice`) without touching the backend.
 * - Concurrent duplicates arriving while the first attempt is admitting or delivering coalesce
 *   onto the in-flight entry and replay from the same idempotency record once it settles.
 */
export class PromptIdempotencyStore {
  private readonly maxResultCache: number;
  private readonly results = new Map<string, PromptRecord>();
  private readonly inFlightById = new Map<string, InFlightEntry>();

  constructor(private readonly session: MuxHarnessSession, maxResultCache?: number) {
    this.maxResultCache = Math.max(1, maxResultCache ?? MAX_PROMPT_RESULT_CACHE);
  }

  /**
   * Project a cached/coalesced result for duplicate replay. A recorded `turn`/`steer` whose turn has already ended is
   * not replayed as is, or Paseo daemon would wait for a terminal `session.turn` event that will never fire again:
   * a turn that ended `completed` replays `{ type: "completed" }`; one that failed, was canceled, or whose end was
   * never observed replays `failed` with `delivery_uncertain`, so the duplicate neither reads as success nor is resent.
   */
  private replayResult(result: PromptResult, end: TurnEnd | undefined): PromptResult {
    if ((result.type !== "turn" && result.type !== "steer") || this.session.state.tracker.activeTurn === result.turnId) {
      return result;
    }
    return end?.state === "completed" ? { type: "completed" } : endedTurnReplay(end);
  }

  private emitReplay(clientMessageId: string, result: PromptResult, end: TurnEnd | undefined): void {
    const projected = this.replayResult(result, end);
    if (
      (result.type === "turn" || result.type === "steer") &&
      this.session.state.tracker.activeTurn !== result.turnId &&
      end?.state !== "completed"
    ) {
      observability.recordDelivery("delivery_uncertain", "ended_turn_replay");
      log.warn("ended_turn_replay", {
        paneId: this.session.state.paneId ?? undefined,
        terminalId: this.session.state.binding.terminalId || undefined,
        adapter: this.session.adapter.id,
        delivery: result.type === "steer" ? "steer" : "auto",
        code: "delivery_uncertain",
        reason: "ended_turn_replay",
        turnEndState: end?.state ?? "unknown",
      });
    }
    this.session.emit({
      type: "session.prompt_result",
      sessionId: this.session.sessionId,
      clientMessageId,
      result: projected,
    });
  }

  /**
   * Answer a duplicate `clientMessageId` from its idempotency record, or from the in-flight attempt once it settles.
   * Returns null (synchronously, so no second attempt can slip in) when this id has no outcome and nothing in flight.
   */
  replayDuplicate(key: string, clientMessageId: string): Promise<void> | null {
    const cached = this.results.get(key);
    if (cached !== undefined) {
      this.emitReplay(clientMessageId, cached.result, cached.end);
      return Promise.resolve();
    }
    const existing = this.inFlightById.get(key);
    if (!existing) return null;
    return existing.promise.then((record) => {
      if (record === null || this.session.isAborted) return;
      this.emitReplay(clientMessageId, record.result, record.end);
    });
  }

  beginInFlight(key: string): InFlightEntry {
    let resolve!: (record: PromptRecord | null) => void;
    const promise = new Promise<PromptRecord | null>((r) => { resolve = r; });
    const entry: InFlightEntry = { promise, resolve, settled: false };
    this.inFlightById.set(key, entry);
    return entry;
  }

  finishInFlight(key: string, entry: InFlightEntry): void {
    if (!entry.settled) {
      entry.settled = true;
      entry.resolve(null);
    }
    if (this.inFlightById.get(key) === entry) {
      this.inFlightById.delete(key);
    }
  }

  /** Record how a turn ended on every `turn`/`steer` record that names it, so duplicates replay the real outcome. */
  noteTurnEnded(turnId: string, state: TurnEnd["state"], message?: string): void {
    for (const record of this.results.values()) {
      const { result } = record;
      if ((result.type === "turn" || result.type === "steer") && result.turnId === turnId && !record.end) {
        record.end = message ? { state, message } : { state };
      }
    }
  }

  /** Single choke point for all session-level `session.prompt_result` emissions (recording, waiter wakeup, emit). */
  emitResult(clientMessageId: string, result: PromptResult, recordAs: PromptResult = result): void {
    if (this.session.isAborted) return;
    const key = dedupKey(clientMessageId);
    if (key !== null) {
      const record = this.recordResult(key, recordAs);
      const inflight = this.inFlightById.get(key);
      if (inflight) {
        if (!inflight.settled) {
          inflight.settled = true;
          inflight.resolve(record);
        }
        this.inFlightById.delete(key);
      }
    }
    this.session.emit({
      type: "session.prompt_result",
      sessionId: this.session.sessionId,
      clientMessageId,
      result,
    });
  }

  private recordResult(key: string, result: PromptResult): PromptRecord {
    const record: PromptRecord = { result };
    if (!shouldCachePromptResult(result)) return record;
    if (!this.results.has(key) && this.results.size >= this.maxResultCache) {
      const oldest = this.results.keys().next().value;
      if (oldest !== undefined) this.results.delete(oldest);
    }
    this.results.set(key, record);
    return record;
  }

  /** Release cached results and wake any pending duplicate waiters when the session closes. */
  clear(): void {
    for (const entry of this.inFlightById.values()) {
      if (!entry.settled) {
        entry.settled = true;
        entry.resolve(null);
      }
    }
    this.inFlightById.clear();
    this.results.clear();
  }
}
