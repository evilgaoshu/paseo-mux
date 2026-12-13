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

// Single source of truth for Unicode box-drawing border predicates; imported by
// `harness/approval-options.ts` so `server/backend/*` never reverse-imports `server/harness/*`.
/** Framed Unicode box top border, e.g. `╭──────╮`, `┌──────┐`, `╔══════╗`. */
export const BOX_TOP_BORDER_RE = /^\s*[╭┌┏╔][─━═┬┳╦┴┻╩┼╋╬]+[╮┐┓╗]\s*$/;
/** Framed Unicode box bottom border, e.g. `╰──────╯`, `└──────┘`, `╚══════╝`. */
export const BOX_BOTTOM_BORDER_RE = /^\s*[╰└┗╚][─━═┬┳╦┴┻╩┼╋╬]+[╯┘┛╝]\s*$/;
/** Framed Unicode box interior horizontal divider, e.g. `├──────┤`, `╠══════╣`, or `│ ──── │`. */
export const BOX_INNER_SEPARATOR_RE = /^\s*(?:[├┣╠][─━═┬┳╦┴┻╩┼╋╬]+[┤┫╣]|[│┃║]\s*[─━═]{4,}\s*[│┃║])\s*$/;
/**
 * Unicode horizontal rule (`─`, `━`, `═`, at least 4 wide), optionally prefixed by a split-pane
 * divider (`│ ────`). Intentionally excludes ASCII `-`, `=`, `_` (markdown HRs, YAML frontmatter
 * `---`, unified diff separators, merge conflicts `=======`), lone punctuation/pipes (`-`, `│`, `·`),
 * and Claude's inner dashed dividers (`╌`).
 */
export const HORIZONTAL_RULE_RE = /^\s*(?:[│┃║]\s*)?[─━═]{4,}\s*$/;

export const COMMAND_QUESTION_RE =
  /\b(?:run (?:this|the following) command|allow (?:this )?(?:\S+ )?command|execute (?:this|the following) command)\b[^?\n]*\?/i;
export const CURSOR_MARKER_RE = /^\s*[❯›>▶➤→]\s*/;
export const NUMBERED_OPTION_RE = /^\s*(?:[❯›>▶➤→]\s*)?\d+[.)]\s+\S/;
export const SPINNER_STATUS_LINE_RE = /^\s*[\u2800-\u28FF◐◓◑◒✢✳✶✻✽]\s+\S/;
export const DASHED_DIVIDER_RE = /^[\s╌╍┄┅┈┉]+$/;
export const KNOWN_DIALOG_HEADER_RE =
  /^(?:command|bash command|shell command|run command|edit file|create file|write file|file edit|mcp tool|tool call|web fetch|read file)$/i;
export const UPPER_DIALOG_HEADER_RE =
  /^(?:command|bash command|shell command|run command|edit file|create file|write file|file edit|mcp tool|tool call|web fetch|read file|folder access|accessing workspace:?)$/i;
/**
 * Scroll-overflow indicator drawn by TUIs when dialog content extends off-screen
 * (e.g. `↑ 55 more lines`, `↓ 12 more lines`, `──── ↑ 2 more ────`, `… +40 lines`).
 * Used as supplementary cut-off evidence alongside missing top-boundary detection.
 */
export const SCROLL_OVERFLOW_INDICATOR_RE =
  /^\s*(?:(?:[─━═]{2,}\s*)?[↑↓▲▼]\s*\d+\s+(?:more(?:\s+lines?)?|lines?\s+(?:above|below|hidden))(?:\s*[─━═]{2,})?|(?:…|\.\.\.)\s*\+?\d+\s+(?:more\s+)?lines?(?:\s+(?:above|below|hidden|omitted))?)\s*$/i;
export const FOOTER_OR_STATUS_LINE_RE =
  /^(?:[↑↓←→/]+\s*(?:to\s+)?(?:navigate|move|select)|esc(?:ape)?\s+(?:to\s+)?(?:cancel|exit|back|dismiss)|ctrl\+c\s+(?:to\s+)?(?:cancel|exit|abort)|ctrl\+[a-z]\s+(?:to\s+)?(?:edit|expand|review|report|cancel|exit|abort)\b|tab\s+(?:to\s+)?amend|enter\s+(?:to\s+)?(?:confirm|continue|select)|press\s+(?:enter|esc|↑|↓)\b|use\s+(?:arrow|↑|↓)|[\u2800-\u28FF◐◓◑◒✢✳✶✻✽]|(?:auto|plan|manual|normal)\s*·|.*·\s*(?:enter\s+(?:to\s+)?(?:confirm|continue|select)|esc(?:ape)?\s+(?:to\s+)?(?:cancel|back)|tab\s+(?:to\s+)?amend))/i;

