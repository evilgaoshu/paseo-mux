import { createHash } from "node:crypto";
import {
  APPROVAL_SPINNER_GLYPHS_RE,
  BOX_BOTTOM_BORDER_RE,
  BOX_TOP_BORDER_RE,
  CURSOR_MARKER_RE,
  FOOTER_OR_STATUS_LINE_RE,
  NUMBERED_OPTION_RE,
  SCROLL_OVERFLOW_INDICATOR_RE,
  collectUpperDialogContext,
  hasMatchingBoxBottom,
  isApprovalDialogScreenCutOff,
  isDialogFrameBoundary,
  isSelfContainedBelowBodyDialog,
  locateApprovalDialog,
} from "./approval-anchor.js";
import { normalizeComposerScreen } from "./composer-region.js";
import type { GuardedSendKeysResult, PaneReadResult } from "./protocol.js";
import type { GuardedSendKeysOptions, PaneReadOptions, SendKeysOptions } from "./pane-backend.js";
import {
  BackendError,
  isAbortError,
  isPreWriteBackendError,
  type RequestOptions,
} from "./types.js";

/**
 * Screen hashing mode for pre-write TOCTOU verification in `guardedSendKeys`:
 * - `"raw"` (default): SHA-256 of the entire visible screen text (line endings normalized to `\n`).
 * - `"approval_dialog"`: SHA-256 of the extracted approval dialog region, ignoring animated spinner
 *   glyphs and unrelated scrollback/status lines outside the dialog while preserving all dialog text,
 *   options, option order, and selection cursor markers (`❯`, `›`, `>`, `▶`, `➤`, `→`).
 * - `"composer"`: SHA-256 of the input box and the `⎿` rows attached to it, so a working agent's spinner and streamed
 *   text do not change it (see `composer-region.ts`).
 */
export type GuardedScreenHashMode = "raw" | "approval_dialog" | "composer";

/** Type guard for {@link GuardedScreenHashMode}. */
export function isGuardedScreenHashMode(value: unknown): value is GuardedScreenHashMode {
  return value === "raw" || value === "approval_dialog" || value === "composer";
}

const SPINNER_GLYPH_WITH_OPT_SPACE_RE = /[\u2800-\u28FF◐◓◑◒✢✳✶✻✽]\s?/g;

function stripSpinnerGlyphsPreservingCursor(line: string): string {
  const trimmedEnd = line.trimEnd();
  APPROVAL_SPINNER_GLYPHS_RE.lastIndex = 0;
  if (!APPROVAL_SPINNER_GLYPHS_RE.test(trimmedEnd)) {
    return trimmedEnd;
  }
  return trimmedEnd.replace(SPINNER_GLYPH_WITH_OPT_SPACE_RE, "").trimEnd();
}

/**
 * Extract the canonical approval-dialog region from visible terminal text for pre-write TOCTOU
 * hashing (`screen_hash_mode: "approval_dialog"`).
 *
 * - Strips animated spinner glyphs (`APPROVAL_SPINNER_GLYPHS_RE`) and excludes scrollback/status
 *   bars outside the dialog frame so background spinner ticks or log scroll never livelock approval.
 * - Preserves all dialog text, command/diff lines (including ASCII `---`/`===`/`___`), options,
 *   option order, selection cursor markers (`❯`, `›`, `>`, `▶`, `➤`, `→`), and cut-off state
 *   verbatim so any change to the question, command, options, highlighted option, or completeness
 *   changes the hash.
 */
