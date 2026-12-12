import { randomUUID } from "node:crypto";
import type { ProviderEvent, ProviderPrompt } from "@getpaseo/plugin/server/provider";
import { remoteHostOf } from "../shared/remote.js";
import type { PromptDelivery, PromptDeliveryContext, PromptErrorCode } from "./harness/types.js";
export type { PromptErrorCode } from "./harness/types.js";
import { sleep } from "./backend/async.js";
import { findDisallowedControlChar } from "./backend/shell-quote.js";
import { formatLexicalRejection } from "./harness/prompt-guards.js";
import { unreadableTranscriptPromptError } from "./harness/transcript-unreadable.js";
import { hashGuardedScreen } from "./backend/guarded-write.js";
import {
  AgentPromptedResultSchema,
  GuardedSendKeysResultSchema,
  PaneInterruptResultSchema,
  PaneProcessInfoResultSchema,
  PaneReadResultSchema,
  type AgentSessionRef,
} from "./backend/protocol.js";
import { BackendError, DEFINITE_PRE_WRITE_ERRORS, InputValidationFreezeError } from "./backend/types.js";
import { isPlainShellForeground } from "./shell.js";
import { sameRef, sessionRefOf } from "./binding.js";
import {
  assertSafeAttachmentPath,
  formatPromptWithAttachments,
  savePromptImages,
  type ImageAttachmentInput,
} from "./attachments.js";
import { isTextAttachment, renderProviderContentAsText } from "./prompt-content.js";
import type { MuxHarnessSession } from "./session.js";

/**
 * Strict subset of {@link DEFINITE_PRE_WRITE_ERRORS} indicating that `pane.send_text` bracketed paste
 * itself is unsupported by the backend (0 bytes written), so falling back to text-attachment
 * `submitPrompt` is safe and meaningful. All other definite pre-write errors (`process_changed`,
 * `agent_not_ready` such as copy-mode or password input, `agent_blocked`, `pane_not_found`,
 * `agent_not_found`, `invalid_params`, etc.) must reject as `not_written` without falling back.
 */
const IMAGE_PASTE_FALLBACK_ERRORS: ReadonlySet<string> = new Set([
  "hc_unsupported",
  "unknown_method",
]);
const BRACKETED_LINE_SETTLE_MS = 150;
const BRACKETED_EACH_SETTLE_MS = 120;
/**
 * Bounded observation window (ms) after sending interrupt keys on backends without `nativeInterrupt`
 * (aligned with the 3 s native interrupt watch). Emits `still_working` warning if the turn stays active;
 * never auto-resends keys.
 */
export const DEFAULT_FALLBACK_INTERRUPT_CONFIRM_MS = 3_000;
export const DEFAULT_FALLBACK_INTERRUPT_POLL_MS = 500;

export type PromptResult = Extract<ProviderEvent, { type: "session.prompt_result" }>["result"];

/** Maximum settled `clientMessageId` outcomes retained per session for idempotent deduplication (FIFO eviction). */
export const MAX_PROMPT_RESULT_CACHE = 64;

interface InFlightEntry {
  readonly promise: Promise<PromptResult | null>;
  resolve(result: PromptResult | null): void;
  settled: boolean;
}

/** How a turn named by a recorded `turn`/`steer` result ended. */
interface TurnEnd {
  readonly state: "completed" | "failed" | "canceled";
  readonly message?: string;
}

/** The idempotency record of one `clientMessageId`: its settled result and, for a turn or steer, how that turn ended. */
interface PromptRecord {
  readonly result: PromptResult;
  end?: TurnEnd;
}

/** Where a delivery attempt got to, so a failure that escapes it can be classified honestly. */
interface DeliveryProgress {
  /** Set just before the first terminal write; until then nothing of this attempt can have reached the pane. */
  deliveryStarted: boolean;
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

function dedupKey(clientMessageId: string | undefined | null): string | null {
  if (typeof clientMessageId !== "string" || clientMessageId.trim().length === 0) return null;
  return clientMessageId;
}

/**
 * Cache every settled delivery outcome where bytes may have reached the terminal (`turn`, `steer`,
 * and `failed` with `written_not_submitted` or `delivery_uncertain`). `{ type: "completed" }` is
 * never emitted or cached directly; it is only synthesized on replay when a cached `turn`/`steer`
 * refers to a turn that has already ended `completed` (any other end replays `delivery_uncertain`).
 *
 * Intentionally do NOT cache `failed` with `code: "not_written"`: nothing was written, so legitimate
 * daemon retries using the same `clientMessageId` (e.g. `steer` → `auto` fallback or queued `handBack`
 * retries after transient `busy`/`blocked`) must be allowed to proceed.
 */
function shouldCachePromptResult(result: PromptResult): boolean {
  if (result.type === "turn" || result.type === "steer") return true;
  return result.type === "failed" &&
    (result.error.code === "written_not_submitted" || result.error.code === "delivery_uncertain");
}

function isRemoteTarget(ids: ReadonlyArray<string | null | undefined>): boolean {
  return ids.some((id) => typeof id === "string" && remoteHostOf(id) !== null);
}

export interface PromptExpectation {
  terminalId: string;
  /** The bound native session the reply must name; null (pane-bound sessions) accepts whatever ref the agent reports. */
  sessionRef: AgentSessionRef | null;
  /** Whether the backend's `agent` kind in the reply belongs to the bound adapter. */
  accepts(kind: string | null | undefined): boolean;
}

/** Only server errors proven to occur before input submission are definite rejection. */
export function classifyPromptDelivery(result: unknown, error: unknown, expect: PromptExpectation): PromptDelivery {
  if (error !== undefined) {
    return error instanceof BackendError && DEFINITE_PRE_WRITE_ERRORS.has(error.code)
      ? { type: "rejected", message: error.message }
      : { type: "uncertain", message: error instanceof Error ? error.message : String(error) };
  }
  const parsed = AgentPromptedResultSchema.safeParse(result);
  if (!parsed.success || parsed.data.agent.terminal_id !== expect.terminalId || !expect.accepts(parsed.data.agent.agent) ||
      (expect.sessionRef !== null && !sameRef(sessionRefOf(parsed.data.agent), expect.sessionRef))) {
    return { type: "uncertain", message: "The prompt response did not confirm the bound native agent" };
  }
  return { type: "accepted" };
}

function formatImagesPastedFreezeMessage(reason: string): string {
  const trimmed = reason.trim().replace(/\.+$/, "");
  return trimmed
    ? `Images were pasted into the terminal, but Enter was not sent: ${trimmed}. Submit or clear them in the terminal.`
    : "Images were pasted into the terminal, but Enter was not sent. Submit or clear them in the terminal.";
}

export class PromptController {
  /** The submission being admitted/delivered; a Stop that arrives meanwhile waits for it (see `interrupt`). */
  private inFlight: Promise<void> | null = null;
  private readonly maxResultCache: number;
  private readonly results = new Map<string, PromptRecord>();
  private readonly inFlightById = new Map<string, InFlightEntry>();
  /**
   * Scoped formatter active ONLY while an in-flight delivery is inside a post-paste pre-Enter window
   * (managed via `withWrittenNotSubmitted`'s `try / finally`).
   */
  private writtenNotSubmittedFormat: ((reason: string) => string) | null = null;
  private interruptWatchTimer: ReturnType<typeof setTimeout> | null = null;
  private interruptWatchSeq = 0;