/** True when `line` is a real Unicode TUI dialog/box border rather than command or diff content. */
export function isDialogFrameBoundary(line: string): boolean {
  return (
    HORIZONTAL_RULE_RE.test(line) ||
    BOX_TOP_BORDER_RE.test(line) ||
    BOX_BOTTOM_BORDER_RE.test(line) ||
    BOX_INNER_SEPARATOR_RE.test(line)
  );
}

/** True when a box bottom border at `bottomIdx` has a matching top border earlier in `lines` before any outer rule. */
export function hasMatchingBoxTop(lines: readonly string[], bottomIdx: number): boolean {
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

/** True when a box top border at `topIdx` has a matching bottom border later in `lines` before any outer rule. */
export function hasMatchingBoxBottom(lines: readonly string[], topIdx: number): boolean {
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

export type UpperStopReason =
  | "top_border"
  | "header"
  | "spinner"
  | "unmatched_bottom_border"
  | "screen_top";

export interface UpperDialogContext {
  /** Non-dashed dialog lines collected above `titleIdx`. */
  upperLines: string[];
  /** Raw non-empty lines collected above `titleIdx` (including dashed dividers `╌╌╌`). */
  upperRawLines: string[];
  /** Known dialog header sitting directly above a horizontal rule (e.g. `Command\n────`), or `null`. */
  headerAboveDivider: string | null;
  /** Raw header line directly above a horizontal rule when it matches {@link UPPER_DIALOG_HEADER_RE}, or `null`. */
  rawHeaderAboveDivider: string | null;
  /** True when the dialog's own top boundary (top border, known header, or parent command question) was found. */
  anchoredUpper: boolean;
  /** Why the upward scan from `titleIdx` stopped. */
  stopReason: UpperStopReason;
  /** True when an odd number of dashed dividers (`╌`) appeared above `titleIdx`, indicating the opening divider scrolled off. */
  unmatchedDashedDivider: boolean;
  /** True when a scroll-overflow indicator (`↑ N more lines`, etc.) appeared in the scanned upper lines. */
  hasUpperScrollIndicator: boolean;
}

const PARENT_COMMAND_QUESTION_RE = /^(?:would you like|do you want) to\b[^?]*\?$/i;

/**
 * Walk upward from `titleIdx` to collect dialog context and locate the dialog's top/start boundary.
 * Shared by `parseDialog` and `normalizeGuardedApprovalScreen` so both agree on dialog bounds and cut-off state.
 */
export function collectUpperDialogContext(lines: readonly string[], titleIdx: number): UpperDialogContext {
  const upperRawLines: string[] = [];
  let nestedBoxDepth = 0;
  let headerAboveDivider: string | null = null;
  let rawHeaderAboveDivider: string | null = null;
  let anchoredUpper = false;
  let stopReason: UpperStopReason = "screen_top";
  let dashedCount = 0;
  let hasUpperScrollIndicator = false;
  const titleIsReasonLine = /^\s*reason:/i.test(lines[titleIdx] ?? "");

  for (let i = titleIdx - 1; i >= 0; i--) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (isDialogFrameBoundary(line)) {
      if (BOX_BOTTOM_BORDER_RE.test(line) && hasMatchingBoxTop(lines, i)) {
        nestedBoxDepth += 1;
        continue;
      }
      if (BOX_TOP_BORDER_RE.test(line) && nestedBoxDepth > 0) {
        nestedBoxDepth -= 1;
        continue;
      }
      if (nestedBoxDepth > 0) {
        continue;
      }
      if (HORIZONTAL_RULE_RE.test(line) || BOX_TOP_BORDER_RE.test(line)) {
        anchoredUpper = true;
        stopReason = "top_border";
        if (HORIZONTAL_RULE_RE.test(line) && i > 0) {
          const candidateLine = lines[i - 1]!;
          const candidate = candidateLine.trim();
          if (UPPER_DIALOG_HEADER_RE.test(candidate)) {
            rawHeaderAboveDivider = candidateLine;
            if (KNOWN_DIALOG_HEADER_RE.test(candidate)) {
              headerAboveDivider = candidate;
            }
          }
        }
      } else {
        stopReason = "unmatched_bottom_border";
      }
      break;
    }
    if (nestedBoxDepth === 0 && SPINNER_STATUS_LINE_RE.test(line)) {
      stopReason = "spinner";
      break;
    }
    if (nestedBoxDepth === 0) {
      if (DASHED_DIVIDER_RE.test(line)) dashedCount += 1;
      if (SCROLL_OVERFLOW_INDICATOR_RE.test(trimmed)) hasUpperScrollIndicator = true;
    }
    upperRawLines.unshift(line);
    if (nestedBoxDepth === 0) {
      const isUpperHeader = UPPER_DIALOG_HEADER_RE.test(trimmed);
      const isParentCommandQuestion =
        COMMAND_QUESTION_RE.test(trimmed) &&
        PARENT_COMMAND_QUESTION_RE.test(trimmed) &&
        !/^reason:/i.test(trimmed) &&
        (titleIsReasonLine || upperRawLines.some((row) => CODEX_BODY_ROW_RE.test(row)));
      if (isUpperHeader || isParentCommandQuestion) {
        anchoredUpper = true;
        stopReason = "header";
        break;
      }
    }
  }

  const upperLines = upperRawLines.filter((line) => !DASHED_DIVIDER_RE.test(line));
  return {
    upperLines,
    upperRawLines,
    headerAboveDivider,
    rawHeaderAboveDivider,
    anchoredUpper,
    stopReason,
    unmatchedDashedDivider: dashedCount % 2 === 1,
    hasUpperScrollIndicator,
  };
}

const BELOW_BODY_SUBJECT_RE = /\b(?:the following|these)\b/i;

/**
 * True when an unframed dialog is self-contained with its subject drawn below `titleIdx`
 * (e.g. `Would you like to run the following command?` with `$ cmd` below, or
 * `Would you like to make the following edits?` / `apply these changes?` with diff lines below).
 * Such dialogs begin at `titleIdx` itself, so prior scrollback above `titleIdx` is excluded.
 */
export function isSelfContainedBelowBodyDialog(
  titleLine: string,
  upper: UpperDialogContext,
  hasBelowContext: boolean,
): boolean {
  if (!hasBelowContext || upper.anchoredUpper) return false;
  if (/^\s*reason:/i.test(titleLine)) return false;
  return COMMAND_QUESTION_RE.test(titleLine) || BELOW_BODY_SUBJECT_RE.test(titleLine);
}

/**
 * True when the approval dialog anchored at `titleIdx` is cut off on the visible terminal screen.
 *
 * Primary criterion: the dialog's top/start boundary was not found on screen (unanchored content
 * above `titleIdx`, an unmatched closing box border `╰──╯` above `titleIdx`, a `Reason:` line whose
 * parent command question scrolled off, or an unmatched dashed divider `╌╌╌`). Self-contained
 * below-body dialogs (see {@link isSelfContainedBelowBodyDialog}) begin at `titleIdx` itself and
 * do not require an upper frame.
 *
 * Supplementary criterion: an explicit scroll-overflow indicator (`↑ N more lines`, `↓ N more lines`,
 * etc.) is visible on or beside the dialog (upper scroll indicators are ignored when lines above
 * `titleIdx` are discarded scrollback above a self-contained below-body dialog).
 */
export function isApprovalDialogScreenCutOff(
  titleLine: string,
  upper: UpperDialogContext,
  options: { hasBelowContext: boolean; hasLowerScrollIndicator: boolean },
): boolean {
  const titleIsReasonLine = /^\s*reason:/i.test(titleLine);
  const isBelowBodyDialog = isSelfContainedBelowBodyDialog(titleLine, upper, options.hasBelowContext);

  // Primary criterion: dialog top/start boundary missing from the visible screen.
  if (titleIsReasonLine && !upper.anchoredUpper) return true;
  if (!isBelowBodyDialog) {
    if (!upper.anchoredUpper && upper.upperRawLines.length > 0) return true;
    if (upper.stopReason === "unmatched_bottom_border") return true;
    if (upper.unmatchedDashedDivider) return true;
    // Supplementary upper-region indicator only counts when upper lines belong to the dialog.
    if (upper.hasUpperScrollIndicator) return true;
  }

  // Supplementary criterion: explicit scroll-overflow indicator below/inside the dialog.
  if (options.hasLowerScrollIndicator) return true;

  return false;
}

/**
 * How far the question picked by {@link locateApprovalDialog} can be trusted to be the dialog that receives keys:
 * - `"live"`: nothing but the dialog's own footer / status rows sits below it.
 * - `"superseded"`: the question is quoted text, or another dialog is drawn below (or between it and the options).
 * - `"unclear"`: more unrecognised text follows than a status bar explains, but nothing identifies it as a dialog.
 * Callers must only ever press Allow on `"live"`.
 */
export type ApprovalAnchorVerdict = "live" | "superseded" | "unclear";

export interface ApprovalDialogAnchor {
  /** Last line matching {@link APPROVAL_PROMPT_TITLE_RE}. */
  titleIdx: number;
  /** First outer frame border below the question, or the end of the screen. */
  lowerEnd: number;
  /** Last numbered or cursor row between the question and `lowerEnd`, or -1. */
  lastOptionOrCursorIdx: number;
  verdict: ApprovalAnchorVerdict;
}

/** Rows an option label may wrap onto before the text below it stops being credible as part of that option. */
const MAX_WRAPPED_OPTION_ROWS = 4;
/** Unrecognised rows tolerated under the dialog's own footer or closing border (e.g. Antigravity's model row). */
const MAX_UNKNOWN_STATUS_ROWS = 1;

/** Conversation bullets: a live dialog never draws its question behind one. */
const CONVERSATION_MARKER_RE = /^\s*(?:[●•⏺○◦⎿└]|[❯›>▶➤→*-]\s)/;
const TRANSCRIPT_ENTRY_RE = /^\s*[●•⏺⎿]/;
/** Rows Codex draws between its question and the options. */
const CODEX_BODY_ROW_RE = /^\s*(?:\$\s+\S|(?:thread|environment|reason|permission rule):\s)/i;
const YES_OPTION_RE = /^\s*(?:[❯›>▶➤→]\s*)?\d+[.)]\s+(?:yes|allow|approve|trust)\b/i;
const NO_OPTION_RE = /^\s*(?:[❯›>▶➤→]\s*)?\d+[.)]\s+(?:no|deny|cancel)\b/i;

