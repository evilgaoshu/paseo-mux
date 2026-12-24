/**
 * Read-only post-Enter input-box check for guarded TUI prompt delivery.
 *
 * After `pane.guarded_send_keys(["enter"])` reports `ok`, polls the visible screen over a short bounded
 * window to verify the pasted prompt left the input box:
 * - Cleared box, opened panel/approval dialog, or different text in the box -> `accepted` on the first
 *   conclusive read.
 * - Our exact text (or its paste badge / slash menu) is still in the box at the end of the window ->
 *   `uncertain` (never `rejected`/`not_written`, never resending Enter or text).
 * - Unrecognised screen (input box disappeared) -> waits out the window, then `accepted` (box is gone).
 * - Unreadable screen -> retries within the window; if an earlier read saw our text still present,
 *   keeps `uncertain`, otherwise `accepted` with a warning log so a transient read failure never raises
 *   false `prompt-uncertain` notices or aborts session-slash rebind loops.
 * - Aborted signal after Enter was written -> `uncertain` immediately.
 */
import { sleep } from "../backend/async.js";
import type { BackendRequestFn } from "../backend/pane-backend.js";
import { PaneReadResultSchema } from "../backend/protocol.js";
import { stripAnsi } from "../backend/shell-quote.js";
import { createLogger, extractErrorCode } from "../log.js";
import { normalizeComparisonText } from "./prompt-guard-box.js";
import { normalizeDrawnCursor } from "./prompt-guard-observe.js";
import { parseInputBox } from "./prompt-guard-parsers.js";
import { verifyPastedInput } from "./prompt-guard-verify.js";
import type { GuardedPromptHarnessId, VerifyPastedInputOptions } from "./prompt-guards.js";
import { hasApprovalDialogOnScreen } from "./tui-approval-dialog.js";
import type { PromptDelivery } from "./types.js";

const log = createLogger("prompt");

/** Initial pause after Enter before the first screen read so fast TUIs clear on poll 1. */
export const POST_ENTER_INITIAL_DELAY_MS = 60;
/** Delay between subsequent read-only polls while waiting for the input box to clear. */
export const POST_ENTER_POLL_INTERVAL_MS = 80;
/** Maximum bounded polling window after the initial delay before concluding text stayed unsent. */
export const POST_ENTER_WINDOW_MS = 500;

export type PostEnterScreenVerdict = "cleared" | "still_present" | "unrecognised";

export interface PostEnterTimingOptions {
  readonly initialDelayMs?: number;
  readonly pollIntervalMs?: number;
  readonly windowMs?: number;
}

export interface ClassifyPostEnterScreenOptions {
  readonly harness: GuardedPromptHarnessId;
  readonly text: string;
  readonly hasAttachments?: boolean;
  readonly expectedAttachmentPaths?: readonly string[];
  readonly preBoxText?: string;
  readonly drawnCursor?: boolean;
  readonly detectPanelMarker?: (screenText: string) => boolean;
}

