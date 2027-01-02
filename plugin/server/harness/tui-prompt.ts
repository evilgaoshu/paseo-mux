import { sleep } from "../backend/async.js";
import { hashGuardedScreen } from "../backend/guarded-write.js";
import type { BackendCapabilities, BackendRequestFn } from "../backend/pane-backend.js";
import { GuardedSendKeysResultSchema } from "../backend/protocol.js";
import { findDisallowedControlChar } from "../backend/shell-quote.js";
import { BackendError, DEFINITE_PRE_WRITE_ERRORS, isPreWriteBackendError } from "../backend/types.js";
import { createLogger, extractErrorCode } from "../log.js";
import { classifyPromptDelivery } from "../prompt.js";
import { type PanelDetectors, panelOpenOnScreen } from "./panel-look.js";
import { parsePreSendInput } from "./prompt-guard-observe.js";
import { parseInputBox } from "./prompt-guard-parsers.js";
import { isOnlyAttachmentPrefix, verifyPastedInput } from "./prompt-guard-verify.js";
import {
  checkLexicalPromptHazard,
  formatLexicalRejection,
  formatPreSendRejection,
  formatWrittenNotSubmitted,
  type GuardedPromptHarnessId,
  type ParsedInputBox,
} from "./prompt-guards.js";
import {
  isReviewPending,
  readVisibleScreen,
  refuseOccupant,
  sameRows,
  verifyOccupantBeforeWrite,
  waitForNextRepaint,
} from "./tui-prompt-checks.js";
import {
  verifyPostEnterSubmission,
  type PostEnterTimingOptions,
} from "./tui-prompt-post-enter.js";
import type { HarnessAdapter, PromptDelivery, PromptRejection, TerminalOverlayState } from "./types.js";

const log = createLogger("prompt");
const DEFAULT_PROMPT_SETTLE_MS = 120;
/**
 * How long after the paste to keep looking before leaving the text unsent: while the input box does not show it yet (the
 * TUI may still be drawing it, #660), and while something else on the screen repaints and Enter is refused. Claude Code's
 * startup logo animation lasts about a second. A real mismatch is reported this much later.
 */
const ENTER_RETRY_WINDOW_MS = 2_000;
/** Longer for a refused Enter: each try then waits for a repaint, up to a second for a counter that ticks. */
const REFUSED_ENTER_RETRY_WINDOW_MS = 3_000;
const ENTER_RETRY_DELAY_MS = 100;
const ABORTED_PRE_WRITE_MESSAGE = "Prompt delivery was aborted before input was sent";
const SCREEN_READ_FAILED_MESSAGE = "Could not read the terminal screen; input was not sent";
const UNRECOGNISED_SCREEN_MESSAGE = "A panel or dialog is open in the terminal; close it there, then send again.";

export interface TuiPromptOptions {
  readonly harness: GuardedPromptHarnessId;
  readonly label: string;
  readonly nativeKind: string;
  /** Settle delay between pasting text and re-reading the visible screen before Enter on split-verify backends (default 120ms). */
  readonly defaultSettleMs?: number;
  /**
   * Send text other than `/commands` as one bracketed paste. For TUIs that take fast typing for a paste and then swallow
   * the Enter that follows; `/commands` stay typed so the completion menu opens as usual.
   */
  readonly pasteText?: boolean;
  /**
   * Also paste text longer than this, other than `/commands`, as one bracketed paste. For a TUI that takes a long
   * unmarked write for a paste of its own and can split it into two badges, which cannot be verified (#583).
   */
  readonly pasteTextOver?: number;
  /** The TUI draws its cursor as an inverse cell, also over the first character of its grey suggestion. */
  readonly drawnCursor?: boolean;
  /**
   * The agent can sit idle while it still reports `blocked` (`review_pending`). `herdr-core` refuses `agent.prompt`
   * then, so the text goes through the split path: pasted, verified on screen, and sent with a guarded Enter.
   */
  readonly reportsBlockedForReview?: boolean;
  /** Optional adapter-supplied detector for non-blocking interactive TUI panels (even when the composer box stays visible). */
  readonly detectPanelMarker?: (screenText: string) => boolean;
  /** See `HarnessAdapter.panelNeedsStyledRead`. */
  readonly panelNeedsStyledRead?: (screenText: string) => boolean;
  /** Optional timing overrides for the read-only post-Enter submission check (primarily for tests). */
  readonly postEnterCheck?: PostEnterTimingOptions;
}

function isSlashInput(text: string): boolean {
  return text.trimStart().startsWith("/");
}

/** Input whose completion menu can take the Enter: it is screen-checked on plain-text backends too. */
function opensCompletion(text: string, ctx: { readonly mayOpenCompletion?: boolean }): boolean {
  return isSlashInput(text) || ctx.mayOpenCompletion === true;
}

