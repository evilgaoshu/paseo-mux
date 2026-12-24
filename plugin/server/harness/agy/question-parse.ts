import { createHash } from "node:crypto";
import {
  BOX_BOTTOM_BORDER_RE, BOX_TOP_BORDER_RE, HORIZONTAL_RULE_RE,
  KNOWN_DIALOG_HEADER_RE, SCROLL_OVERFLOW_INDICATOR_RE, UPPER_DIALOG_HEADER_RE,
} from "../../backend/approval-anchor.js";
import { isTerminalOnlyConfirmScreen } from "../../backend/screen-blocked.js";
import { stripAnsi } from "../../backend/shell-quote.js";

const AGY_QUESTION_HEADER_RE = /^\s*Question\s*$/;
const AGY_QUESTION_TITLE_RE = /^\s*Question\s+(\d+)\s*\/\s*(\d+)\s*:\s*(.*)$/;
const AGY_QUESTION_FOOTER_RE =
  /^\s*↑\/↓\s+Navigate(?:\s*·\s*(?:←\s+Back|→\s+Next|←\/→\s+[^·│\n]+|space\s+Toggle|enter\s+(?:Select|Submit(?:\s+All)?|Write-in)|ctrl\+r\s+Review|esc\s+Skip))+\s*$/i;
const AGY_QUESTION_FOOTER_PROOF_RE = /\b(?:esc\s+skip|ctrl\+r\s+review)\b/i;
const AGY_FOOTER_START_RE = /^\s*↑\/↓\s+Navigate\b/i;
const AGY_MULTI_QUESTION_FOOTER_RE = /(?:←\s+Back|→\s+Next|←\/→|enter\s+Submit\s+All)/i;
const AGY_MULTI_SELECT_FOOTER_RE = /\bspace\s+Toggle\b/i;
const AGY_WRITE_IN_FOOTER_RE = /\benter\s+Write-in\b/i;
const NUMBERED_OPTION_RE = /^\s*(?:([>❯›▶➤→↑↓])\s*)?(\d+)\.\s+(.*)$/;
const CHECKBOX_PREFIX_RE = /^\[([ ✔✓xX])\]\s+(.*)$/;
const MORE_OPTIONS_RE = /^\s*\+\d+\s+more\s+options?\s*$/i;
const SYNTHETIC_OPTION_RE = /^(?:write-in(?:\.{3}|…)?|type something else|type something\.?|other)$/i;
const OPTION_DESC_SPLIT_RE = /\s+[—–]\s+/;

// Approval / trust / panel / composer chrome that must never be misclassified as an agy question.
const AGY_APPROVAL_FOOTER_RE = /\b(?:tab\s+amend|ctrl\+g\s+edit\/expand\s+command)\b/i;
const AGY_APPROVAL_REQUEST_LINE_RE = /^\s*Requesting\s+permission\s+for:\s*$/i;
const AGY_APPROVAL_RUN_CMD_LINE_RE = /^\s*Run\s+this\s+command\?\s*$/i;
const AGY_APPROVAL_OPTION_RE =
  /^\s*(?:[>❯›▶➤→]\s*)?\d+\.\s+(?:Yes,\s*run\s+command|Yes,\s*and\s+always\s+allow\b|No,\s*cancel)\s*$/i;
const AGY_TRUST_DIALOG_RE =
  /^\s*(?:Do\s+you\s+trust\s+the\s+contents\s+of\s+this\s+project\?|Trust\s+this\s+folder\?|Is\s+this\s+a\s+project\s+you\s+created\s+or\s+one\s+you\s+trust\?)\s*$/i;
