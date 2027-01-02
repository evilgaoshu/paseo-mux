import { createHash } from "node:crypto";
import { HORIZONTAL_RULE_RE, KNOWN_DIALOG_HEADER_RE, SCROLL_OVERFLOW_INDICATOR_RE } from "../../backend/approval-anchor.js";
import { isTerminalOnlyConfirmScreen } from "../../backend/screen-blocked.js";
import { stripAnsi } from "../../backend/shell-quote.js";

const SINGLE_QUESTION_HEADER_RE = /^\s*Ask\s+·\s+(\S.*)$/;
const MULTI_QUESTION_HEADER_RE = /^\s*Ask\s{2,}(.+?)\s{2,}Submit\s*$/;
const QUESTION_FOOTER_RE =
  /^\s*↑\/↓\s+to\s+navigate\s*·\s*(?:←\/→\s+to\s+switch\s*·\s*)?(?:enter\s+to\s+select|space\s+to\s+toggle|enter\s+to\s+submit(?:\s*·\s*ctrl[+-]g\s+to\s+edit\s+in\s+[^\s·│\n](?:[^·│\n]*[^\s·│\n])?)?)\s*·\s*esc\s+to\s+cancel\s*$/i;
/**
 * Claude Code drops key hints from the left, and then wraps what is left, when the pane is too narrow for the footer
 * above (a phone-size pane shows `enter to select · esc to cancel`). Other panels use these short forms too, so one
 * only counts together with the question's own head or rows. Matched against the whitespace-collapsed footer.
 */
const SHORT_QUESTION_FOOTER_RE =
  /^(?:↑\/↓ to navigate · )?(?:←\/→ to switch · )?(?:(?:enter to (?:select|submit|confirm)|space to toggle) · )?(?:ctrl[+-]g to edit in [^·]+ · )?esc to cancel$/i;
const MAX_FOOTER_ROWS = 3;
/** Rows the tab list may wrap onto in a narrow pane; a blank row ends it. */
const MAX_TAB_ROWS = 5;
/** Above the footer of a dialog taller than its pane: `↑ 2 more lines`, with hidden options `… · +1 more option` (may be clipped). */
const TOP_CUT_ROW_RE = /^\s*↑\s*\d+\s+more\s+lines?(\s*·\s*\+\d+\s+more\s+opt\S*)?\s*$/i;
const NUMBERED_OPTION_RE = /^\s*(?:([❯↑↓])\s*)?(\d+)\.\s+(.*)$/;
const CHECKBOX_PREFIX_RE = /^\[([ ✔xX])\]\s+(.*)$/;
const SUBMIT_ROW_RE = /^\s*(?:(❯)\s*)?Submit\s*$/;
const MORE_OPTIONS_RE = /^\s*\+\d+\s+more\s+options?\s*$/i;
const SYNTHETIC_OPTION_RE = /^(?:type something else|type something\.?|other|chat about this)$/i;
const APPROVAL_AMEND_RE = /\btab\s+to\s+amend\b/i;
const TRUST_DIALOG_RE =
  /(?:is this a project you created or one you trust\?|do you trust the files in this folder\?|\btrust this folder\?)/i;
const COMPOSER_PROMPT_RE = /^\s*❯(?:\s|$)/;
const EDITOR_EDIT_FOOTER_RE = /\bctrl[+-]g\s+to\s+edit\s+in\s+[^\s·│\n](?:[^·│\n]*[^\s·│\n])?(?=\s*(?:·|$))/i;
const SWITCH_TABS_FOOTER_RE = /←\/→\s+to\s+switch/i;
const MULTI_SELECT_FOOTER_RE = /\bspace\s+to\s+toggle\b/i;
const UPWARD_SCROLL_RE = /[↑▲]|\babove\b/i;
const ESC_OR_AMEND_RE = /\b(?:esc\s+to\s+cancel|tab\s+to\s+amend)\b/i;

export interface ParsedClaudeQuestionOption {
  readonly index: number;
  readonly label: string;
  readonly continuationLines: readonly string[];
  readonly highlighted: boolean;
  readonly checked?: boolean;
  readonly synthetic: boolean;
}

/** One question tab of a multi-question dialog (`Database ✔`); the trailing `Submit` tab is not included. */
export interface ParsedClaudeQuestionTab { readonly label: string; readonly answered: boolean; }