  constructor(private readonly session: MuxHarnessSession, options?: { maxResultCache?: number }) {
    this.maxResultCache = Math.max(1, options?.maxResultCache ?? MAX_PROMPT_RESULT_CACHE);
  }

  /**
   * Explicit delivery-safety classification and message for an in-flight `pending` reservation if
   * `session.freeze()` fires `bindingLost` before delivery finishes.
   */
  pendingBindingLoss(description: string): { code: PromptErrorCode; pendingMessage?: string } {
    if (this.writtenNotSubmittedFormat) {
      return {
        code: "written_not_submitted",
        pendingMessage: this.writtenNotSubmittedFormat(description),
      };
    }
    return { code: "delivery_uncertain" };
  }

  private async withWrittenNotSubmitted<T>(format: (reason: string) => string, fn: () => Promise<T>): Promise<T> {
    const previous = this.writtenNotSubmittedFormat;
    this.writtenNotSubmittedFormat = format;
    try {
      return await fn();
    } finally {
      this.writtenNotSubmittedFormat = previous;
    }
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
    this.session.emit({
      type: "session.prompt_result",
      sessionId: this.session.sessionId,
      clientMessageId,
      result: this.replayResult(result, end),
    });
  }

  /**
   * Answer a duplicate `clientMessageId` from its idempotency record, or from the in-flight attempt once it settles.
   * Returns null (synchronously, so no second attempt can slip in) when this id has no outcome and nothing in flight.
   */
  private replayDuplicate(key: string, clientMessageId: string): Promise<void> | null {
    const cached = this.results.get(key);
    if (cached !== undefined) {
      this.emitReplay(clientMessageId, cached.result, cached.end);
      return Promise.resolve();
    }
    const existing = this.inFlightById.get(key);
    if (!existing) return null;
    return existing.promise.then((result) => {
      if (result === null || this.session.isAborted) return;
      const record = this.results.get(key);
      this.emitReplay(clientMessageId, result, record?.result === result ? record.end : undefined);
    });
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

  /**
   * A `session.prompt` dispatch for this session threw outside {@link prompt}'s own handling (for example before the
   * controller ran). Settle it through the idempotency record: a `clientMessageId` that already has an outcome (or an
   * attempt in flight) gets that outcome; otherwise nothing proves the text was not written, so report
   * `delivery_uncertain`, which also keeps a retry of the same id from being resent.
   */
  promptFailed(prompt: ProviderPrompt, message: string): Promise<void> {
    if (this.session.isAborted) return Promise.resolve();
    const key = dedupKey(prompt.clientMessageId);
    const duplicate = key !== null ? this.replayDuplicate(key, prompt.clientMessageId) : null;
    if (duplicate) return duplicate;
    this.emitResult(prompt.clientMessageId, { type: "failed", error: { message, code: "delivery_uncertain" } });
    return Promise.resolve();
  }

  /** Single choke point for all session-level `session.prompt_result` emissions (recording, waiter wakeup, emit). */
  emitResult(clientMessageId: string, result: PromptResult): void {
    if (this.session.isAborted) return;
    const key = dedupKey(clientMessageId);
    if (key !== null) {
      this.recordResult(key, result);
      const inflight = this.inFlightById.get(key);
      if (inflight) {
        if (!inflight.settled) {
          inflight.settled = true;
          inflight.resolve(result);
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

  private recordResult(key: string, result: PromptResult): void {
    if (!shouldCachePromptResult(result)) return;
    if (!this.results.has(key) && this.results.size >= this.maxResultCache) {
      const oldest = this.results.keys().next().value;
      if (oldest !== undefined) this.results.delete(oldest);
    }
    this.results.set(key, { result });
  }

  /** Release cached results and wake any pending duplicate waiters when the session closes. */
  close(): void {
    for (const entry of this.inFlightById.values()) {
      if (!entry.settled) {
        entry.settled = true;
        entry.resolve(null);
      }
    }
    this.inFlightById.clear();
    this.results.clear();
    this.inFlight = null;
    this.writtenNotSubmittedFormat = null;
    this.cancelInterruptWatch();
  }

  /** Stop any active post-interrupt confirmation watch without clearing prompt idempotency records. */
  cancelInterruptWatch(): void {
    this.interruptWatchSeq++;
    if (this.interruptWatchTimer !== null) {
      clearTimeout(this.interruptWatchTimer);
      this.interruptWatchTimer = null;
    }
  }

  /**
   * Observe a non-`nativeInterrupt` Stop for a bounded window without ever resending keys.
   * Reconciles live state until either the turn ends (`!active()`) or the window expires —
   * emitting the same `still_working` warning as native interrupt if the agent is still working/blocked.
   */
  private watchFallbackInterrupt(generation: number, turnId: string, keyLabel: string): void {
    this.cancelInterruptWatch();
    const session = this.session;
    const state = session.state;
    const seq = this.interruptWatchSeq;
    const confirmMs = Math.max(0, session.deps.interruptConfirmMs ?? DEFAULT_FALLBACK_INTERRUPT_CONFIRM_MS);
    const pollMs = Math.max(10, session.deps.interruptPollMs ?? DEFAULT_FALLBACK_INTERRUPT_POLL_MS);
    const maxPolls = Math.max(1, Math.ceil(confirmMs / pollMs) + 2);
    const startedAt = session.now();
    let polls = 0;

    const active = (): boolean =>
      this.interruptWatchSeq === seq &&
      session.current(generation) &&
      state.outcome === "active" &&
      state.connected &&
      state.tracker.activeTurn === turnId &&
      (state.tracker.isActive || state.tracker.isUncertain);

    const scheduleNext = (): void => {
      if (!active()) return;
      const remaining = confirmMs - (session.now() - startedAt);
      const delay = remaining <= 0 ? 0 : Math.min(pollMs, remaining);
      const timer = setTimeout(() => {
        if (this.interruptWatchTimer === timer) this.interruptWatchTimer = null;
        void tick();
      }, delay);
      timer.unref?.();
      this.interruptWatchTimer = timer;
    };

    const tick = async (): Promise<void> => {
      if (!active()) return;
      polls++;
      try {
        await session.live.reconcile();
      } catch {
        return;
      }
      if (!active()) return;
      const elapsed = session.now() - startedAt;
      if (elapsed >= confirmMs) {
        if (state.status === "working" || state.status === "blocked") {
          session.emit({
            type: "session.notice",
            sessionId: session.sessionId,
            notice: {
              id: "interrupt-pending",
              severity: "warning",
              title: "Interrupt has not ended the turn",
              description: `Sent ${keyLabel}, but the agent is still working; check the attached terminal.`,
            },
          });
          state.tracker.interruptRequested({ noticed: true });
        }
        return;
      }
      if (polls >= maxPolls) return;
      scheduleNext();
    };

    scheduleNext();
  }

  async prompt(prompt: ProviderPrompt): Promise<void> {
    const session = this.session;
    if (session.isAborted) return;
    const key = dedupKey(prompt.clientMessageId);
    const duplicate = key !== null ? this.replayDuplicate(key, prompt.clientMessageId) : null;
    if (duplicate) return duplicate;
    let entry: InFlightEntry | null = null;
    if (key !== null) {
      let resolve!: (result: PromptResult | null) => void;
      const promise = new Promise<PromptResult | null>((r) => { resolve = r; });
      entry = { promise, resolve, settled: false };
      this.inFlightById.set(key, entry);
    }
    const progress: DeliveryProgress = { deliveryStarted: false };
    try {
      await this.admit(prompt, progress);
    } catch (error) {
      // `admit` settles its own failures, so this one escaped it. Settle it here, through `emitResult`, so waiting
      // duplicates get the same answer and a replay matches it; skip it if this attempt already has a result. Only an
      // attempt that never reached its first terminal write is provably `not_written`. (A blank clientMessageId has
      // no in-flight entry, so whether it already got a result cannot be told; it gets this one too.)
      if (!session.isAborted && (entry === null || !entry.settled)) {
        const message = error instanceof Error ? error.message : String(error);
        this.emitResult(prompt.clientMessageId, { type: "failed",
          error: { message, code: progress.deliveryStarted ? "delivery_uncertain" : "not_written" } });
      }
    } finally {
      if (key !== null && entry !== null) {
        if (!entry.settled) {
          entry.settled = true;
          entry.resolve(null);
        }
        if (this.inFlightById.get(key) === entry) {
          this.inFlightById.delete(key);
        }
      }
    }
  }

  private async admit(prompt: ProviderPrompt, progress: DeliveryProgress): Promise<void> {
    const session = this.session;
    const state = session.state;
    if (session.isAborted) return;
    const fail = (message: string, code: PromptErrorCode = "not_written") =>
      this.emitResult(prompt.clientMessageId, { type: "failed", error: { message, code } });
    if (state.outcome !== "active") {
      return fail(session.adapter.binding === "pane"
          ? "This pane conversation is read-only. Open the current agent from the Mux screen to continue in a new chat."
          : state.binding.sessionRef === null
            ? "This conversation is read-only because no native session reference was reported for this agent. Install or reload the agent's session hook, then open a new chat from the Mux screen."
            : "This conversation is read-only; import the current native session separately to continue");
    }
    if (!state.connected) return fail("Input is suspended until the terminal backend and the bound native session are reconciled");
    if (prompt.delivery !== "auto" && prompt.delivery !== "steer") {
      return fail("Only auto and steer delivery prompts are supported");
    }
    const isSteer = prompt.delivery === "steer";
    if (isSteer) {
      if (!session.adapter.supportsSteer) return fail("Mid-turn steering is not supported for this agent");
      if (state.admitting) return fail("Another message is already being delivered");
      if (!state.tracker.activeTurn || state.tracker.isPending) {
        return fail("No active turn is running to steer");
      }
    } else if (state.admitting || state.tracker.activeTurn) {
      return fail("Agent is already working");
    }
    const imageParts: ImageAttachmentInput[] = [];
    const uploadedPaths: string[] = [];
    let rawText = "";
    if (prompt.input.type === "command") {
      const cmdName = prompt.input.name.trim().replace(/^\/+/, "");
      if (!cmdName || /[\s\r\n\0]/.test(cmdName)) {
        return fail("Invalid slash command name");
      }
      const cmdArgs = prompt.input.arguments.trim();
      rawText = cmdArgs ? `/${cmdName} ${cmdArgs}` : `/${cmdName}`;
    } else if (prompt.input.type === "message") {
      const textParts: string[] = [];
      for (const part of prompt.input.content) {
        if (part.type === "text" && !isTextAttachment(part)) {
          textParts.push(part.text);
        } else if (part.type === "image") {
          imageParts.push({ data: part.data, mimeType: part.mimeType });
        } else if (part.type === "uploaded_file") {
          if (typeof part.path === "string") {
            try {
              assertSafeAttachmentPath(part.path);
            } catch (error) {
              return fail(error instanceof Error ? error.message : String(error), "not_written");
            }
            const trimmed = part.path.trim();
            if (trimmed) uploadedPaths.push(trimmed);
          }
        } else {
          const rendered = renderProviderContentAsText(part);
          if (rendered !== null) {
            textParts.push(rendered);
          } else {
            return fail(`Unsupported prompt content part type: ${String((part as { type?: unknown } | null | undefined)?.type ?? "unknown")}`);
          }
        }
      }
      rawText = textParts.join("\n");
    } else {
      return fail("Only message and command prompts are supported");
    }
    const hasAttachments = imageParts.length > 0 || uploadedPaths.length > 0;
    if (!rawText.trim() && !hasAttachments) return fail("Prompt cannot be empty");
    // One gate for every adapter and backend: a non-whitespace C0/DEL byte (Ctrl+C, Ctrl+D, Esc, ...) must never reach a
    // terminal, whichever path delivers the text (adapter guard, backend `agent.prompt`, or a paste). Uploaded paths are
    // inlined into the text, so they are checked too.
    const controlChar = findDisallowedControlChar([rawText, ...uploadedPaths].join("\n"));
    if (controlChar !== null) {
      return fail(formatLexicalRejection(session.adapter.label, { kind: "control_char", codePoint: controlChar }));
    }
    if (hasAttachments && isRemoteTarget([state.binding.terminalId, state.paneId])) {
      return fail("Local image and file attachments cannot be sent to a remote terminal pane");
    }
    const steerTurnId = isSteer ? state.tracker.activeTurn : null;
    // Only track `this.inFlight` once entering the `state.admitting = true` critical section so
    // fast-fail rejections and duplicate dedup hits never clobber an active admission's `inFlight`.
    const run = this.admitAndDeliver(prompt, { isSteer, steerTurnId, imageParts, uploadedPaths, rawText, hasAttachments }, fail, progress);
    this.inFlight = run;
    try {
      await run;
    } finally {
      if (this.inFlight === run) this.inFlight = null;
    }
  }

  private async admitAndDeliver(
    prompt: ProviderPrompt,
    parsed: {
      isSteer: boolean;
      steerTurnId: string | null;
      imageParts: ImageAttachmentInput[];
      uploadedPaths: string[];
      rawText: string;
      hasAttachments: boolean;
    },
    fail: (message: string, code?: PromptErrorCode) => void,
    progress: DeliveryProgress,
  ): Promise<void> {
    const session = this.session;
    const state = session.state;
    const { isSteer, steerTurnId, imageParts, uploadedPaths, rawText, hasAttachments } = parsed;
    // This reservation is synchronous: no second request can pass while preflight awaits I/O.
    state.admitting = true;
    const generation = state.generation;
    let reserved = false;
    let pastedCount = 0;
    try {
      const agent = await session.validateAgent();
      if (!session.current(generation) || !agent || !state.connected) {
        if (!session.isAborted) fail("The bound native agent is unavailable; input was not sent");
        return;
      }
      if (hasAttachments && isRemoteTarget([agent.terminal_id, agent.pane_id])) {
        return fail("Local image and file attachments cannot be sent to a remote terminal pane");
      }
      await session.live.readTranscript();
      if (!session.current(generation) || !state.connected) {
        if (!session.isAborted) fail("The conversation changed before delivery; input was not sent");
        return;
      }
      const snapshot = state.snapshot;
      // An unreadable transcript cannot confirm delivery or turn state; say why instead of "unknown turn".
      if (session.adapter.turnEvidence === "transcript" && snapshot?.unreadable) {
        return fail(unreadableTranscriptPromptError(snapshot.unreadable, session.adapter.label));
      }
      const baselineUserIds = new Set(snapshot?.items.filter((item) => item.type === "user_message").map((item) => item.id) ?? []);
      if (isSteer) {
        if (!steerTurnId || state.tracker.activeTurn !== steerTurnId || state.tracker.isPending) {
          return fail("The active turn ended before steering could be delivered");
        }
        if (agent.agent_status === "blocked") {
          return fail("The agent is waiting for approval; respond to the permission prompt instead of steering");
        }
        if (agent.agent_status !== "working") {
          return fail("The agent is not currently working; send a normal message instead");
        }
      } else {
        if (agent.agent_status === "blocked") {
          return fail("Waiting for approval — tap Allow or Deny on the permission prompt above, then resend.");
        }
        // Status evidence: the pane's screen is not a native turn state, so only the backend's own idle/done gates input.
        const nativeBusy = session.adapter.turnEvidence === "transcript" && snapshot !== null && snapshot.turnState !== "idle";
        if (state.tracker.activeTurn || (agent.agent_status !== "idle" && agent.agent_status !== "done") || nativeBusy) {
          return fail("The active conversation has an unfinished or unknown turn; finish it in the terminal");
        }
      }
      const occupant = state.binding.occupant;
      const ref = state.binding.sessionRef;
      let activeAgent = agent;
      let processInfo = state.process;
      if (!occupant || !processInfo || (session.adapter.binding === "native-ref" && !session.lazySessionRef && !ref)) return fail("The native process identity could not be validated");
      let savedImagePaths: string[] = [];
      if (imageParts.length > 0) {
        try {
          savedImagePaths = await savePromptImages(imageParts);
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
        if (!session.current(generation) || !state.connected) {
          if (!session.isAborted) fail("The conversation changed before delivery; input was not sent");
          return;
        }
        // Writing up to 80 MiB of attachments to disk takes noticeable time; re-verify occupant and status before sending.
        const postSaveAgent = await session.validateAgent();
        if (!session.current(generation) || !postSaveAgent || !state.connected || state.outcome !== "active") {
          if (!session.isAborted) fail("The bound native agent became unavailable while preparing attachments; input was not sent");
          return;
        }
        if (isRemoteTarget([postSaveAgent.terminal_id, postSaveAgent.pane_id])) {
          return fail("Local image and file attachments cannot be sent to a remote terminal pane");
        }
        const postSaveOccupant = state.binding.occupant;
        const postSaveProcess = state.process;
        if (
          !postSaveOccupant ||
          !postSaveProcess ||
          postSaveOccupant.pid !== occupant.pid ||
          postSaveOccupant.instanceId !== occupant.instanceId
        ) {
          return fail("The bound agent changed while preparing attachments; input was not sent");
        }
        if (isSteer) {
          if (!steerTurnId || state.tracker.activeTurn !== steerTurnId || state.tracker.isPending) {
            return fail("The active turn ended before steering could be delivered");
          }
          if (postSaveAgent.agent_status === "blocked") {
            return fail("The agent is waiting for approval; respond to the permission prompt instead of steering");
          }
          if (postSaveAgent.agent_status !== "working") {
            return fail("The agent is not currently working; send a normal message instead");
          }
        } else {
          if (postSaveAgent.agent_status === "blocked") {
            return fail("Waiting for approval — tap Allow or Deny on the permission prompt above, then resend.");
          }
          if (state.tracker.activeTurn || (postSaveAgent.agent_status !== "idle" && postSaveAgent.agent_status !== "done")) {
            return fail("The active conversation has an unfinished or unknown turn; finish it in the terminal");
          }
        }
        activeAgent = postSaveAgent;
        processInfo = postSaveProcess;
      }
      const pasteMode = session.adapter.imagePasteMode ?? "text";
      const wantsBracketedPaste =
        savedImagePaths.length > 0 &&
        (pasteMode === "bracketed-line" || pasteMode === "bracketed-each");
      const fallbackText = hasAttachments ? formatPromptWithAttachments(rawText, savedImagePaths, uploadedPaths) : rawText;
      let deliveredLabel = fallbackText;
      let pastedImages = 0;
      const target = { pid: occupant.pid, ref, instanceId: occupant.instanceId,
        paneId: activeAgent.pane_id, terminalId: activeAgent.terminal_id, agentKind: activeAgent.agent ?? null,
        pane: { paneId: activeAgent.pane_id, terminalId: activeAgent.terminal_id, process: processInfo } };
      const ctx: PromptDeliveryContext = {
        clientMessageId: prompt.clientMessageId,
        delivery: prompt.delivery,
        ...(session.deps.promptSettleMs !== undefined ? { promptSettleMs: session.deps.promptSettleMs } : {}),
        ...(session.deps.capabilities ? { capabilities: session.deps.capabilities } : {}),
        signal: session.signal,
        request: session.deps.request,
      };
      const followUpText = uploadedPaths.length > 0 ? formatPromptWithAttachments(rawText, [], uploadedPaths) : rawText;
      // Run the pre-send input check BEFORE reserving a turn or setting `deliveryStarted`:
      // nothing has been written yet, so a freeze, throw, or rejection here is strictly `not_written`
      // and must never be cached as `delivery_uncertain`.
      const preCheck = wantsBracketedPaste && session.adapter.checkPromptInput
        ? await session.adapter.checkPromptInput(target, followUpText, ctx)
        : null;
      if (!session.current(generation) || !state.connected || state.outcome !== "active") {
        if (!session.isAborted) fail("The conversation changed before delivery; input was not sent", "not_written");
        return;
      }
      if (preCheck) {
        return fail(preCheck.message, "not_written");
      }
      if (isSteer) {
        if (!steerTurnId || state.tracker.activeTurn !== steerTurnId || state.tracker.isPending) {
          return fail("The active turn ended before steering could be delivered", "not_written");
        }
      } else {
        if (state.tracker.activeTurn) {
          return fail("The active conversation has an unfinished or unknown turn; finish it in the terminal", "not_written");
        }
        state.pending = { clientMessageId: prompt.clientMessageId, text: fallbackText,
          previousUserIds: baselineUserIds };
        state.turnBaselineEndId = snapshot?.lastTurnEndId ?? null;
        // No turn is active here (checked above): a `working` flag left by an earlier uncertain or cancelled delivery is stale.
        state.workingSeen = false;
        state.tracker.reservePending({ turnId: randomUUID(), clientMessageId: prompt.clientMessageId,
          baseline: { stateChangeSeq: activeAgent.state_change_seq, completionSeq: activeAgent.completion_seq ?? null } });
        reserved = true;
      }

      let outcome: PromptDelivery;
      progress.deliveryStarted = true;
      if (wantsBracketedPaste) {
        const useSingleLine = pasteMode === "bracketed-line" && savedImagePaths.every((p) => !/\s/.test(p));
        const payloads = useSingleLine ? [savedImagePaths.join(" ")] : savedImagePaths;
        const settleMs =
          session.deps.imagePasteSettleMs ?? (useSingleLine ? BRACKETED_LINE_SETTLE_MS : BRACKETED_EACH_SETTLE_MS);
        let pasteError: unknown = null;
        let pasteAbortedPreWrite = false;
        for (const payload of payloads) {
          if (session.signal.aborted) {
            pasteError = new BackendError("aborted", "Prompt delivery was aborted before images were pasted");
            pasteAbortedPreWrite = true;
            break;
          }
          try {
            await session.deps.request(
              "pane.send_text",
              { pane_id: activeAgent.pane_id, text: payload, bracketed: true, expected_pid: occupant.pid },
              { signal: session.signal },
            );
            pastedCount += 1;
            await sleep(settleMs, session.signal);
          } catch (error) {
            pasteError = error;
            break;
          }
        }
        if (pasteError !== null) {
          if (pastedCount === 0) {
            if (pasteAbortedPreWrite) {
              // Abort fired before `pane.send_text` was invoked: nothing was written.
              outcome = { type: "rejected", message: "Prompt delivery was aborted before images were pasted" };
            } else if (pasteError instanceof BackendError && DEFINITE_PRE_WRITE_ERRORS.has(pasteError.code)) {
              if (
                !session.signal.aborted &&
                session.current(generation) &&
                IMAGE_PASTE_FALLBACK_ERRORS.has(pasteError.code)
              ) {
                // Backend proved zero bytes were written because bracketed/text paste is unsupported:
                // fall back safely to text attachment format.
                outcome = await session.adapter.submitPrompt(target, fallbackText, ctx);
              } else {
                // Definitely rejected before writing (e.g. `process_changed`, copy-mode/password
                // `agent_not_ready`, `agent_blocked`, `pane_not_found`, `invalid_params`, or
                // aborted/frozen session): do not fall back; report `not_written`.
                outcome = { type: "rejected", message: pasteError.message };
              }
            } else {
              // Transport, timeout, mid-write abort, or unknown error: bytes may already have reached
              // the terminal. Never fall back or resend; report uncertain (`delivery_uncertain`).
              outcome = {
                type: "uncertain",
                message: `Image paste could not be confirmed: ${pasteError instanceof Error ? pasteError.message : String(pasteError)}`,
              };
            }
          } else {
            // Partial paste already landed in the terminal: never double-submit or report `not_written`.
            outcome = {
              type: "uncertain",
              message: `Image paste partially failed after ${pastedCount} attachment(s): ${pasteError instanceof Error ? pasteError.message : String(pasteError)}`,
            };
          }
        } else {
          const imageOnlyLabel = savedImagePaths.length === 1 ? "[Attached image]" : `[Attached ${savedImagePaths.length} images]`;
          deliveredLabel = followUpText.trim() ? followUpText : imageOnlyLabel;
          pastedImages = savedImagePaths.length;
          if (!isSteer && state.pending) {
            state.pending.text = deliveredLabel;
            state.pending.pastedImages = pastedImages;
          }
          if (followUpText.trim()) {
            outcome = await session.adapter.submitPrompt(target, followUpText, {
              ...ctx,
              hasPastedAttachments: true,
              expectedAttachmentPaths: savedImagePaths,
            });
          } else {
            // Pure-image submission sends a raw Enter key without `agent.prompt`: re-verify occupant and blocked status
            // after the bracketed-paste settle delay so we never press Enter into a shell or an approval prompt.
            // Capture the visible screen BEFORE re-verifying: the guarded Enter below is then rejected if the
            // screen changed at any point between this capture and the write, including while the checks ran
            // (e.g. an approval dialog appearing after the status read).
            // Images are already pasted into the input box; any failure or freeze before `pane.guarded_send_keys`
            // is strictly `written_not_submitted`.
            const preEnter = await this.withWrittenNotSubmitted(formatImagesPastedFreezeMessage, async () => {
              let expectedScreenHash: string | null = null;
              let screenReadError: string | null = null;
              try {
                const rawRead = await session.deps.request(
                  "pane.read",
                  { pane_id: activeAgent.pane_id, source: "visible", strip_ansi: true },
                  { signal: session.signal },
                );
                const parsedRead = PaneReadResultSchema.safeParse(rawRead);
                if (!parsedRead.success) {
                  screenReadError = "Could not verify the terminal screen before submitting images; Enter was not sent";
                } else {
                  expectedScreenHash = hashGuardedScreen(parsedRead.data.read.text);
                }
              } catch (error) {
                screenReadError = `Could not verify the terminal screen before submitting images; Enter was not sent: ${error instanceof Error ? error.message : String(error)}`;
              }
              let preEnterError: string | null = null;
              let preEnterAgent: Awaited<ReturnType<typeof session.validateAgent>> = null;
              try {
                preEnterAgent = await session.validateAgent();
              } catch (error) {
                if (error instanceof InputValidationFreezeError && session.current(generation) && state.outcome === "active") {
                  session.freeze(error.title, error.message);
                } else {
                  preEnterError = `Could not re-verify the bound agent before submitting images; Enter was not sent: ${error instanceof Error ? error.message : String(error)}`;
                }
              }
              return { expectedScreenHash, screenReadError, preEnterError, preEnterAgent };
            });
            const { expectedScreenHash, screenReadError, preEnterError, preEnterAgent } = preEnter;
            if (!session.current(generation)) {
              if (isSteer && !session.isAborted) {
                fail(
                  formatImagesPastedFreezeMessage("the bound native agent became unavailable"),
                  "written_not_submitted",
                );
              }
              return;
            }
            if (preEnterError !== null) {
              outcome = { type: "written_not_submitted", message: preEnterError };
            } else if (!preEnterAgent || !state.connected || state.outcome !== "active") {
              outcome = {
                type: "written_not_submitted",
                message: "The bound native agent became unavailable after images were pasted; Enter was not sent",
              };
            } else {
              const currentOccupant = state.binding.occupant;
              if (
                !currentOccupant ||
                currentOccupant.pid !== occupant.pid ||
                currentOccupant.instanceId !== occupant.instanceId ||
                preEnterAgent.pane_id !== activeAgent.pane_id ||
                preEnterAgent.terminal_id !== activeAgent.terminal_id
              ) {
                outcome = {
                  type: "written_not_submitted",
                  message: "The bound agent changed after images were pasted; Enter was not sent",
                };
              } else if (preEnterAgent.agent_status === "blocked") {
                outcome = {
                  type: "written_not_submitted",
                  message: "The agent is waiting for approval after images were pasted; Enter was not sent",
                };
              } else if (
                isSteer
                  ? !steerTurnId || state.tracker.activeTurn !== steerTurnId || state.tracker.isPending || preEnterAgent.agent_status !== "working"
                  : preEnterAgent.agent_status !== "idle" && preEnterAgent.agent_status !== "done"
              ) {
                outcome = {
                  type: "written_not_submitted",
                  message: isSteer
                    ? "The active turn ended after images were pasted; Enter was not sent"
                    : "The agent became busy after images were pasted; Enter was not sent",
                };
              } else {
                // Submit Enter via `pane.guarded_send_keys` against the screen captured before the checks above,
                // so a screen/process change while they ran (or before the write) fails safely without sending Enter.
                if (screenReadError !== null || expectedScreenHash === null) {
                  outcome = {
                    type: "written_not_submitted",
                    message: screenReadError ?? "Could not verify the terminal screen before submitting images; Enter was not sent",
                  };
                } else {
                  try {
                    const rawWrite = await session.deps.request(
                      "pane.guarded_send_keys",
                      {
                        pane_id: preEnterAgent.pane_id,
                        keys: ["enter"],
                        expected_screen_hash: expectedScreenHash,
                        expected_pid: currentOccupant.pid,
                        screen: { source: "visible", strip_ansi: true },
                        mark_prompt_submitted: true,
                      },
                      { signal: session.signal },
                    );
                    const parsedWrite = GuardedSendKeysResultSchema.safeParse(rawWrite);
                    if (!parsedWrite.success) {
                      outcome = {
                        type: "uncertain",
                        message: "Images were pasted but submitting Enter could not be confirmed: unexpected pane.guarded_send_keys reply",
                      };
                    } else if (parsedWrite.data.type === "rejected") {
                      outcome = {
                        type: "written_not_submitted",
                        message:
                          parsedWrite.data.code === "screen_changed"
                            ? "The terminal screen changed after images were pasted; Enter was not sent"
                            : parsedWrite.data.code === "process_changed"
                              ? "The bound agent changed after images were pasted; Enter was not sent"
                              : `Could not verify the terminal before submitting images; Enter was not sent: ${parsedWrite.data.message}`,
                      };
                    } else {
                      outcome = { type: "accepted" };
                    }
                  } catch (error) {
                    outcome = {
                      type: "uncertain",
                      message: `Images were pasted but submitting Enter could not be confirmed: ${error instanceof Error ? error.message : String(error)}`,
                    };
                  }
                }
              }
            }
          }
        }
      } else {
        outcome = await session.adapter.submitPrompt(target, fallbackText, ctx);
      }
      if (isSteer) {
        if (!session.current(generation)) {
          if (!session.isAborted) {
            if (outcome.type === "rejected" && pastedCount === 0) {
              fail(outcome.message, "not_written");
            } else if (outcome.type === "written_not_submitted" || (outcome.type === "rejected" && pastedCount > 0)) {
              const message = outcome.type === "rejected"
                ? `Images were pasted into the terminal, but the follow-up message was not submitted: ${outcome.message}. Submit or clear it in the terminal.`
                : outcome.message;
              fail(message, "written_not_submitted");
            } else {
              fail(
                outcome.type === "uncertain"
                  ? `Steer delivery could not be confirmed: ${outcome.message}`
                  : "The conversation changed while steering was being delivered",
                "delivery_uncertain",
              );
            }
          }
          return;
        }
        if (outcome.type === "accepted") {
          state.pendingSteers.push({
            id: prompt.clientMessageId.trim() || randomUUID(),
            clientMessageId: prompt.clientMessageId,
            text: deliveredLabel,
            pastedImages,
            previousUserIds: baselineUserIds,
            queuedAt: new Date(session.now()).toISOString(),
            idleSince: null,
          });
          if (state.pendingSteers.length > 16) state.pendingSteers.splice(0, state.pendingSteers.length - 16);
          session.publishPendingSteers();
          this.emitResult(prompt.clientMessageId, { type: "steer", turnId: steerTurnId! });
          void session.live.reconcile();
        } else if (outcome.type === "uncertain") {
          fail(`Steer delivery could not be confirmed: ${outcome.message}`, "delivery_uncertain");
        } else {
          const postPaste = outcome.type === "written_not_submitted" || pastedCount > 0;
          const message = outcome.type === "rejected" && pastedCount > 0
            ? `Images were pasted into the terminal, but the follow-up message was not submitted: ${outcome.message}. Submit or clear it in the terminal.`
            : outcome.message;
          fail(message, postPaste ? "written_not_submitted" : "not_written");
        }
        return;
      }
      if (!session.current(generation)) return;
      if (outcome.type === "rejected" || outcome.type === "written_not_submitted") {
        // A definite rejection or unsubmitted paste starts no terminal turn here: the tracker cannot see the
        // stale-`working` echo guard, so the reconcile below lets the backend's real status decide whether the
        // pane is busy with someone else's work.
        const postPaste = outcome.type === "written_not_submitted" || pastedCount > 0;
        const code: PromptErrorCode = postPaste ? "written_not_submitted" : "not_written";
        const message = outcome.type === "rejected" && pastedCount > 0
          ? `Images were pasted into the terminal, but the follow-up message was not submitted: ${outcome.message}. Submit or clear it in the terminal.`
          : outcome.message;
        state.tracker.rejectPending(message, { startTerminalTurn: false, code });
        state.workingSeen = false;
        state.pending = null;
        await session.live.reconcile();
      } else {
        if (outcome.type === "uncertain") state.tracker.pendingUncertain(outcome.message);
        else state.tracker.acceptPending();
        void session.live.reconcile();
      }
    } catch (error) {
      if (session.isAborted) return;
      if (error instanceof InputValidationFreezeError && session.current(generation) && state.outcome === "active") {
        session.freeze(error.title, error.message);
      }
      const message = error instanceof Error ? error.message : String(error);
      if (reserved) state.tracker.pendingUncertain(message);
      else fail(message, progress.deliveryStarted ? "delivery_uncertain" : "not_written");
    } finally {
      state.admitting = false;
    }
  }

  async interrupt(requestId: string): Promise<void> {
    const session = this.session;
    const state = session.state;
    const done = () => session.emit({ type: "request.completed", requestId });
    if (session.isAborted) return;
    // A Stop pressed while the prompt is still being delivered applies to that turn once it starts;
    // a rejected delivery has no turn to stop, an uncertain one is handled below.
    if (this.inFlight) await this.inFlight.catch(() => undefined);
    if (session.isAborted) return;
    const stoppable = () => state.tracker.isActive || state.tracker.isUncertain;
    if (state.outcome !== "active" || !state.connected || !stoppable()) { done(); return; }
    const generation = state.generation;
    try {
      const agent = await session.validateAgent();
      if (!session.current(generation) || !agent || !state.connected || !stoppable()) { done(); return; }
      if (state.tracker.isUncertain && agent.agent_status !== "working" && agent.agent_status !== "blocked") {
        // Paseo never learned whether the prompt arrived, and the backend shows the pane idle: send no key (a bare ctrl+c
        // can exit some harnesses), never resubmit, and release the reservation so the next prompt is admitted.
        if (agent.agent_status === "idle" || agent.agent_status === "done") {
          if (state.tracker.cancelUncertain("Stopped. Paseo could not confirm delivery; nothing was resent.")) {
            state.pending = null;
            state.workingSeen = false;
          }
        }
        done();
        return;
      }
      let fallbackKeys: readonly string[] | undefined;
      if (session.adapter.interrupt) {
        const occupant = state.binding.occupant;
        if (!occupant) {
          session.emit({ type: "session.notice", sessionId: session.sessionId, notice: {
            id: "interrupt-unavailable", severity: "warning", title: "Stop is not available for this agent",
            description: "Paseo has not verified a running agent instance for this chat yet; nothing was sent. Stop it in the terminal.",
          } });
          done();
          return;
        }
        const result = await session.adapter.interrupt({ pid: occupant.pid, ref: state.binding.sessionRef,
          instanceId: occupant.instanceId, agentKind: agent.agent ?? null }, session.signal);
        if (!session.current(generation)) return;
        if (result.type === "fallback") {
          fallbackKeys = result.keys;
        } else {
          if (result.type === "rejected" || result.type === "uncertain") {
            session.emit({ type: "session.notice", sessionId: session.sessionId, notice: {
              id: "interrupt-failed", severity: "error",
              title: result.type === "rejected" ? "Interrupt could not be delivered" : "Interrupt could not be confirmed",
              description: result.message,
            } });
          }
          // An uncertain Stop may have landed. "idle" ran nothing, so the turn's own end is not relabelled.
          if (result.type !== "rejected" && result.type !== "idle") state.tracker.interruptRequested();
          done();
          return;
        }
      }
      const keys = fallbackKeys ?? session.adapter.interruptKeysFor?.(agent.agent) ?? session.adapter.interruptKeys;
      if (!keys.length) {
        session.emit({ type: "session.notice", sessionId: session.sessionId, notice: {
          id: "interrupt-unavailable", severity: "warning", title: "Stop is not available for this agent",
          description: "Paseo has no safe interrupt key for this agent; no key was sent. Stop it in the terminal.",
        } });
        done();
        return;
      }
      const expectedPid = state.binding.occupant?.pid ?? state.process?.foreground_process_group_id ?? undefined;
      if (session.deps.capabilities?.(agent.pane_id)?.nativeInterrupt) {
        let nativeSupported = true;
        let rawResult: unknown;
        try {
          rawResult = await session.deps.request(
            "pane.interrupt",
            {
              pane_id: agent.pane_id,
              ...(typeof expectedPid === "number" && Number.isFinite(expectedPid) && expectedPid > 0
                ? { expected_pid: expectedPid }
                : {}),
            },
            { signal: session.signal },
          );
        } catch (error) {
          if (error instanceof BackendError && error.code === "unknown_method") {
            nativeSupported = false;
          } else {
            throw error;
          }
        }
        if (nativeSupported) {
          if (!session.current(generation)) return;
          const parsed = PaneInterruptResultSchema.safeParse(rawResult);
          if (!parsed.success) {
            session.emit({ type: "session.notice", sessionId: session.sessionId, notice: {
              id: "interrupt-failed", severity: "error", title: "Interrupt could not be confirmed",
              description: "The backend interrupt response could not be confirmed; check the attached terminal.",
            } });
            state.tracker.interruptRequested();
          } else if (parsed.data.outcome === "still_working") {
            session.emit({ type: "session.notice", sessionId: session.sessionId, notice: {
              id: "interrupt-pending", severity: "warning", title: "Interrupt has not ended the turn",
              description: `Sent ${parsed.data.key || "interrupt"}, but the agent is still working; check the attached terminal.`,
            } });
            state.tracker.interruptRequested({ noticed: true });
          } else {
            state.tracker.interruptRequested();
            if (parsed.data.outcome === "stopped" || parsed.data.outcome === "exited") {
              void session.live.reconcile();
            }
          }
          done();
          return;
        }
      }
      // Backends without `nativeInterrupt` (or an older backend returning `unknown_method`):
      // re-verify the live foreground process and occupant immediately before sending keys
      // (never cached), send interrupt keys ONCE (never auto-resend), and observe for a bounded window.
      const rawProc = await session.deps.request(
        "pane.process_info",
        { pane_id: agent.pane_id },
        { signal: session.signal },
      );
      if (!session.current(generation)) return;
      const parsedProc = PaneProcessInfoResultSchema.safeParse(rawProc);
      if (!parsedProc.success) {
        throw new BackendError("unavailable", "Could not verify the foreground process before sending interrupt");
      }
      const liveProc = parsedProc.data.process_info;
      if (liveProc.foreground_unknown) {
        throw new BackendError("unavailable", "Could not verify the foreground process before sending interrupt");
      }
      if (
        liveProc.pane_id !== agent.pane_id ||
        !liveProc.foreground_process_group_id ||
        (typeof expectedPid === "number" && Number.isFinite(expectedPid) && expectedPid > 0 &&
          liveProc.foreground_process_group_id !== expectedPid) ||
        isPlainShellForeground(liveProc) ||
        !session.adapter.isOccupant(liveProc)
      ) {
        throw new BackendError("process_changed", "The foreground process in the terminal changed");
      }
      await session.deps.request(
        "pane.send_keys",
        {
          pane_id: agent.pane_id,
          keys: [...keys],
          check_writable: true,
          expected_pid: liveProc.foreground_process_group_id,
        },
        { signal: session.signal },
      );
      if (!session.current(generation)) return;
      state.tracker.interruptRequested();
      const interruptedTurnId = state.tracker.activeTurn;
      if (interruptedTurnId) {
        this.watchFallbackInterrupt(generation, interruptedTurnId, keys.join("+") || "interrupt");
      }
    } catch (error) {
      if (session.isAborted) return;
      if (error instanceof InputValidationFreezeError && session.current(generation) && state.outcome === "active") {
        session.freeze(error.title, error.message);
      }
      session.emit({ type: "session.notice", sessionId: session.sessionId, notice: {
        id: "interrupt-failed", severity: "error", title: "Interrupt could not be delivered",
        description: error instanceof Error ? error.message : String(error),
      } });
    }
    done();
  }
}
