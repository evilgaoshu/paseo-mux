import { createHash } from "node:crypto";
import type { GuardedSendKeysResult, PaneProcessInfoResult, PaneReadResult } from "./protocol.js";
import type { GuardedSendKeysOptions, PaneReadOptions } from "./pane-backend.js";
import { BackendError, type RequestOptions } from "./types.js";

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

/**
 * Prompt question patterns anchoring an interactive terminal approval or trust dialog.
 * Shared with `harness/tui-approvals.ts` so dialog parsing and pre-write hashing anchor identically.
 */
export const APPROVAL_PROMPT_TITLE_RE =
  /(?:do you want to [^?\n]+\?|would you like to [^?\n]+\?|allow [^?\n]+\?|requesting permission[^\n]*|(?:do you )?trust [^?\n]+\?|is this a project [^?\n]*trust\?)/i;

/**
 * Animated spinner glyphs across supported TUI harnesses (Braille `U+2800..U+28FF`, quarter-circle
 * `◐◓◑◒`, Claude starburst `✢✳✶✻✽`). Explicitly disjoint from selection cursor glyphs (`❯›>▶➤→`).
 */
export const APPROVAL_SPINNER_GLYPHS_RE = /[\u2800-\u28FF◐◓◑◒✢✳✶✻✽]/g;

// Mirror the real Unicode box-drawing border predicates from `harness/approval-options.ts` here so
// `server/backend/*` never reverse-imports `server/harness/*` while both layers agree identically.
const BOX_TOP_BORDER_RE = /^\s*[╭┌┏╔][─━═┬┳╦┴┻╩┼╋╬]+[╮┐┓╗]\s*$/;
const BOX_BOTTOM_BORDER_RE = /^\s*[╰└┗╚][─━═┬┳╦┴┻╩┼╋╬]+[╯┘┛╝]\s*$/;
const BOX_INNER_SEPARATOR_RE = /^\s*(?:[├┣╠][─━═┬┳╦┴┻╩┼╋╬]+[┤┫╣]|[│┃║]\s*[─━═]{4,}\s*[│┃║])\s*$/;
const HORIZONTAL_RULE_RE = /^\s*(?:[│┃║]\s*)?[─━═]{4,}\s*$/;

const UPPER_DIALOG_HEADER_RE =
  /^(?:command|bash command|shell command|run command|edit file|create file|write file|file edit|mcp tool|tool call|web fetch|read file|folder access|accessing workspace:?)$/i;
const COMMAND_QUESTION_RE =
  /\b(?:run (?:this|the following) command|allow (?:this )?(?:\S+ )?command|execute (?:this|the following) command)\b[^?\n]*\?/i;
const CURSOR_MARKER_RE = /^\s*[❯›>▶➤→]\s*/;
const NUMBERED_OPTION_RE = /^\s*(?:[❯›>▶➤→]\s*)?\d+[.)]\s+\S/;
const SPINNER_GLYPH_WITH_OPT_SPACE_RE = /[\u2800-\u28FF◐◓◑◒✢✳✶✻✽]\s?/g;
const SPINNER_STATUS_LINE_RE = /^\s*[\u2800-\u28FF◐◓◑◒✢✳✶✻✽]\s+\S/;
const FOOTER_OR_STATUS_LINE_RE =
  /^(?:[↑↓←→/]+\s*(?:to\s+)?(?:navigate|move|select)|esc(?:ape)?\s+(?:to\s+)?(?:cancel|exit|back|dismiss)|ctrl\+c\s+(?:to\s+)?(?:cancel|exit|abort)|ctrl\+[a-z]\s+(?:to\s+)?(?:edit|expand|review|report|cancel|exit|abort)\b|tab\s+(?:to\s+)?amend|enter\s+(?:to\s+)?(?:confirm|continue|select)|press\s+(?:enter|esc|↑|↓)\b|use\s+(?:arrow|↑|↓)|[\u2800-\u28FF◐◓◑◒✢✳✶✻✽]|(?:auto|plan|manual|normal)\s*·|.*·\s*(?:enter\s+(?:to\s+)?(?:confirm|continue|select)|esc(?:ape)?\s+(?:to\s+)?(?:cancel|back)|tab\s+(?:to\s+)?amend))/i;

function isDialogFrameBoundary(line: string): boolean {
  return (
    HORIZONTAL_RULE_RE.test(line) ||
    BOX_TOP_BORDER_RE.test(line) ||
    BOX_BOTTOM_BORDER_RE.test(line) ||
    BOX_INNER_SEPARATOR_RE.test(line)
  );
}

function hasMatchingBoxTop(lines: readonly string[], bottomIdx: number): boolean {
  let depth = 1;
  for (let j = bottomIdx - 1; j >= 0; j--) {
    const candidate = lines[j]!;
    if (BOX_BOTTOM_BORDER_RE.test(candidate)) {
      depth += 1;
    } else if (BOX_TOP_BORDER_RE.test(candidate)) {
      depth -= 1;
      if (depth === 0) return true;
    } else if (isDialogFrameBoundary(candidate) && !BOX_INNER_SEPARATOR_RE.test(candidate)) {
      return false;
    }
  }
  return false;
}

function hasMatchingBoxBottom(lines: readonly string[], topIdx: number): boolean {
  let depth = 1;
  for (let j = topIdx + 1; j < lines.length; j++) {
    const candidate = lines[j]!;
    if (BOX_TOP_BORDER_RE.test(candidate)) {
      depth += 1;
    } else if (BOX_BOTTOM_BORDER_RE.test(candidate)) {
      depth -= 1;
      if (depth === 0) return true;
    } else if (isDialogFrameBoundary(candidate) && !BOX_INNER_SEPARATOR_RE.test(candidate)) {
      return false;
    }
  }
  return false;
}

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
 *   option order, and selection cursor markers (`❯`, `›`, `>`, `▶`, `➤`, `→`) verbatim so any
 *   change to the question, command, options, or highlighted option changes the hash.
 */