const KEY_NAME = String.raw`(?:(?:ctrl|alt|opt(?:ion)?|shift|cmd)\s*[-+]|[⌃⌥⇧⌘]|[↑↓←→]|(?:arrows?|esc(?:ape)?|enter|return|tab|space)\b)`;
/** Key-hint row (`esc to cancel · …`, `ctrl-g to edit …`). */
const KEY_HINT_ROW_RE = new RegExp(String.raw`^(?:(?:press|use|hit)\s+)?${KEY_NAME}`, "i");
/** Text followed by a key hint on the same row (`Delete branch · Esc to cancel`). */
const TRAILING_KEY_HINT_RE = new RegExp(String.raw`(?:[·|(]|\s{2,})\s*(?:press\s+)?${KEY_NAME}`, "i");
const ENTER_ACTION_RE = /(?:^|[^\w+-])(?:enter|return)\s+(?:to\s+)?([a-z]+)/gi;
/** What Enter does in a menu. Any other verb ("Enter to delete") names the action of a different dialog. */
const MENU_ENTER_VERB_RE = /^(?:confirm|continue|select|submit|choose|accept|approve|proceed|or|and)$/i;
const MODE_STATUS_ROW_RE = /^(?:auto|plan|manual|normal)\s*·/i;
const INPUT_REQUEST_ROW_RE = /\?\s*$|[[(]y(?:es)?\s*\/\s*no?[\])]|^(?:press|type|enter|choose|select|pick)\b/i;