export function normalizeGuardedApprovalScreen(screen: string): string {
  const lines = screen.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trimEnd());

  const anchor = locateApprovalDialog(lines);
  // Without a credible live dialog, hash the whole screen so a change in the real one is never ignored.
  if (anchor?.verdict !== "live") {
    const fallbackLines = lines
      .map(stripSpinnerGlyphsPreservingCursor)
      .filter((line) => line.trim().length > 0);
    return `fallback:\n${fallbackLines.join("\n")}`;
  }

  const { titleIdx, lowerEnd, lastOptionOrCursorIdx } = anchor;

  // 1. Collect the prompt question and everything below it (body, options, cursor markers, scroll
  //    indicators) up to the closing outer frame border or post-options navigation/status footer.
  const titleLine = lines[titleIdx]!;
  const lowerLines: string[] = [stripSpinnerGlyphsPreservingCursor(titleLine)];
  let inOptions = false;
  let hasBelowContext = false;
  let hasLowerScrollIndicator = false;
  let lowerNestedBoxDepth = 0;
  let scanResumeIdx = lowerEnd;

  for (let i = titleIdx + 1; i < lowerEnd; i++) {
    const line = lines[i]!;
    if (isDialogFrameBoundary(line)) {
      if (BOX_TOP_BORDER_RE.test(line) && hasMatchingBoxBottom(lines, i)) {
        lowerNestedBoxDepth += 1;
        continue;
      }
      if (BOX_BOTTOM_BORDER_RE.test(line) && lowerNestedBoxDepth > 0) {
        lowerNestedBoxDepth -= 1;
        continue;
      }
      if (lowerNestedBoxDepth > 0) {
        continue;
      }
      scanResumeIdx = i + 1;
      break;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (lowerNestedBoxDepth === 0) {
      if (SCROLL_OVERFLOW_INDICATOR_RE.test(trimmed)) {
        hasLowerScrollIndicator = true;
      }
      if (i > lastOptionOrCursorIdx && FOOTER_OR_STATUS_LINE_RE.test(trimmed)) {
        if (inOptions) {
          scanResumeIdx = i + 1;
          break;
        }
        continue;
      }
    }
    if (lowerNestedBoxDepth === 0 && (CURSOR_MARKER_RE.test(line) || NUMBERED_OPTION_RE.test(line))) {
      inOptions = true;
    } else if (!inOptions && !SCROLL_OVERFLOW_INDICATOR_RE.test(trimmed)) {
      hasBelowContext = true;
    }
    const normalized = stripSpinnerGlyphsPreservingCursor(line);
    if (normalized.trim().length > 0) {
      lowerLines.push(normalized);
    }
  }

  // Also detect any scroll-overflow indicator drawn after an early footer break or closing outer border.
  for (let i = scanResumeIdx; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    if (SCROLL_OVERFLOW_INDICATOR_RE.test(trimmed)) {
      hasLowerScrollIndicator = true;
      lowerLines.push(stripSpinnerGlyphsPreservingCursor(lines[i]!));
    }
  }

  // 2. Collect dialog context above the prompt question using the shared anchor helper so
  //    dialog bounds and cut-off detection stay identical to `parseDialog`.
  const upper = collectUpperDialogContext(lines, anchor);
  const screenCutOff = isApprovalDialogScreenCutOff(titleLine, upper, {
    hasBelowContext,
    hasLowerScrollIndicator,
  });

  const isBelowBodyDialog = isSelfContainedBelowBodyDialog(titleLine, upper, hasBelowContext);
  const rawUpperSource =
    screenCutOff && upper.stopReason === "unmatched_bottom_border"
      ? lines.slice(0, titleIdx)
      : upper.rawHeaderAboveDivider
        ? [upper.rawHeaderAboveDivider, ...upper.upperRawLines]
        : upper.upperRawLines;
  const upperLines = rawUpperSource
    .map(stripSpinnerGlyphsPreservingCursor)
    .filter((line) => line.trim().length > 0);

  const effectiveUpper = isBelowBodyDialog ? [] : upperLines;

  const prefix = screenCutOff ? "dialog-cutoff" : "dialog";
  return `${prefix}:\n${[...effectiveUpper, ...lowerLines].join("\n")}`;
}

/**
 * Compute a deterministic SHA-256 hex digest of terminal screen text for pre-write TOCTOU verification.
 * In default `"raw"` mode, line endings are normalized to `\n` so callers and backends always agree
 * across PTY/CLI encodings. In `"approval_dialog"` mode, only the normalized approval dialog region
 * (preserving question, context, options, and selection cursor markers) is hashed; in `"composer"` mode, only the input
 * box and its attached rows.
 */
