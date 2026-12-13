import { createHash } from "node:crypto";
import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import { remoteHostOf } from "../../shared/remote.js";
import { sleep as defaultSleep } from "../backend/async.js";
import {
  APPROVAL_PROMPT_TITLE_RE,
  APPROVAL_SPINNER_GLYPHS_RE,
  DASHED_DIVIDER_RE,
  KNOWN_DIALOG_HEADER_RE,
  SCROLL_OVERFLOW_INDICATOR_RE,
  collectUpperDialogContext,
  isApprovalDialogScreenCutOff,
  isSelfContainedBelowBodyDialog,
  locateApprovalDialog,
  type UpperDialogContext,
} from "../backend/approval-anchor.js";
import { hashGuardedScreen } from "../backend/guarded-write.js";
import { liveForegroundPids } from "../backend/hook-store.js";
import {
  AgentInfoSchema,
  GuardedSendKeysResultSchema,
  PaneProcessInfoResultSchema,
  PaneReadResultSchema,
  type GuardedSendKeysResult,
} from "../backend/protocol.js";
import { stripAnsi } from "../backend/shell-quote.js";
import {
  BOX_BOTTOM_BORDER_RE,
  BOX_TOP_BORDER_RE,
  grantsBeyondOnce,
  hasMatchingBoxBottom,
  inferApprovalHarness,
  isDialogBoundary,
  isFooterOrStatusLine,
  parseHarnessApprovalOptions,
  trustDialogKind,
  type ApprovalHarnessId,
} from "./approval-options.js";
import type {
  ApprovalAllowScope,
  ApprovalContext,
  ApprovalOptionDescriptor,
  ApprovalOptionScope,
  ApprovalSnapshot,
  ConfigTarget,
  Decision,
  DecisionRecord,
  HarnessAdapter,
  HarnessHostContext,
  PendingApproval,
  ResolveResult,
} from "./types.js";

const MAX_DIALOG_LINES = 15;
const MAX_DIALOG_CHARS = 1200;
const MAX_TRACKED_SESSIONS = 64;
const MAX_RETAINED_OUTCOMES = 32;
/** Poll intervals while verifying that arrow navigation moved the cursor to the workspace-trust option. */
const WORKSPACE_TRUST_NAV_SETTLE_DELAYS_MS = [80, 120, 200, 300] as const;
/** Strictly bounded wait delays (max 120 ms total) before first card emission ONLY when local hooks are installed and none arrived yet. */
export const DEFAULT_HOOK_ARRIVAL_WAIT_DELAYS_MS = [40, 40, 40] as const;
/** Minimum non-whitespace visible characters required to accept a contiguous suffix match on a cut-off dialog. */
const MIN_CUTOFF_SUFFIX_NON_WS_CHARS = 6;
const COMMAND_HEADER_RE = /^(?:command|bash command|shell command|run command)$/i;
const NON_COMMAND_QUESTION_RE =
  /\b(?:create|edit|write|make (?:this|these) edits?|modify|overwrite|delete file|read file|fetch|trust)\b/i;
const COMMAND_QUESTION_RE =
  /\b(?:run (?:this|the following) command|allow (?:this )?(?:\S+ )?command|execute (?:this|the following) command)\b[^?\n]*\?/i;
const FOLLOWUP_QUESTION_RE = /^(?:run|execute|allow|proceed|do you|would you)\b.*\?$/i;
const REQUESTING_INLINE_TARGET_RE = /requesting permission(?:\s+for)?:\s*(.+)$/i;
const PATH_LINE_RE = /^\s*(?:~\/|\/|[A-Za-z]:\\)/;
const PROMPT_TITLE_RE = APPROVAL_PROMPT_TITLE_RE;
/** Selection cursor drawn in front of the highlighted option by Claude Code (❯), Codex (›) and Antigravity (>). */
const CURSOR_MARKER_RE = /^\s*[❯›>▶➤→]\s*/;
const NUMBERED_OPTION_RE = /^\s*(?:[❯›>▶➤→]\s*)?\d+[.)]\s+\S/;
const SPINNER_STATUS_LINE_RE = /^\s*[\u2800-\u28FF◐◓◑◒✢✳✶✻✽]\s+\S/;
/** A highlighted option Allow may confirm: a one-time yes. ("trust" is never one-time: trusting is saved.) */
const ONE_TIME_ALLOW_RE = /^(?:yes|allow|approve|proceed|run|confirm|ok)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i;

export type DialogTruncationReason = "screen_cutoff" | "card_truncated";

/** Visible command excerpt extracted from a recognised shell/command approval dialog for strict hook matching. */
export interface ParsedCommandCandidate {
  readonly header: string | null;
  readonly visibleLines: readonly string[];
}

export interface ParsedDialog {
  /** Card title: `<label>: <question>` or the generic fallback. */
  title: string;
  /** Raw question line anchored on screen (empty when unrecognised). */
  titleLine?: string;
  /** Dialog excerpt anchored on the prompt question (context above + options below, without TUI footer/status noise). */
  preview: string;
  /** Dialog excerpt without raw option lines, used as card `reason` when structured `options` are rendered separately. */
  contextPreview: string;
  /** Structured Paseo tool call detail extracted from the dialog, when available. */
  detail?: ProviderToolCallDetail;
  /** Hash of `preview`; changes on every redraw (spinner, footer). */
  fingerprint: string;
  /**
   * Stable identity of the decision being asked: the question plus the context the TUI draws next to it
   * (the command / file above it, or below it until the first option), with cursors and spinners removed.
   * `null` when no recognisable question is visible, or the visible one is not credibly the live dialog (#215).
   */
  key: string | null;
  /** Label of the uniquely selected option (numbering stripped), or `null` when none or multiple cursor lines are visible. */
  highlighted: string | null;
  /** Structured TUI options parsed by the harness-specific parser (empty when unrecognized or unknown harness). */
  options: ApprovalOptionDescriptor[];
  /** Uniquely highlighted option descriptor, or `null` when none or ambiguous. */
  highlightedOption: ApprovalOptionDescriptor | null;
  /** True when the dialog is cut off on screen or truncated to fit the card (Allow must be refused with zero keys sent). */
  truncated: boolean;
  /** Why the dialog content is incomplete when `truncated` is true. */
  truncationReason?: DialogTruncationReason;
  /** True when the dialog itself was cut off on the terminal screen (`truncationReason === "screen_cutoff"`). */
  screenCutOff?: boolean;
  /** Extracted visible command lines when this dialog is a shell/command approval candidate; `null` otherwise. */
  commandCandidate?: ParsedCommandCandidate | null;
}

/** Query passed to an optional agent-neutral hook detail source during approval snapshot and Allow re-verification. */
export interface HookApprovalDetailQuery {
  readonly paneId: string;
  readonly terminalId: string;
  readonly target: ConfigTarget;
  readonly livePids: ReadonlySet<number>;
  readonly host?: HarnessHostContext;
  readonly signal?: AbortSignal;
}

/** Validated single pending hook command record returned by a {@link TuiApprovalHookDetailSource}. */
export interface HookApprovalDetailMatch {
  /** Opaque stable identifier of the matched hook record (for exact Allow re-verification). */
  readonly recordId: string;
  /** Tool name reported by the hook record (e.g. `"Bash"`). */
  readonly toolName: string;
  /** Raw unsanitized command string from the hook record. */
  readonly command: string;
  /** Optional hook event timestamp in Unix epoch milliseconds. */
  readonly ts?: number;
}

export type HookApprovalDetailLookupResult =
  | { readonly status: "matched"; readonly detail: HookApprovalDetailMatch }
  | { readonly status: "none"; readonly hooksInstalled: boolean }
  | { readonly status: "ambiguous" | "unavailable" };

/**
 * Optional agent-neutral hook detail provider injected into {@link createTuiApprovalSupport}.
 * Strictly improves card display only — never grants or relaxes approval authority.
 */
export interface TuiApprovalHookDetailSource {
  readPendingCommand(query: HookApprovalDetailQuery): Promise<HookApprovalDetailLookupResult>;
}

function normalizeKeyLine(line: string): string {
  return line
    .replace(APPROVAL_SPINNER_GLYPHS_RE, "")
    .replace(CURSOR_MARKER_RE, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function hashPreview(preview: string, label: string): string {
  return createHash("sha256")
    .update(preview || label)
    .digest("hex")
    .slice(0, 16);
}

function truncateHead(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  return maxChars > 1 ? `${text.slice(0, maxChars - 1)}…` : text.slice(0, maxChars);
}

function isDangerousFormatCode(code: number): boolean {
  return (
    code === 0x061c || // ARABIC LETTER MARK
    (code >= 0x200b && code <= 0x200f) || // ZWSP, ZWNJ, ZWJ, LRM, RLM
    (code >= 0x2028 && code <= 0x202e) || // LS, PS, LRE, RLE, PDF, LRO, RLO
    code === 0x2060 || // WORD JOINER
    (code >= 0x2066 && code <= 0x2069) || // LRI, RLI, FSI, PDI
    code === 0xfeff // BOM / ZWNBSP
  );
}

/**
 * Render a raw hook-sourced command safely for card display.
 *
 * Commands from hook records bypass terminal rendering, so every C0 control (except `\n` and `\t`,
 * normalizing `\r\n` -> `\n` while visibly escaping bare `\r`), DEL (`0x7f`), 8-bit C1 control
 * (`U+0080..U+009F`, neutralizing CSI/OSC/ESC sequences), Unicode bidirectional control / zero-width
 * spoofing codepoints (`U+061C`, `U+200B..U+200F`, `U+2028..U+202E`, `U+2060`, `U+2066..U+2069`,
 * `U+FEFF`), and lone UTF-16 surrogates are converted to explicit visible escapes.
 */
export function sanitizeHookCommand(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n");
  let out = "";
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    if (code === 0x0a || code === 0x09) {
      out += normalized[i]!;
      continue;
    }
    if (code === 0x0d) {
      out += "\\r";
      continue;
    }
    if (code < 0x20 || code === 0x7f) {
      out += `\\x${code.toString(16).padStart(2, "0")}`;
      continue;
    }
    if ((code >= 0x80 && code <= 0x9f) || isDangerousFormatCode(code)) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < normalized.length ? normalized.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += normalized[i]! + normalized[i + 1]!;
        i += 1;
      } else {
        out += `\\u${code.toString(16).padStart(4, "0")}`;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
      continue;
    }
    out += normalized[i]!;
  }
  return out;
}