/**
 * Shared guarded prompt delivery for TUI harnesses (Claude Code, Codex, Antigravity):
 *
 * (a) Pre-send draft / mode / popup check (all backends): reads the visible terminal screen with ANSI
 *     attributes preserved (`strip_ansi: false`, e.g. `tmux capture-pane -p -e` / `rex capture --format=vt`,
 *     tracking SGR state across lines) so dim placeholder suggestions are distinguished from real user
 *     drafts; refuses with `rejected` when a leftover draft, bash/shell mode, or open completion menu is
 *     visible. `herdr-core` `terminal.read` returns plain text without ANSI attributes, so for plain
 *     prompts unstyled single-line text yields `unknown` with `boxRecognised: true` (never blocking blindly
 *     on dynamic placeholders; multi-line drafts, bash mode, and open menus are still rejected). A backend
 *     declaring `styledObservation` is then asked for one styled look, except mid-turn, and only text proven
 *     to be typed is rejected; when in doubt the prompt goes out (`prompt-guard-observe.ts`). For slash
 *     inputs (`/...`) on backends without `ansiScreenRead`, unrecognised single-line text that is not a
 *     known static placeholder is treated as a draft and refused with zero writes so slash commands are
 *     never pasted onto a terminal draft; there the same look lets a proven grey suggestion through, and a
 *     doubt keeps the refusal. On backends declaring `requireRecognisedInputBox`, bare `unknown`
 *     (no input-box chrome or failed screen read) also refuses with `rejected` instead of typing into an
 *     open TUI panel or dialog.
 * (b) Lexical pre-check (all backends, before anything is written): refuses prompts ending in `@word`
 *     or starting with `!` (for adapters that treat them specially) before writing a single byte;
 *     `/command` prompts stay allowed.
 * (c) Pre-write occupant check (backends whose capabilities declare `ansiScreenRead` + `guardedWrite`,
 *     i.e. tmux and Rex, before either the split path or the `agent.prompt` fallback — and on any
 *     `guardedWrite !== "none"` backend before the slash-command split path): re-verifies
 *     `agent.get` (not blocked / `launch_pending` and still `nativeKind`) and live `pane.process_info`
 *     (foreground process group still `target.pid`), refusing without writing (`rejected`, or
 *     `written_not_submitted` when images were already pasted).
 * (d) Split paste -> verify -> guarded Enter (backends with `ansiScreenRead` + `guardedWrite`, AND
 *     any `guardedWrite !== "none"` backend such as `herdr-core` for slash inputs starting with `/` and for
 *     text marked `mayOpenCompletion`,
 *     for non-steer prompts when the input box was recognised): writes text without Enter, settles,
 *     re-reads (`strip_ansi: true`) and verifies the input box holds the exact text (allowing only
 *     image attachment chips/paths as prefixes after image paste, and allowing a bare `/command` slash
 *     menu only when the uniquely highlighted row matches that exact command or its alias, refusing
 *     Enter on prefix autocomplete substitution) with no other completion menu and no bash/shell mode
 *     active, then submits Enter via `pane.guarded_send_keys` pinned to the post-paste screen hash and
 *     foreground PID (marking the prompt submitted on `ok`). If a read fails verification (other than bash/shell
 *     mode), or Enter is refused because the screen changed (no key was written) and the agent is still waiting for
 *     input, the re-read, verification and guarded Enter are repeated for up to `ENTER_RETRY_WINDOW_MS`
 *     (`REFUSED_ENTER_RETRY_WINDOW_MS` after a refused Enter, where the next pass starts when the screen next changes,
 *     see `waitForNextRepaint`); after a failed verification the occupant is checked again before Enter. The text is
 *     never written again.
 *     When box chrome is recognised on an unstyled (`NO_COLOR`) pane, it still runs paste -> verify -> Enter so placeholders are replaced
 *     and submitted while real drafts fail with `written_not_submitted`. Any post-paste, post-attachment
 *     fallback, or guarded-Enter refusal returns `written_not_submitted` without pressing Enter. Mid-turn
 *     `steer` (which runs while the screen is actively streaming) and prompts with an unrecognised box run
 *     (a), (b), and (c) (when ANSI-capable), then delegate to `agent.prompt`; non-ANSI backends such as
 *     `herdr-core` (`ansiScreenRead: false`, atomic `terminal.send`) keep (a) and (b), then `agent.prompt`
 *     with `expected_pid` for non-slash prompts.
 */