export interface VerifyPostEnterOptions extends ClassifyPostEnterScreenOptions, PostEnterTimingOptions {
  readonly paneId: string;
  readonly request: BackendRequestFn;
  readonly signal: AbortSignal;
  readonly now?: () => number;
  readonly sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Pure screen classifier for a visible terminal capture taken after Enter was written:
 * - `"cleared"`: prompt left the input box (empty box, dim/grey suggestion, opened panel or approval
 *   dialog, bash mode, or recognised input box now holding different text).
 * - `"still_present"`: recognised input box (or open completion menu) still holds our exact submitted text.
 * - `"unrecognised"`: no input box, panel marker, or approval dialog could be recognised on screen.
 */
export function classifyPostEnterScreen(
  screenText: string,
  options: ClassifyPostEnterScreenOptions,
): PostEnterScreenVerdict {
  const plainScreen = stripAnsi(screenText);
  if (options.detectPanelMarker?.(plainScreen)) {
    return "cleared";
  }

  const styledScreen = options.drawnCursor ? normalizeDrawnCursor(screenText) : screenText;
  const parsed = parseInputBox(options.harness, styledScreen);

  if (parsed.kind === "empty" || parsed.kind === "bash_mode") {
    return "cleared";
  }
  if (parsed.kind === "unknown" && !parsed.boxRecognised) {
    return hasApprovalDialogOnScreen(plainScreen) ? "cleared" : "unrecognised";
  }

  const verifyOptions: VerifyPastedInputOptions = {
    allowLeadingAttachments: options.hasAttachments === true,
    ...(options.expectedAttachmentPaths ? { expectedAttachmentPaths: options.expectedAttachmentPaths } : {}),
    ...(options.preBoxText !== undefined ? { preBoxText: options.preBoxText } : {}),
  };
  const check = verifyPastedInput(options.harness, plainScreen, options.text, verifyOptions);
  if (check.ok) {
    return "still_present";
  }

  // If a completion menu stayed open with our exact text still in the box, treat it as still present
  // even when the highlighted row shifted after Enter (which causes `verifyPastedInput` to report
  // `completion_menu` rather than `ok`).
  if (check.reason === "completion_menu") {
    const plainParsed = parseInputBox(options.harness, plainScreen, { allowUnstyledSingleLineDraft: true });
    if (
      plainParsed.kind === "completion_menu" &&
      normalizeComparisonText(plainParsed.text) === normalizeComparisonText(options.text)
    ) {
      return "still_present";
    }
  }

  return "cleared";
}

function formatStillPresentMessage(hasAttachments: boolean): string {
  const subject = hasAttachments ? "Images and prompt text are" : "Prompt text is";
  return `${subject} still in the terminal input after pressing Enter; check the terminal before sending again.`;
}

function formatAbortedPostEnterMessage(hasAttachments: boolean): string {
  const subject = hasAttachments ? "Images and prompt text were" : "Prompt text was";
  return `${subject} sent, but post-Enter verification was aborted; check the terminal before sending again.`;
}

async function readPostEnterScreen(
  request: BackendRequestFn,
  paneId: string,
  signal: AbortSignal,
  adapter: string,
): Promise<string | null> {
  try {
    const raw = await request("pane.read", { pane_id: paneId, source: "visible", strip_ansi: false }, { signal });
    const parsed = PaneReadResultSchema.safeParse(raw);
    if (!parsed.success) {
      log.warn("screen_read_failed", {
        phase: "post_enter",
        paneId,
        adapter,
        reason: "schema_invalid",
      });
      return null;
    }
    return parsed.data.read.text;
  } catch (err) {
    log.warn("screen_read_failed", {
      phase: "post_enter",
      paneId,
      adapter,
      backendErrorCode: extractErrorCode(err),
    });
    return null;
  }
}

/**
 * Bounded read-only check after `pane.guarded_send_keys(["enter"])` succeeded.
 * Never writes to the terminal and never returns `rejected` or `written_not_submitted`.
 */
export async function verifyPostEnterSubmission(options: VerifyPostEnterOptions): Promise<PromptDelivery> {
  const hasAttachments = options.hasAttachments === true;
  const now = options.now ?? Date.now;
  const sleepFn = options.sleepFn ?? sleep;

  const abortedOutcome = (attempts: number): PromptDelivery => {
    log.warn("post_enter_check_aborted", {
      paneId: options.paneId,
      adapter: options.harness,
      phase: "post_enter",
      attempts,
      hasAttachments,
      outcome: "uncertain",
    });
    return { type: "uncertain", message: formatAbortedPostEnterMessage(hasAttachments) };
  };

  if (options.signal.aborted) {
    return abortedOutcome(0);
  }

  const initialDelayMs = Math.max(0, options.initialDelayMs ?? POST_ENTER_INITIAL_DELAY_MS);
  const pollIntervalMs = Math.max(0, options.pollIntervalMs ?? POST_ENTER_POLL_INTERVAL_MS);
  const windowMs = Math.max(0, options.windowMs ?? POST_ENTER_WINDOW_MS);
  const maxPolls =
    windowMs === 0 ? 1 : pollIntervalMs === 0 ? 4 : Math.max(2, Math.ceil(windowMs / pollIntervalMs) + 1);

  if (initialDelayMs > 0) {
    await sleepFn(initialDelayMs, options.signal);
    if (options.signal.aborted) {
      return abortedOutcome(0);
    }
  }

  const deadline = now() + windowMs;
  let lastVerdict: "still_present" | "unrecognised" | null = null;
  let attempts = 0;

  while (attempts < maxPolls) {
    attempts += 1;
    const screen = await readPostEnterScreen(options.request, options.paneId, options.signal, options.harness);
    if (options.signal.aborted) {
      return abortedOutcome(attempts);
    }

    if (screen !== null) {
      const verdict = classifyPostEnterScreen(screen, options);
      if (verdict === "cleared") {
        return { type: "accepted" };
      }
      lastVerdict = verdict;
    }

    const remainingMs = deadline - now();
    if (attempts >= maxPolls || remainingMs <= 0) {
      break;
    }

    await sleepFn(Math.min(pollIntervalMs, remainingMs), options.signal);
    if (options.signal.aborted) {
      return abortedOutcome(attempts);
    }
  }

  if (lastVerdict === "still_present") {
    log.warn("post_enter_text_still_present", {
      paneId: options.paneId,
      adapter: options.harness,
      phase: "post_enter",
      attempts,
      hasAttachments,
      outcome: "uncertain",
    });
    return { type: "uncertain", message: formatStillPresentMessage(hasAttachments) };
  }

  if (lastVerdict === "unrecognised") {
    log.info("post_enter_check_unrecognised", {
      paneId: options.paneId,
      adapter: options.harness,
      phase: "post_enter",
      attempts,
      hasAttachments,
      outcome: "accepted",
    });
    return { type: "accepted" };
  }

  log.warn("post_enter_check_unreadable", {
    paneId: options.paneId,
    adapter: options.harness,
    phase: "post_enter",
    attempts,
    hasAttachments,
    outcome: "accepted",
  });
  return { type: "accepted" };
}