function safeHeadEnd(text: string, limit: number): number {
  let end = Math.min(text.length, Math.max(0, limit));
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return end;
}

function safeTailStart(text: string, limit: number): number {
  let start = Math.max(0, text.length - Math.max(0, limit));
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  }
  return start;
}

function formatOmissionMarker(omitted: string): string {
  let omittedLines = 0;
  for (let i = 0; i < omitted.length; i++) {
    if (omitted.charCodeAt(i) === 0x0a) omittedLines += 1;
  }
  return omittedLines > 0
    ? `\n… [${omitted.length} chars, ${omittedLines} lines omitted] …\n`
    : `\n… [${omitted.length} chars omitted] …\n`;
}

/**
 * Format a sanitized command to fit within `maxChars` by showing BOTH head (beginning) and tail
 * (ending) alongside an explicit count of omitted characters (and lines when multiline).
 */
export function formatHeadTailCommand(
  sanitized: string,
  maxChars: number = MAX_DIALOG_CHARS,
): { text: string; truncated: boolean } {
  if (sanitized.length <= maxChars) return { text: sanitized, truncated: false };
  if (maxChars <= 3) return { text: sanitized.slice(0, safeHeadEnd(sanitized, maxChars)), truncated: true };

  const multiline = sanitized.includes("\n");
  let markerReserve = formatOmissionMarker(sanitized).length;
  for (let attempt = 0; attempt < 4; attempt++) {
    const avail = maxChars - markerReserve;
    if (avail < 4) break;
    const headBudget = Math.ceil(avail / 2);
    const tailBudget = avail - headBudget;

    let headEnd = safeHeadEnd(sanitized, headBudget);
    let tailStart = safeTailStart(sanitized, tailBudget);
    if (multiline) {
      const minHead = Math.floor(headBudget * 0.6);
      const nlHead = sanitized.lastIndexOf("\n", headEnd);
      if (nlHead >= minHead) headEnd = nlHead;

      const maxTailStart = sanitized.length - Math.floor(tailBudget * 0.6);
      const nlTail = sanitized.indexOf("\n", tailStart);
      if (nlTail >= 0 && nlTail + 1 <= maxTailStart) tailStart = nlTail + 1;
    }

    if (tailStart <= headEnd) {
      headEnd = safeHeadEnd(sanitized, headBudget);
      tailStart = safeTailStart(sanitized, tailBudget);
      if (tailStart <= headEnd) return { text: sanitized, truncated: false };
    }

    const omitted = sanitized.slice(headEnd, tailStart);
    const marker = formatOmissionMarker(omitted);
    const candidate = `${sanitized.slice(0, headEnd)}${marker}${sanitized.slice(tailStart)}`;
    if (candidate.length <= maxChars) {
      return { text: candidate, truncated: true };
    }
    markerReserve = Math.max(markerReserve + (candidate.length - maxChars), marker.length);
  }

  const compactMarker = "\n…\n";
  const keep = Math.max(0, maxChars - compactMarker.length);
  const headEnd = safeHeadEnd(sanitized, Math.ceil(keep / 2));
  const tailStart = safeTailStart(sanitized, keep - headEnd);
  return {
    text: `${sanitized.slice(0, headEnd)}${compactMarker}${sanitized.slice(tailStart)}`,
    truncated: true,
  };
}

function stripCommandBoxBorders(rawLines: readonly string[]): string[] {
  const nonEmpty = rawLines.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return [];
  let lines = [...nonEmpty];
  if (lines.every((line) => /^\s*[│┃║](?: |$|$)/.test(line) || /^\s*[│┃║]\s*$/.test(line))) {
    lines = lines.map((line) => line.replace(/^\s*[│┃║] ?/, ""));
  }
  const stillNonEmpty = lines.filter((line) => line.trim().length > 0);
  if (stillNonEmpty.length > 0 && stillNonEmpty.every((line) => /(?:^| )[│┃║]\s*$/.test(line))) {
    lines = lines.map((line) => line.replace(/ ?[│┃║]\s*$/, ""));
  }
  return lines.map((line) => line.trim()).filter(Boolean);
}

function extractCommandCandidate(
  upper: UpperDialogContext,
  titleLine: string,
  below: readonly string[],
  screenCutOff: boolean,
): ParsedCommandCandidate | null {
  if (trustDialogKind(titleLine) !== null) return null;
  const upperHeader = upper.upperLines[0]?.trim() ?? "";
  const dialogHeader =
    (upper.headerAboveDivider && KNOWN_DIALOG_HEADER_RE.test(upper.headerAboveDivider) ? upper.headerAboveDivider : null) ??
    (KNOWN_DIALOG_HEADER_RE.test(upperHeader) ? upperHeader : null);
  const isCommandHeader = dialogHeader !== null && COMMAND_HEADER_RE.test(dialogHeader);
  const isNonCommandHeader = dialogHeader !== null && !isCommandHeader;
  if (isNonCommandHeader) return null;
  if (!isCommandHeader && NON_COMMAND_QUESTION_RE.test(titleLine)) return null;

  const recentUpper = upper.upperLines.slice(-3);
  const isCommandQuestion =
    COMMAND_QUESTION_RE.test(titleLine) ||
    below.some((line) => COMMAND_QUESTION_RE.test(line)) ||
    recentUpper.some((line) => COMMAND_QUESTION_RE.test(line));
  if (!isCommandHeader && !isCommandQuestion && !screenCutOff) return null;

  const dividerIndices: number[] = [];
  for (let i = 0; i < upper.upperRawLines.length; i++) {
    if (DASHED_DIVIDER_RE.test(upper.upperRawLines[i]!)) dividerIndices.push(i);
  }

  let rawLines: string[] = [];
  if (dividerIndices.length >= 2) {
    const start = dividerIndices[dividerIndices.length - 2]!;
    const end = dividerIndices[dividerIndices.length - 1]!;
    rawLines = upper.upperRawLines.slice(start + 1, end);
  } else if (dividerIndices.length === 1 && screenCutOff) {
    rawLines = upper.upperRawLines.slice(0, dividerIndices[0]!);
  } else if (below.length > 0) {
    const fromBelow = extractCommandFromBelow(below);
    if (fromBelow) rawLines = fromBelow.split("\n");
  } else if (isCommandHeader) {
    rawLines = (COMMAND_HEADER_RE.test(upperHeader) ? upper.upperLines.slice(1) : upper.upperLines).filter(
      (line) => !/^reason:/i.test(line.trim()),
    );
  } else if (screenCutOff) {
    rawLines = [...upper.upperLines];
  }

  const visibleLines = stripCommandBoxBorders(rawLines);
  if (visibleLines.length === 0) return null;
  return { header: isCommandHeader ? dialogHeader : null, visibleLines };
}

/**
 * Strictly verify that a hook record's raw command matches the command currently visible on screen.
 *
 * - Strips ANSI SGR/CSI/OSC escapes from `rawCommand` only for comparison against `strip_ansi: true`
 *   screen captures (bare `\r` is preserved so CR spoofing fails closed).
 * - Matches backwards in O(N) time (zero regex backtracking) across box-border-stripped visible lines,
 *   tolerating horizontal tab expansion within a line and terminal soft-wrap / hard-newline joins
 *   (`[ \t\n]*`) between consecutive visible lines.
 * - When the dialog is NOT cut off (`!dialog.screenCutOff`), the visible lines must match the ENTIRE
 *   command from start to end.
 * - When the dialog IS cut off (`dialog.screenCutOff`), the visible lines must match a CONTIGUOUS SUFFIX
 *   ending at the end of the command, with at least {@link MIN_CUTOFF_SUFFIX_NON_WS_CHARS} visible
 *   non-whitespace characters (unless the full command itself matched).
 */