const AGY_TRUST_FOOTER_RE = /^\s*↑\/↓\s+Navigate\b.*\benter\s+Confirm\b/i;
const AGY_PANEL_CHROME_RE =
  /(?:^\s*Keyboard:\s+.*\besc\s+(?:Go\s+Back|Close|Exit|Dismiss|Cancel|Clear\s+Search)\b|(?:·\s*|\s{2,})esc\s+(?:Go\s+Back|Close|Exit|Dismiss|Cancel|Clear\s+Search(?:\/Exit)?)(?:\s*$|\s*[·/])|◂\s*[●◉○━─]{6,}\s*▸|^\s*↑\/↓\s+Scroll\s*·\s*pgup\/pgdown\s+Page\b)/i;
const AGY_IDLE_SHORTCUTS_RE = /\?\s+for\s+shortcuts/i;
const AGY_BOTTOM_STATUS_RE =
  /(?:^\s*esc\s+to\s+cancel\b|⚑\s*\d+\s+needs\s+you|\balt\+\[\s+agents\b|^\s*(?:auto|plan|manual|normal)\s*·)/i;
const COMPOSER_PROMPT_RE = /^\s*(?:│\s*)?[>❯](?:\s|$)/;
const CONVERSATION_BULLET_RE = /^\s*[●•⏺]/;

export interface ParsedAgyQuestionOption {
  readonly index: number;
  readonly label: string;
  readonly description?: string;
  readonly highlighted: boolean;
  readonly checked?: boolean;
  readonly synthetic: boolean;
}

export interface ParsedAgyQuestionDialog {
  readonly header: string;
  readonly question: string;
  readonly questionIndex: number | null;
  readonly questionTotal: number | null;
  readonly options: readonly ParsedAgyQuestionOption[];
  readonly multiQuestion: boolean;
  readonly multiSelect: boolean;
  readonly highlightedIndex: number | null;
  readonly ambiguousCursor: boolean;
  readonly cursorOnSynthetic: boolean;
  readonly truncated: boolean;
  readonly truncationReason?: "screen_cutoff";
  readonly key: string;
  readonly optionsKey: string;
}

const norm = (value: string): string => value.replace(/\s+/g, " ").trim().toLowerCase();
const hashFields = (payload: unknown): string =>
  createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);

/** True when `label` is a synthetic free-text row (`Write-in...`, `Type something else`, `Other`). */
export function isSyntheticAgyQuestionOptionLabel(label: string): boolean {
  return SYNTHETIC_OPTION_RE.test(label.replace(/\s+/g, " ").trim());
}

function isAgyQuestionFooter(text: string): boolean {
  return (
    AGY_QUESTION_FOOTER_RE.test(text) &&
    AGY_QUESTION_FOOTER_PROOF_RE.test(text) &&
    !AGY_APPROVAL_FOOTER_RE.test(text) &&
    !AGY_TRUST_FOOTER_RE.test(text)
  );
}

function isAgyBottomStatusLine(line: string): boolean {
  return (
    !AGY_IDLE_SHORTCUTS_RE.test(line) &&
    !AGY_PANEL_CHROME_RE.test(line) &&
    !AGY_APPROVAL_FOOTER_RE.test(line) &&
    AGY_BOTTOM_STATUS_RE.test(line)
  );
}

function hasLiveComposerBelow(lines: readonly string[], startIdx: number): boolean {
  let rules = 0;
  let sawPrompt = false;
  let inBox = false;
  let sawBoxPrompt = false;
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]!;
    if (HORIZONTAL_RULE_RE.test(line)) { if (++rules >= 2 && sawPrompt) return true; continue; }
    if (rules === 1 && COMPOSER_PROMPT_RE.test(line)) sawPrompt = true;
    if (BOX_TOP_BORDER_RE.test(line)) { inBox = true; sawBoxPrompt = false; continue; }
    if (inBox && BOX_BOTTOM_BORDER_RE.test(line)) { if (sawBoxPrompt) return true; inBox = false; continue; }
    if (inBox && COMPOSER_PROMPT_RE.test(line)) sawBoxPrompt = true;
  }
  return false;
}