export function hashGuardedScreen(screen: string, mode: GuardedScreenHashMode = "raw"): string {
  const normalized =
    mode === "approval_dialog"
      ? normalizeGuardedApprovalScreen(screen)
      : mode === "composer"
        ? normalizeComposerScreen(screen)
        : screen.replace(/\r\n?/g, "\n");
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

/** Minimal backend surface needed to execute narrow best-effort verify-then-write keystroke delivery. */
export interface BestEffortGuardedWriteBackend {
  readPane(paneId: string, read: PaneReadOptions, options?: RequestOptions): Promise<PaneReadResult>;
  paneSendKeys(paneId: string, keys: readonly string[], options?: SendKeysOptions): Promise<unknown>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Shared best-effort guarded keystroke delivery for backends without server-side atomic CAS write.
 *
 * Order: read and compare the screen, then `paneSendKeys` checks that the pane still takes input (`checkWritable`:
 * copy mode, password prompt) and, with `expectedPid`, probes the live, uncached foreground process, then the screen
 * is read and compared once more right before the write command. These probes can take ~80-90 ms (tmux/Rex on
 * macOS), long enough for the same agent to draw another dialog, so the screen comparison has to be the last step,
 * with or without `expectedPid`.
 *
 * Only failures proven to occur strictly before the write (screen read/hash mismatch or a
 * `BackendError` tagged `preWrite: true` from `paneSendKeys`'s pre-write guard phase) return a
 * structured `rejected` result with `mode: "best-effort"`. Any write-command failure (including an
 * untagged `unavailable` error, timeout, or transport failure) is rethrown so callers report
 * `uncertain` and never retry or misclassify it as `not_written`.
 */
export async function runBestEffortGuardedSendKeys(
  backend: BestEffortGuardedWriteBackend,
  paneId: string,
  expectedScreenHash: string,
  keys: readonly string[],
  options: GuardedSendKeysOptions = {},
): Promise<GuardedSendKeysResult> {
  const reqOptions: RequestOptions = options.signal ? { signal: options.signal } : {};
  if (options.signal?.aborted) {
    throw new BackendError("aborted", "guardedSendKeys aborted before verification");
  }

  const readOptions: PaneReadOptions = {
    source: options.screen?.source ?? "visible",
    ...(options.screen?.lines !== undefined ? { lines: options.screen.lines } : {}),
    stripAnsi: options.screen?.stripAnsi ?? true,
  };
  /** Throws a `preWrite` error (or the abort) unless the screen still matches `expectedScreenHash`. */
  const confirmScreen = async (): Promise<void> => {
    let read: PaneReadResult;
    try {
      read = await backend.readPane(paneId, readOptions, reqOptions);
    } catch (error) {
      if (isAbortError(error)) throw error;
      throw new BackendError("unavailable", `Could not read terminal screen before sending keys: ${errorMessage(error)}`, {
        cause: error,
        preWrite: true,
      });
    }
    if (hashGuardedScreen(read.read.text, options.screenHashMode ?? "raw") !== expectedScreenHash) {
      throw new BackendError("screen_changed", "The terminal screen changed before keys were sent.", { preWrite: true });
    }
    if (options.signal?.aborted) {
      throw new BackendError("aborted", "guardedSendKeys aborted before sending keys");
    }
  };

  const sendKeysOptions: SendKeysOptions = {
    ...reqOptions,
    checkWritable: true,
    confirmBeforeWrite: confirmScreen,
    ...(typeof options.expectedPid === "number" ? { expectedPid: options.expectedPid } : {}),
  };
  try {
    await confirmScreen();
    await backend.paneSendKeys(paneId, keys, sendKeysOptions);
  } catch (error) {
    if (isAbortError(error)) throw error;
    if (isPreWriteBackendError(error)) {
      return {
        type: "rejected",
        mode: "best-effort",
        code: error.code === "process_changed" || error.code === "screen_changed" ? error.code : "unavailable",
        message: error.message || "Could not verify terminal before sending keys.",
      };
    }
    throw error;
  }
  return { type: "ok", mode: "best-effort" };
}