export function matchesHookCommandOnScreen(dialog: ParsedDialog, rawCommand: string): boolean {
  if (dialog.key === null || !dialog.commandCandidate) return false;
  if (typeof rawCommand !== "string") return false;
  const cmdNorm = stripAnsi(rawCommand).replace(/\r\n/g, "\n").trim();
  if (!cmdNorm) return false;
  const lines = dialog.commandCandidate.visibleLines;
  if (lines.length === 0) return false;

  let cIdx = cmdNorm.length - 1;
  let matchedNonWs = 0;

  for (let li = lines.length - 1; li >= 0; li--) {
    const line = lines[li]!;
    let si = line.length - 1;
    while (si >= 0) {
      const ch = line[si]!;
      if (ch === " " || ch === "\t") {
        while (si >= 0 && (line[si] === " " || line[si] === "\t")) si -= 1;
        if (cIdx < 0 || (cmdNorm[cIdx] !== " " && cmdNorm[cIdx] !== "\t")) return false;
        while (cIdx >= 0 && (cmdNorm[cIdx] === " " || cmdNorm[cIdx] === "\t")) cIdx -= 1;
      } else {
        if (cIdx < 0 || cmdNorm[cIdx] !== ch) return false;
        si -= 1;
        cIdx -= 1;
        matchedNonWs += 1;
      }
    }
    if (li > 0) {
      while (cIdx >= 0 && (cmdNorm[cIdx] === " " || cmdNorm[cIdx] === "\t" || cmdNorm[cIdx] === "\n")) {
        cIdx -= 1;
      }
    }
  }

  if (cIdx === -1) return true;
  if (!dialog.screenCutOff) return false;
  return matchedNonWs >= MIN_CUTOFF_SUFFIX_NON_WS_CHARS;
}

function buildLowerPreview(
  lowerLines: readonly string[],
  firstOptionIdx: number,
  maxChars: number,
): { text: string; truncated: boolean } {
  const full = lowerLines.join("\n");
  if (full.length <= maxChars) return { text: full, truncated: false };

  if (firstOptionIdx > 1) {
    const optionCap = Math.floor(maxChars / 2);
    const keptOptions: string[] = [];
    let optLen = 0;
    for (let i = firstOptionIdx; i < lowerLines.length; i++) {
      const line = lowerLines[i]!;
      const cost = keptOptions.length === 0 ? line.length : line.length + 1;
      if (optLen + cost > optionCap) {
        if (keptOptions.length === 0) keptOptions.push(truncateHead(line, optionCap));
        break;
      }
      keptOptions.push(line);
      optLen += cost;
    }
    const optionsPart = keptOptions.join("\n");
    const headBudget = maxChars - optionsPart.length - 3; // "\n…\n"
    if (headBudget > 0) {
      const keptHead: string[] = [];
      let headLen = 0;
      for (let i = 0; i < firstOptionIdx; i++) {
        const line = lowerLines[i]!;
        const cost = keptHead.length === 0 ? line.length : line.length + 1;
        if (headLen + cost > headBudget) {
          const left = headBudget - headLen - (keptHead.length === 0 ? 0 : 1);
          if (keptHead.length === 0 || left > 1) keptHead.push(truncateHead(line, Math.max(left, 0)));
          break;
        }
        keptHead.push(line);
        headLen += cost;
      }
      if (keptHead.length > 0) {
        return { text: `${keptHead.join("\n")}\n…\n${optionsPart}`, truncated: true };
      }
    }
  }

  const kept: string[] = [];
  let len = 0;
  for (const line of lowerLines) {
    const cost = kept.length === 0 ? line.length : line.length + 1;
    if (len + cost > maxChars) {
      const left = maxChars - len - (kept.length === 0 ? 0 : 1);
      if (kept.length === 0 || left > 1) kept.push(truncateHead(line, Math.max(left, 0)));
      break;
    }
    kept.push(line);
    len += cost;
  }
  return { text: kept.join("\n"), truncated: true };
}

function formatDialogTitle(label: string, questionLine: string, below: readonly string[]): string {
  const matched = questionLine.match(PROMPT_TITLE_RE)![0].trim();
  let question = matched;
  if (question.endsWith(":")) {
    const target = below.find((line) => !FOLLOWUP_QUESTION_RE.test(line.trim()))?.trim().replace(/\s+/g, " ");
    if (target) {
      question = `${question} ${target}`;
    } else {
      question = question.replace(/(?:\s+for)?\s*:+\s*$/, "").trim() || matched;
    }
  }
  return `${label}: ${truncateHead(question, 100)}`;
}

function optionLineMatchesDescriptor(line: string, opt: ApprovalOptionDescriptor): boolean {
  const normalizedOpt = opt.label.trim().toLowerCase();
  if (!normalizedOpt) return false;
  const stripped = line
    .replace(CURSOR_MARKER_RE, "")
    .replace(/^\s*\d+[.)]\s+/, "")
    .trim()
    .toLowerCase();
  if (!stripped) return false;
  return stripped === normalizedOpt || normalizedOpt.startsWith(`${stripped} `);
}

function findOptionStartIdx(
  lowerLines: readonly string[],
  firstOptionIdx: number,
  options: readonly ApprovalOptionDescriptor[],
): number {
  if (options.length === 0) return lowerLines.length;
  // Match `options` bottom-up as a subsequence of `lowerLines` so an earlier ordered list inside a
  // command/diff preview (e.g. `1. Step one`, `2. Step two`) does not truncate `effectiveBelow`,
  // `detail.command`, `contextPreview`, or `dialog.key`.
  let optIdx = options.length - 1;
  for (let i = lowerLines.length - 1; i >= 1; i--) {
    if (optionLineMatchesDescriptor(lowerLines[i]!, options[optIdx]!)) {
      if (optIdx === 0) return i;
      optIdx -= 1;
    }
  }
  let startIdx = firstOptionIdx >= 0 ? firstOptionIdx : lowerLines.length;
  const optionLabels = new Set(options.map((opt) => opt.label.trim().toLowerCase()));
  while (startIdx > 1) {
    const prev = lowerLines[startIdx - 1]!.trim().toLowerCase();
    if (!optionLabels.has(prev)) break;
    startIdx -= 1;
  }
  return startIdx;
}

function extractDashedBlock(upperRawLines: readonly string[]): string | null {
  const dividerIndices: number[] = [];
  for (let i = 0; i < upperRawLines.length; i++) {
    if (DASHED_DIVIDER_RE.test(upperRawLines[i]!)) dividerIndices.push(i);
  }
  if (dividerIndices.length < 2) return null;
  const start = dividerIndices[dividerIndices.length - 2]!;
  const end = dividerIndices[dividerIndices.length - 1]!;
  const body = upperRawLines
    .slice(start + 1, end)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
  return body || null;
}

function extractCommandFromBelow(below: readonly string[]): string | null {
  const dollarIdx = below.findIndex((line) => /^\s*\$\s+\S/.test(line));
  if (dollarIdx >= 0) {
    const cmdLines: string[] = [below[dollarIdx]!.replace(/^\s*\$\s+/, "").trimEnd()];
    for (let i = dollarIdx + 1; i < below.length; i++) {
      const line = below[i]!;
      if (FOLLOWUP_QUESTION_RE.test(line.trim())) break;
      cmdLines.push(line.trim());
    }
    const cmd = cmdLines.join("\n").trim();
    return cmd || null;
  }
  const targetLines: string[] = [];
  for (const line of below) {
    const trimmed = line.trim();
    if (!trimmed || FOLLOWUP_QUESTION_RE.test(trimmed)) break;
    targetLines.push(trimmed);
  }
  return targetLines.length > 0 ? targetLines.join("\n") : null;
}

function extractDialogDetail(
  upper: UpperDialogContext,
  questionLine: string,
  below: readonly string[],
  contextPreview: string,
): { detail?: ProviderToolCallDetail; truncated: boolean } {
  const upperHeader = upper.upperLines[0]?.trim() ?? "";
  const dialogHeader =
    (upper.headerAboveDivider && KNOWN_DIALOG_HEADER_RE.test(upper.headerAboveDivider) ? upper.headerAboveDivider : null) ??
    (KNOWN_DIALOG_HEADER_RE.test(upperHeader) ? upperHeader : null);
  const isCommandHeader = dialogHeader !== null && COMMAND_HEADER_RE.test(dialogHeader);
  const isNonCommandHeader = dialogHeader !== null && !isCommandHeader;
  const recentUpper = upper.upperLines.slice(-3);
  const isCommandQuestion =
    !isNonCommandHeader &&
    (COMMAND_QUESTION_RE.test(questionLine) ||
      below.some((line) => COMMAND_QUESTION_RE.test(line)) ||
      recentUpper.some((line) => COMMAND_QUESTION_RE.test(line)));

  if (isCommandHeader || isCommandQuestion) {
    let command: string | null = null;
    if (below.length > 0) {
      command = extractCommandFromBelow(below);
    }
    if (!command) {
      const inlineMatch = questionLine.match(REQUESTING_INLINE_TARGET_RE);
      if (inlineMatch?.[1]?.trim()) {
        command = inlineMatch[1].trim();
      }
    }
    if (!command && isCommandHeader) {
      command = extractDashedBlock(upper.upperRawLines);
      if (!command) {
        const bodyLines = (COMMAND_HEADER_RE.test(upperHeader) ? upper.upperLines.slice(1) : upper.upperLines)
          .map((line) => line.trim())
          .filter((line) => line.length > 0 && !/^reason:/i.test(line));
        if (bodyLines.length > 0) {
          command = bodyLines.join("\n");
        }
      }
    }
    if (command) {
      return {
        detail: { type: "shell", command: truncateHead(command, MAX_DIALOG_CHARS) },
        truncated: command.length > MAX_DIALOG_CHARS,
      };
    }
  }

  const trustKind = trustDialogKind(questionLine);
  if (trustKind !== null) {
    const pathLine = [...upper.upperLines, ...below].find((line) => PATH_LINE_RE.test(line))?.trim();
    const text = pathLine || questionLine.trim();
    return {
      detail: {
        type: "plain_text",
        label: trustKind === "workspace" ? "Workspace trust" : "Trust request",
        text: truncateHead(text, MAX_DIALOG_CHARS),
      },
      truncated: text.length > MAX_DIALOG_CHARS,
    };
  }

  if (dialogHeader) {
    const bodyFromBelow = below
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !FOLLOWUP_QUESTION_RE.test(line));
    const bodyFromUpper = (upperHeader === dialogHeader ? upper.upperLines.slice(1) : upper.upperLines)
      .map((line) => line.trim())
      .filter(Boolean);
    const text = (bodyFromBelow.length > 0 ? bodyFromBelow : bodyFromUpper).join("\n") || questionLine.trim();
    return {
      detail: {
        type: "plain_text",
        label: dialogHeader,
        text: truncateHead(text, MAX_DIALOG_CHARS),
      },
      truncated: text.length > MAX_DIALOG_CHARS,
    };
  }

  const belowTarget = below
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !FOLLOWUP_QUESTION_RE.test(line))
    .join("\n");
  const fallbackText = belowTarget || contextPreview.trim() || questionLine.trim();
  if (!fallbackText) return { truncated: false };
  return {
    detail: {
      type: "plain_text",
      label: "Approval details",
      text: truncateHead(fallbackText, MAX_DIALOG_CHARS),
    },
    truncated: fallbackText.length > MAX_DIALOG_CHARS,
  };
}

