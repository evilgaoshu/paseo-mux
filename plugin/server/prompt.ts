import { randomUUID } from "node:crypto";
import type { ProviderPrompt } from "@getpaseo/plugin/server/provider";
import type { PromptDelivery, PromptDeliveryContext, PromptErrorCode } from "./harness/types.js";
import { findDisallowedControlChar } from "./backend/shell-quote.js";
import { formatLexicalRejection } from "./harness/prompt-guards.js";
import { unreadableTranscriptPromptError } from "./harness/transcript-unreadable.js";
import {
  AgentPromptedResultSchema,
  type AgentInfo,
  type AgentSessionRef,
} from "./backend/protocol.js";
import { BackendError, DEFINITE_PRE_WRITE_ERRORS, InputValidationFreezeError } from "./backend/types.js";
import { sameRef, sameSession, sessionRefOf } from "./binding.js";
import {
  assertSafeAttachmentPath,
  formatPromptWithAttachments,
  isRemoteTarget,
  savePromptImages,
  type ImageAttachmentInput,
} from "./attachments.js";
import { isTextAttachment, renderProviderContentAsText } from "./prompt-content.js";
import {
  dedupKey,
  PromptIdempotencyStore,
  type PromptResult,
  type TurnEnd,
} from "./prompt-idempotency.js";
import { deliverBracketedImagePrompt } from "./prompt-image-paste.js";
import { PromptInterruptController } from "./prompt-interrupt.js";
import {
  classifyAdmitBusyRefusal,
  classifyPreReserveTurnBusy,
  classifyVerdictBusyRefusal,
} from "./prompt-busy.js";
import { evaluateBusyVerdict, type BusyVerdict } from "./busy-verdict.js";
import { setSettledWorkingHead } from "./settled-head.js";
import { answerEndedSteer, EndedTurnLedger } from "./ended-turn-ledger.js";
import {
  applyTerminalOverlayFromRejection,
  classifySessionSlashInput,
  deliverLocalSlashCommand,
  deliverSessionSlashCommand,
  terminalOverlayBlockMessage,
  type ClassifiedSlashInput,
} from "./slash-commands.js";
import { createLogger, extractErrorCode } from "./log.js";
import { observability, type DeliveryOutcome } from "./observability.js";
import type { MuxHarnessSession } from "./session.js";
import { isSubmittedMessageLinked } from "./submitted-prompt.js";

const log = createLogger("prompt");

export interface EmitPromptResultMeta {
  readonly reason?: string;
  readonly delivery?: string;
  readonly pastedCount?: number;
  readonly backendErrorCode?: string;
  readonly outcomeOverride?: DeliveryOutcome;
}

/** Where a delivery attempt got to, so a failure that escapes it can be classified honestly. */
interface DeliveryProgress {
  /** Set just before the first terminal write; until then nothing of this attempt can have reached the pane. */
  deliveryStarted: boolean;
}

interface ParsedPrompt {
  isSteer: boolean;
  steerTurnId: string | null;
  imageParts: ImageAttachmentInput[];
  uploadedPaths: string[];
  rawText: string;
  hasAttachments: boolean;
  rewritten: boolean;
  slash: ClassifiedSlashInput | null;
}

type FailFn = (message: string, code?: PromptErrorCode, reason?: string, backendErrorCode?: string) => void;

export interface PromptExpectation {
  terminalId: string;
  /** The bound native session the reply must name; null (a lazy ref not reported yet) accepts whatever ref the agent reports. */
  sessionRef: AgentSessionRef | null;
  accepts(kind: string | null | undefined): boolean;
  adapter?: Parameters<typeof sameSession>[0];
}

/** Only server errors proven to occur before input submission are definite rejection. */
export function classifyPromptDelivery(result: unknown, error: unknown, expect: PromptExpectation): PromptDelivery {
  if (error !== undefined) {
    const backendErrorCode = extractErrorCode(error);
    const writtenNotSubmitted = error instanceof BackendError && error.code === "written_not_submitted";
    const definite = !writtenNotSubmitted && error instanceof BackendError && (error.preWrite || DEFINITE_PRE_WRITE_ERRORS.has(error.code));
    const outcome = writtenNotSubmitted ? "written_not_submitted" : definite ? "rejected" : "uncertain";
    log.warn("classify_delivery_error", { terminalId: expect.terminalId, backendErrorCode, outcome });
    if (writtenNotSubmitted) return { type: "written_not_submitted", message: error.message };
    return definite
      ? { type: "rejected", message: error.message }
      : { type: "uncertain", message: error instanceof Error ? error.message : String(error) };
  }
  const parsed = AgentPromptedResultSchema.safeParse(result);
  let mismatchReason: "schema_invalid" | "terminal_mismatch" | "agent_kind_mismatch" | "session_ref_mismatch" | null = null;
  if (!parsed.success) {
    mismatchReason = "schema_invalid";
  } else if (parsed.data.agent.terminal_id !== expect.terminalId) {
    mismatchReason = "terminal_mismatch";
  } else if (!expect.accepts(parsed.data.agent.agent)) {
    mismatchReason = "agent_kind_mismatch";
  } else if (expect.sessionRef !== null && !sameSession(expect.adapter, sessionRefOf(parsed.data.agent), expect.sessionRef)) {
    mismatchReason = "session_ref_mismatch";
  }
  if (mismatchReason !== null) {
    log.warn("classify_delivery_mismatch", {
      terminalId: expect.terminalId,
      reason: mismatchReason,
      outcome: "uncertain",
    });
    return { type: "uncertain", message: "The prompt response did not confirm the bound native agent" };
  }
  return { type: "accepted" };
}