export function createTuiPromptSupport(
  options: TuiPromptOptions,
): Pick<HarnessAdapter, "checkPromptInput" | "submitPrompt" | "inspectTerminalOverlay" | "detectTerminalPanelMarker" | "panelNeedsStyledRead"> {
  const defaultSettleMs = options.defaultSettleMs ?? DEFAULT_PROMPT_SETTLE_MS;
  const pastesText = (text: string): boolean =>
    !isSlashInput(text) && (options.pasteText === true || text.length > (options.pasteTextOver ?? Infinity));
  const detectors: PanelDetectors = {
    ...(options.detectPanelMarker ? { detectTerminalPanelMarker: options.detectPanelMarker } : {}),
    ...(options.panelNeedsStyledRead ? { panelNeedsStyledRead: options.panelNeedsStyledRead } : {}),
  };
  const panelOpenOn = (
    screen: string,
    paneId: string,
    ctx: { request: BackendRequestFn; signal: AbortSignal; capabilities?: (paneId?: string) => BackendCapabilities },
  ): Promise<boolean> =>
    panelOpenOnScreen(screen, detectors, { request: ctx.request, paneId, signal: ctx.signal, capabilities: ctx.capabilities?.(paneId) });

  const support: Pick<
    HarnessAdapter,
    "checkPromptInput" | "submitPrompt" | "inspectTerminalOverlay" | "detectTerminalPanelMarker" | "panelNeedsStyledRead"
  > = {
    ...detectors,

    async inspectTerminalOverlay(target, ctx): Promise<TerminalOverlayState> {
      if (ctx.signal.aborted) return "unknown";
      const screen = await readVisibleScreen(ctx.request, target.paneId, ctx.signal, false, {
        phase: "overlay_check",
        adapter: options.harness,
      });
      ctx.onScreen?.(screen);
      if (screen === null || ctx.signal.aborted) return "unknown";
      if (await panelOpenOn(screen, target.paneId, ctx)) return "open";
      const parsed = parseInputBox(options.harness, screen);
      if (parsed.kind === "unknown" && !parsed.boxRecognised) return "open";
      return "closed";
    },

    async checkPromptInput(target, text, ctx) {
      if (ctx.signal.aborted) {
        return { type: "rejected", message: ABORTED_PRE_WRITE_MESSAGE };
      }
      const controlChar = findDisallowedControlChar(text);
      if (controlChar !== null) {
        log.warn("pre_send_lexical_rejected", {
          paneId: target.paneId,
          adapter: options.harness,
          phase: "check_input",
          lexicalHazardKind: "control_char",
        });
        return {
          type: "rejected",
          message: formatLexicalRejection(options.label, { kind: "control_char", codePoint: controlChar }),
        };
      }
      const caps = ctx.capabilities?.(target.paneId);
      const screen = await readVisibleScreen(ctx.request, target.paneId, ctx.signal, false, {
        phase: "check_input",
        adapter: options.harness,
      });
      if (ctx.signal.aborted) {
        return { type: "rejected", message: ABORTED_PRE_WRITE_MESSAGE };
      }
      if (screen === null && caps?.requireRecognisedInputBox !== true) {
        log.warn("pre_send_guard_rejected", {
          paneId: target.paneId,
          adapter: options.harness,
          phase: "check_input",
          preParsedKind: "screen_read_failed",
        });
        return { type: "rejected", message: SCREEN_READ_FAILED_MESSAGE };
      }
      if (screen !== null && (await panelOpenOn(screen, target.paneId, ctx))) {
        log.warn("pre_send_guard_rejected", {
          paneId: target.paneId,
          adapter: options.harness,
          phase: "check_input",
          preParsedKind: "panel_marker",
        });
        return {
          type: "rejected",
          message: UNRECOGNISED_SCREEN_MESSAGE,
          reason: "terminal_panel_open",
        };
      }
      const { parsed, unverified } = await parsePreSendInput(screen, {
        ...options,
        paneId: target.paneId,
        capabilities: caps,
        request: ctx.request,
        signal: ctx.signal,
        refuseUnstyledText: caps?.ansiScreenRead === false && opensCompletion(text, ctx),
        steer: ctx.delivery === "steer",
      });
      if (ctx.signal.aborted) {
        return { type: "rejected", message: ABORTED_PRE_WRITE_MESSAGE };
      }
      if (caps?.requireRecognisedInputBox === true && parsed.kind === "unknown" && !parsed.boxRecognised) {
        log.warn("pre_send_guard_rejected", {
          paneId: target.paneId,
          adapter: options.harness,
          phase: "check_input",
          preParsedKind: "unknown_no_box",
        });
        return {
          type: "rejected",
          message: UNRECOGNISED_SCREEN_MESSAGE,
          reason: "terminal_screen_unrecognised",
        };
      }
      if (
        parsed.kind === "draft" ||
        parsed.kind === "bash_mode" ||
        parsed.kind === "completion_menu"
      ) {
        log.warn("pre_send_guard_rejected", {
          paneId: target.paneId,
          adapter: options.harness,
          phase: "check_input",
          preParsedKind: parsed.kind,
        });
        return {
          type: "rejected",
          message: formatPreSendRejection(options.label, parsed, unverified),
          ...(unverified ? { unverifiedDraft: true } : {}),
        };
      }
      // Run lexical pre-check (both trailing `@word` and leading `!`) on all backends BEFORE pasting
      // image attachments so an image is never stranded in the terminal.
      if (text.trim()) {
        const hazard = checkLexicalPromptHazard(options.harness, text);
        if (hazard) {
          log.warn("pre_send_lexical_rejected", {
            paneId: target.paneId,
            adapter: options.harness,
            phase: "check_input",
            lexicalHazardKind: hazard.kind,
          });
          return {
            type: "rejected",
            message: formatLexicalRejection(options.label, hazard),
          };
        }
      }
      return null;
    },

    async submitPrompt(target, text, ctx): Promise<PromptDelivery> {
      const caps = ctx.capabilities?.(target.paneId);
      const completionInput = opensCompletion(text, ctx);
      const supportsSplitVerify = Boolean(caps?.ansiScreenRead && caps.guardedWrite !== "none");
      const isSteer = ctx.delivery === "steer";
      const mayBeReviewPending = options.reportsBlockedForReview === true && !supportsSplitVerify && !isSteer;
      const supportsPlainSplitVerify = Boolean(
        caps &&
          caps.guardedWrite !== "none" &&
          (completionInput || (mayBeReviewPending && (await isReviewPending(ctx.request, target.paneId, ctx.signal)))),
      );
      const hasAttachments = ctx.hasPastedAttachments === true;
      // Mid-turn `steer` runs while the TUI is actively streaming/animating spinners above the input box,
      // so full-screen-hash `pane.guarded_send_keys` causes false `screen_changed` refusals; route steer
      // through (a) + (b) + `agent.prompt({ allowWorking: true, expected_pid })` instead.
      const usesSplitVerify = (supportsSplitVerify || supportsPlainSplitVerify) && !isSteer;

      if (ctx.signal.aborted) {
        return hasAttachments
          ? {
              type: "written_not_submitted",
              message: formatWrittenNotSubmitted("unavailable", "delivery aborted", "images"),
            }
          : { type: "rejected", message: ABORTED_PRE_WRITE_MESSAGE };
      }

      // Reject non-whitespace C0/DEL control bytes before writing anything across all backends and paths
      // (both split paste and agent.prompt fallback/steer) so raw control keys never reach the terminal.
      const controlChar = findDisallowedControlChar(text);
      if (controlChar !== null) {
        log.warn("pre_send_lexical_rejected", {
          paneId: target.paneId,
          adapter: options.harness,
          phase: "submit",
          lexicalHazardKind: "control_char",
          hasAttachments,
        });
        const rejection = formatLexicalRejection(options.label, { kind: "control_char", codePoint: controlChar });
        return hasAttachments
          ? {
              type: "written_not_submitted",
              message: formatWrittenNotSubmitted("unavailable", rejection, "images"),
            }
          : { type: "rejected", message: rejection };
      }

      let shouldRunSplitVerify = false;
      let preBoxText: string | undefined;

      if (hasAttachments) {
        // Images were already pasted after `checkPromptInput` ran. Without split verification (or on steer),
        // skip the pre-send draft check so we do not re-reject and strand the pasted images (capable backends
        // still run the pre-write occupant check below before delegating to `agent.prompt`).
        if (usesSplitVerify) {
          const preScreen = await readVisibleScreen(ctx.request, target.paneId, ctx.signal, false, {
            phase: "pre_send_attachments",
            adapter: options.harness,
          });
          if (ctx.signal.aborted) {
            return {
              type: "written_not_submitted",
              message: formatWrittenNotSubmitted("unavailable", "delivery aborted", "images"),
            };
          }
          if (preScreen === null) {
            log.warn("pre_send_guard_rejected", {
              paneId: target.paneId,
              adapter: options.harness,
              phase: "pre_send_attachments",
              preParsedKind: "screen_read_failed",
              hasAttachments: true,
            });
            return {
              type: "written_not_submitted",
              message: formatWrittenNotSubmitted("unrecognised", undefined, "images"),
            };
          }
          if (await panelOpenOn(preScreen, target.paneId, ctx)) {
            log.warn("pre_send_guard_rejected", {
              paneId: target.paneId,
              adapter: options.harness,
              phase: "pre_send_attachments",
              preParsedKind: "panel_marker",
              hasAttachments: true,
            });
            return {
              type: "written_not_submitted",
              message: formatWrittenNotSubmitted("unrecognised", undefined, "images"),
              reason: "terminal_panel_open",
            };
          }
          const preParsed: ParsedInputBox = parseInputBox(options.harness, preScreen, {
            allowUnstyledSingleLineDraft: true,
          });
          if (preParsed.kind === "completion_menu" || preParsed.kind === "bash_mode") {
            log.warn("pre_send_guard_rejected", {
              paneId: target.paneId,
              adapter: options.harness,
              phase: "pre_send_attachments",
              preParsedKind: preParsed.kind,
              hasAttachments: true,
            });
            return {
              type: "written_not_submitted",
              message: formatWrittenNotSubmitted(preParsed.kind, undefined, "images"),
            };
          }
          // Only enter (b) when the input box is recognisable (`empty` or `draft` with image chips);
          // if `unknown`, fall through to `agent.prompt` instead of guaranteed-failing `verifyPastedInput`.
          shouldRunSplitVerify = preParsed.kind === "empty" || preParsed.kind === "draft";
          if (preParsed.kind === "empty") preBoxText = "";
          else if (
            preParsed.kind === "draft" &&
            !preParsed.scrolled &&
            isOnlyAttachmentPrefix(preParsed.text, ctx.expectedAttachmentPaths)
          ) {
            preBoxText = preParsed.text;
          }
        }
      } else {
        // (a) Pre-send draft / mode / popup check across all backends (with ANSI attributes preserved
        //     so dim placeholder suggestions are never mistaken for real user drafts).
        const preScreen = await readVisibleScreen(ctx.request, target.paneId, ctx.signal, false, {
          phase: "pre_send",
          adapter: options.harness,
        });
        if (ctx.signal.aborted) {
          return { type: "rejected", message: ABORTED_PRE_WRITE_MESSAGE };
        }
        const requireRecognisedBox =
          caps?.requireRecognisedInputBox === true || ctx.requireRecognisedInputBox === true;
        if (preScreen === null && !requireRecognisedBox) {
          log.warn("pre_send_guard_rejected", {
            paneId: target.paneId,
            adapter: options.harness,
            phase: "pre_send",
            preParsedKind: "screen_read_failed",
            hasAttachments: false,
          });
          return { type: "rejected", message: SCREEN_READ_FAILED_MESSAGE };
        }
        if (preScreen !== null && (await panelOpenOn(preScreen, target.paneId, ctx))) {
          log.warn("pre_send_guard_rejected", {
            paneId: target.paneId,
            adapter: options.harness,
            phase: "pre_send",
            preParsedKind: "panel_marker",
            hasAttachments: false,
          });
          return {
            type: "rejected",
            message: UNRECOGNISED_SCREEN_MESSAGE,
            reason: "terminal_panel_open",
          };
        }
        const { parsed: preParsed, unverified } = await parsePreSendInput(preScreen, {
          ...options,
          paneId: target.paneId,
          capabilities: caps,
          request: ctx.request,
          signal: ctx.signal,
          refuseUnstyledText: completionInput && (caps?.ansiScreenRead === false || ctx.requireRecognisedInputBox === true),
          steer: isSteer,
        });
        if (ctx.signal.aborted) {
          return { type: "rejected", message: ABORTED_PRE_WRITE_MESSAGE };
        }
        if (requireRecognisedBox && preParsed.kind === "unknown" && !preParsed.boxRecognised) {
          log.warn("pre_send_guard_rejected", {
            paneId: target.paneId,
            adapter: options.harness,
            phase: "pre_send",
            preParsedKind: "unknown_no_box",
            hasAttachments: false,
          });
          return {
            type: "rejected",
            message: UNRECOGNISED_SCREEN_MESSAGE,
            reason: "terminal_screen_unrecognised",
          };
        }
        if (
          preParsed.kind === "draft" ||
          preParsed.kind === "bash_mode" ||
          preParsed.kind === "completion_menu"
        ) {
          log.warn("pre_send_guard_rejected", {
            paneId: target.paneId,
            adapter: options.harness,
            phase: "pre_send",
            preParsedKind: preParsed.kind,
            hasAttachments: false,
          });
          return {
            type: "rejected",
            message: formatPreSendRejection(options.label, preParsed, unverified),
            ...(unverified ? { unverifiedDraft: true } : {}),
          };
        }

        // (c) Lexical pre-check on ALL backends (including ANSI-capable backends with an empty input box)
        //     so prompts ending in `@word` or starting with `!` are refused cleanly before anything is written.
        const hazard = checkLexicalPromptHazard(options.harness, text);
        if (hazard) {
          log.warn("pre_send_lexical_rejected", {
            paneId: target.paneId,
            adapter: options.harness,
            phase: "pre_send",
            lexicalHazardKind: hazard.kind,
            hasAttachments: false,
          });
          return {
            type: "rejected",
            message: formatLexicalRejection(options.label, hazard),
          };
        }

        // On ANSI-capable backends, run split paste -> verify -> guarded Enter when the box was empty OR when
        // the box chrome was recognised with unstyled single-line text (e.g. NO_COLOR): a placeholder is
        // replaced by the pasted text and passes verification, whereas a real leftover draft concatenates
        // and is caught by post-paste mismatch without sending Enter.
        if (preParsed.kind === "empty") preBoxText = "";
        shouldRunSplitVerify =
          usesSplitVerify &&
          (preParsed.kind === "empty" || (preParsed.kind === "unknown" && preParsed.boxRecognised === true));
        if (ctx.requireRecognisedInputBox === true && !shouldRunSplitVerify) {
          return {
            type: "rejected",
            message: UNRECOGNISED_SCREEN_MESSAGE,
            reason: "terminal_screen_unrecognised",
          };
        }
      }

      // (c) Pre-write occupant check on ANSI split-verify backends (both split path and `agent.prompt` fallback
      //     for steer / unrecognised box) and whenever the slash-command split path will run.
      if (supportsSplitVerify || shouldRunSplitVerify) {
        if (ctx.signal.aborted) {
          return hasAttachments
            ? {
                type: "written_not_submitted",
                message: formatWrittenNotSubmitted("unavailable", "delivery aborted", "images"),
              }
            : { type: "rejected", message: ABORTED_PRE_WRITE_MESSAGE };
        }
        // Nothing of the text is written yet: a pane whose occupant changed, or that is blocked or still launching,
        // is refused here (`rejected`; `written_not_submitted` when images were already pasted).
        const occupantFailure = await verifyOccupantBeforeWrite(ctx.request, target, options, ctx.signal, shouldRunSplitVerify);
        if (ctx.signal.aborted) {
          return hasAttachments
            ? {
                type: "written_not_submitted",
                message: formatWrittenNotSubmitted("unavailable", "delivery aborted", "images"),
              }
            : { type: "rejected", message: ABORTED_PRE_WRITE_MESSAGE };
        }
        if (occupantFailure) return refuseOccupant(occupantFailure, hasAttachments);
      }

      // (d) Split paste -> verify -> guarded Enter on ANSI-capable backends (e.g. tmux, Rex).
      if (shouldRunSplitVerify) {
        const pastedSubject = hasAttachments ? "images_and_text" : "text";
        const pastedUncertainPrefix = hasAttachments ? "Images and prompt text were" : "Prompt text was";
        try {
          await ctx.request(
            "pane.send_text",
            // Bracketed-paste CR/LF (avoid premature Enter) and Tab (avoid Tab completion / mode toggles).
            {
              pane_id: target.paneId,
              text,
              bracketed: pastesText(text) || /[\r\n\t]/.test(text),
              ...(typeof target.pid === "number" && Number.isFinite(target.pid) ? { expected_pid: target.pid } : {}),
            },
            { signal: ctx.signal },
          );
        } catch (error) {
          log.warn("send_text_failed", {
            paneId: target.paneId,
            adapter: options.harness,
            backendErrorCode: extractErrorCode(error),
            hasAttachments,
          });
          if (error instanceof BackendError && error.code === "process_changed") {
            return refuseOccupant({ code: "process_changed", message: error.message }, hasAttachments);
          }
          if (hasAttachments) {
            return {
              type: "written_not_submitted",
              message: formatWrittenNotSubmitted(
                "unavailable",
                error instanceof Error ? error.message : String(error),
                "images",
              ),
            };
          }
          if (isPreWriteBackendError(error) || (error instanceof BackendError && DEFINITE_PRE_WRITE_ERRORS.has(error.code))) {
            return { type: "rejected", message: error.message };
          }
          return {
            type: "uncertain",
            message: error instanceof Error ? error.message : String(error),
          };
        }

        const settleMs = ctx.promptSettleMs ?? defaultSettleMs;
        await sleep(settleMs, ctx.signal);
        if (ctx.signal.aborted) {
          return {
            type: "written_not_submitted",
            message: formatWrittenNotSubmitted("unavailable", "delivery aborted", pastedSubject),
          };
        }

        const retryUntil = Date.now() + ENTER_RETRY_WINDOW_MS;
        const refusedRetryUntil = Date.now() + REFUSED_ENTER_RETRY_WINDOW_MS;
        const abortedAfterPaste = (): PromptDelivery => ({
          type: "written_not_submitted",
          message: formatWrittenNotSubmitted("unavailable", "delivery aborted", pastedSubject),
        });
        // Set when a read failed verification: by the time a later one passes, the pane may belong to someone else.
        let recheckOccupant = false;
        for (let attempt = 1; ; attempt++) {
          const postScreen = await readVisibleScreen(ctx.request, target.paneId, ctx.signal, true, {
            phase: "post_paste",
            adapter: options.harness,
          });
          if (ctx.signal.aborted) return abortedAfterPaste();
          if (postScreen === null) {
            log.warn("post_paste_verify_failed", {
              paneId: target.paneId,
              adapter: options.harness,
              verifyReason: "unrecognised",
              hasAttachments,
            });
            return {
              type: "written_not_submitted",
              message: formatWrittenNotSubmitted("unrecognised", undefined, pastedSubject),
            };
          }

          // A panel that opened after the paste takes `Enter`, even when the input box under it still holds the text.
          const panelOpen = await panelOpenOn(postScreen, target.paneId, ctx);
          if (ctx.signal.aborted) return abortedAfterPaste();
          const verify = (screen: string) =>
            verifyPastedInput(options.harness, screen, text, {
              allowLeadingAttachments: hasAttachments,
              ...(ctx.expectedAttachmentPaths ? { expectedAttachmentPaths: ctx.expectedAttachmentPaths } : {}),
              ...(preBoxText !== undefined ? { preBoxText } : {}),
            });
          let check = panelOpen ? ({ ok: false, reason: "unrecognised", detail: undefined } as const) : verify(postScreen);
          // Only its colours may tell where Codex's input box ends. The styled look must show the very same text, which
          // is what the guarded `Enter` below is held to.
          if (options.harness === "codex" && !panelOpen && !check.ok && check.reason === "unrecognised" && caps?.ansiScreenRead) {
            const styled = await readVisibleScreen(ctx.request, target.paneId, ctx.signal, false, {
              phase: "post_paste",
              adapter: options.harness,
            });
            if (ctx.signal.aborted) return abortedAfterPaste();
            if (styled !== null && sameRows(styled, postScreen)) check = verify(styled);
          }
          if (!check.ok) {
            // The box may not show the whole text yet, or a menu opened by its first characters is still up: look again.
            // Shell mode is not something a later frame of our own text undoes.
            if (check.reason !== "bash_mode" && Date.now() < retryUntil) {
              if (!recheckOccupant) {
                log.info("post_paste_verify_retry", {
                  paneId: target.paneId,
                  adapter: options.harness,
                  verifyReason: check.reason,
                  hasAttachments,
                });
                recheckOccupant = true;
              }
              await sleep(ENTER_RETRY_DELAY_MS, ctx.signal);
              if (ctx.signal.aborted) return abortedAfterPaste();
              continue;
            }
            log.warn("post_paste_verify_failed", {
              paneId: target.paneId,
              adapter: options.harness,
              verifyReason: check.reason,
              hasAttachments,
              attempts: attempt,
            });
            return {
              type: "written_not_submitted",
              message: formatWrittenNotSubmitted(check.reason, check.detail, pastedSubject),
              ...(panelOpen ? { reason: "terminal_panel_open" as const } : {}),
            };
          }

          if (recheckOccupant) {
            const failure = await verifyOccupantBeforeWrite(ctx.request, target, options, ctx.signal, true, true);
            if (ctx.signal.aborted) return abortedAfterPaste();
            if (failure) {
              return {
                type: "written_not_submitted",
                message: formatWrittenNotSubmitted(failure.code, failure.message, pastedSubject),
              };
            }
            recheckOccupant = false;
          }

          const expectedScreenHash = hashGuardedScreen(postScreen);
          try {
            const rawWrite = await ctx.request(
              "pane.guarded_send_keys",
              {
                pane_id: target.paneId,
                keys: ["enter"],
                expected_screen_hash: expectedScreenHash,
                ...(typeof target.pid === "number" && Number.isFinite(target.pid) ? { expected_pid: target.pid } : {}),
                screen: { source: "visible", strip_ansi: true },
                ...(ctx.markPromptSubmitted !== false ? { mark_prompt_submitted: true } : {}),
              },
              { signal: ctx.signal },
            );
            const parsedWrite = GuardedSendKeysResultSchema.safeParse(rawWrite);
            if (!parsedWrite.success) {
              log.warn("guarded_enter_failed", {
                paneId: target.paneId,
                adapter: options.harness,
                reason: "schema_invalid",
                hasAttachments,
                outcome: "uncertain",
              });
              return {
                type: "uncertain",
                message: `${pastedUncertainPrefix} pasted but submitting Enter could not be confirmed: unexpected pane.guarded_send_keys reply`,
              };
            }
            // Refused before Enter was written, and only because something on the screen changed: if the agent is still
            // waiting for input, verify the input box again on a fresh screen. The text is never written a second time.
            if (
              parsedWrite.data.type === "rejected" &&
              parsedWrite.data.code === "screen_changed" &&
              Date.now() < refusedRetryUntil
            ) {
              await waitForNextRepaint(ctx.request, target.paneId, ctx.signal, options.harness, refusedRetryUntil);
              if (!(await verifyOccupantBeforeWrite(ctx.request, target, options, ctx.signal, true, true))) continue;
            }
            if (parsedWrite.data.type === "rejected") {
              log.warn("guarded_enter_rejected", {
                paneId: target.paneId,
                adapter: options.harness,
                guardedCode: parsedWrite.data.code,
                hasAttachments,
                outcome: "written_not_submitted",
              });
              return {
                type: "written_not_submitted",
                message: formatWrittenNotSubmitted(parsedWrite.data.code, parsedWrite.data.message, pastedSubject),
              };
            }
            if (attempt > 1) {
              log.info("guarded_enter_retried", { paneId: target.paneId, adapter: options.harness, attempts: attempt });
            }
            break;
          } catch (error) {
            log.warn("guarded_enter_failed", {
              paneId: target.paneId,
              adapter: options.harness,
              backendErrorCode: extractErrorCode(error),
              hasAttachments,
              outcome: "uncertain",
            });
            return {
              type: "uncertain",
              message: `${pastedUncertainPrefix} pasted but submitting Enter could not be confirmed: ${error instanceof Error ? error.message : String(error)}`,
            };
          }
        }

        // Read-only bounded post-Enter check: never loops back to resend Enter or text.
        return await verifyPostEnterSubmission({
          harness: options.harness,
          paneId: target.paneId,
          text,
          hasAttachments,
          ...(ctx.expectedAttachmentPaths ? { expectedAttachmentPaths: ctx.expectedAttachmentPaths } : {}),
          ...(preBoxText !== undefined ? { preBoxText } : {}),
          drawnCursor: options.drawnCursor,
          detectPanelMarker: options.detectPanelMarker,
          request: ctx.request,
          signal: ctx.signal,
          ...(options.postEnterCheck ?? {}),
          ...(options.postEnterCheck?.initialDelayMs === undefined && ctx.promptSettleMs === 0
            ? { initialDelayMs: 0 }
            : {}),
        });
      }

      // Non-ANSI backends (e.g. herdr-core), steer, or fallback when the input box could not be recognised: use `agent.prompt`.
      const expectation = {
        terminalId: target.terminalId,
        sessionRef: target.ref,
        accepts: (kind: string | null | undefined) => kind === options.nativeKind,
      };
      const wrapFallbackDelivery = (delivery: PromptDelivery): PromptDelivery =>
        hasAttachments && delivery.type === "rejected"
          ? {
              type: "written_not_submitted",
              message: formatWrittenNotSubmitted("unavailable", delivery.message, "images"),
            }
          : delivery;
      // A backend may send again after a refusal that typed nothing: repeat the screen check first. Never with
      // pasted images in the input box, which that check cannot tell from a draft.
      let recheck: PromptRejection | null = null;
      const confirmBeforeResend = async (): Promise<boolean> => {
        if (hasAttachments) return false;
        recheck = await support.checkPromptInput!(target, text, ctx);
        return recheck === null;
      };
      try {
        return wrapFallbackDelivery(
          classifyPromptDelivery(
            await ctx.request(
              "agent.prompt",
              {
                target: target.paneId,
                text,
                ...(isSteer ? { allowWorking: true } : {}),
                ...(pastesText(text) ? { bracketed: true } : {}),
                ...(typeof target.pid === "number" && Number.isFinite(target.pid) ? { expected_pid: target.pid } : {}),
              },
              { signal: ctx.signal, confirmBeforeResend },
            ),
            undefined,
            expectation,
          ),
        );
      } catch (error) {
        log.warn("agent_prompt_failed", {
          paneId: target.paneId,
          terminalId: target.terminalId,
          adapter: options.harness,
          delivery: isSteer ? "steer" : "auto",
          backendErrorCode: extractErrorCode(error),
          hasAttachments,
          ...(error instanceof BackendError && error.reason ? { backendReason: error.reason } : {}),
        });
        // The second look at the screen stopped the resend: report what it saw.
        if (recheck) return recheck;
        // Backend refused `expected_pid` before writing anything: same outcome as the occupant check above.
        if (error instanceof BackendError && error.code === "process_changed") {
          return refuseOccupant({ code: "process_changed", message: error.message }, hasAttachments);
        }
        return wrapFallbackDelivery(classifyPromptDelivery(undefined, error, expectation));
      }
    },
  };
  return support;
}