function buildAnchoredPreview(
  upperDialogLines: readonly string[],
  lowerLines: readonly string[],
  firstOptionIdx: number,
): { text: string; truncated: boolean } {
  let upperTotalLen = 0;
  for (let i = upperDialogLines.length - 1; i >= 0 && upperTotalLen < MAX_DIALOG_CHARS; i--) {
    const line = upperDialogLines[i]!;
    upperTotalLen += upperTotalLen === 0 ? line.length : line.length + 1;
  }
  const lowerBudget =
    firstOptionIdx <= 1 && upperTotalLen > 0
      ? Math.max(Math.floor(MAX_DIALOG_CHARS / 2), MAX_DIALOG_CHARS - upperTotalLen - 1)
      : MAX_DIALOG_CHARS;
  const lower = buildLowerPreview(lowerLines, firstOptionIdx, lowerBudget);
  let remaining = MAX_DIALOG_CHARS - lower.text.length - 1;
  const upperLines: string[] = [];
  let upperTruncated = false;
  if (remaining > 0) {
    for (let i = upperDialogLines.length - 1; i >= 0; i--) {
      const line = upperDialogLines[i]!;
      const cost = upperLines.length === 0 ? line.length : line.length + 1;
      if (cost <= remaining) {
        upperLines.unshift(line);
        remaining -= cost;
      } else {
        upperTruncated = true;
        const avail = upperLines.length === 0 ? remaining : remaining - 1;
        if (upperLines.length === 0 || avail > 1) {
          upperLines.unshift(truncateHead(line, avail));
        }
        break;
      }
    }
  } else if (upperDialogLines.length > 0) {
    upperTruncated = true;
  }
  return {
    text: (upperLines.length > 0 ? [...upperLines, lower.text].join("\n") : lower.text).trim(),
    truncated: lower.truncated || upperTruncated,
  };
}

/** Generic card for a screen without a credible live question: shows the bottom of the screen, never approvable. */
function unrecognizedDialog(lines: readonly string[], label: string): ParsedDialog {
  const meaningful = lines.filter((line) => line.trim().length > 0 && !isDialogBoundary(line));
  let preview = meaningful.slice(-MAX_DIALOG_LINES).join("\n").trim();
  if (preview.length > MAX_DIALOG_CHARS) {
    preview = preview.slice(-MAX_DIALOG_CHARS).trimStart();
  }
  return {
    title: `${label} needs approval`,
    preview,
    contextPreview: preview,
    detail: {
      type: "plain_text",
      label: "Terminal approval",
      text: preview || `${label} is waiting for approval in the terminal.`,
    },
    fingerprint: hashPreview(preview, label),
    key: null,
    highlighted: null,
    options: [],
    highlightedOption: null,
    truncated: false,
    screenCutOff: false,
    commandCandidate: null,
  };
}