interface DialogMenu {
  start: number;
  end: number;
  /** Column where the last option's label starts; wrapped label rows are indented at least this far. */
  labelColumn: number;
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/** Locate the bottom-most option block inside the dialog, whichever harness drew it. */
function findMenu(lines: readonly string[], titleIdx: number, lastIdx: number): DialogMenu | null {
  if (lastIdx < 0) return null;
  const last = lines[lastIdx]!;
  if (NUMBERED_OPTION_RE.test(last)) {
    let start = lastIdx;
    for (let i = lastIdx; i > titleIdx; i--) {
      if (!NUMBERED_OPTION_RE.test(lines[i]!)) continue;
      start = i;
      if (/^\D*1[.)]/.test(lines[i]!)) break;
    }
    return { start, end: lastIdx, labelColumn: last.match(/^\D*\d+[.)]\s+/)![0].length };
  }
  // Unnumbered menu: siblings are the rows directly above / below the cursor that start in the label column.
  const labelColumn = last.match(CURSOR_MARKER_RE)![0].length;
  const isSibling = (idx: number) => {
    const line = lines[idx] ?? "";
    return line.trim().length > 0 && indentOf(line) === labelColumn && !isDialogFrameBoundary(line);
  };
  let start = lastIdx;
  while (start - 1 > titleIdx && isSibling(start - 1)) start -= 1;
  let end = lastIdx;
  while (isSibling(end + 1) && !FOOTER_OR_STATUS_LINE_RE.test(lines[end + 1]!.trim())) end += 1;
  return { start, end, labelColumn };
}

