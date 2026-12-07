import { randomUUID } from "node:crypto";
import type { ProviderPrompt } from "@getpaseo/plugin/server/provider";
import type { PromptDelivery } from "./harness/types.js";
import { AgentPromptedResultSchema, type AgentSessionRef } from "./backend/protocol.js";
import { BackendError } from "./backend/types.js";
import { sameRef, sessionRefOf } from "./binding.js";
import { formatPromptWithAttachments, savePromptImages, type ImageAttachmentInput } from "./attachments.js";
import type { MuxHarnessSession } from "./session.js";
import { shellTextProblem } from "./shell.js";

const DEFINITE_PROMPT_REJECTIONS = new Set(["empty_agent_prompt", "agent_not_found", "agent_not_ready", "agent_blocked", "invalid_params", "ambiguous_agent_target"]);
const BRACKETED_LINE_SETTLE_MS = 150;
const BRACKETED_EACH_SETTLE_MS = 120;

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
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
    return error instanceof BackendError && DEFINITE_PROMPT_REJECTIONS.has(error.code)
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

  constructor(private readonly session: MuxHarnessSession) {}

  async prompt(prompt: ProviderPrompt): Promise<void> {
    const run = this.admit(prompt);
    this.inFlight = run;
    try { await run; }
    finally { if (this.inFlight === run) this.inFlight = null; }
  }

  private async admit(prompt: ProviderPrompt): Promise<void> {
    const session = this.session;
    const state = session.state;
    if (session.isAborted) return;
    const fail = (message: string) => session.emit({ type: "session.prompt_result", sessionId: session.sessionId,
      clientMessageId: prompt.clientMessageId, result: { type: "failed", error: { message } } });
    if (state.outcome !== "active") {
      const shell = state.binding.occupant?.shell || state.binding.allowShell;
      return fail(shell
        ? "This shell conversation is read-only. Check the pane in the terminal, then open a new shell chat from the Mux screen with shell input enabled."
        : session.adapter.binding === "pane"
          ? "This pane conversation is read-only. Open the current agent from the Mux screen to continue in a new chat."
          : "This conversation is read-only; import the current native session separately to continue");
    }
    if (!state.connected) return fail("Input is suspended until the terminal backend and the bound native session are reconciled");
    if (prompt.delivery !== "auto" && prompt.delivery !== "steer") {
      return fail("Only auto and steer delivery prompts are supported");
    }
    const isSteer = prompt.delivery === "steer";
    const isShellBinding = Boolean(state.binding.occupant?.shell || state.binding.allowShell);
    if (isSteer) {
      if (!session.adapter.supportsSteer) return fail("Mid-turn steering is not supported for this agent");
      if (isShellBinding) return fail("Mid-turn steering is not supported for shell conversations");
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
      if (isShellBinding) {
        return fail("Slash commands are not supported for shell conversations");
      }
      const cmdName = prompt.input.name.trim().replace(/^\/+/, "");
      if (!cmdName || /[\s\r\n\0]/.test(cmdName)) {
        return fail("Invalid slash command name");
      }
      const cmdArgs = prompt.input.arguments.trim();
      rawText = cmdArgs ? `/${cmdName} ${cmdArgs}` : `/${cmdName}`;
    } else if (prompt.input.type === "message") {
      const textParts: string[] = [];
      for (const part of prompt.input.content) {
        if (part.type === "text") {
          textParts.push(part.text);
        } else if (part.type === "image") {
          imageParts.push({ data: part.data, mimeType: part.mimeType });
        } else if (part.type === "uploaded_file") {
          if (typeof part.path === "string" && part.path.trim()) uploadedPaths.push(part.path.trim());
        } else {
          return fail("Only text, image, and uploaded file message parts are supported");
        }
      }
      rawText = textParts.join("\n");
    } else {
      return fail("Only message and command prompts are supported");
    }
    const hasAttachments = imageParts.length > 0 || uploadedPaths.length > 0;
    if (hasAttachments && isShellBinding) {
      return fail("Image and file attachments are not supported for shell conversations");
    }
    if (!rawText.trim() && !hasAttachments) return fail("Prompt cannot be empty");
    // An earlier shell delivery of unknown outcome may have left text on the command line (or run it): never type over that unasked.
    if (state.binding.occupant?.shell && session.shellUncertain) {
      return fail("An earlier command may have been typed into the shell without being confirmed. Check the terminal, then reopen this conversation to continue. Nothing was typed.");
    }
    const steerTurnId = isSteer ? state.tracker.activeTurn : null;
    // This reservation is synchronous: no second request can pass while preflight awaits I/O.
    state.admitting = true;
    const generation = state.generation;
    let reserved = false;
    try {
      const agent = await session.validateAgent();
      if (!session.current(generation) || !agent || !state.connected) {
        if (!session.isAborted) fail("The bound native agent is unavailable; input was not sent");
        return;
      }
      if (state.binding.allowShell && session.shellSettingUnreadable) {
        fail("Shell input is unavailable right now: the Mux plugin settings could not be read. It was not turned off. Nothing was typed; try again.");
        return;
      }
      // Text a shell can never take is the sender's to fix, not a broken conversation. The adapter checks it again at the write.
      const textProblem = state.binding.occupant?.shell ? shellTextProblem(rawText) : null;
      // A chat whose shell input is off falls through and fails like any other refusal there.
      if (textProblem && await session.shellStillAllowed(generation) && session.current(generation)) {
        return session.refusePrompt(prompt.clientMessageId, textProblem);
      }
      await session.live.readTranscript();
      if (!session.current(generation) || !state.connected) {
        if (!session.isAborted) fail("The conversation changed before delivery; input was not sent");
        return;
      }
      const snapshot = state.snapshot;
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
      const processInfo = state.process;
      if (!occupant || !processInfo || (session.adapter.binding === "native-ref" && !session.lazySessionRef && !ref)) return fail("The native process identity could not be validated");
      if (isSteer && occupant.shell) return fail("Mid-turn steering is not supported for shell conversations");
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
      }
      const pasteMode = session.adapter.imagePasteMode ?? "text";
      const wantsBracketedPaste =
        !occupant.shell &&
        savedImagePaths.length > 0 &&
        (pasteMode === "bracketed-line" || pasteMode === "bracketed-each");
      const fallbackText = hasAttachments ? formatPromptWithAttachments(rawText, savedImagePaths, uploadedPaths) : rawText;
      let deliveredLabel = fallbackText;
      if (!isSteer) {
        state.pending = { clientMessageId: prompt.clientMessageId, text: fallbackText,
          previousUserIds: baselineUserIds };
        state.turnBaselineEndId = snapshot?.lastTurnEndId ?? null;
        // No turn is active here (checked above): a `working` flag left by an earlier uncertain or cancelled delivery is stale.
        state.workingSeen = false;
        state.tracker.reservePending({ turnId: randomUUID(), clientMessageId: prompt.clientMessageId,
          baseline: { stateChangeSeq: agent.state_change_seq, completionSeq: agent.completion_seq ?? null } });
        reserved = true;
      }
      const target = { pid: occupant.pid, ref, instanceId: occupant.instanceId,
        paneId: agent.pane_id, terminalId: agent.terminal_id, agentKind: agent.agent ?? null,
        pane: { paneId: agent.pane_id, terminalId: agent.terminal_id, process: processInfo } };
      const ctx = {
        clientMessageId: prompt.clientMessageId,
        delivery: prompt.delivery,
        signal: session.signal,
        request: session.deps.request,
        stillAllowed: () => session.shellStillAllowed(generation),
        allowedNow: () => session.shellAllowedNow(generation),
      };
      // A shell occupant is typed into as a command line; every other occupant goes through the adapter's own submit.
      const shell = occupant.shell ? session.adapter.shell : undefined;
      if (occupant.shell && !shell) throw new Error("This adapter cannot type into a shell");

      let outcome: PromptDelivery;
      if (wantsBracketedPaste) {
        const useSingleLine = pasteMode === "bracketed-line" && savedImagePaths.every((p) => !/\s/.test(p));
        const payloads = useSingleLine ? [savedImagePaths.join(" ")] : savedImagePaths;
        const settleMs =
          session.deps.imagePasteSettleMs ?? (useSingleLine ? BRACKETED_LINE_SETTLE_MS : BRACKETED_EACH_SETTLE_MS);
        let pastedCount = 0;
        let pasteError: unknown = null;
        for (const payload of payloads) {
          try {
            await session.deps.request(
              "pane.send_text",
              { pane_id: agent.pane_id, text: payload, bracketed: true },
              { signal: session.signal },
            );
            pastedCount += 1;
            await sleepAbortable(settleMs, session.signal);
          } catch (error) {
            pasteError = error;
            break;
          }
        }
        if (pasteError !== null) {
          if (pastedCount === 0) {
            // First paste failed before writing: fall back safely to text attachment format.
            outcome = await session.adapter.submitPrompt(target, fallbackText, ctx);
          } else {
            // Partial paste already landed in the terminal: never double-submit; report uncertain.
            outcome = {
              type: "uncertain",
              message: `Image paste partially failed after ${pastedCount} attachment(s): ${pasteError instanceof Error ? pasteError.message : String(pasteError)}`,
            };
          }
        } else {
          const followUpText = uploadedPaths.length > 0 ? formatPromptWithAttachments(rawText, [], uploadedPaths) : rawText;
          const imageOnlyLabel = savedImagePaths.length === 1 ? "[Attached image]" : `[Attached ${savedImagePaths.length} images]`;
          deliveredLabel = followUpText.trim() ? followUpText : imageOnlyLabel;
          if (!isSteer && state.pending) state.pending.text = deliveredLabel;
          if (followUpText.trim()) {
            outcome = await session.adapter.submitPrompt(target, followUpText, ctx);
          } else {
            try {
              await session.deps.request("pane.send_keys", { pane_id: agent.pane_id, keys: ["enter"] }, { signal: session.signal });
              outcome = { type: "accepted" };
            } catch (error) {
              outcome = {
                type: "uncertain",
                message: `Images were pasted but submitting Enter could not be confirmed: ${error instanceof Error ? error.message : String(error)}`,
              };
            }
          }
        }
      } else {
        outcome = shell ? await shell.submit(target, fallbackText, ctx) : await session.adapter.submitPrompt(target, fallbackText, ctx);
      }
      if (isSteer) {
        if (!session.current(generation)) return;
        if (outcome.type === "accepted") {
          state.pendingSteers.push({
            clientMessageId: prompt.clientMessageId,
            text: deliveredLabel,
            previousUserIds: baselineUserIds,
          });
          if (state.pendingSteers.length > 16) state.pendingSteers.splice(0, state.pendingSteers.length - 16);
          session.emit({
            type: "session.prompt_result",
            sessionId: session.sessionId,
            clientMessageId: prompt.clientMessageId,
            result: { type: "steer", turnId: steerTurnId! },
          });
          void session.live.reconcile();
        } else {
          fail(
            outcome.type === "uncertain"
              ? `Steer delivery could not be confirmed: ${outcome.message}`
              : outcome.message,
          );
        }
        return;
      }
      if (shell && outcome.type === "uncertain") session.markShellUncertain();
      if (shell && session.current(generation) && outcome.type !== "rejected") session.shellPromptNotice();
      if (!session.current(generation)) return;
      if (outcome.type === "rejected") {
        // A definite rejection starts no terminal turn here: the tracker cannot see the stale-`working` echo guard, so
        // the reconcile below lets the backend's real status decide whether the pane is busy with someone else's work.
        state.tracker.rejectPending(outcome.message, { startTerminalTurn: false });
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
      if (reserved) {
        if (state.binding.occupant?.shell) session.markShellUncertain();
        state.tracker.pendingUncertain(error instanceof Error ? error.message : String(error));
      }
      else fail(error instanceof Error ? error.message : String(error));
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
      const shell = state.binding.occupant?.shell ? session.adapter.shell : undefined;
      if (shell && agent.agent_status !== "working") {
        // The shell is at its prompt (or unreadable): Ctrl+C would only edit the command line. Send nothing.
        done();
        return;
      }
      let fallbackKeys: readonly string[] | undefined;
      if (!shell && session.adapter.interrupt) {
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
      const keys = fallbackKeys ?? (shell ? shell.interruptKeys : session.adapter.interruptKeysFor?.(agent.agent) ?? session.adapter.interruptKeys);
      if (!keys.length) {
        session.emit({ type: "session.notice", sessionId: session.sessionId, notice: {
          id: "interrupt-unavailable", severity: "warning", title: "Stop is not available for this agent",
          description: "Paseo has no safe interrupt key for this agent; no key was sent. Stop it in the terminal.",
        } });
        done();
        return;
      }
      await session.deps.request("pane.send_keys", { pane_id: agent.pane_id, keys: [...keys] }, { signal: session.signal });
      if (!session.current(generation)) return;
      state.tracker.interruptRequested();
    } catch (error) {
      if (session.isAborted) return;
      session.emit({ type: "session.notice", sessionId: session.sessionId, notice: {
        id: "interrupt-failed", severity: "error", title: "Interrupt could not be delivered",
        description: error instanceof Error ? error.message : String(error),
      } });
    }
    done();
  }
}
