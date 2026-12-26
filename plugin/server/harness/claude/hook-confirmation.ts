import { createHash } from "node:crypto";
import type { HookEventRecord } from "../../backend/hook-events.js";
import type { ApprovalContext, ApprovalOptionScope, DecisionConfirmation } from "../types.js";
import type { LifecycleReadResult } from "./hook-approval-format.js";

export interface HookTurnBoundary {
  readonly ts: number;
  readonly inclusive: boolean;
}

export interface HookConfirmationTracker {
  readonly requestId: string;
  /** Active emitted card ID when reissued (defaults to `requestId`). */
  readonly cardId?: string;
  readonly action: "allow" | "deny";
  readonly outcome: "approved" | "denied";
  readonly optionLabel?: string;
  readonly optionScope: ApprovalOptionScope;
  readonly transport?: "hook" | "screen";
  readonly interrupt?: boolean;
  readonly sessionId?: string;
  readonly agentId: string;
  readonly toolName: string;
  readonly toolInputHash?: string;
  readonly entryTs: number;
  readonly writeStartedAt: number;
  readonly deliveredAt: number;
  readonly terminalResolvedBeforeWrite: boolean;
  leftBlocked: boolean;
  turnBoundary?: HookTurnBoundary;
  earliestAmbiguousToolTs?: number;
  sawCurrentTurnPrompt?: boolean;
}

function compareUnicodeCodePoints(a: string, b: string): number {
  const iterA = a[Symbol.iterator]();
  const iterB = b[Symbol.iterator]();
  while (true) {
    const nextA = iterA.next();
    const nextB = iterB.next();
    if (nextA.done && nextB.done) return 0;
    if (nextA.done) return -1;
    if (nextB.done) return 1;
    const cpA = nextA.value.codePointAt(0)!;
    const cpB = nextB.value.codePointAt(0)!;
    if (cpA !== cpB) return cpA - cpB;
  }
}

function serializeCanonicalToolInput(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "null";
    return JSON.stringify(value === 0 ? 0 : value);
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      parts.push(item === undefined || typeof item === "function" || typeof item === "symbol" ? "null" : serializeCanonicalToolInput(item));
    }
    return `[${parts.join(",")}]`;
  }
  if (typeof value === "object") {
    const src = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(src).sort(compareUnicodeCodePoints)) {
      const val = src[key];
      if (val === undefined || typeof val === "function" || typeof val === "symbol") continue;
      parts.push(`${JSON.stringify(key)}:${serializeCanonicalToolInput(val)}`);
    }
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(String(value));
}

/**
 * Compute the session-salted 32-char lowercase hex SHA-256 digest of a tool invocation's canonical `tool_input`,
 * matching `hooks-shell-script.mjs` so `PermissionRequest` correlates 1:1 with `PostToolUse` / `PostToolUseFailure`
 * without ever writing raw `tool_input` to post-tool event files.
 */
export function computeHookToolInputHash(
  sessionId: string,
  toolName: string,
  toolInput: unknown,
): string | undefined {
  const sid = sessionId.trim();
  const tn = toolName.trim();
  if (!sid || !tn || toolInput === undefined || toolInput === null) return undefined;
  try {
    const canon = serializeCanonicalToolInput(toolInput);
    return createHash("sha256").update(`v1\x00${sid}\x00${tn}\x00${canon}`, "utf8").digest("hex").slice(0, 32);
  } catch {
    return undefined;
  }
}

/** Whether `ev`'s `toolInputHash` proves it belongs to a different tool invocation than `expectedHash`. */
export function isDistinctToolInputHash(
  ev: Pick<HookEventRecord, "toolInputHash">,
  expectedHash: string | undefined,
): boolean {
  return Boolean(expectedHash && ev.toolInputHash && ev.toolInputHash !== expectedHash);
}

