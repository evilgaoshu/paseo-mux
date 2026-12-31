import { sleep } from "./backend/async.js";
import { hashGuardedScreen } from "./backend/guarded-write.js";
import {
  GuardedSendKeysResultSchema,
  PaneReadResultSchema,
  type AgentInfo,
} from "./backend/protocol.js";
import { BackendError, DEFINITE_PRE_WRITE_ERRORS, InputValidationFreezeError, isPreWriteBackendError } from "./backend/types.js";
import { panelOpenOnScreen } from "./harness/panel-look.js";
import type { InputTarget, PromptDelivery, PromptDeliveryContext, PromptErrorCode } from "./harness/types.js";
import { createLogger, extractErrorCode } from "./log.js";
import type { MuxHarnessSession } from "./session.js";
import { imageOnlyLabel } from "./submitted-prompt.js";

const log = createLogger("prompt");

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

function formatImagesPastedFreezeMessage(reason: string): string {
  const trimmed = reason.trim().replace(/\.+$/, "");
  return trimmed
    ? `Images were pasted into the terminal, but Enter was not sent: ${trimmed}. Submit or clear them in the terminal.`
    : "Images were pasted into the terminal, but Enter was not sent. Submit or clear them in the terminal.";
}

export interface BracketedImageDeliveryParams {
  readonly session: MuxHarnessSession;
  readonly generation: number;
  readonly isSteer: boolean;
  readonly steerTurnId: string | null;
  readonly activeAgent: AgentInfo;
  readonly occupant: { readonly pid: number; readonly instanceId: string };
  readonly target: InputTarget & { instanceId: string; paneId: string; terminalId: string };
  readonly ctx: PromptDeliveryContext;
  readonly savedImagePaths: readonly string[];
  readonly pasteMode: "bracketed-line" | "bracketed-each";
  readonly fallbackText: string;
  readonly followUpText: string;
  readonly withWrittenNotSubmitted: <T>(format: (reason: string) => string, fn: () => Promise<T>) => Promise<T>;
  readonly fail: (message: string, code?: PromptErrorCode, reason?: string, backendErrorCode?: string) => void;
}

export type BracketedImageDeliveryResult =
  | { readonly kind: "aborted_generation" }
  | {
      readonly kind: "outcome";
      readonly outcome: PromptDelivery;
      readonly pastedCount: number;
      readonly deliveredLabel: string;
      readonly pastedImages: number;
      readonly reason?: string;
    };