export function parseDialog(screenText: string, label: string, harness?: ApprovalHarnessId): ParsedDialog {
  const lines = screenText.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trimEnd());

  const anchor = locateApprovalDialog(lines);
  if (!anchor || anchor.verdict === "superseded") return unrecognizedDialog(lines, label);
  const { titleIdx, lowerEnd, lastOptionOrCursorIdx } = anchor;

  const upper = collectUpperDialogContext(lines, titleIdx);
  const lowerLines: string[] = [lines[titleIdx]!];
  const below: string[] = [];
  let inOptions = false;
  let firstOptionIdx = -1;
  let hasLowerScrollIndicator = false;
  let lowerNestedBoxDepth = 0;
  let scanResumeIdx = lowerEnd;
  for (let i = titleIdx + 1; i < lowerEnd; i++) {
    const line = lines[i]!;
    if (isDialogBoundary(line)) {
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
      const isScrollIndicator = SCROLL_OVERFLOW_INDICATOR_RE.test(trimmed);
      if (isScrollIndicator) hasLowerScrollIndicator = true;
      if (i > lastOptionOrCursorIdx) {
        if (isFooterOrStatusLine(line) || isScrollIndicator) {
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
      if (!inOptions) firstOptionIdx = lowerLines.length;
      inOptions = true;
    }
    if (!inOptions && !SCROLL_OVERFLOW_INDICATOR_RE.test(trimmed)) below.push(line);
    lowerLines.push(line);
  }
  for (let i = scanResumeIdx; i < lines.length; i++) {
    if (SCROLL_OVERFLOW_INDICATOR_RE.test(lines[i]!.trim())) {
      hasLowerScrollIndicator = true;
    }
  }
  const resolvedHarness = harness ?? inferApprovalHarness(label);
  const parsedOptions = parseHarnessApprovalOptions(resolvedHarness, lines.slice(titleIdx + 1), {
    questionLine: lines[titleIdx],
  });
  const highlighted = parsedOptions.highlightedOption?.label ?? null;
  const optionStartIdx = findOptionStartIdx(lowerLines, firstOptionIdx, parsedOptions.options);
  const previewFirstOptionIdx = parsedOptions.options.length > 0 ? optionStartIdx : firstOptionIdx;
  const effectiveBelow =
    parsedOptions.options.length > 0
      ? lowerLines.slice(1, optionStartIdx).filter((line) => !SCROLL_OVERFLOW_INDICATOR_RE.test(line.trim()))
      : below;
  const titleLine = lines[titleIdx]!;
  const isBelowBodyDialog = isSelfContainedBelowBodyDialog(titleLine, upper, effectiveBelow.length > 0);
  const screenCutOff = isApprovalDialogScreenCutOff(titleLine, upper, {
    hasBelowContext: effectiveBelow.length > 0,
    hasLowerScrollIndicator,
  });
  let effectiveUpper: UpperDialogContext;
  if (isBelowBodyDialog) {
    effectiveUpper = {
      upperLines: [],
      upperRawLines: [],
      headerAboveDivider: null,
      rawHeaderAboveDivider: null,
      anchoredUpper: false,
      stopReason: upper.stopReason,
      unmatchedDashedDivider: false,
      hasUpperScrollIndicator: false,
    };
  } else if (screenCutOff && upper.stopReason === "unmatched_bottom_border") {
    // Recover visible content above an unmatched closing box border (`╰──╯`) so cut-off boxed
    // dialogs preserve their visible diff/body tail in the card and keep distinct dialog keys.
    const recoveredRaw = lines.slice(0, titleIdx).filter((line) => line.trim().length > 0 && !isDialogBoundary(line));
    effectiveUpper = {
      ...upper,
      upperRawLines: recoveredRaw,
      upperLines: recoveredRaw.filter((line) => !DASHED_DIVIDER_RE.test(line)),
    };
  } else {
    effectiveUpper = upper;
  }
  const previewResult = buildAnchoredPreview(effectiveUpper.upperLines, lowerLines, previewFirstOptionIdx);
  // Too much unexplained text below to be sure this is the live dialog: keep its excerpt in `preview`, but the card
  // (`contextPreview` / `detail`) shows the bottom of the screen and nothing can be approved.
  if (anchor.verdict === "unclear") return { ...unrecognizedDialog(lines, label), preview: previewResult.text };
  const contextPreviewResult =
    parsedOptions.options.length > 0
      ? buildAnchoredPreview(effectiveUpper.upperLines, lowerLines.slice(0, optionStartIdx), -1)
      : previewResult;
  const detailResult = extractDialogDetail(effectiveUpper, titleLine, effectiveBelow, contextPreviewResult.text);
  const commandCandidate = extractCommandCandidate(effectiveUpper, titleLine, effectiveBelow, screenCutOff);
  const cardTruncated = contextPreviewResult.truncated || detailResult.truncated;
  const truncated = screenCutOff || cardTruncated;
  const truncationReason: DialogTruncationReason | undefined = screenCutOff
    ? "screen_cutoff"
    : cardTruncated
      ? "card_truncated"
      : undefined;
  const fingerprint = hashPreview(previewResult.text, label);
  const key = [...effectiveUpper.upperLines, titleLine, ...effectiveBelow].map(normalizeKeyLine).filter(Boolean).join("\n");
  return {
    title: formatDialogTitle(label, titleLine, effectiveBelow),
    titleLine: titleLine.trim(),
    preview: previewResult.text,
    contextPreview: contextPreviewResult.text,
    ...(detailResult.detail ? { detail: detailResult.detail } : {}),
    fingerprint,
    key,
    highlighted,
    options: parsedOptions.options,
    highlightedOption: parsedOptions.highlightedOption,
    truncated,
    ...(truncationReason ? { truncationReason } : {}),
    screenCutOff,
    commandCandidate,
  };
}

/** True when `option` is a one-time approval (never "always" / "don't ask again" / "for this session" / "trust"). */
export function isOneTimeAllowOption(option: string | null): boolean {
  if (!option) return false;
  const text = option.trim();
  return ONE_TIME_ALLOW_RE.test(text) && !grantsBeyondOnce(text);
}

function isConfirmableOnceOption(opt: ApprovalOptionDescriptor | null | undefined): boolean {
  return Boolean(opt && opt.scope === "once" && !opt.readOnly && isOneTimeAllowOption(opt.label));
}

function isWorkspaceTrustOption(opt: ApprovalOptionDescriptor | null | undefined): boolean {
  return opt?.workspaceTrust === true && opt.scope === "persistent" && !opt.readOnly;
}

/**
 * Determine what the card's Allow button may confirm across all parsed options of a dialog:
 * - `"once"` when a confirmable one-time allow option exists (and no workspace-trust option)
 * - `"trust"` when a workspace-trust option exists (and no confirmable one-time option)
 * - `"none"` when the dialog is unrecognised, cut off / truncated, ambiguous (both once and trust), or has no confirmable allow option
 */
export function computeAllowScope(dialog: ParsedDialog): ApprovalAllowScope {
  if (dialog.key === null || dialog.truncated) return "none";
  const hasOnce = dialog.options.some((opt) => isConfirmableOnceOption(opt));
  const hasTrust = dialog.options.some((opt) => isWorkspaceTrustOption(opt));
  if (hasOnce && hasTrust) return "none";
  if (hasTrust) return "trust";
  if (hasOnce) return "once";
  return "none";
}

/**
 * When a workspace-trust dialog defaults the cursor to a deny option (e.g. Claude Code 2.1.x puts `❯ No, exit`
 * above `Yes, I trust this folder`), Allow may move the cursor to the single exact workspace-trust option,
 * verify on screen that it became highlighted, and only then confirm with Enter.
 */
function findNavigableWorkspaceTrustTarget(
  options: readonly ApprovalOptionDescriptor[],
  selected: ApprovalOptionDescriptor,
): { target: ApprovalOptionDescriptor; navKeys: string[] } | null {
  if (selected.scope !== "deny") return null;
  const trustOptions = options.filter((opt) => isWorkspaceTrustOption(opt));
  if (trustOptions.length !== 1) return null;
  const target = trustOptions[0]!;
  const fromIdx = options.indexOf(selected);
  const toIdx = options.indexOf(target);
  if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return null;
  const key = toIdx > fromIdx ? "down" : "up";
  return { target, navKeys: Array<string>(Math.abs(toIdx - fromIdx)).fill(key) };
}

export interface TuiApprovalOptions {
  /** Human-readable harness label shown as the permission card's tool name/title prefix. */
  readonly label: string;
  /** Explicit harness parser identifier; inferred strictly from `label` when omitted. */
  readonly harness?: ApprovalHarnessId;
  /** Key(s) sent via `pane.guarded_send_keys` when the user clicks Allow. Defaults to `["enter"]`. */
  readonly approveKeys?: readonly string[];
  /** Key(s) sent via `pane.guarded_send_keys` when the user clicks Deny. Defaults to `["esc"]`. */
  readonly denyKeys?: readonly string[];
  /** Optional sleep override for tests; defaults to `backend/async.js` sleep. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Optional agent-neutral hook detail source to enrich verified command approval cards (display only). */
  readonly hookDetailSource?: TuiApprovalHookDetailSource;
  /** Optional override for bounded wait delays before first card emission when local hooks are installed. */
  readonly hookWaitDelaysMs?: readonly number[];
}

/**
 * Consecutive blocked polls with an unrecognised or unreadable screen required before emitting a
 * generic blind card. Waiting through the initial burst polls lets normal TUI loading frames
 * settle directly into a full dialog card without flashing a blind card, while persistently
 * unrecognised screens still surface a Deny-capable card promptly.
 */
export const UNRECOGNIZED_BLIND_CARD_POLLS = 3;

interface ActiveHookDetail {
  readonly recordId: string;
  readonly command: string;
}

interface ActiveTuiApproval {
  /** Identity of the dialog the card describes (`null` while only an unrecognised frame was seen). */
  key: string | null;
  /** True when the dialog shown on this card was cut off on screen or truncated to fit the card. */
  truncated: boolean;
  truncationReason?: DialogTruncationReason;
  /** Non-null when this card's displayed command was sourced from a verified hook record. */
  hookDetail: ActiveHookDetail | null;
  pending: PendingApproval;
}

function formatCardReason(dialog: ParsedDialog): string {
  return dialog.options.length > 0 || dialog.key === null ? dialog.contextPreview : dialog.preview;
}

function formatCardDetail(dialog: ParsedDialog): ProviderToolCallDetail | undefined {
  if (!dialog.detail) return undefined;
  if (!dialog.truncated || dialog.detail.type !== "plain_text") return dialog.detail;
  const tag = dialog.truncationReason === "card_truncated" ? "truncated" : "incomplete";
  return { ...dialog.detail, label: `${dialog.detail.label} (${tag})` };
}

function buildHookEnrichedPresentation(
  dialog: ParsedDialog,
  match: HookApprovalDetailMatch,
): {
  reason: string;
  detail: ProviderToolCallDetail;
  truncated: boolean;
  truncationReason?: DialogTruncationReason;
  allowScope: ApprovalAllowScope;
  overviewSummarySource: NonNullable<PendingApproval["overviewSummarySource"]>;
} {
  const sanitized = sanitizeHookCommand(match.command);
  const header = dialog.commandCandidate?.header ?? `${match.toolName} command`;
  const titleLine = dialog.titleLine?.trim() || "";
  const prefix = header ? `${header}\n` : "";
  const suffix = titleLine ? `\n${titleLine}` : "";
  const commandBudget = Math.max(200, MAX_DIALOG_CHARS - prefix.length - suffix.length);
  const formatted = formatHeadTailCommand(sanitized, commandBudget);

  // Principle: hook ONLY improves displayed content — it NEVER relaxes screen_cutoff or card_truncated refusal.
  const truncated = dialog.truncated || formatted.truncated;
  const truncationReason: DialogTruncationReason | undefined = dialog.truncationReason
    ?? (formatted.truncated ? "card_truncated" : undefined);
  const allowScope = computeAllowScope({ ...dialog, truncated, ...(truncationReason ? { truncationReason } : {}) });

  const screenReason = formatCardReason(dialog);
  const screenDetail = formatCardDetail(dialog);
  return {
    reason: `${prefix}${formatted.text}${suffix}`.trim(),
    detail: { type: "shell", command: formatted.text },
    truncated,
    ...(truncationReason ? { truncationReason } : {}),
    allowScope,
    overviewSummarySource: {
      detail: screenDetail ?? null,
      reason: screenReason || null,
    },
  };
}

interface SessionApprovalState {
  nextId: number;
  seq: number;
  active: ActiveTuiApproval | null;
  lastResolvedKey: string | null;
  lastResolvedFingerprint: string | null;
  unrecognizedPolls: number;
  outcomes: DecisionRecord[];
}

function parseAgentInfo(raw: unknown) {
  if (!raw || typeof raw !== "object") return null;
  const candidate = (raw as { agent?: unknown }).agent;
  const parsed = AgentInfoSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

async function readVisibleScreen(ctx: ApprovalContext, paneId: string, signal?: AbortSignal): Promise<string> {
  const raw = await ctx.pane!.request("pane.read", { pane_id: paneId, source: "visible", strip_ansi: true }, { signal });
  const parsed = PaneReadResultSchema.safeParse(raw);
  if (!parsed.success) throw new Error("unexpected pane.read reply");
  return parsed.data.read.text;
}

/**
 * Shared backend-driven TUI approval bridge for harnesses that display an interactive confirmation
 * prompt in the terminal (Allow = Enter on a one-time "yes", Deny = Esc).
 *
 * Before any key is written it re-verifies, live: the agent is still `blocked`, the foreground PID is
 * unchanged, the visible dialog is the very one the card showed (same question and context), and — for
 * Allow — the selection cursor sits on a one-time approval, never on "always" / "don't ask again".
 */
export function createTuiApprovalSupport(
  options: TuiApprovalOptions,
): Pick<HarnessAdapter, "snapshotApprovals" | "resolveApproval"> {
  const approveKeys = [...(options.approveKeys ?? ["enter"])];
  const denyKeys = [...(options.denyKeys ?? ["esc"])];
  const sleep = options.sleep ?? defaultSleep;
  const hookWaitDelaysMs = options.hookWaitDelaysMs ?? DEFAULT_HOOK_ARRIVAL_WAIT_DELAYS_MS;
  const sessions = new Map<string, SessionApprovalState>();

  const queryLocalHookDetail = async (
    target: ConfigTarget,
    ctx: ApprovalContext,
    paneId: string,
    signal?: AbortSignal,
  ): Promise<HookApprovalDetailLookupResult> => {
    if (!options.hookDetailSource) return { status: "unavailable" };
    if (remoteHostOf(paneId) !== null || remoteHostOf(ctx.pane.terminalId) !== null) {
      return { status: "unavailable" };
    }
    let procInfo;
    try {
      procInfo = PaneProcessInfoResultSchema.parse(
        await ctx.pane.request("pane.process_info", { pane_id: paneId }, { signal }),
      ).process_info;
    } catch {
      return { status: "unavailable" };
    }
    if (procInfo.foreground_unknown || procInfo.foreground_process_group_id !== target.pid) {
      return { status: "unavailable" };
    }
    const livePids = liveForegroundPids(procInfo);
    if (!livePids) return { status: "unavailable" };
    try {
      return await options.hookDetailSource.readPendingCommand({
        paneId,
        terminalId: ctx.pane.terminalId,
        target,
        livePids,
        ...(ctx.host ? { host: ctx.host } : {}),
        signal,
      });
    } catch {
      return { status: "unavailable" };
    }
  };

  const stateFor = (target: ConfigTarget, ctx: ApprovalContext): SessionApprovalState => {
    const key = `${ctx.pane.terminalId}\0${target.instanceId}`;
    let state = sessions.get(key);
    if (!state) {
      if (sessions.size >= MAX_TRACKED_SESSIONS) {
        const oldest = sessions.keys().next().value;
        if (oldest !== undefined) sessions.delete(oldest);
      }
      state = {
        nextId: 0,
        seq: 0,
        active: null,
        lastResolvedKey: null,
        lastResolvedFingerprint: null,
        unrecognizedPolls: 0,
        outcomes: [],
      };
      sessions.set(key, state);
    }
    return state;
  };

  const outcomesAfter = (state: SessionApprovalState, cursor: number | null): DecisionRecord[] =>
    cursor === null ? [...state.outcomes] : state.outcomes.filter((record) => record.seq > cursor);

  return {
    async snapshotApprovals(
      target: ConfigTarget,
      cursor: number | null,
      signal?: AbortSignal,
      ctx?: ApprovalContext,
    ): Promise<ApprovalSnapshot | "unsupported"> {
      if (!ctx?.pane) return "unsupported";
      const state = stateFor(target, ctx);
      const snapshot = (): ApprovalSnapshot => ({
        pending: state.active ? [state.active.pending] : [],
        outcomes: outcomesAfter(state, cursor),
        cursor: state.seq,
        lost: false,
      });
      if (ctx.status !== "blocked") {
        state.active = null;
        state.lastResolvedKey = null;
        state.lastResolvedFingerprint = null;
        state.unrecognizedPolls = 0;
        return snapshot();
      }
      const paneId = ctx.pane.paneId();
      if (!paneId) return { ...snapshot(), pending: [] };
      let screenText = "";
      try {
        screenText = await readVisibleScreen(ctx, paneId, signal);
      } catch {
        // Screen preview is best-effort; still show a card while the pane is genuinely blocked.
      }
      let dialog = parseDialog(screenText, options.label, options.harness);
      const resolvedInEpisode = state.lastResolvedKey !== null || state.lastResolvedFingerprint !== null;
      // The dialog we just answered may still be on screen or mid-redraw until status leaves `blocked`.
      if (
        (dialog.key !== null && dialog.key === state.lastResolvedKey) ||
        (dialog.key === null && resolvedInEpisode)
      ) {
        return { ...snapshot(), pending: [] };
      }
      const active = state.active;
      const prevScope: ApprovalAllowScope = active?.pending.allowScope ?? "none";
      const screenScope = computeAllowScope(dialog);
      const hookCardTruncated =
        active !== null &&
        active.hookDetail !== null &&
        active.truncated &&
        !dialog.truncated;
      const scopeReissue =
        active !== null &&
        active.key !== null &&
        dialog.key === active.key &&
        !hookCardTruncated &&
        screenScope !== "none" &&
        screenScope !== prevScope;
      // For hook-backed cards whose command exceeded card budget (card_truncated) while the screen itself was not
      // truncated, keep `active.truncated` stable so subsequent polls do not falsely flag truncationChanged.
      const screenTruncationDiffers =
        active !== null &&
        active.key !== null &&
        dialog.key !== null &&
        active.key === dialog.key &&
        (active.hookDetail === null
          ? active.truncated !== dialog.truncated || active.truncationReason !== dialog.truncationReason
          : dialog.truncated && (!active.truncated || (dialog.screenCutOff && active.truncationReason !== "screen_cutoff")));
      // Paseo never re-renders a card it already shows, so a different decision — including a blind card
      // (`active.key === null`) upgrading to a recognised dialog (`dialog.key !== null`), an actionable
      // scope change (`none -> once`, `none -> trust`, `once <-> trust`), or a dialog's cut-off/truncated
      // state changing — must get a fresh `pending.id`. A transient unrecognised flicker after a recognised
      // card (`active.key !== null`, `dialog.key === null`), a non-truncated drop to `"none"` (`once -> none`,
      // `trust -> none`), cursor movement on the same dialog, and repeated unrecognised frames (`null` -> `null`)
      // keep their existing id and fixed `allowScope`.
      const sameDecision =
        active !== null &&
        !scopeReissue &&
        !screenTruncationDiffers &&
        (dialog.key === null || (active.key !== null && active.key === dialog.key));

      let lateHookUpgradeMatch: HookApprovalDetailMatch | null = null;
      if (
        active &&
        sameDecision &&
        active.hookDetail === null &&
        active.truncated &&
        active.truncationReason === "screen_cutoff" &&
        dialog.key !== null &&
        dialog.commandCandidate !== null &&
        options.hookDetailSource
      ) {
        // Late hook arrival for a cut-off screen-only card: NEVER mutate under the same `pending.id`;
        // instead check once (no wait) and supersede with a fresh `pending.id` if a verified match arrived.
        const lateLookup = await queryLocalHookDetail(target, ctx, paneId, signal);
        if (lateLookup.status === "matched" && matchesHookCommandOnScreen(dialog, lateLookup.detail.command)) {
          lateHookUpgradeMatch = lateLookup.detail;
        }
      }

      if (active && sameDecision && !lateHookUpgradeMatch) {
        if (dialog.key !== null) state.unrecognizedPolls = 0;
        // Same blocked dialog episode (spinner, status bar redraw, or transient unrecognised flicker): keep `pending.id`
        // and `allowScope` stable. For hook-backed cards, NEVER silently swap card content under the same `pending.id`.
        if (active.hookDetail !== null) {
          return snapshot();
        }
        const nextReason = formatCardReason(dialog);
        const nextDetail = formatCardDetail(dialog);
        const keepTitle = active.key !== null && dialog.key === null;
        const nextPending: PendingApproval = {
          ...active.pending,
          title: keepTitle ? active.pending.title : dialog.title,
          ...(nextReason && !keepTitle ? { reason: nextReason } : {}),
        };
        if (!keepTitle) {
          if (dialog.options.length > 0) {
            nextPending.options = dialog.options;
          } else {
            delete nextPending.options;
          }
          if (nextDetail) {
            nextPending.detail = nextDetail;
          } else {
            delete nextPending.detail;
          }
          if (dialog.truncated) {
            nextPending.truncated = true;
            if (dialog.truncationReason) nextPending.truncationReason = dialog.truncationReason;
          } else {
            delete nextPending.truncated;
            delete nextPending.truncationReason;
          }
        }
        state.active = {
          key: active.key,
          truncated: active.truncated,
          ...(active.truncationReason ? { truncationReason: active.truncationReason } : {}),
          hookDetail: null,
          pending: nextPending,
        };
        return snapshot();
      }
      if (dialog.key === null) {
        state.unrecognizedPolls += 1;
        if (state.unrecognizedPolls < UNRECOGNIZED_BLIND_CARD_POLLS) {
          return { ...snapshot(), pending: [] };
        }
      } else {
        state.unrecognizedPolls = 0;
      }

      let matchedHook: HookApprovalDetailMatch | null = lateHookUpgradeMatch;
      if (!matchedHook && dialog.key !== null && dialog.commandCandidate !== null && options.hookDetailSource) {
        let lookup = await queryLocalHookDetail(target, ctx, paneId, signal);
        let waited = false;
        if (lookup.status === "none" && lookup.hooksInstalled && hookWaitDelaysMs.length > 0) {
          for (const delayMs of hookWaitDelaysMs) {
            if (signal?.aborted) break;
            try {
              await sleep(delayMs, signal);
            } catch {
              break;
            }
            if (signal?.aborted) break;
            waited = true;
            lookup = await queryLocalHookDetail(target, ctx, paneId, signal);
            if (lookup.status !== "none") break;
          }
        }
        if (waited && !signal?.aborted) {
          // Re-read the live screen after a bounded wait so we only match against what is currently visible.
          try {
            const refreshedScreen = await readVisibleScreen(ctx, paneId, signal);
            const refreshed = parseDialog(refreshedScreen, options.label, options.harness);
            if (
              refreshed.key === null ||
              refreshed.key === state.lastResolvedKey ||
              refreshed.key !== dialog.key
            ) {
              // The prompt disappeared, was already resolved, or changed during the bounded wait:
              // never emit a blind/unchecked card from this path; let the next poll run the full checks.
              return { ...snapshot(), pending: [] };
            }
            dialog = refreshed;
          } catch {
            // If re-read fails after waiting, fail closed and fall back to screen without hook detail.
            lookup = { status: "unavailable" };
          }
        }
        if (lookup.status === "matched" && matchesHookCommandOnScreen(dialog, lookup.detail.command)) {
          matchedHook = lookup.detail;
        }
      }

      const hookPresentation = matchedHook ? buildHookEnrichedPresentation(dialog, matchedHook) : null;
      const effectiveReason = hookPresentation ? hookPresentation.reason : formatCardReason(dialog);
      const effectiveDetail = hookPresentation ? hookPresentation.detail : formatCardDetail(dialog);
      const effectiveTruncated = hookPresentation ? hookPresentation.truncated : dialog.truncated;
      const effectiveTruncationReason = hookPresentation ? hookPresentation.truncationReason : dialog.truncationReason;
      const effectiveScope = hookPresentation ? hookPresentation.allowScope : computeAllowScope(dialog);
      const overviewSummarySource = hookPresentation?.overviewSummarySource;

      const upgradedFromTruncated = Boolean(
        active?.key &&
          active.truncated &&
          !effectiveTruncated &&
          dialog.key?.endsWith(active.key),
      );
      const supersededId =
        active &&
        dialog.key !== null &&
        (active.key === null || scopeReissue || screenTruncationDiffers || upgradedFromTruncated || Boolean(lateHookUpgradeMatch))
          ? active.pending.id
          : undefined;
      state.lastResolvedKey = null;
      state.lastResolvedFingerprint = null;
      state.active = {
        key: dialog.key,
        truncated: effectiveTruncated,
        ...(effectiveTruncationReason ? { truncationReason: effectiveTruncationReason } : {}),
        hookDetail: matchedHook ? { recordId: matchedHook.recordId, command: matchedHook.command } : null,
        pending: {
          id: `tui-approval:${++state.nextId}:${dialog.fingerprint.slice(0, 8)}`,
          kind: "tool",
          toolName: options.label,
          title: dialog.title,
          allowScope: effectiveScope,
          ...(effectiveReason ? { reason: effectiveReason } : {}),
          ...(effectiveDetail ? { detail: effectiveDetail } : {}),
          ...(overviewSummarySource ? { overviewSummarySource } : {}),
          ...(dialog.options.length > 0 ? { options: dialog.options } : {}),
          ...(effectiveTruncated
            ? { truncated: true, ...(effectiveTruncationReason ? { truncationReason: effectiveTruncationReason } : {}) }
            : {}),
          ...(supersededId ? { supersedes: supersededId } : {}),
          createdAt: new Date().toISOString(),
        },
      };
      return snapshot();
    },

    async resolveApproval(
      target: ConfigTarget,
      id: string,
      decision: Decision,
      signal?: AbortSignal,
      ctx?: ApprovalContext,
    ): Promise<ResolveResult> {
      if (!ctx?.pane) {
        return { type: "rejected", code: "unavailable", message: "Terminal observation is unavailable." };
      }
      const state = stateFor(target, ctx);
      const isStillActive = () => state.active?.pending.id === id;
      const clearIfActive = () => {
        if (state.active?.pending.id === id) state.active = null;
      };
      const notPending = (): ResolveResult => ({
        type: "rejected",
        code: "not_pending",
        message: "This approval request is no longer active.",
        ...(state.active?.pending.supersedes === id ? { superseded: true } : {}),
      });
      const active = state.active;
      if (!active || active.pending.id !== id) {
        return notPending();
      }
      if (decision.type !== "allow" && decision.type !== "deny") {
        return { type: "rejected", code: "invalid_decision", message: "Only Allow and Deny are supported for terminal approvals." };
      }
      const paneId = ctx.pane.paneId();
      if (!paneId) {
        return { type: "rejected", code: "unavailable", message: "The terminal pane is no longer available." };
      }

      // Live pre-write safety check #1: confirm the agent is STILL blocked before sending any key.
      let liveAgent;
      try {
        liveAgent = parseAgentInfo(await ctx.pane.request("agent.get", { target: paneId }, { signal }));
      } catch (error) {
        return {
          type: "rejected",
          code: "unavailable",
          message: `Could not verify live terminal status before sending key: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      if (!isStillActive()) return notPending();
      if (!liveAgent) {
        return { type: "rejected", code: "unavailable", message: "Could not verify live agent status before sending key." };
      }
      if (liveAgent.agent_status !== "blocked") {
        clearIfActive();
        return {
          type: "rejected",
          code: "already_resolved",
          message: "The agent is no longer waiting for approval.",
        };
      }

      // Live pre-write safety check #2: confirm the foreground process group PID still matches `target.pid`.
      let procInfo;
      try {
        procInfo = PaneProcessInfoResultSchema.parse(
          await ctx.pane.request("pane.process_info", { pane_id: paneId }, { signal }),
        ).process_info;
      } catch (error) {
        return {
          type: "rejected",
          code: "unavailable",
          message: `Could not verify terminal process identity: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      if (!isStillActive()) return notPending();
      if (procInfo.foreground_unknown) {
        return {
          type: "rejected",
          code: "unavailable",
          message: "Could not verify terminal process identity.",
        };
      }
      if (procInfo.foreground_process_group_id !== target.pid) {
        clearIfActive();
        return {
          type: "rejected",
          code: "identity_mismatch",
          message: "The foreground process in the terminal changed.",
        };
      }

      // Live pre-write safety check #3: the dialog on screen must be the one the card showed.
      let liveScreenText: string;
      let live: ParsedDialog;
      try {
        liveScreenText = await readVisibleScreen(ctx, paneId, signal);
        live = parseDialog(liveScreenText, options.label, options.harness);
      } catch (error) {
        return {
          type: "rejected",
          code: "unavailable",
          message: `Could not read the terminal before sending key: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      if (!isStillActive()) return notPending();
      // When both keys are null, Deny intentionally skips a `fingerprint` check: `fingerprint` hashes the
      // preview (which shifts across spinner redraws, causing false rejections), and sending Esc is fail-safe.
      // Allow is never permitted on a blind card (`active.key === null`), regardless of what is now on screen.
      const sameDialog = active.key !== null ? live.key === active.key : live.key === null;
      if (!sameDialog || (decision.type === "allow" && active.key === null)) {
        clearIfActive();
        return {
          type: "rejected",
          code: "dialog_changed",
          message: "The terminal now shows a different request; review the new card or decide in the terminal.",
        };
      }

      // Live pre-write safety check #3b: never Allow a dialog whose content was cut off on screen
      // or truncated to fit the card — zero keys are sent; Deny (Esc) remains fail-safe.
      if (decision.type === "allow" && (active.truncated || live.truncated)) {
        const truncationReason = live.truncationReason ?? active.truncationReason;
        return {
          type: "rejected",
          code: "truncated_dialog",
          message:
            truncationReason === "card_truncated"
              ? "This approval request was truncated on the card; inspect the full request and decide in the terminal."
              : "Part of this approval dialog is cut off in the terminal; inspect the full request and decide in the terminal.",
        };
      }

      // Live pre-write safety check #3c: for any card backed by hook detail, re-verify right before sending
      // keys that the exact same single unhandled valid hook record still exists and still matches the live screen.
      if (decision.type === "allow" && active.hookDetail !== null) {
        const livePids = liveForegroundPids(procInfo);
        if (!options.hookDetailSource || !livePids) {
          clearIfActive();
          return {
            type: "rejected",
            code: "dialog_changed",
            message: "Could not re-verify the pending hook record against the live terminal prompt; decide in the terminal.",
          };
        }
        let liveHook: HookApprovalDetailLookupResult;
        try {
          liveHook = await options.hookDetailSource.readPendingCommand({
            paneId,
            terminalId: ctx.pane.terminalId,
            target,
            livePids,
            ...(ctx.host ? { host: ctx.host } : {}),
            signal,
          });
        } catch {
          clearIfActive();
          return {
            type: "rejected",
            code: "dialog_changed",
            message: "Could not re-verify the pending hook record against the live terminal prompt; decide in the terminal.",
          };
        }
        if (!isStillActive()) return notPending();
        const hookStillValid =
          liveHook.status === "matched" &&
          liveHook.detail.recordId === active.hookDetail.recordId &&
          liveHook.detail.command === active.hookDetail.command &&
          matchesHookCommandOnScreen(live, liveHook.detail.command);
        if (!hookStillValid) {
          clearIfActive();
          return {
            type: "rejected",
            code: "dialog_changed",
            message: "The pending hook record no longer matches the live terminal prompt; review the updated card or decide in the terminal.",
          };
        }
      }

      const sendGuardedKeys = async (
        keysToSend: readonly string[],
        screenSnapshot: string,
      ): Promise<{ ok: true; result: Extract<GuardedSendKeysResult, { type: "ok" }> } | { ok: false; response: ResolveResult }> => {
        if (!isStillActive()) return { ok: false, response: notPending() };
        const expectedScreenHash = hashGuardedScreen(screenSnapshot, "approval_dialog");
        let writeResult: GuardedSendKeysResult;
        try {
          const raw = await ctx.pane.request(
            "pane.guarded_send_keys",
            {
              pane_id: paneId,
              keys: keysToSend,
              expected_screen_hash: expectedScreenHash,
              expected_pid: target.pid,
              screen: { source: "visible", strip_ansi: true },
              screen_hash_mode: "approval_dialog",
            },
            { signal },
          );
          const parsed = GuardedSendKeysResultSchema.safeParse(raw);
          if (!parsed.success) {
            return {
              ok: false,
              response: {
                type: "uncertain",
                message: "Unexpected pane.guarded_send_keys reply.",
              },
            };
          }
          writeResult = parsed.data;
        } catch (error) {
          return {
            ok: false,
            response: {
              type: "uncertain",
              message: error instanceof Error ? error.message : String(error),
            },
          };
        }
        if (writeResult.type === "rejected") {
          if (writeResult.code === "screen_changed") {
            clearIfActive();
            return {
              ok: false,
              response: {
                type: "rejected",
                code: "dialog_changed",
                mode: writeResult.mode,
                message: "The terminal screen changed before the key could be sent; review the new card or decide in the terminal.",
              },
            };
          }
          if (writeResult.code === "process_changed") {
            clearIfActive();
            return {
              ok: false,
              response: {
                type: "rejected",
                code: "identity_mismatch",
                mode: writeResult.mode,
                message: writeResult.message || "The foreground process in the terminal changed.",
              },
            };
          }
          return {
            ok: false,
            response: {
              type: "rejected",
              code: "unavailable",
              mode: writeResult.mode,
              message: writeResult.message || "Could not verify the terminal before sending key.",
            },
          };
        }
        return { ok: true, result: writeResult };
      };

      // Live pre-write safety check #4: Allow must match the scope advertised on the card (`"once"` vs `"trust"`)
      // before sending ANY key (including arrow keys in workspace-trust navigation).
      if (decision.type === "allow") {
        const cardScope: ApprovalAllowScope = active.pending.allowScope ?? "none";
        const liveScope = computeAllowScope(live);

        if (cardScope === "none") {
          if (active.key === null || liveScope !== "none") {
            clearIfActive();
            return {
              type: "rejected",
              code: "dialog_changed",
              message: "The terminal now shows a different request; review the new card or decide in the terminal.",
            };
          }
          return {
            type: "rejected",
            code: "unsafe_selection",
            message: "This prompt cannot be allowed from Paseo; decide in the terminal.",
          };
        }

        if (cardScope === "once") {
          if (liveScope === "trust") {
            clearIfActive();
            return {
              type: "rejected",
              code: "dialog_changed",
              message: "The terminal options changed; review the new card or decide in the terminal.",
            };
          }
          const selected = live.highlightedOption;
          if (!selected) {
            return {
              type: "rejected",
              code: "unsafe_selection",
              message: "Could not see which option is selected in the terminal; decide in the terminal.",
            };
          }
          if (isWorkspaceTrustOption(selected)) {
            clearIfActive();
            return {
              type: "rejected",
              code: "dialog_changed",
              message: "The terminal options changed; review the new card or decide in the terminal.",
            };
          }
          if (selected.scope === "session" || selected.scope === "persistent") {
            return {
              type: "rejected",
              code: "unsafe_selection",
              message: `The terminal has "${selected.label.slice(0, 80)}" (${selected.scope}, read-only on mobile) selected, not a one-time allow; decide in the terminal.`,
            };
          }
          if (!isConfirmableOnceOption(selected)) {
            return {
              type: "rejected",
              code: "unsafe_selection",
              message: `The terminal has "${selected.label.slice(0, 80)}" selected, not a one-time yes; decide in the terminal.`,
            };
          }
        } else {
          // cardScope === "trust"
          if (liveScope === "once") {
            clearIfActive();
            return {
              type: "rejected",
              code: "dialog_changed",
              message: "The terminal options changed; review the new card or decide in the terminal.",
            };
          }
          const selected = live.highlightedOption;
          if (!selected) {
            return {
              type: "rejected",
              code: "unsafe_selection",
              message: "Could not see which option is selected in the terminal; decide in the terminal.",
            };
          }
          if (isConfirmableOnceOption(selected)) {
            clearIfActive();
            return {
              type: "rejected",
              code: "dialog_changed",
              message: "The terminal options changed; review the new card or decide in the terminal.",
            };
          }
          // The one persistent answer mobile may confirm: "yes" on a workspace-trust dialog (an agent launched from
          // Paseo can be stuck on it at startup). The card labels it persistent; the label must be the exact trust answer.
          const workspaceTrust = isWorkspaceTrustOption(selected);
          const navTarget = !workspaceTrust ? findNavigableWorkspaceTrustTarget(live.options, selected) : null;
          if (!workspaceTrust && !navTarget) {
            if (selected.scope === "session" || selected.scope === "persistent") {
              return {
                type: "rejected",
                code: "unsafe_selection",
                message: `The terminal has "${selected.label.slice(0, 80)}" (${selected.scope}, read-only on mobile) selected, not a workspace-trust option; decide in the terminal.`,
              };
            }
            return {
              type: "rejected",
              code: "unsafe_selection",
              message: `The terminal has "${selected.label.slice(0, 80)}" selected, not a workspace-trust option; decide in the terminal.`,
            };
          }
          if (navTarget) {
            // Two-step verified navigation: send only the arrow key(s) first, re-read the screen to prove the
            // cursor actually landed on the workspace-trust option, and only then confirm with Enter.
            // Never combine arrow + Enter in one write (e.g. Claude Code can drop early Down keys on render,
            // which would confirm "No, exit" and terminate the session).
            const navWrite = await sendGuardedKeys(navTarget.navKeys, liveScreenText);
            if (!navWrite.ok) return navWrite.response;

            let settled = false;
            for (const delayMs of WORKSPACE_TRUST_NAV_SETTLE_DELAYS_MS) {
              try {
                await sleep(delayMs, signal);
              } catch {
                return {
                  type: "rejected",
                  code: "unavailable",
                  message: "Approval was cancelled before confirming.",
                };
              }
              if (signal?.aborted) {
                return {
                  type: "rejected",
                  code: "unavailable",
                  message: "Approval was cancelled before confirming.",
                };
              }
              let nextScreenText: string;
              try {
                nextScreenText = await readVisibleScreen(ctx, paneId, signal);
              } catch (error) {
                return {
                  type: "rejected",
                  code: "unavailable",
                  message: `Could not verify terminal selection after moving cursor: ${error instanceof Error ? error.message : String(error)}`,
                };
              }
              if (!isStillActive()) return notPending();
              const nextLive = parseDialog(nextScreenText, options.label, options.harness);
              if (nextLive.key !== active.key || nextLive.truncated) {
                clearIfActive();
                return {
                  type: "rejected",
                  code: "dialog_changed",
                  message: "The terminal now shows a different request; review the new card or decide in the terminal.",
                };
              }
              const nextSelected = nextLive.highlightedOption;
              if (nextSelected && isWorkspaceTrustOption(nextSelected) && nextSelected.label === navTarget.target.label) {
                liveScreenText = nextScreenText;
                live = nextLive;
                settled = true;
                break;
              }
              if (nextSelected && nextSelected.label !== selected.label) {
                return {
                  type: "rejected",
                  code: "unsafe_selection",
                  message: `The terminal moved to "${nextSelected.label.slice(0, 80)}" instead of "${navTarget.target.label.slice(0, 80)}"; decide in the terminal.`,
                };
              }
            }
            if (!settled) {
              return {
                type: "rejected",
                code: "unsafe_selection",
                message: `Could not move the terminal selection to "${navTarget.target.label.slice(0, 80)}"; decide in the terminal.`,
              };
            }
          }
        }
      }

      const keys = decision.type === "allow" ? approveKeys : denyKeys;
      const write = await sendGuardedKeys(keys, liveScreenText);
      if (!write.ok) return write.response;
      const writeResult = write.result;

      let optionLabel: string | undefined;
      let optionScope: ApprovalOptionScope | undefined;
      let note: string | undefined;
      if (decision.type === "allow") {
        optionLabel = live.highlightedOption!.label;
        optionScope = live.highlightedOption!.scope ?? "once";
      } else {
        const denyOpt =
          live.highlightedOption?.scope === "deny"
            ? live.highlightedOption
            : live.options.find((opt) => opt.scope === "deny");
        optionScope = "deny";
        if (denyOpt) optionLabel = denyOpt.label;
        const trimmedFeedback = decision.feedback?.trim();
        if (trimmedFeedback) {
          note = `Deny feedback (not sent to terminal): ${trimmedFeedback}`;
        }
      }

      const outcome: DecisionRecord = {
        seq: ++state.seq,
        id,
        kind: "tool",
        outcome: decision.type === "allow" ? "approved" : "denied",
        source: "paseo",
        ...(optionLabel ? { optionLabel } : {}),
        ...(optionScope ? { optionScope } : {}),
        ...(note ? { note } : {}),
        at: new Date().toISOString(),
      };
      state.outcomes.push(outcome);
      if (state.outcomes.length > MAX_RETAINED_OUTCOMES) {
        state.outcomes.splice(0, state.outcomes.length - MAX_RETAINED_OUTCOMES);
      }
      state.lastResolvedKey = live.key;
      state.lastResolvedFingerprint = live.fingerprint;
      state.unrecognizedPolls = 0;
      clearIfActive();
      return { type: "resolved", outcome, mode: writeResult.mode };
    },
  };
}