export class PromptController {
  /** The submission being admitted/delivered; a Stop that arrives meanwhile waits for it (see `interrupt`). */
  private inFlight: Promise<void> | null = null;
  private readonly idempotency: PromptIdempotencyStore;
  private readonly interrupts: PromptInterruptController;
  /**
   * Scoped formatter active ONLY while an in-flight delivery is inside a post-paste pre-Enter window
   * (managed via `withWrittenNotSubmitted`'s `try / finally`).
   */
  private writtenNotSubmittedFormat: ((reason: string) => string) | null = null;
  /** Scoped observability metadata passed synchronously through `TurnTracker` effects into `emitResult`. */
  private pendingResultMeta: EmitPromptResultMeta | null = null;
  private readonly endedTurns = new EndedTurnLedger();
  /**
   * Set while a `steer` prompt that reached an ended turn is delivered as a new turn: its accepted result is
   * reported to Paseo as `steer` for that ended turn, the only answer Paseo takes as "delivered, do not send again".
   */
  private endedSteer: { readonly clientMessageId: string; readonly turnId: string } | null = null;

  constructor(private readonly session: MuxHarnessSession, options?: { maxResultCache?: number }) {
    this.idempotency = new PromptIdempotencyStore(session, options?.maxResultCache);
    this.interrupts = new PromptInterruptController(session);
  }