export async function deliverBracketedImagePrompt(
  params: BracketedImageDeliveryParams,
): Promise<BracketedImageDeliveryResult> {
  const {
    session,
    generation,
    isSteer,
    steerTurnId,
    activeAgent,
    occupant,
    target,
    ctx,
    savedImagePaths,
    pasteMode,
    fallbackText,
    followUpText,
    withWrittenNotSubmitted,
    fail,
  } = params;
  const state = session.state;
  const logCtx = {
    paneId: activeAgent.pane_id,
    terminalId: activeAgent.terminal_id,
    adapter: session.adapter.id,
    delivery: isSteer ? "steer" : "auto",
  };
  let pastedCount = 0;
  let deliveredLabel = fallbackText;
  let pastedImages = 0;
  let outcome: PromptDelivery;
  let reason: string | undefined;

  const useSingleLine = pasteMode === "bracketed-line" && savedImagePaths.every((p) => !/\s/.test(p));
  const payloads = useSingleLine
    ? [savedImagePaths.join(" ")]
    : savedImagePaths.map((imagePath) => session.adapter.pastedImageText?.(imagePath) ?? imagePath);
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
        reason = "image_paste_aborted_pre_write";
        log.warn("image_paste_aborted", { ...logCtx, reason, pastedCount: 0, outcome: "rejected" });
        outcome = { type: "rejected", message: "Prompt delivery was aborted before images were pasted" };
      } else if (
        isPreWriteBackendError(pasteError) ||
        (pasteError instanceof BackendError && DEFINITE_PRE_WRITE_ERRORS.has(pasteError.code))
      ) {
        if (
          !session.signal.aborted &&
          session.current(generation) &&
          IMAGE_PASTE_FALLBACK_ERRORS.has(pasteError.code)
        ) {
          // Backend proved zero bytes were written because bracketed/text paste is unsupported:
          // fall back safely to text attachment format.
          log.info("image_paste_fallback", { ...logCtx, backendErrorCode: pasteError.code, pastedCount: 0 });
          outcome = await session.adapter.submitPrompt(target, fallbackText, ctx);
        } else {
          // Definitely rejected before writing (e.g. `process_changed`, copy-mode/password
          // `agent_not_ready`, `agent_blocked`, `pane_not_found`, `invalid_params`, or
          // aborted/frozen session): do not fall back; report `not_written`.
          reason = "image_paste_rejected";
          log.warn("image_paste_rejected", { ...logCtx, backendErrorCode: pasteError.code, pastedCount: 0, outcome: "rejected" });
          outcome = { type: "rejected", message: pasteError.message };
        }
      } else {
        // Transport, timeout, mid-write abort, or unknown error: bytes may already have reached
        // the terminal. Never fall back or resend; report uncertain (`delivery_uncertain`).
        reason = "image_paste_uncertain";
        log.warn("image_paste_error", { ...logCtx, backendErrorCode: extractErrorCode(pasteError), pastedCount: 0, outcome: "uncertain" });
        outcome = {
          type: "uncertain",
          message: `Image paste could not be confirmed: ${pasteError instanceof Error ? pasteError.message : String(pasteError)}`,
        };
      }
    } else {
      // Partial paste already landed in the terminal: never double-submit or report `not_written`.
      reason = "image_paste_partial";
      log.warn("image_paste_partial_failed", { ...logCtx, backendErrorCode: extractErrorCode(pasteError), pastedCount, outcome: "uncertain" });
      outcome = {
        type: "uncertain",
        message: `Image paste partially failed after ${pastedCount} attachment(s): ${pasteError instanceof Error ? pasteError.message : String(pasteError)}`,
      };
    }
  } else {
    deliveredLabel = followUpText.trim() ? followUpText : imageOnlyLabel(savedImagePaths.length);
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
      const preEnter = await withWrittenNotSubmitted(formatImagesPastedFreezeMessage, async () => {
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
            log.warn("image_paste_pre_enter_read_failed", { ...logCtx, reason: "schema_invalid", pastedCount });
            screenReadError = "Could not verify the terminal screen before submitting images; Enter was not sent";
          } else if (
            await panelOpenOnScreen(parsedRead.data.read.text, session.adapter, {
              request: session.deps.request,
              paneId: activeAgent.pane_id,
              signal: session.signal,
              capabilities: session.deps.capabilities?.(activeAgent.pane_id),
            })
          ) {
            // A panel that opened over the input box takes `Enter`.
            log.warn("image_paste_pre_enter_read_failed", { ...logCtx, reason: "panel_marker", pastedCount });
            screenReadError = "A panel is open in the terminal after images were pasted; Enter was not sent";
          } else {
            expectedScreenHash = hashGuardedScreen(parsedRead.data.read.text);
          }
        } catch (error) {
          log.warn("image_paste_pre_enter_read_failed", { ...logCtx, backendErrorCode: extractErrorCode(error), pastedCount });
          screenReadError = `Could not verify the terminal screen before submitting images; Enter was not sent: ${error instanceof Error ? error.message : String(error)}`;
        }
        let preEnterError: string | null = null;
        let preEnterAgent: Awaited<ReturnType<typeof session.validateAgent>> = null;
        try {
          preEnterAgent = await session.validateAgent();
        } catch (error) {
          if (error instanceof InputValidationFreezeError && session.current(generation) && state.outcome === "active") {
            log.warn("image_paste_pre_enter_validate_failed", { ...logCtx, reason: error.reason, pastedCount });
            session.freeze(error.title, error.message, { reason: error.reason });
          } else {
            log.warn("image_paste_pre_enter_validate_failed", { ...logCtx, backendErrorCode: extractErrorCode(error), pastedCount });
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
            "image_paste_generation_changed",
          );
        }
        return { kind: "aborted_generation" };
      }
      if (preEnterError !== null) {
        reason = "image_paste_pre_enter_failed";
        outcome = { type: "written_not_submitted", message: preEnterError };
      } else if (!preEnterAgent || !state.connected || state.outcome !== "active") {
        reason = "image_paste_pre_enter_failed";
        log.warn("image_paste_pre_enter_refused", { ...logCtx, reason: "agent_unavailable", pastedCount, outcome: "written_not_submitted" });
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
          reason = "image_paste_pre_enter_failed";
          log.warn("image_paste_pre_enter_refused", { ...logCtx, reason: "occupant_changed", pastedCount, outcome: "written_not_submitted" });
          outcome = {
            type: "written_not_submitted",
            message: "The bound agent changed after images were pasted; Enter was not sent",
          };
        } else if (preEnterAgent.agent_status === "blocked") {
          reason = "image_paste_pre_enter_failed";
          log.warn("image_paste_pre_enter_refused", { ...logCtx, reason: "agent_blocked", pastedCount, outcome: "written_not_submitted" });
          outcome = {
            type: "written_not_submitted",
            message: "The agent is waiting for approval after images were pasted; Enter was not sent",
          };
        } else if (
          isSteer
            ? !steerTurnId || state.tracker.activeTurn !== steerTurnId || state.tracker.isPending || preEnterAgent.agent_status !== "working"
            : preEnterAgent.agent_status !== "idle" && preEnterAgent.agent_status !== "done"
        ) {
          reason = "image_paste_pre_enter_failed";
          log.warn("image_paste_pre_enter_refused", { ...logCtx, reason: isSteer ? "steer_turn_ended" : "agent_busy", pastedCount, outcome: "written_not_submitted" });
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
            reason = "image_paste_pre_enter_failed";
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
                reason = "image_paste_enter_uncertain";
                log.warn("image_paste_guarded_enter_failed", { ...logCtx, reason: "schema_invalid", pastedCount, outcome: "uncertain" });
                outcome = {
                  type: "uncertain",
                  message: "Images were pasted but submitting Enter could not be confirmed: unexpected pane.guarded_send_keys reply",
                };
              } else if (parsedWrite.data.type === "rejected") {
                const guardedCode = parsedWrite.data.code;
                reason =
                  guardedCode === "screen_changed"
                    ? "image_paste_screen_changed"
                    : guardedCode === "process_changed"
                      ? "image_paste_process_changed"
                      : "image_paste_enter_unavailable";
                log.warn("image_paste_guarded_enter_rejected", { ...logCtx, guardedCode, pastedCount, outcome: "written_not_submitted" });
                outcome = {
                  type: "written_not_submitted",
                  message:
                    guardedCode === "screen_changed"
                      ? "The terminal screen changed after images were pasted; Enter was not sent"
                      : guardedCode === "process_changed"
                        ? "The bound agent changed after images were pasted; Enter was not sent"
                        : `Could not verify the terminal before submitting images; Enter was not sent: ${parsedWrite.data.message}`,
                };
              } else {
                outcome = { type: "accepted" };
              }
            } catch (error) {
              reason = "image_paste_enter_uncertain";
              log.warn("image_paste_guarded_enter_failed", { ...logCtx, backendErrorCode: extractErrorCode(error), pastedCount, outcome: "uncertain" });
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

  return { kind: "outcome", outcome, pastedCount, deliveredLabel, pastedImages, ...(reason ? { reason } : {}) };
}