export interface ParsedClaudeQuestionDialog {
  readonly header: string;
  readonly question: string;
  /** Raw text rows above the options; on the Submit page, one `<header>:  <answer>` row per question. */
  readonly questionLines: readonly string[];
  /** Question tabs in screen order; empty for single-question dialogs or when the tab row is not visible. */
  readonly tabs: readonly ParsedClaudeQuestionTab[];
  readonly options: readonly ParsedClaudeQuestionOption[];
  readonly multiQuestion: boolean;
  readonly multiSelect: boolean;
  readonly isSubmitTab: boolean;
  readonly highlightedIndex: number | null;
  readonly ambiguousCursor: boolean;
  readonly cursorOnSynthetic: boolean;
  readonly truncated: boolean;
  readonly truncationReason?: "screen_cutoff";
  /** The option list alone is safe to walk with arrows; callers still decide which question shapes they answer. */
  readonly navigable: boolean;
  /** A complete multi-select list with its Submit row: safe to walk and toggle, wherever its one cursor is. */
  readonly tickable: boolean;
  readonly cursorOnSubmitRow: boolean;
  readonly key: string;
  readonly optionsKey: string;
}

const norm = (value: string): string => value.replace(/\s+/g, " ").trim().toLowerCase();
const hashFields = (payload: unknown): string => createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);

/** True when `label` is a synthetic free-text/chat row (`Type something else`, `Other`, `Chat about this`, etc.). */
export function isSyntheticQuestionOptionLabel(label: string): boolean {
  return SYNTHETIC_OPTION_RE.test(label.replace(/\s+/g, " ").trim());
}

const collapse = (value: string): string => value.replace(/\s+/g, " ").trim();

interface FooterSpan { readonly start: number; readonly end: number; readonly text: string; readonly short: boolean; }

/** The dialog's footer, as one line, near the bottom of the screen; `short` marks a narrow-pane form of it. */
function findQuestionFooter(lines: readonly string[]): FooterSpan | null {
  const lowest = Math.max(0, lines.length - 6);
  for (let end = lines.length - 1; end >= lowest; end--) {
    if (QUESTION_FOOTER_RE.test(lines[end]!)) return { start: end, end, text: lines[end]!, short: false };
  }
  // Longest first, so a footer whose last row is a whole `esc to cancel` keeps the rows above it.
  for (let end = lines.length - 1; end >= lowest; end--) {
    for (let start = Math.max(0, end - MAX_FOOTER_ROWS + 1); start <= end; start++) {
      const rows = lines.slice(start, end + 1);
      const text = collapse(rows.join(" "));
      if (rows.every((row) => row.trim() !== "") && SHORT_QUESTION_FOOTER_RE.test(text)) return { start, end, text, short: true };
    }
  }
  return null;
}

/** The tab list from row `start` on as one line, and its last row. */
function joinTabRows(lines: readonly string[], start: number, end: number): { text: string; last: number } {
  let text = lines[start]!;
  let last = start;
  while (!/\sSubmit$/.test(text) && last + 1 < Math.min(end, start + MAX_TAB_ROWS) && lines[last + 1]!.trim() !== "") {
    last++;
    text = `${text}   ${lines[last]!.trim()}`;
  }
  return { text, last };
}

function parseQuestionTabs(tabRow: string): ParsedClaudeQuestionTab[] {
  return tabRow.trim().split(/\s{2,}/).map((cell) => {
    const answered = /\s✔$/.test(cell);
    return { label: answered ? cell.slice(0, -1).trim() : cell, answered };
  });
}

function hasLiveComposerBelow(lines: readonly string[], startIdx: number): boolean {
  let rules = 0;
  let sawPrompt = false;
  for (let i = startIdx; i < lines.length; i++) {
    if (HORIZONTAL_RULE_RE.test(lines[i]!)) { if (++rules >= 2 && sawPrompt) return true; }
    else if (rules === 1 && COMPOSER_PROMPT_RE.test(lines[i]!)) sawPrompt = true;
  }
  return false;
}