function findQuestionFooter(lines: readonly string[]): { startIdx: number; endIdx: number; text: string } | null {
  const minIdx = Math.max(0, lines.length - 7);
  for (let i = lines.length - 1; i >= minIdx; i--) {
    const single = lines[i]!;
    if (isAgyQuestionFooter(single)) return { startIdx: i, endIdx: i, text: single.trim() };
    if (i > minIdx && AGY_FOOTER_START_RE.test(lines[i - 1]!)) {
      const joined = `${lines[i - 1]!.trim()} ${single.trim()}`.replace(/\s+/g, " ");
      if (isAgyQuestionFooter(joined)) return { startIdx: i - 1, endIdx: i, text: joined };
    }
  }
  return null;
}

function areTrailingLinesValidAfterFooter(lines: readonly string[], afterIdx: number): boolean {
  let nonEmpty = 0;
  for (let i = afterIdx; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    if (++nonEmpty > 2) return false;
    if (
      HORIZONTAL_RULE_RE.test(line) || BOX_TOP_BORDER_RE.test(line) || NUMBERED_OPTION_RE.test(line) ||
      AGY_APPROVAL_FOOTER_RE.test(line) || AGY_APPROVAL_REQUEST_LINE_RE.test(line) ||
      AGY_APPROVAL_RUN_CMD_LINE_RE.test(line) || AGY_TRUST_DIALOG_RE.test(line) ||
      AGY_TRUST_FOOTER_RE.test(line) || AGY_PANEL_CHROME_RE.test(line) || AGY_IDLE_SHORTCUTS_RE.test(line)
    ) return false;
    if (nonEmpty === 1 && !isAgyBottomStatusLine(line)) return false;
  }
  return true;
}

