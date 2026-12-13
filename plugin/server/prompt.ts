import { randomUUID } from "node:crypto";
import type { ProviderPrompt } from "@getpaseo/plugin/server/provider";
import { remoteHostOf } from "../shared/remote.js";
import type { PromptDelivery, PromptDeliveryContext, PromptErrorCode } from "./harness/types.js";
import { findDisallowedControlChar } from "./backend/shell-quote.js";
import { formatLexicalRejection } from "./harness/prompt-guards.js";
import { unreadableTranscriptPromptError } from "./harness/transcript-unreadable.js";
import {
  AgentPromptedResultSchema,
  type AgentSessionRef,
} from "./backend/protocol.js";
import { BackendError, DEFINITE_PRE_WRITE_ERRORS, InputValidationFreezeError } from "./backend/types.js";
import { sameRef, sessionRefOf } from "./binding.js";
import {
  assertSafeAttachmentPath,
  formatPromptWithAttachments,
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
import type { MuxHarnessSession } from "./session.js";

/** Where a delivery attempt got to, so a failure that escapes it can be classified honestly. */
interface DeliveryProgress {
  /** Set just before the first terminal write; until then nothing of this attempt can have reached the pane. */
  deliveryStarted: boolean;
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

  constructor(private readonly session: MuxHarnessSession, options?: { maxResultCache?: number }) {
    this.idempotency = new PromptIdempotencyStore(session, options?.maxResultCache);
    this.interrupts = new PromptInterruptController(session);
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
    this.emitResult(prompt.clientMessageId, { type: "failed", error: { message, code: "delivery_uncertain" } });
    return Promise.resolve();
  }

  /** Single choke point for all session-level `session.prompt_result` emissions (recording, waiter wakeup, emit). */
  emitResult(clientMessageId: string, result: PromptResult): void {
    this.idempotency.emitResult(clientMessageId, result);
  }

  /** Release cached results and wake any pending duplicate waiters when the session closes. */
  close(): void {
    this.idempotency.clear();
    this.inFlight = null;
    this.writtenNotSubmittedFormat = null;
    this.interrupts.cancelWatch();
  }

  /** Stop any active post-interrupt confirmation watch without clearing prompt idempotency records. */
  cancelInterruptWatch(): void {
    this.interrupts.cancelWatch();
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
        this.emitResult(prompt.clientMessageId, { type: "failed",
          error: { message, code: progress.deliveryStarted ? "delivery_uncertain" : "not_written" } });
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
      const bracketedPasteMode =
        savedImagePaths.length > 0 && (pasteMode === "bracketed-line" || pasteMode === "bracketed-each")
          ? pasteMode
          : null;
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
      const preCheck = bracketedPasteMode !== null && session.adapter.checkPromptInput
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
        ({ outcome, pastedCount, deliveredLabel, pastedImages } = delivery);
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
    await this.interrupts.interrupt(requestId, this.inFlight);
  }
}