export function normalizeGuardedApprovalScreen(screen: string): string {
  const lines = screen.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trimEnd());

  let titleIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (APPROVAL_PROMPT_TITLE_RE.test(lines[i]!)) {
      titleIdx = i;
      break;
    }
  }

  if (titleIdx < 0) {
    const fallbackLines = lines
      .map(stripSpinnerGlyphsPreservingCursor)
      .filter((line) => line.trim().length > 0);
    return `fallback:\n${fallbackLines.join("\n")}`;
  }

  // 1. Pre-scan below `titleIdx` up to the closing outer dialog frame boundary so we know where the
  //    last option/cursor line sits. Footer-like lines inside a command preview (e.g. `1. Step one`
  //    followed by `Press enter to continue` before the real `› 1. Yes` menu) must NEVER break the
  //    scan early and omit the real options or cursor from the guard hash.
  let lowerEnd = lines.length;
  let lastOptionOrCursorIdx = -1;
  {
    let scanNestedDepth = 0;
    for (let i = titleIdx + 1; i < lines.length; i++) {
      const line = lines[i]!;
      if (isDialogFrameBoundary(line)) {
        if (BOX_TOP_BORDER_RE.test(line) && hasMatchingBoxBottom(lines, i)) {
          scanNestedDepth += 1;
          continue;
        }
        if (BOX_BOTTOM_BORDER_RE.test(line) && scanNestedDepth > 0) {
          scanNestedDepth -= 1;
          continue;
        }
        if (scanNestedDepth > 0) {
          continue;
        }
        lowerEnd = i;
        break;
      }
      if (
        scanNestedDepth === 0 &&
        (NUMBERED_OPTION_RE.test(line) ||
          (CURSOR_MARKER_RE.test(line) && line.replace(CURSOR_MARKER_RE, "").trim().length > 0))
      ) {
        lastOptionOrCursorIdx = i;
      }
    }
  }

  // 2. Collect the prompt question and everything below it (body, options, cursor markers) up to
  //    the closing outer frame border or post-options navigation/status footer.
  const titleLine = lines[titleIdx]!;
  const lowerLines: string[] = [stripSpinnerGlyphsPreservingCursor(titleLine)];
  let inOptions = false;
  let hasBelowContext = false;
  let lowerNestedBoxDepth = 0;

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
      break;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (lowerNestedBoxDepth === 0) {
      if (i > lastOptionOrCursorIdx) {
        if (FOOTER_OR_STATUS_LINE_RE.test(trimmed)) {
          if (inOptions) break;
          continue;
        }
      } else if (SPINNER_STATUS_LINE_RE.test(line)) {
        continue;
      }
    }
    if (lowerNestedBoxDepth === 0 && (CURSOR_MARKER_RE.test(line) || NUMBERED_OPTION_RE.test(line))) {
      inOptions = true;
    } else if (!inOptions) {
      hasBelowContext = true;
    }
    const normalized = stripSpinnerGlyphsPreservingCursor(line);
    if (normalized.trim().length > 0) {
      lowerLines.push(normalized);
    }
  }

  // 2. Collect dialog context above the prompt question up to the outer top frame border, known
  //    dialog header, or spinner status line. For self-contained below-body command dialogs (e.g.
  //    Codex `Would you like to run the following command?` with `$ cmd` below and no top border
  //    or header above), drop unframed scrollback above `titleIdx`.
  const upperLines: string[] = [];
  let upperNestedBoxDepth = 0;
  let anchoredUpper = false;
  const titleIsReasonLine = /^\s*reason:/i.test(titleLine);

  for (let i = titleIdx - 1; i >= 0; i--) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (isDialogFrameBoundary(line)) {
      if (BOX_BOTTOM_BORDER_RE.test(line) && hasMatchingBoxTop(lines, i)) {
        upperNestedBoxDepth += 1;
        continue;
      }
      if (BOX_TOP_BORDER_RE.test(line) && upperNestedBoxDepth > 0) {
        upperNestedBoxDepth -= 1;
        continue;
      }
      if (upperNestedBoxDepth > 0) {
        continue;
      }
      if (HORIZONTAL_RULE_RE.test(line) || BOX_TOP_BORDER_RE.test(line)) {
        anchoredUpper = true;
        if (HORIZONTAL_RULE_RE.test(line) && i > 0) {
          const headerCandidate = lines[i - 1]!.trim();
          if (UPPER_DIALOG_HEADER_RE.test(headerCandidate)) {
            upperLines.unshift(stripSpinnerGlyphsPreservingCursor(lines[i - 1]!));
          }
        }
      }
      break;
    }
    if (upperNestedBoxDepth === 0 && SPINNER_STATUS_LINE_RE.test(line)) {
      break;
    }
    const normalized = stripSpinnerGlyphsPreservingCursor(line);
    if (normalized.trim().length > 0) {
      upperLines.unshift(normalized);
    }
    if (
      upperNestedBoxDepth === 0 &&
      (UPPER_DIALOG_HEADER_RE.test(trimmed) ||
        (titleIsReasonLine && COMMAND_QUESTION_RE.test(trimmed) && !/^reason:/i.test(trimmed)))
    ) {
      anchoredUpper = true;
      break;
    }
  }

  const effectiveUpper =
    hasBelowContext && COMMAND_QUESTION_RE.test(titleLine) && !anchoredUpper ? [] : upperLines;

  return `dialog:\n${[...effectiveUpper, ...lowerLines].join("\n")}`;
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
    (error instanceof BackendError && error.code === "aborted") ||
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