/**
 * True when the question line belongs to the command a Codex / Antigravity dialog previews (a heredoc or commit message
 * containing "do you want to …?", or Codex's wrapped `Reason:`): the dialog's own question is drawn above it.
 */
function isInsideCommandPreview(lines: readonly string[], titleIdx: number, bodyEnd: number): boolean {
  for (let i = titleIdx - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (isDialogFrameBoundary(line) || TRANSCRIPT_ENTRY_RE.test(line) || NO_OPTION_RE.test(line)) return false;
    const trimmed = line.trim();
    if (/^requesting permission for:/i.test(trimmed)) return true;
    if (/^(?:would you like|do you want) to\b[^?]*\?$/i.test(trimmed) && COMMAND_QUESTION_RE.test(trimmed)) {
      return lines.slice(i + 1, bodyEnd).some((row) => /^\s*\$\s+\S/.test(row));
    }
  }
  return false;
}

/** True when the matched question reads as prose quoting a prompt rather than as a dialog's own question line. */
function isQuotedQuestion(line: string): boolean {
  if (CONVERSATION_MARKER_RE.test(line)) return true;
  const match = line.match(APPROVAL_PROMPT_TITLE_RE)!;
  if (/^requesting permission/i.test(match[0])) {
    return /[\p{L}\p{N}]/u.test(line.slice(0, match.index));
  }
  const rest = line.slice(match.index! + match[0].length).trim();
  // Nothing after it, a `(y/n)`-style hint, closing quotes, or a question mark inside the target (a URL query).
  if (/^(?:$|[([]|["'`’”)\].]+$)/.test(rest) || /\?["'`’”)\]]*$/.test(rest)) return false;
  // Real trust prompts carry on with an explanation on the same line ("Trust this folder? Codex can read, …").
  return !(/\btrust\b/i.test(match[0]) && /^[A-Z]/.test(rest));
}

/** True when the dialog legitimately draws its subject (command, path, explanation) between question and options. */
function questionTakesBody(line: string): boolean {
  const matched = line.match(APPROVAL_PROMPT_TITLE_RE)![0];
  return /\btrust\b|^requesting permission|\bthe following\b|\bthese\b/i.test(matched) || COMMAND_QUESTION_RE.test(line);
}

/** True when text between the question and the options shows that the options answer something else. */
function hasForeignBody(lines: readonly string[], titleIdx: number, bodyEnd: number, takesBody: boolean): boolean {
  const body = lines
    .slice(titleIdx + 1, bodyEnd)
    .filter((line) => /[\p{L}\p{N}]/u.test(line) && !SPINNER_STATUS_LINE_RE.test(line));
  // A complete yes / no menu above the real one: the question above it was already a whole (quoted) dialog.
  if (body.some((line) => YES_OPTION_RE.test(line)) && body.some((line) => NO_OPTION_RE.test(line))) return true;
  if (takesBody || CODEX_BODY_ROW_RE.test(body[0] ?? "")) return false;
  // Stray cursor rows are left to the option parser, which already treats them as an ambiguous selection.
  return body.some((line) => !CURSOR_MARKER_RE.test(line));
}

/** Classify everything drawn below the option block (or below the closing border when no option is visible). */
function classifyRowsBelow(lines: readonly string[], from: number, menu: DialogMenu | null): ApprovalAnchorVerdict {
  let wrappedRows = 0;
  let canWrap = menu !== null;
  let closed = false;
  let afterHint = false;
  let unknownRows = 0;
  let strayRows = 0;
  for (let i = from; i < lines.length; i++) {
    const line = lines[i]!;
    const framed = isDialogFrameBoundary(line);
    const text = framed ? "" : line.replace(/^\s*[│┃║]|[│┃║]\s*$/g, "").trim();
    if (!text) {
      // Only a border attached to the options or their footer closes this dialog; after a gap it opens the next one.
      if (framed && canWrap && !BOX_TOP_BORDER_RE.test(line)) closed = true;
      canWrap = false;
      afterHint = false;
      continue;
    }
    const continuesHint = afterHint;
    afterHint = false;
    if (SPINNER_STATUS_LINE_RE.test(text) || MODE_STATUS_ROW_RE.test(text) || SCROLL_OVERFLOW_INDICATOR_RE.test(text)) {
      canWrap = false;
      continue;
    }
    const keyHint = KEY_HINT_ROW_RE.test(text);
    const wrapsLabel = canWrap && wrappedRows < MAX_WRAPPED_OPTION_ROWS && indentOf(line) >= menu!.labelColumn;
    if (wrapsLabel && !keyHint && !CURSOR_MARKER_RE.test(text)) {
      wrappedRows += 1;
      continue;
    }
    if (keyHint || TRAILING_KEY_HINT_RE.test(text) || FOOTER_OR_STATUS_LINE_RE.test(text)) {
      const foreignEnter = [...text.matchAll(ENTER_ACTION_RE)].some((m) => !MENU_ENTER_VERB_RE.test(m[1]!));
      // A second footer under unrecognised text, or text of its own in front of the hint, belongs to another dialog.
      if (foreignEnter || unknownRows > 0 || !(keyHint || continuesHint)) return "superseded";
      closed = true;
      canWrap = false;
      afterHint = true;
      continue;
    }
    if (CURSOR_MARKER_RE.test(text) || NUMBERED_OPTION_RE.test(text) || INPUT_REQUEST_ROW_RE.test(text)) return "superseded";
    canWrap = false;
    unknownRows += 1;
    if (!closed) strayRows += 1;
  }
  return strayRows > 0 || unknownRows > MAX_UNKNOWN_STATUS_ROWS ? "unclear" : "live";
}

/**
 * Find the approval question on `lines` (right-trimmed screen rows) and judge whether it is the live dialog at the
 * bottom of the screen. The question is matched by wording alone, so an old prompt quoted in the conversation matches
 * too; when the real dialog below it uses wording we do not know, that quote must never be what Allow answers (#215).
 *
 * Shared by `parseDialog` and the `approval_dialog` screen hash so the card and the pre-write check agree.
 */
export function locateApprovalDialog(lines: readonly string[]): ApprovalDialogAnchor | null {
  let titleIdx = lines.length - 1;
  while (titleIdx >= 0 && !APPROVAL_PROMPT_TITLE_RE.test(lines[titleIdx]!)) titleIdx -= 1;
  if (titleIdx < 0) return null;

  // Scan down to the closing outer frame border so we know where the last option/cursor line sits. Footer-like lines
  // inside a command preview (e.g. `1. Step one` followed by `Press enter to continue` before the real `› 1. Yes`
  // menu) must never end the dialog early and omit the real options or cursor.
  let lowerEnd = lines.length;
  let lastOptionOrCursorIdx = -1;
  let nestedDepth = 0;
  for (let i = titleIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (isDialogFrameBoundary(line)) {
      if (BOX_TOP_BORDER_RE.test(line) && hasMatchingBoxBottom(lines, i)) {
        nestedDepth += 1;
        continue;
      }
      if (BOX_BOTTOM_BORDER_RE.test(line) && nestedDepth > 0) {
        nestedDepth -= 1;
        continue;
      }
      if (nestedDepth > 0) continue;
      lowerEnd = i;
      break;
    }
    if (
      nestedDepth === 0 &&
      (NUMBERED_OPTION_RE.test(line) ||
        (CURSOR_MARKER_RE.test(line) && line.replace(CURSOR_MARKER_RE, "").trim().length > 0))
    ) {
      lastOptionOrCursorIdx = i;
    }
  }

  const titleLine = lines[titleIdx]!;
  const menu = findMenu(lines, titleIdx, lastOptionOrCursorIdx);
  const bodyEnd = menu?.start ?? lowerEnd;
  const reasonLine = /^\s*reason:/i.test(titleLine);
  const inPreview = isInsideCommandPreview(lines, titleIdx, bodyEnd);
  let verdict: ApprovalAnchorVerdict;
  if (
    (!reasonLine && !inPreview && isQuotedQuestion(titleLine)) ||
    hasForeignBody(lines, titleIdx, bodyEnd, reasonLine || inPreview || questionTakesBody(titleLine))
  ) {
    verdict = "superseded";
  } else {
    verdict = classifyRowsBelow(lines, menu ? menu.end + 1 : lowerEnd, menu);
  }
  return { titleIdx, lowerEnd, lastOptionOrCursorIdx, verdict };
}
