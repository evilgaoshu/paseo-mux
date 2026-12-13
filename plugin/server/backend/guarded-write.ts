import { createHash } from "node:crypto";
import {
  APPROVAL_SPINNER_GLYPHS_RE,
  BOX_BOTTOM_BORDER_RE,
  BOX_TOP_BORDER_RE,
  CURSOR_MARKER_RE,
  FOOTER_OR_STATUS_LINE_RE,
  NUMBERED_OPTION_RE,
  SCROLL_OVERFLOW_INDICATOR_RE,
  SPINNER_STATUS_LINE_RE,
  collectUpperDialogContext,
  hasMatchingBoxBottom,
  isApprovalDialogScreenCutOff,
  isDialogFrameBoundary,
  isSelfContainedBelowBodyDialog,
  locateApprovalDialog,
} from "./approval-anchor.js";
import type { GuardedSendKeysResult, PaneProcessInfoResult, PaneReadResult } from "./protocol.js";
import type { GuardedSendKeysOptions, PaneReadOptions } from "./pane-backend.js";
import { BackendError, isAbortedOrRetiredError, type RequestOptions } from "./types.js";

/**
 * Screen hashing mode for pre-write TOCTOU verification in `guardedSendKeys`:
 * - `"raw"` (default): SHA-256 of the entire visible screen text (line endings normalized to `\n`).
 * - `"approval_dialog"`: SHA-256 of the extracted approval dialog region, ignoring animated spinner
 *   glyphs and unrelated scrollback/status lines outside the dialog while preserving all dialog text,
 *   options, option order, and selection cursor markers (`❯`, `›`, `>`, `▶`, `➤`, `→`).
 */
export type GuardedScreenHashMode = "raw" | "approval_dialog";

/** Type guard for {@link GuardedScreenHashMode}. */
export function isGuardedScreenHashMode(value: unknown): value is GuardedScreenHashMode {
  return value === "raw" || value === "approval_dialog";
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
      if (i > lastOptionOrCursorIdx) {
        if (FOOTER_OR_STATUS_LINE_RE.test(trimmed)) {
          if (inOptions) {
            scanResumeIdx = i + 1;
            break;
          }
          continue;
        }
      } else if (SPINNER_STATUS_LINE_RE.test(line)) {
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
  const upper = collectUpperDialogContext(lines, titleIdx);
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
 * (preserving question, context, options, and selection cursor markers) is hashed.
 */
export function hashGuardedScreen(screen: string, mode: GuardedScreenHashMode = "raw"): string {
  const normalized =
    mode === "approval_dialog" ? normalizeGuardedApprovalScreen(screen) : screen.replace(/\r\n?/g, "\n");
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

/** Minimal backend surface needed to execute narrow best-effort verify-then-write keystroke delivery. */
export interface BestEffortGuardedWriteBackend {
  paneProcessInfo(paneId: string, options?: RequestOptions, cached?: boolean): Promise<PaneProcessInfoResult>;
  readPane(paneId: string, read: PaneReadOptions, options?: RequestOptions): Promise<PaneReadResult>;
  paneSendKeys(paneId: string, keys: readonly string[], options?: RequestOptions): Promise<unknown>;
}

function isAbortError(error: unknown): boolean {
  return (
    isAbortedOrRetiredError(error) ||
    (error instanceof Error && error.name === "AbortError")
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Shared best-effort guarded keystroke delivery for backends without server-side atomic CAS write.
 *
 * Re-verifies optional `expectedPid` (live, uncached) and visible screen hash immediately prior to
 * calling `paneSendKeys`. Any verification mismatch or pre-write read failure returns a structured
 * `rejected` result with `mode: "best-effort"` without invoking `paneSendKeys`.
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

  if (typeof options.expectedPid === "number") {
    let proc: PaneProcessInfoResult;
    try {
      proc = await backend.paneProcessInfo(paneId, reqOptions, false);
    } catch (error) {
      if (isAbortError(error)) throw error;
      return {
        type: "rejected",
        mode: "best-effort",
        code: "unavailable",
        message: `Could not verify foreground process before sending keys: ${errorMessage(error)}`,
      };
    }
    if (proc.process_info.foreground_unknown) {
      return {
        type: "rejected",
        mode: "best-effort",
        code: "unavailable",
        message: "Could not verify foreground process before sending keys.",
      };
    }
    if (proc.process_info.foreground_process_group_id !== options.expectedPid) {
      return {
        type: "rejected",
        mode: "best-effort",
        code: "process_changed",
        message: "The foreground process in the terminal changed before keys were sent.",
      };
    }
  }

  const readOptions: PaneReadOptions = {
    source: options.screen?.source ?? "visible",
    ...(options.screen?.lines !== undefined ? { lines: options.screen.lines } : {}),
    stripAnsi: options.screen?.stripAnsi ?? true,
  };
  let read: PaneReadResult;
  try {
    read = await backend.readPane(paneId, readOptions, reqOptions);
  } catch (error) {
    if (isAbortError(error)) throw error;
    return {
      type: "rejected",
      mode: "best-effort",
      code: "unavailable",
      message: `Could not read terminal screen before sending keys: ${errorMessage(error)}`,
    };
  }

  const actualHash = hashGuardedScreen(read.read.text, options.screenHashMode ?? "raw");
  if (actualHash !== expectedScreenHash) {
    return {
      type: "rejected",
      mode: "best-effort",
      code: "screen_changed",
      message: "The terminal screen changed before keys were sent.",
    };
  }

  if (options.signal?.aborted) {
    throw new BackendError("aborted", "guardedSendKeys aborted before sending keys");
  }

  await backend.paneSendKeys(paneId, keys, reqOptions);
  return { type: "ok", mode: "best-effort" };
}