  private withResultMeta<T>(meta: EmitPromptResultMeta, fn: () => T): T {
    const previous = this.pendingResultMeta;
    this.pendingResultMeta = meta;
    try {
      return fn();
    } finally {
      this.pendingResultMeta = previous;
    }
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

  /** Record how a turn ended on every `turn`/`steer` record that names it, so duplicates replay the real outcome. */
  noteTurnEnded(turnId: string, state: TurnEnd["state"], message?: string): void {
    this.endedTurns.note(turnId, state, this.session.now());
    this.idempotency.noteTurnEnded(turnId, state, message);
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
    const duplicate = key !== null ? this.idempotency.replayDuplicate(key, prompt.clientMessageId) : null;
    if (duplicate) return duplicate;
    this.emitResult(
      prompt.clientMessageId,
      { type: "failed", error: { message, code: "delivery_uncertain" } },
      { reason: "dispatch_failed", delivery: prompt.delivery },
    );
    return Promise.resolve();
  }

  /** Single choke point for all session-level `session.prompt_result` emissions (recording, waiter wakeup, emit). */
  emitResult(clientMessageId: string, result: PromptResult, meta?: EmitPromptResultMeta): void {
    const effectiveMeta = meta ?? this.pendingResultMeta ?? undefined;
    const endedSteer = this.endedSteer;
    let recordAs = result;
    if (endedSteer && endedSteer.clientMessageId === clientMessageId && result.type === "turn") {
      ({ result, recordAs } = answerEndedSteer(result, endedSteer.turnId, effectiveMeta?.outcomeOverride === "delivery_uncertain"));
    }
    if (!this.session.isAborted) {
      const paneId = this.session.state.paneId ?? undefined;
      const terminalId = this.session.state.binding.terminalId || undefined;
      const adapter = this.session.adapter.id;
      const delivery = effectiveMeta?.delivery ?? (result.type === "steer" ? "steer" : "auto");
      const pastedCount = effectiveMeta?.pastedCount;
      const backendErrorCode = effectiveMeta?.backendErrorCode;

      if (result.type === "failed") {
        const code: DeliveryOutcome =
          result.error.code === "not_written" ||
          result.error.code === "written_not_submitted" ||
          result.error.code === "delivery_uncertain"
            ? result.error.code
            : "delivery_uncertain";
        const reason = effectiveMeta?.reason ?? (this.writtenNotSubmittedFormat ? "binding_lost_post_paste" : code);
        observability.recordDelivery(code, reason);
        log.warn("delivery_failed", {
          paneId,
          terminalId,
          adapter,
          delivery,
          code,
          reason,
          ...(backendErrorCode ? { backendErrorCode } : {}),
          ...(pastedCount !== undefined && pastedCount > 0 ? { pastedCount } : {}),
        });
      } else if (effectiveMeta?.outcomeOverride === "delivery_uncertain") {
        const reason = effectiveMeta.reason ?? "adapter_uncertain";
        observability.recordDelivery("delivery_uncertain", reason);
        log.warn("delivery_uncertain", {
          paneId,
          terminalId,
          adapter,
          delivery,
          code: "delivery_uncertain",
          reason,
          ...(backendErrorCode ? { backendErrorCode } : {}),
          ...(pastedCount !== undefined && pastedCount > 0 ? { pastedCount } : {}),
        });
      } else if (result.type === "turn" || result.type === "steer" || result.type === "completed") {
        observability.recordDelivery("accepted");
        log.info("delivery_accepted", {
          paneId,
          terminalId,
          adapter,
          delivery,
          outcome: result.type,
          ...(pastedCount !== undefined && pastedCount > 0 ? { pastedCount } : {}),
        });
      }
    }
    this.idempotency.emitResult(clientMessageId, result, recordAs);
  }

  /** Release cached results and wake any pending duplicate waiters when the session closes. */
  close(): void {
    this.idempotency.clear();
    this.inFlight = null;
    this.writtenNotSubmittedFormat = null;
    this.pendingResultMeta = null;
    this.endedSteer = null;
    this.interrupts.close();
  }

  /** True while a Stop for the active turn is in flight or still settling; false once it is reported as not working. */
  private isStopPendingForActiveTurn(): boolean {
    const activeTurn = this.session.state.tracker.activeTurn;
    return (
      activeTurn !== null &&
      (this.session.state.tracker.isStopPending ||
        this.interrupts.isStoppingTurn(activeTurn) ||
        this.interrupts.isAwaitingInFlightStop)
    );
  }

  /** Apply side effects and emit the refusal for a non-idle live busy verdict during prompt admission. */
  private refuseBusyVerdict(verdict: BusyVerdict, agent: AgentInfo, fail: FailFn): boolean {
    const refusal = classifyVerdictBusyRefusal({
      verdict,
      stopPending: this.isStopPendingForActiveTurn(),
      snapshot: this.session.state.snapshot,
      adapterLabel: this.session.adapter.label,
    });
    if (!refusal) return false;
    if (verdict.reason === "status_working") {
      this.session.live.syncBusyFromValidation(agent);
    } else if (verdict.reason === "status_blocked") {
      this.session.approvals.observeStatus("blocked");
    } else if (verdict.kind === "unknown" && verdict.disagreed) {
      this.session.live.reportUnknownVerdict(verdict);
    }
    fail(refusal.message, "not_written", refusal.reason);
    return true;
  }

  /** Stop any active post-interrupt confirmation watch without clearing prompt idempotency records. */
  cancelInterruptWatch(): void {
    this.interrupts.cancelWatch();
  }

  /** Wait for any currently admitting/delivering prompt to finish (never rejects). */
  async waitForInFlight(): Promise<void> {
    if (this.inFlight) await this.inFlight.catch(() => undefined);
  }

  async prompt(prompt: ProviderPrompt): Promise<void> {
    const session = this.session;
    if (session.isAborted) return;
    const key = dedupKey(prompt.clientMessageId);
    const duplicate = key !== null ? this.idempotency.replayDuplicate(key, prompt.clientMessageId) : null;
    if (duplicate) return duplicate;
    const entry = key !== null ? this.idempotency.beginInFlight(key) : null;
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
        this.emitResult(
          prompt.clientMessageId,
          { type: "failed", error: { message, code: progress.deliveryStarted ? "delivery_uncertain" : "not_written" } },
          {
            reason: progress.deliveryStarted ? "prompt_catch_post_write" : "prompt_catch_pre_write",
            delivery: prompt.delivery,
            backendErrorCode: extractErrorCode(error),
          },
        );
      }
    } finally {
      if (key !== null && entry !== null) {
        this.idempotency.finishInFlight(key, entry);
      }
    }
  }

  /**
   * Admission gate before any bytes are written: verifies the session is `active` and `connected`,
   * enforces delivery-mode rules (`auto` requires no running turn and an idle/done agent; `steer`
   * requires adapter support and an active non-pending turn), revalidates the live binding, runs
   * the adapter's pre-send input check (`checkPromptInput`), and reserves a turn in `TurnTracker`.
   */
  private async admit(prompt: ProviderPrompt, progress: DeliveryProgress): Promise<void> {
    const session = this.session;
    const state = session.state;
    if (session.isAborted) return;
    const fail = (message: string, code: PromptErrorCode = "not_written", reason?: string, backendErrorCode?: string) =>
      this.emitResult(
        prompt.clientMessageId,
        { type: "failed", error: { message, code } },
        {
          delivery: prompt.delivery,
          ...(reason ? { reason } : {}),
          ...(backendErrorCode ? { backendErrorCode } : {}),
        },
      );
    if (session.resume.busy) return fail("The session is still being resumed in a new pane; input was not sent", "not_written", "resume_in_progress");
    const resuming = session.resume.parked;
    if (state.outcome !== "active" && !resuming) {
      return fail(state.binding.sessionRef === null
          ? "This conversation is read-only because no native session reference was reported for this agent. Install or reload the agent's session hook, then open a new chat from the Mux screen."
          : "This conversation is read-only. Open current chat opens what the terminal runs now. If that is not this conversation, continue it with + New → Resume session on the Mux screen.",
        "not_written", "session_readonly");
    }
    if (!state.connected && !resuming) return fail("Input is suspended until the terminal backend and the bound native session are reconciled", "not_written", "session_disconnected");
    const overlayMsg = terminalOverlayBlockMessage(state.terminalOverlay);
    if (overlayMsg) return fail(overlayMsg, "not_written", "terminal_overlay_open");
    if (prompt.delivery !== "auto" && prompt.delivery !== "steer") {
      return fail("Only auto and steer delivery prompts are supported", "not_written", "unsupported_delivery");
    }
    const requestedSteer = prompt.delivery === "steer";
    // A steer whose turn has already ended is delivered as a new turn (see `EndedTurnLedger`).
    let endedTurnId: string | null = null;
    if (requestedSteer) {
      if (!session.adapter.supportsSteer) return fail("Mid-turn steering is not supported for this agent", "not_written", "steer_unsupported");
      if (state.admitting) return fail("Another message is already being delivered", "not_written", "already_admitting");
      if (!state.tracker.activeTurn || state.tracker.isPending) {
        endedTurnId = state.tracker.isPending ? null : this.endedTurns.steerTarget(session.now());
        if (endedTurnId === null) return fail("No active turn is running to steer", "not_written", "steer_no_active_turn");
      }
    } else {
      const busy = classifyAdmitBusyRefusal({
        admitting: state.admitting,
        activeTurn: state.tracker.activeTurn,
        stopPending: this.isStopPendingForActiveTurn(),
      });
      if (busy) return fail(busy.message, "not_written", busy.reason);
    }
    const imageParts: ImageAttachmentInput[] = [];
    const uploadedPaths: string[] = [];
    let rawText = "";
    if (prompt.input.type === "command") {
      const cmdName = prompt.input.name.trim().replace(/^\/+/, "");
      if (!cmdName || /[\s\r\n\0]/.test(cmdName)) {
        return fail("Invalid slash command name", "not_written", "invalid_command");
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
              return fail(error instanceof Error ? error.message : String(error), "not_written", "unsafe_attachment_path");
            }
            const trimmed = part.path.trim();
            if (trimmed) uploadedPaths.push(trimmed);
          }
        } else {
          const rendered = renderProviderContentAsText(part);
          if (rendered !== null) {
            textParts.push(rendered);
          } else {
            return fail(`Unsupported prompt content part type: ${String((part as { type?: unknown } | null | undefined)?.type ?? "unknown")}`, "not_written", "unsupported_content_part");
          }
        }
      }
      rawText = textParts.join("\n");
    } else {
      return fail("Only message and command prompts are supported", "not_written", "unsupported_input_type");
    }
    const hasAttachments = imageParts.length > 0 || uploadedPaths.length > 0;
    if (!rawText.trim() && !hasAttachments) return fail("Prompt cannot be empty", "not_written", "empty_prompt");
    // One gate for every adapter and backend: a non-whitespace C0/DEL byte (Ctrl+C, Ctrl+D, Esc, ...) must never reach a
    // terminal, whichever path delivers the text (adapter guard, backend `agent.prompt`, or a paste). Uploaded paths are
    // inlined into the text, so they are checked too.
    const controlChar = findDisallowedControlChar([rawText, ...uploadedPaths].join("\n"));
    if (controlChar !== null) {
      return fail(formatLexicalRejection(session.adapter.label, { kind: "control_char", codePoint: controlChar }), "not_written", "control_char");
    }
    if (hasAttachments && isRemoteTarget([state.binding.terminalId, state.paneId])) {
      return fail("Local image and file attachments cannot be sent to a remote terminal pane", "not_written", "remote_attachments_unsupported");
    }
    const rewritten = session.adapter.rewritePrompt?.(rawText, session.state.discoveredCommands) ?? null;
    rawText = rewritten ?? rawText;
    const slash = classifySessionSlashInput(session, rawText);
    if (slash?.effect === "panel") {
      return fail(
        `${slash.commandLabel} opens an interactive panel in the terminal. Use Open in terminal to run it.`,
        "not_written",
        "slash_panel_refused",
      );
    }
    if (requestedSteer && slash?.effect === "local") {
      return fail(
        `${slash.commandLabel} runs locally in the terminal and can only be sent when the agent is idle.`,
        "not_written",
        "slash_local_steer_refused",
      );
    }
    if (requestedSteer && slash?.effect === "session") {
      return fail(
        `${slash.commandLabel} switches the terminal session and can only be sent when the agent is idle.`,
        "not_written",
        "slash_session_steer_refused",
      );
    }
    if (hasAttachments && (slash?.effect === "local" || slash?.effect === "session")) {
      return fail(
        "Slash commands cannot be sent with attachments.",
        "not_written",
        "slash_attachments_refused",
      );
    }
    const isSteer = requestedSteer && endedTurnId === null;
    const steerTurnId = isSteer ? state.tracker.activeTurn : null;
    if (endedTurnId !== null) this.endedSteer = { clientMessageId: prompt.clientMessageId, turnId: endedTurnId };
    // Only track `this.inFlight` once entering the `state.admitting = true` critical section so
    // fast-fail rejections and duplicate dedup hits never clobber an active admission's `inFlight`.
    const run = resuming ? session.resume.run(fail, () => this.admit(prompt, progress)) : this.admitAndDeliver(endedTurnId !== null ? { ...prompt, delivery: "auto" } : prompt, { isSteer, steerTurnId, imageParts, uploadedPaths, rawText, hasAttachments, rewritten: rewritten !== null, slash }, fail, progress);
    this.inFlight = run;
    try {
      await run;
    } finally {
      if (this.inFlight === run) this.inFlight = null;
    }
  }

  /**
   * The steer this admission was started for found its turn ended, with nothing written yet. If it ended
   * `completed` and the session is idle, admit the message again as a new turn, with every check of a normal one.
   */
  private async deliverAfterTurnEnded(
    prompt: ProviderPrompt,
    parsed: ParsedPrompt,
    fail: FailFn,
    progress: DeliveryProgress,
  ): Promise<boolean> {
    const state = this.session.state;
    if (state.tracker.activeTurn !== null || state.tracker.isPending || !parsed.steerTurnId) return false;
    const endedTurnId = this.endedTurns.steerTarget(this.session.now(), parsed.steerTurnId);
    if (endedTurnId === null) return false;
    this.endedSteer = { clientMessageId: prompt.clientMessageId, turnId: endedTurnId };
    log.info("steer_after_turn_end", { paneId: state.paneId ?? undefined, adapter: this.session.adapter.id });
    await this.admitAndDeliver({ ...prompt, delivery: "auto" }, { ...parsed, isSteer: false, steerTurnId: null }, fail, progress);
    return true;
  }

  private async admitAndDeliver(
    prompt: ProviderPrompt,
    parsed: ParsedPrompt,
    fail: FailFn,
    progress: DeliveryProgress,
  ): Promise<void> {
    const session = this.session;
    const state = session.state;
    const { isSteer, steerTurnId, imageParts, uploadedPaths, rawText, hasAttachments, slash } = parsed;
    // This reservation is synchronous: no second request can pass while preflight awaits I/O.
    state.admitting = true;
    const generation = state.generation;
    let reserved = false;
    /** A nested admission took over and has already released `admitting`, which may belong to another prompt by now. */
    let handedOver = false;
    let pastedCount = 0;
    try {
      const agent = await session.validateAgent();
      if (!session.current(generation) || !agent || !state.connected) {
        if (!session.isAborted) fail("The bound native agent is unavailable; input was not sent", "not_written", "agent_unavailable");
        return;
      }
      if (hasAttachments && isRemoteTarget([agent.terminal_id, agent.pane_id])) {
        return fail("Local image and file attachments cannot be sent to a remote terminal pane", "not_written", "remote_attachments_unsupported");
      }
      await session.live.readTranscript();
      if (!session.current(generation) || !state.connected) {
        if (!session.isAborted) fail("The conversation changed before delivery; input was not sent", "not_written", "conversation_changed");
        return;
      }
      const liveOverlayMsg = terminalOverlayBlockMessage(state.terminalOverlay);
      if (liveOverlayMsg) return fail(liveOverlayMsg, "not_written", "terminal_overlay_open");
      const snapshot = state.snapshot;
      // An unreadable transcript cannot confirm delivery or turn state; say why instead of "unknown turn".
      if (session.adapter.turnEvidence === "transcript" && snapshot?.unreadable) {
        return fail(
          unreadableTranscriptPromptError(snapshot.unreadable, session.adapter.label),
          "not_written",
          snapshot.unreadable === "oversized" ? "transcript_oversized" : "transcript_unsafe",
        );
      }
      const baselineUserIds = new Set(snapshot?.items.filter((item) => item.type === "user_message").map((item) => item.id) ?? []);
      if (isSteer) {
        if (!steerTurnId || state.tracker.activeTurn !== steerTurnId || state.tracker.isPending) {
          if (await this.deliverAfterTurnEnded(prompt, parsed, fail, progress)) { handedOver = true; return; }
          return fail("The active turn ended before steering could be delivered", "not_written", "steer_turn_ended");
        }
        if (agent.agent_status === "blocked") {
          return fail("The agent is waiting for approval; respond to the permission prompt instead of steering", "not_written", "steer_agent_blocked");
        }
        if (agent.agent_status !== "working") {
          return fail("The agent is not currently working; send a normal message instead", "not_written", "steer_agent_not_working");
        }
      } else {
        const verdict = evaluateBusyVerdict({
          trackerActive: Boolean(state.tracker.activeTurn),
          status: agent.agent_status,
          turnEvidence: session.adapter.turnEvidence,
          snapshot,
          settledWorkingHead: state.settledWorkingHead,
          transcriptReadFailed: session.live.transcriptReadFailed,
        });
        if (this.refuseBusyVerdict(verdict, agent, fail)) return;
      }
      const occupant = state.binding.occupant;
      const ref = state.binding.sessionRef;
      let activeAgent = agent;
      let processInfo = state.process;
      if (!occupant || !processInfo || (!session.lazySessionRef && !ref)) {
        return fail("The native process identity could not be validated", "not_written", "identity_unvalidated");
      }
      let savedImagePaths: string[] = [];
      if (imageParts.length > 0) {
        try {
          savedImagePaths = await savePromptImages(imageParts);
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error), "not_written", "image_save_failed", extractErrorCode(error));
        }
        if (!session.current(generation) || !state.connected) {
          if (!session.isAborted) fail("The conversation changed before delivery; input was not sent", "not_written", "conversation_changed");
          return;
        }
        // Writing up to 80 MiB of attachments to disk takes noticeable time; re-verify occupant and status before sending.
        const postSaveAgent = await session.validateAgent();
        if (!session.current(generation) || !postSaveAgent || !state.connected || state.outcome !== "active") {
          if (!session.isAborted) fail("The bound native agent became unavailable while preparing attachments; input was not sent", "not_written", "agent_unavailable");
          return;
        }
        if (isRemoteTarget([postSaveAgent.terminal_id, postSaveAgent.pane_id])) {
          return fail("Local image and file attachments cannot be sent to a remote terminal pane", "not_written", "remote_attachments_unsupported");
        }
        const postSaveOccupant = state.binding.occupant;
        const postSaveProcess = state.process;
        if (
          !postSaveOccupant ||
          !postSaveProcess ||
          postSaveOccupant.pid !== occupant.pid ||
          postSaveOccupant.instanceId !== occupant.instanceId
        ) {
          return fail("The bound agent changed while preparing attachments; input was not sent", "not_written", "occupant_changed");
        }
        if (isSteer) {
          if (!steerTurnId || state.tracker.activeTurn !== steerTurnId || state.tracker.isPending) {
            if (await this.deliverAfterTurnEnded(prompt, parsed, fail, progress)) { handedOver = true; return; }
            return fail("The active turn ended before steering could be delivered", "not_written", "steer_turn_ended");
          }
          if (postSaveAgent.agent_status === "blocked") {
            return fail("The agent is waiting for approval; respond to the permission prompt instead of steering", "not_written", "steer_agent_blocked");
          }
          if (postSaveAgent.agent_status !== "working") {
            return fail("The agent is not currently working; send a normal message instead", "not_written", "steer_agent_not_working");
          }
        } else {
          const postVerdict = evaluateBusyVerdict({
            trackerActive: Boolean(state.tracker.activeTurn),
            status: postSaveAgent.agent_status,
            turnEvidence: session.adapter.turnEvidence,
            snapshot: state.snapshot,
            settledWorkingHead: state.settledWorkingHead,
            transcriptReadFailed: session.live.transcriptReadFailed,
          });
          if (this.refuseBusyVerdict(postVerdict, postSaveAgent, fail)) return;
        }
        activeAgent = postSaveAgent;
        processInfo = postSaveProcess;
      }
      const pasteMode = session.adapter.imagePasteMode ?? "text";
      const bracketedPasteMode =
        savedImagePaths.length > 0 && (pasteMode === "bracketed-line" || pasteMode === "bracketed-each")
          ? pasteMode
          : null;
      const fallbackText = hasAttachments ? formatPromptWithAttachments(rawText, savedImagePaths, uploadedPaths) : rawText;
      let deliveredLabel = fallbackText;
      let pastedImages = 0;
      const deferRefExpectation =
        !isSteer && slash?.effect !== "local" && Boolean(state.pendingSessionSwitch && sameRef(ref, state.pendingSessionSwitch.fromRef));
      const target = { pid: occupant.pid, ref: deferRefExpectation ? null : ref, instanceId: occupant.instanceId,
        paneId: activeAgent.pane_id, terminalId: activeAgent.terminal_id, agentKind: activeAgent.agent ?? null,
        pane: { paneId: activeAgent.pane_id, terminalId: activeAgent.terminal_id, process: processInfo } };
      const ctx: PromptDeliveryContext = {
        clientMessageId: prompt.clientMessageId,
        delivery: prompt.delivery,
        ...(session.deps.promptSettleMs !== undefined ? { promptSettleMs: session.deps.promptSettleMs } : {}),
        ...(session.deps.capabilities ? { capabilities: session.deps.capabilities } : {}),
        ...(parsed.rewritten ? { mayOpenCompletion: true } : {}),
        cwd: state.binding.cwd, listedCommands: state.discoveredCommands,
        signal: session.signal,
        request: this.interrupts.gateResend(session.deps.request, generation),
      };
      const followUpText = uploadedPaths.length > 0 ? formatPromptWithAttachments(rawText, [], uploadedPaths) : rawText;
      if (!isSteer && slash?.effect === "local") {
        await deliverLocalSlashCommand({
          session, generation, clientMessageId: prompt.clientMessageId, commandLabel: slash.commandLabel,
          activeAgent, target, text: fallbackText, ctx, progress, fail,
          emitResult: (id, res, meta) => this.emitResult(id, res, meta),
        });
        return;
      }
      if (!isSteer && slash?.effect === "session") {
        await deliverSessionSlashCommand({
          session, generation, clientMessageId: prompt.clientMessageId, commandLabel: slash.commandLabel,
          occupantPid: occupant.pid, target, rawText, text: fallbackText, ctx, progress, fail,
          emitResult: (id, res, meta) => this.emitResult(id, res, meta),
        });
        return;
      }
      // Run the pre-send input check BEFORE reserving a turn or setting `deliveryStarted`:
      // nothing has been written yet, so a freeze, throw, or rejection here is strictly `not_written`
      // and must never be cached as `delivery_uncertain`.
      const preCheck = bracketedPasteMode !== null && session.adapter.checkPromptInput
        ? await session.adapter.checkPromptInput(target, followUpText, ctx)
        : null;
      if (!session.current(generation) || !state.connected || state.outcome !== "active") {
        if (!session.isAborted) fail("The conversation changed before delivery; input was not sent", "not_written", "conversation_changed");
        return;
      }
      if (preCheck) {
        applyTerminalOverlayFromRejection(session, preCheck);
        return fail(preCheck.message, "not_written", "pre_send_check_rejected");
      }
      let linkedBeforeDelivery = false;
      if (isSteer) {
        if (!steerTurnId || state.tracker.activeTurn !== steerTurnId || state.tracker.isPending) {
          if (await this.deliverAfterTurnEnded(prompt, parsed, fail, progress)) { handedOver = true; return; }
          return fail("The active turn ended before steering could be delivered", "not_written", "steer_turn_ended");
        }
      } else {
        const preReserveBusy = classifyPreReserveTurnBusy(
          state.tracker.activeTurn,
          this.isStopPendingForActiveTurn(),
        );
        if (preReserveBusy) return fail(preReserveBusy.message, "not_written", preReserveBusy.reason);
        linkedBeforeDelivery = isSubmittedMessageLinked(state.binding.submittedMessages, prompt.clientMessageId);
        state.pending = {
          clientMessageId: prompt.clientMessageId,
          text: fallbackText,
          previousUserIds: baselineUserIds,
          baselineChainHead: snapshot?.chainHead ?? null,
          baselineTurnState: snapshot?.turnState ?? null,
          ...(slash?.effect === "unknown"
            ? { softSlashCommand: { commandLabel: slash.commandLabel, startedAtMs: session.now() } }
            : {}),
        };
        state.turnBaselineEndId = snapshot?.lastTurnEndId ?? null;
        // No turn is active here (checked above): a `working` flag left by an earlier uncertain or cancelled delivery is stale.
        state.workingSeen = false;
        state.tracker.reservePending({ turnId: randomUUID(), clientMessageId: prompt.clientMessageId,
          baseline: { stateChangeSeq: activeAgent.state_change_seq, completionSeq: activeAgent.completion_seq ?? null } });
        reserved = true;
      }

      let outcome: PromptDelivery;
      let deliveryReason: string | undefined;
      progress.deliveryStarted = true;
      if (bracketedPasteMode !== null) {
        const delivery = await deliverBracketedImagePrompt({
          session,
          generation,
          isSteer,
          steerTurnId,
          activeAgent,
          occupant,
          target,
          ctx,
          savedImagePaths,
          pasteMode: bracketedPasteMode,
          fallbackText,
          followUpText,
          withWrittenNotSubmitted: (format, fn) => this.withWrittenNotSubmitted(format, fn),
          fail,
        });
        if (delivery.kind === "aborted_generation") return;
        ({ outcome, pastedCount, deliveredLabel, pastedImages, reason: deliveryReason } = delivery);
      } else {
        outcome = await session.adapter.submitPrompt(target, fallbackText, ctx);
      }
      if (isSteer) {
        if (!session.current(generation)) {
          if (!session.isAborted) {
            if (outcome.type === "rejected" && pastedCount === 0) {
              fail(outcome.message, "not_written", deliveryReason ?? "adapter_rejected");
            } else if (outcome.type === "written_not_submitted" || (outcome.type === "rejected" && pastedCount > 0)) {
              const message = outcome.type === "rejected"
                ? `Images were pasted into the terminal, but the follow-up message was not submitted: ${outcome.message}. Submit or clear it in the terminal.`
                : outcome.message;
              fail(
                message,
                "written_not_submitted",
                deliveryReason ?? (outcome.type === "rejected" ? "image_paste_followup_rejected" : "adapter_written_not_submitted"),
              );
            } else {
              fail(
                outcome.type === "uncertain"
                  ? `Steer delivery could not be confirmed: ${outcome.message}`
                  : "The conversation changed while steering was being delivered",
                "delivery_uncertain",
                outcome.type === "uncertain" ? (deliveryReason ?? "adapter_uncertain") : "conversation_changed",
              );
            }
          }
          return;
        }
        if (outcome.type === "accepted") {
          if (slash?.effect !== "unknown") {
            state.pendingSteers.push({
              id: prompt.clientMessageId.trim() || randomUUID(),
              clientMessageId: prompt.clientMessageId,
              text: deliveredLabel,
              pastedImages,
              previousUserIds: baselineUserIds,
              queuedAt: new Date(session.now()).toISOString(),
              idleSince: null,
              ...(steerTurnId ? { queuedTurnId: steerTurnId } : {}),
            });
            if (state.pendingSteers.length > 16) state.pendingSteers.splice(0, state.pendingSteers.length - 16);
            session.publishPendingSteers();
          }
          this.emitResult(prompt.clientMessageId, { type: "steer", turnId: steerTurnId! }, { delivery: "steer", pastedCount });
          void session.live.reconcile();
        } else if (outcome.type === "uncertain") {
          fail(`Steer delivery could not be confirmed: ${outcome.message}`, "delivery_uncertain", deliveryReason ?? "adapter_uncertain");
        } else {
          if (outcome.type === "rejected" || outcome.type === "written_not_submitted") {
            applyTerminalOverlayFromRejection(session, outcome);
          }
          const postPaste = outcome.type === "written_not_submitted" || pastedCount > 0;
          const message = outcome.type === "rejected" && pastedCount > 0
            ? `Images were pasted into the terminal, but the follow-up message was not submitted: ${outcome.message}. Submit or clear it in the terminal.`
            : outcome.message;
          fail(
            message,
            postPaste ? "written_not_submitted" : "not_written",
            deliveryReason ??
              (outcome.type === "rejected" && pastedCount > 0
                ? "image_paste_followup_rejected"
                : outcome.type === "written_not_submitted"
                  ? "adapter_written_not_submitted"
                  : "adapter_rejected"),
          );
        }
        return;
      }
      if (!session.current(generation)) return;
      if (outcome.type === "rejected" || outcome.type === "written_not_submitted") {
        const appliedOverlay = applyTerminalOverlayFromRejection(session, outcome);
        // A definite rejection or unsubmitted paste starts no terminal turn here: the tracker cannot see the
        // stale-`working` echo guard, so the reconcile below lets the backend's real status decide whether the
        // pane is busy with someone else's work.
        const postPaste = outcome.type === "written_not_submitted" || pastedCount > 0;
        const code: PromptErrorCode = postPaste ? "written_not_submitted" : "not_written";
        const message = outcome.type === "rejected" && pastedCount > 0
          ? `Images were pasted into the terminal, but the follow-up message was not submitted: ${outcome.message}. Submit or clear it in the terminal.`
          : outcome.message;
        const reason =
          deliveryReason ??
          (outcome.type === "rejected" && pastedCount > 0
            ? "image_paste_followup_rejected"
            : outcome.type === "written_not_submitted"
              ? "adapter_written_not_submitted"
              : "adapter_rejected");
        this.withResultMeta({ reason, delivery: "auto", pastedCount }, () =>
          state.tracker.rejectPending(message, { startTerminalTurn: false, code }),
        );
        state.workingSeen = false;
        state.pending = null;
        await session.live.reconcile(appliedOverlay ? { skipOverlay: true } : undefined);
      } else {
        setSettledWorkingHead(session, null);
        // If the transcript already linked this prompt while post-Enter verification ran, delivery is proven;
        // settle directly via acceptPending() instead of emitting a sticky false prompt-uncertain warning.
        const linkedInTranscript =
          !linkedBeforeDelivery && isSubmittedMessageLinked(state.binding.submittedMessages, prompt.clientMessageId);
        if (outcome.type === "uncertain" && !linkedInTranscript) {
          this.withResultMeta(
            { outcomeOverride: "delivery_uncertain", reason: deliveryReason ?? "adapter_uncertain", delivery: "auto", pastedCount },
            () => state.tracker.pendingUncertain(outcome.message),
          );
        } else {
          this.withResultMeta({ delivery: "auto", pastedCount }, () => state.tracker.acceptPending());
        }
        void session.live.reconcile();
      }
    } catch (error) {
      if (session.isAborted) return;
      const errCode = extractErrorCode(error);
      if (error instanceof InputValidationFreezeError && session.current(generation) && state.outcome === "active") {
        session.freeze(error.title, error.message, { reason: error.reason });
      }
      const message = error instanceof Error ? error.message : String(error);
      if (reserved || progress.deliveryStarted) {
        setSettledWorkingHead(session, null);
      }
      if (reserved) {
        this.withResultMeta(
          { outcomeOverride: "delivery_uncertain", reason: "admit_catch_uncertain", delivery: prompt.delivery, backendErrorCode: errCode, pastedCount },
          () => state.tracker.pendingUncertain(message),
        );
      } else {
        fail(
          message,
          progress.deliveryStarted ? "delivery_uncertain" : "not_written",
          progress.deliveryStarted ? "admit_catch_post_write" : "admit_catch_pre_write",
          errCode,
        );
      }
    } finally {
      if (!handedOver) {
        this.endedSteer = null;
        state.admitting = false;
      }
    }
  }

  async interrupt(requestId: string): Promise<void> {
    await this.interrupts.interrupt(requestId, this.inFlight);
  }
}