function findHeaderAboveRule(lines: readonly string[], ruleIdx: number): string | null {
  for (let i = ruleIdx - 1; i >= Math.max(0, ruleIdx - 2); i--) {
    const trimmed = lines[i]!.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

function parseQuestionTitleLine(line: string): { cur: number; tot: number; rest: string } | null {
  const m = AGY_QUESTION_TITLE_RE.exec(line);
  if (!m) return null;
  const cur = Number.parseInt(m[1]!, 10);
  const tot = Number.parseInt(m[2]!, 10);
  return cur >= 1 && tot >= 1 && cur <= tot ? { cur, tot, rest: m[3]!.trim() } : null;
}

function splitOptionLabelAndDescription(rawText: string, synthetic: boolean): { label: string; description?: string } {
  const cleaned = rawText.replace(/\s+/g, " ").trim();
  if (synthetic) return { label: cleaned };
  const match = OPTION_DESC_SPLIT_RE.exec(cleaned);
  if (match && match.index > 0) {
    const label = cleaned.slice(0, match.index).trim();
    const description = cleaned.slice(match.index + match[0].length).trim();
    if (label && description) return { label, description };
  }
  return { label: cleaned };
}

function hasApprovalOrTrustChrome(regionLines: readonly string[], includeRunCmdAndOptions: boolean): boolean {
  return regionLines.some(
    (line) =>
      AGY_APPROVAL_FOOTER_RE.test(line) || AGY_APPROVAL_REQUEST_LINE_RE.test(line) ||
      AGY_TRUST_DIALOG_RE.test(line) || AGY_TRUST_FOOTER_RE.test(line) ||
      (includeRunCmdAndOptions && (AGY_APPROVAL_RUN_CMD_LINE_RE.test(line) || AGY_APPROVAL_OPTION_RE.test(line))),
  );
}

/**
 * Parse a visible Antigravity (`agy`) interactive question dialog from plain (or ANSI) terminal text.
 * Recognises intact single-select, multi-select, multi-question, write-in, narrow/wrapped, and
 * `ctrl+r Review` variants, as well as top- or bottom-cut-off partial question screens (`truncated: true`),
 * while staying disjoint from command approvals, trust prompts, slash panels, and stale scrollback.
 */
export function parseAgyQuestionDialog(screenText: string): ParsedAgyQuestionDialog | null {
  const plain = stripAnsi(screenText).replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ");
  if (isTerminalOnlyConfirmScreen(plain)) return null;
  const lines = plain.split("\n").map((line) => line.trimEnd());
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  if (lines.length === 0) return null;

  const rawFooter = findQuestionFooter(lines);
  const footer = rawFooter && areTrailingLinesValidAfterFooter(lines, rawFooter.endIdx + 1) ? rawFooter : null;

  let bodyStart = 0;
  let bodyEnd = lines.length;
  let topCutOff = false;
  let bottomCutOff = false;

  if (footer) {
    bodyEnd = footer.startIdx;
    let ruleIdx = -1;
    for (let i = footer.startIdx - 1; i >= 0; i--) {
      if (HORIZONTAL_RULE_RE.test(lines[i]!)) { ruleIdx = i; break; }
    }
    if (ruleIdx >= 0) {
      const above = findHeaderAboveRule(lines, ruleIdx);
      if (above && AGY_QUESTION_HEADER_RE.test(above)) {
        bodyStart = ruleIdx + 1;
      } else if (above && (KNOWN_DIALOG_HEADER_RE.test(above) || UPPER_DIALOG_HEADER_RE.test(above))) {
        return null;
      } else {
        topCutOff = true;
        bodyStart = ruleIdx + 1;
      }
    } else {
      topCutOff = true;
    }
    if (hasLiveComposerBelow(lines, bodyStart) || hasApprovalOrTrustChrome(lines.slice(bodyStart, bodyEnd), false)) {
      return null;
    }
  } else {
    bottomCutOff = true;
    let lastRuleIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (HORIZONTAL_RULE_RE.test(lines[i]!)) { lastRuleIdx = i; break; }
    }
    let hasAnchoredQuestionHeader = false;
    if (lastRuleIdx >= 0) {
      const above = findHeaderAboveRule(lines, lastRuleIdx);
      if (above && AGY_QUESTION_HEADER_RE.test(above)) hasAnchoredQuestionHeader = true;
      else if (above && (KNOWN_DIALOG_HEADER_RE.test(above) || UPPER_DIALOG_HEADER_RE.test(above))) return null;
      bodyStart = lastRuleIdx + 1;
    } else {
      topCutOff = true;
    }

    let end = lines.length;
    let strippedStatus = 0;
    while (end > bodyStart && strippedStatus < 2) {
      const tail = lines[end - 1]!;
      if (!tail.trim()) { end -= 1; continue; }
      if (isAgyBottomStatusLine(tail)) { end -= 1; strippedStatus += 1; continue; }
      break;
    }
    bodyEnd = end;

    const fullTail = lines.slice(bodyStart);
    if (
      hasLiveComposerBelow(lines, bodyStart) ||
      fullTail.some((l) => AGY_IDLE_SHORTCUTS_RE.test(l)) ||
      fullTail.slice(-4).some((l) => AGY_PANEL_CHROME_RE.test(l)) ||
      hasApprovalOrTrustChrome(lastRuleIdx < 0 ? lines : fullTail, true)
    ) return null;

    if (!hasAnchoredQuestionHeader) {
      let titleLineIdx = -1;
      for (let i = bodyStart; i < bodyEnd; i++) {
        if (parseQuestionTitleLine(lines[i]!)) { titleLineIdx = i; break; }
      }
      if (titleLineIdx < 0 || lines.slice(titleLineIdx + 1, bodyEnd).some((l) => CONVERSATION_BULLET_RE.test(l))) {
        return null;
      }
      topCutOff = true;
    }
  }

  const footerText = footer?.text ?? "";
  let multiQuestion = AGY_MULTI_QUESTION_FOOTER_RE.test(footerText);
  let multiSelect = AGY_MULTI_SELECT_FOOTER_RE.test(footerText);
  const writeInActive = AGY_WRITE_IN_FOOTER_RE.test(footerText);

  let questionIndex: number | null = null;
  let questionTotal: number | null = null;
  const questionLines: string[] = [];
  const rawOptions: Array<{
    index: number; textParts: string[]; highlighted: boolean; checked?: boolean; synthetic: boolean;
  }> = [];
  let truncated = topCutOff || bottomCutOff;
  let cursorCount = 0;

  for (let i = bodyStart; i < bodyEnd; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (MORE_OPTIONS_RE.test(raw) || SCROLL_OVERFLOW_INDICATOR_RE.test(raw)) { truncated = true; continue; }

    if (rawOptions.length === 0) {
      const title = parseQuestionTitleLine(raw);
      if (title) {
        questionIndex = title.cur;
        questionTotal = title.tot;
        if (title.tot > 1) multiQuestion = true;
        questionLines.length = 0;
        if (title.rest) questionLines.push(title.rest);
        continue;
      }
    }

    const optMatch = NUMBERED_OPTION_RE.exec(raw);
    if (optMatch) {
      const marker = optMatch[1];
      const index = Number.parseInt(optMatch[2]!, 10);
      let rest = optMatch[3]!.trim();
      let checked: boolean | undefined;
      if (marker === "↑" || marker === "↓") truncated = true;
      const highlighted = Boolean(marker && marker !== "↑" && marker !== "↓");
      if (highlighted) cursorCount += 1;
      const cbMatch = CHECKBOX_PREFIX_RE.exec(rest);
      if (cbMatch) { multiSelect = true; checked = cbMatch[1] !== " "; rest = cbMatch[2]!.trim(); }
      const synthetic = isSyntheticAgyQuestionOptionLabel(rest) || (highlighted && writeInActive);
      rawOptions.push({ index, textParts: rest ? [rest] : [], highlighted, ...(checked !== undefined ? { checked } : {}), synthetic });
      continue;
    }

    if (rawOptions.length === 0) questionLines.push(trimmed);
    else if (/^\s{2,}\S/.test(raw)) rawOptions[rawOptions.length - 1]!.textParts.push(trimmed);
  }

  const options: ParsedAgyQuestionOption[] = rawOptions.map((entry) => {
    const joined = entry.textParts.join(" ").trim();
    const synthetic = entry.synthetic || isSyntheticAgyQuestionOptionLabel(joined);
    const { label, description } = splitOptionLabelAndDescription(joined, synthetic);
    return {
      index: entry.index, label, ...(description ? { description } : {}),
      highlighted: entry.highlighted, ...(entry.checked !== undefined ? { checked: entry.checked } : {}), synthetic,
    };
  });

  if (options.length === 0 || options.some((opt, idx) => opt.index !== idx + 1)) truncated = true;

  const header =
    questionIndex !== null && questionTotal !== null && questionTotal > 1 ? `Question ${questionIndex}/${questionTotal}` : "Question";
  const question = questionLines.join(" ").replace(/\s+/g, " ").trim() || header;
  const highlightedOpt = cursorCount === 1 ? (options.find((opt) => opt.highlighted) ?? null) : null;
  const optionsKey = hashFields(
    options.map((opt) => [opt.index, norm(opt.label), norm(opt.description ?? ""), opt.synthetic, opt.checked !== undefined]),
  );
  const key = hashFields(["agy-question", norm(header), norm(question), questionIndex, questionTotal, multiQuestion, multiSelect, optionsKey]);

  return {
    header, question, questionIndex, questionTotal, options, multiQuestion, multiSelect,
    highlightedIndex: highlightedOpt?.index ?? null, ambiguousCursor: cursorCount > 1,
    cursorOnSynthetic: Boolean(highlightedOpt?.synthetic), truncated,
    ...(truncated ? { truncationReason: "screen_cutoff" as const } : {}), key, optionsKey,
  };
}

/** True when `screenText` displays a live Antigravity (`agy`) interactive question dialog. */
export function hasAgyQuestionDialogOnScreen(screenText: string): boolean {
  return parseAgyQuestionDialog(screenText) !== null;
}