/** Parse a visible Claude Code `AskUserQuestion` dialog from plain (or ANSI) terminal text. */
export function parseClaudeQuestionDialog(screenText: string): ParsedClaudeQuestionDialog | null {
  const plain = stripAnsi(screenText).replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ");
  if (isTerminalOnlyConfirmScreen(plain)) return null;
  const lines = plain.split("\n").map((line) => line.trimEnd());
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  if (lines.length === 0) return null;

  const footer = findQuestionFooter(lines);
  if (!footer) return null;
  const footerIdx = footer.start;
  for (let i = footer.end + 1; i < lines.length; i++) {
    const trailing = lines[i]!;
    if (HORIZONTAL_RULE_RE.test(trailing) || NUMBERED_OPTION_RE.test(trailing) || ESC_OR_AMEND_RE.test(trailing)) return null;
  }

  let ruleIdx = -1;
  for (let i = footerIdx - 1; i >= 0; i--) {
    if (HORIZONTAL_RULE_RE.test(lines[i]!)) { ruleIdx = i; break; }
  }

  let headerIdx = -1;
  let header = "";
  let multiQuestion = false;
  let tabs: ParsedClaudeQuestionTab[] = [];
  let topCutOff = false;

  if (ruleIdx >= 0) {
    for (let i = ruleIdx + 1; i < Math.min(footerIdx, ruleIdx + 3); i++) {
      const candidate = lines[i]!;
      if (candidate.trim().length === 0) continue;
      const single = SINGLE_QUESTION_HEADER_RE.exec(candidate);
      const head = joinTabRows(lines, i, footerIdx);
      const multi = single ? null : MULTI_QUESTION_HEADER_RE.exec(head.text);
      if (!single && !multi) return null;
      headerIdx = single ? i : head.last;
      multiQuestion = multi !== null;
      header = (single ? single[1] : multi![1])!.trim();
      if (multi) tabs = parseQuestionTabs(header);
      break;
    }
    if (headerIdx < 0) return null;
  } else {
    const preFooter = lines.slice(Math.max(0, footerIdx - 3), footerIdx);
    const hasUpwardScrollOff = preFooter.some((l) => TOP_CUT_ROW_RE.test(l) || (SCROLL_OVERFLOW_INDICATOR_RE.test(l) && UPWARD_SCROLL_RE.test(l)));
    if (!hasUpwardScrollOff) return null;
    topCutOff = true;
    header = "Question";
    multiQuestion = SWITCH_TABS_FOOTER_RE.test(footer.text);
  }

  const bodyStart = headerIdx >= 0 ? headerIdx + 1 : 0;
  const bodyEnd = footerIdx;
  if (headerIdx >= 0 && hasLiveComposerBelow(lines, bodyStart)) return null;

  if (ruleIdx >= 0) {
    for (let i = ruleIdx - 1; i >= Math.max(0, ruleIdx - 2); i--) {
      const above = lines[i]!.trim();
      if (!above) continue;
      if (KNOWN_DIALOG_HEADER_RE.test(above)) return null;
      break;
    }
  }
  const regionText = lines.slice(bodyStart).join("\n");
  if (APPROVAL_AMEND_RE.test(regionText) || TRUST_DIALOG_RE.test(regionText)) return null;

  const footerLine = footer.text;
  if (SWITCH_TABS_FOOTER_RE.test(footerLine)) multiQuestion = true;
  let multiSelect = MULTI_SELECT_FOOTER_RE.test(footerLine);
  const editorEditActive = EDITOR_EDIT_FOOTER_RE.test(footerLine);

  const questionLines: string[] = [];
  const options: Array<{ index: number; label: string; continuationLines: string[]; highlighted: boolean; checked?: boolean; synthetic: boolean }> = [];
  let truncated = topCutOff;
  let cursorCount = 0;
  let cursorOnSubmitRow = false;
  let submitRows = 0;

  for (let i = bodyStart; i < bodyEnd; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (MORE_OPTIONS_RE.test(raw) || SCROLL_OVERFLOW_INDICATOR_RE.test(raw) || TOP_CUT_ROW_RE.test(raw)) { truncated = true; continue; }
    if (SUBMIT_ROW_RE.test(raw)) {
      multiSelect = true;
      submitRows++;
      if (/^\s*❯/.test(raw)) { cursorCount++; cursorOnSubmitRow = true; }
      continue;
    }
    const optMatch = NUMBERED_OPTION_RE.exec(raw);
    if (optMatch) {
      const marker = optMatch[1];
      const index = Number.parseInt(optMatch[2]!, 10);
      let label = optMatch[3]!.trim();
      let checked: boolean | undefined;
      if (marker === "↑" || marker === "↓") truncated = true;
      const highlighted = marker === "❯";
      if (highlighted) cursorCount++;
      const cbMatch = CHECKBOX_PREFIX_RE.exec(label);
      if (cbMatch) { multiSelect = true; checked = cbMatch[1] !== " "; label = cbMatch[2]!.trim(); }
      const synthetic = isSyntheticQuestionOptionLabel(label) || (highlighted && editorEditActive);
      options.push({ index, label, continuationLines: [], highlighted, ...(checked !== undefined ? { checked } : {}), synthetic });
      continue;
    }
    if (options.length === 0) {
      const stripped = trimmed.replace(/^│\s?/, "").trim();
      if (stripped) questionLines.push(stripped);
    } else if (/^\s{4,}\S/.test(raw)) options[options.length - 1]!.continuationLines.push(trimmed);
  }

  if (options.length === 0) return null;
  if (topCutOff && !options.some((opt) => opt.synthetic) && !questionLines.length) return null;

  const submitPair = options.some((o) => /^submit answers$/i.test(o.label)) && options.some((o) => /^cancel$/i.test(o.label));
  // Without the head, a short footer proves nothing: the rows must be ones that only this dialog has.
  // An own answer typed into a multi-select question replaces the free-text label, but leaves the ticks and the Submit row.
  const body = lines.slice(0, footerIdx);
  const ownRows =
    submitPair ||
    options.some((opt) => opt.synthetic) ||
    (options.every((opt) => opt.checked !== undefined) && body.some((l) => SUBMIT_ROW_RE.test(l))) ||
    body.some((l) => TOP_CUT_ROW_RE.exec(l)?.[1]);
  if (topCutOff && footer.short && !ownRows) return null;
  const isSubmitTab = (multiQuestion || topCutOff) && submitPair;
  const question = questionLines.join(" ").trim() || (isSubmitTab ? "Submit answers" : header);
  const highlightedOpt = cursorCount === 1 && !cursorOnSubmitRow ? options.find((o) => o.highlighted) ?? null : null;
  const ambiguousCursor = cursorCount > 1;
  const cursorOnSynthetic = Boolean(highlightedOpt?.synthetic || cursorOnSubmitRow);
  const realOptions = options.filter((o) => !o.synthetic);
  const realContiguousPrefix = realOptions.every((o, idx) => o.index === idx + 1);
  const uniqueRealLabels = new Set(realOptions.map((o) => norm(o.label))).size === realOptions.length;
  const navigable =
    options.every((o, idx) => o.index === idx + 1) &&
    realContiguousPrefix &&
    uniqueRealLabels &&
    cursorCount === 1 &&
    !ambiguousCursor &&
    !truncated &&
    !multiSelect &&
    !cursorOnSynthetic &&
    realOptions.length >= 2;
  const freeTextRow = options[options.length - 1]!;
  const tickable =
    multiSelect &&
    !multiQuestion &&
    submitRows === 1 &&
    cursorCount === 1 &&
    !truncated &&
    options.every((o, idx) => o.index === idx + 1 && o.checked !== undefined) &&
    // An own answer typed into the last row replaces its label and is ticked; that stays in the terminal.
    isSyntheticQuestionOptionLabel(freeTextRow.label) && freeTextRow.checked === false &&
    realOptions.length === options.length - 1 && realOptions.length >= 2 && uniqueRealLabels;
  const optionsKey = hashFields(options.map((o) => [o.index, norm(o.label), o.synthetic, o.checked !== undefined]));
  const key = hashFields(["ask-user-question", norm(header), norm(question), multiQuestion, multiSelect, isSubmitTab, optionsKey]);

  return {
    header, question, questionLines, tabs, options, multiQuestion, multiSelect, isSubmitTab,
    highlightedIndex: highlightedOpt?.index ?? null, ambiguousCursor, cursorOnSynthetic,
    truncated, ...(truncated ? { truncationReason: "screen_cutoff" as const } : {}), navigable, tickable, cursorOnSubmitRow, key, optionsKey,
  };
}

/** True when `screenText` displays a live Claude Code `AskUserQuestion` dialog. */
export function hasClaudeQuestionDialogOnScreen(screenText: string): boolean {
  return parseClaudeQuestionDialog(screenText) !== null;
}