/** Whether a lifecycle event is a confirmation-eligible `PostToolUse` / `PostToolUseFailure` for `tracker`. */
function isConfirmationToolEvent(ev: HookEventRecord, tracker: HookConfirmationTracker): boolean {
  if (ev.event !== "PostToolUse" && ev.event !== "PostToolUseFailure") return false;
  if ((ev.agentId ?? "") !== tracker.agentId) return false;
  if (!ev.toolName || ev.toolName !== tracker.toolName) return false;
  return !isDistinctToolInputHash(ev, tracker.toolInputHash);
}

/** Whether a lifecycle event is a same-scope `PostToolUse` / `PostToolUseFailure` missing `toolName` (ambiguous). */
function isAmbiguousToolCompletionEvent(ev: HookEventRecord, agentId: string): boolean {
  if (ev.event !== "PostToolUse" && ev.event !== "PostToolUseFailure") return false;
  if ((ev.agentId ?? "") !== agentId) return false;
  return !ev.toolName;
}

/** Whether a lifecycle event is a `Stop` / `StopFailure` / `Interrupt` belonging strictly to `agentId`. */
function isScopedStopEvent(ev: HookEventRecord, agentId: string): boolean {
  if (ev.event !== "Stop" && ev.event !== "StopFailure" && ev.event !== "Interrupt") return false;
  return (ev.agentId ?? "") === agentId;
}

/** Whether a lifecycle event is a `UserPromptSubmit` belonging strictly to `agentId`. */
function isScopedPromptSubmitEvent(ev: HookEventRecord, agentId: string): boolean {
  if (ev.event !== "UserPromptSubmit") return false;
  return (ev.agentId ?? "") === agentId;
}

function earlierTurnBoundary(current: HookTurnBoundary | undefined, candidate: HookTurnBoundary): HookTurnBoundary {
  if (!current) return candidate;
  if (candidate.ts < current.ts) return candidate;
  if (candidate.ts === current.ts && !candidate.inclusive && current.inclusive) return candidate;
  return current;
}

function isWithinTurnBoundary(ts: number, boundary: HookTurnBoundary | undefined): boolean {
  if (!boundary) return true;
  return boundary.inclusive ? ts <= boundary.ts : ts < boundary.ts;
}

function recordAmbiguousTs(tracker: HookConfirmationTracker, ts: number): void {
  tracker.earliestAmbiguousToolTs =
    tracker.earliestAmbiguousToolTs === undefined ? ts : Math.min(tracker.earliestAmbiguousToolTs, ts);
}

/**
 * Evaluate one step of the Req 5.5 / §7.7 hook decision confirmation state machine.
 * Returns the final confirmation state when settled, or `null` while still `pending`.
 */
export function evaluateConfirmationTransition(
  tracker: HookConfirmationTracker,
  params: {
    readonly status: ApprovalContext["status"];
    readonly lifecycle: LifecycleReadResult;
    readonly nowMs: number;
    readonly confirmWindowMs: number;
  },
): DecisionConfirmation | null {
  if (tracker.action === "deny") {
    if (params.status === "blocked") tracker.leftBlocked = false;
    else if (params.status !== "unknown") tracker.leftBlocked = true;
  }

  const events = params.lifecycle.readable ? params.lifecycle.events : [];
  const matchingToolEvents = events.filter((ev) => isConfirmationToolEvent(ev, tracker));
  const ambiguousToolEvents = events.filter((ev) => isAmbiguousToolCompletionEvent(ev, tracker.agentId));
  const matchingStopEvents = events.filter((ev) => isScopedStopEvent(ev, tracker.agentId));
  const matchingPromptSubmitEvents = events.filter((ev) => isScopedPromptSubmitEvent(ev, tracker.agentId));
  const postWriteMinTs = Math.max(tracker.entryTs, tracker.writeStartedAt);

  // `UserPromptSubmit` runs as an async hook while `PermissionRequest` runs synchronously, so
  // Turn N's own `UserPromptSubmit` can stamp `ts_ms` slightly after `entryTs` under startup jitter.
  // Only treat a pre-write `UserPromptSubmit` in `(entryTs, writeStartedAt)` as a next-turn prompt
  // once Turn N's prompt is already accounted for (seen in `(lastPriorStopTs, entryTs]` or paired
  // with a second prompt before `writeStartedAt`).
  const lastPriorStopTs = matchingStopEvents.reduce<number | null>(
    (latest, ev) => (ev.ts < tracker.entryTs && (latest === null || ev.ts > latest) ? ev.ts : latest),
    null,
  );
  const hasCurrentTurnPrompt = matchingPromptSubmitEvents.some(
    (ev) => ev.ts <= tracker.entryTs && (lastPriorStopTs === null || ev.ts > lastPriorStopTs),
  );
  if (hasCurrentTurnPrompt) tracker.sawCurrentTurnPrompt = true;
  const preWritePromptsAfterEntry = matchingPromptSubmitEvents.filter(
    (ev) => ev.ts > tracker.entryTs && ev.ts < tracker.writeStartedAt,
  );
  const hasNextTurnPromptBeforeWrite = tracker.sawCurrentTurnPrompt
    ? preWritePromptsAfterEntry.length >= 1
    : preWritePromptsAfterEntry.length >= 2;

  const resolvedBeforeWrite =
    tracker.terminalResolvedBeforeWrite ||
    matchingToolEvents.some((ev) => ev.ts >= tracker.entryTs && ev.ts < tracker.writeStartedAt) ||
    matchingStopEvents.some((ev) => ev.ts >= tracker.entryTs && ev.ts < tracker.writeStartedAt) ||
    hasNextTurnPromptBeforeWrite;

  for (const ev of matchingStopEvents) {
    if (ev.ts >= postWriteMinTs) {
      tracker.turnBoundary = earlierTurnBoundary(tracker.turnBoundary, { ts: ev.ts, inclusive: true });
    }
  }
  for (const ev of matchingPromptSubmitEvents) {
    if (ev.ts >= postWriteMinTs && ev.ts > tracker.entryTs) {
      tracker.turnBoundary = earlierTurnBoundary(tracker.turnBoundary, { ts: ev.ts, inclusive: false });
    }
  }

  for (const ev of ambiguousToolEvents) {
    if (ev.ts >= tracker.entryTs) {
      recordAmbiguousTs(tracker, ev.ts);
    }
  }

  // Post-write `PostToolUseFailure` on Deny (when not excluded as a distinct `toolInputHash`) is ambiguous:
  // it could be a legacy unhashed follow-up failure, a raced terminal Allow whose command failed, or a CLI
  // build emitting `PostToolUseFailure` on Deny. Never report `contradicted` ("Not applied"), and never treat
  // it as confirmation evidence (settles to `unconfirmed` if still within this turn at window expiry).
  if (tracker.action === "deny") {
    for (const ev of matchingToolEvents) {
      if (ev.event === "PostToolUseFailure" && ev.ts >= postWriteMinTs) {
        recordAmbiguousTs(tracker, ev.ts);
      }
    }
  }

  const turnToolEvents = matchingToolEvents.filter((ev) => isWithinTurnBoundary(ev.ts, tracker.turnBoundary));
  const hasAmbiguousTurnToolEvent =
    tracker.earliestAmbiguousToolTs !== undefined &&
    isWithinTurnBoundary(tracker.earliestAmbiguousToolTs, tracker.turnBoundary);

  const deniedButExecuted =
    tracker.action === "deny" &&
    turnToolEvents.some((ev) => ev.event === "PostToolUse" && ev.ts >= tracker.entryTs);

  if (resolvedBeforeWrite || deniedButExecuted) return "contradicted";
  if (tracker.action === "allow" && turnToolEvents.some((ev) => ev.ts >= postWriteMinTs)) {
    return "confirmed";
  }
  if (params.nowMs - tracker.deliveredAt >= params.confirmWindowMs) {
    if (tracker.action === "allow") return "unconfirmed";
    return !hasAmbiguousTurnToolEvent &&
      tracker.leftBlocked &&
      params.status !== "blocked" &&
      params.status !== "unknown" &&
      params.lifecycle.readable
      ? "confirmed"
      : "unconfirmed";
  }
  return null;
}
