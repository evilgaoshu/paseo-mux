import type { ApprovalOptionDescriptor, ApprovalOptionScope } from "../../shared/decision.js";
import {
  BOX_BOTTOM_BORDER_RE,
  BOX_INNER_SEPARATOR_RE,
  BOX_TOP_BORDER_RE,
  HORIZONTAL_RULE_RE,
  SCROLL_OVERFLOW_INDICATOR_RE,
  hasMatchingBoxBottom,
  isDialogFrameBoundary,
} from "../backend/approval-anchor.js";

export {
  BOX_BOTTOM_BORDER_RE,
  BOX_INNER_SEPARATOR_RE,
  BOX_TOP_BORDER_RE,
  HORIZONTAL_RULE_RE,
  hasMatchingBoxBottom,
  isDialogFrameBoundary as isDialogBoundary,
};

export type ApprovalHarnessId = "claude" | "codex" | "agy" | "pi";

export interface ParsedHarnessOptions {
  harness: ApprovalHarnessId | null;
  options: ApprovalOptionDescriptor[];
  highlightedOption: ApprovalOptionDescriptor | null;
  ambiguousCursor: boolean;
  /** True when `options` came from an explicitly numbered menu (`1. ...` / `1) ...`). */
  numbered?: boolean;
  /** True when the last option sits on the last visible row with no footer/closing border and no deny option at the end. */
  bottomCutOff?: boolean;
  /**
   * Unnumbered menus only: the recognised options with their cursor-independent classification, in screen order.
   * The parsed `options` of such a menu depend on where the cursor sits (sibling scan stops, highlight-dependent
   * fail-closed downgrades), so keys are built from this instead.
   */
  stableOptions?: ReadonlyArray<{ readonly label: string; readonly scope: ApprovalOptionScope; readonly workspaceTrust: boolean; readonly truncated: boolean }>;
}

export type OptionsNavigabilityReason =
  | "no_options"
  | "ambiguous_cursor"
  | "no_cursor"
  | "non_contiguous_indices"
  | "unnumbered_unrecognized_option"
  | "bottom_cutoff";

export interface OptionsNavigabilityResult {
  readonly navigable: boolean;
  readonly reason?: OptionsNavigabilityReason;
}

/** Trailing ellipsis (`…` or `...`), optionally followed by closing delimiters or a shortcut hint like `(p)`. */
const TRAILING_ELLIPSIS_RE = /(?:…|\.{3,})(?:\s*["'`)\]]|\s*\([^)]+\))*\s*$/;

/** True when `options` is non-empty and carries strictly contiguous 1-based indices `1..N`. */
export function hasContiguousIndices(options: readonly ApprovalOptionDescriptor[]): boolean {
  if (options.length === 0) return false;
  for (let i = 0; i < options.length; i++) {
    if (options[i]!.index !== i + 1) return false;
  }
  return true;
}

/**
 * True when an individual TUI option label shows evidence of truncation or cut-off:
 * trailing ellipsis (`…` / `...`), unclosed backticks/quotes, or unbalanced parentheses/brackets.
 * Ignores word-internal apostrophes (e.g. `don't`).
 */
export function isOptionLabelTruncated(label: string): boolean {
  const text = label.trim();
  if (!text) return true;
  if (TRAILING_ELLIPSIS_RE.test(text)) return true;

  let backticks = 0;
  let doubleQuotes = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === "`") backticks += 1;
    else if (ch === "\"") doubleQuotes += 1;
    else if (ch === "(") parenDepth += 1;
    else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth < 0) return true;
    } else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") {
      bracketDepth -= 1;
      if (bracketDepth < 0) return true;
    }
  }
  if (backticks % 2 !== 0 || doubleQuotes % 2 !== 0 || parenDepth !== 0 || bracketDepth !== 0) {
    return true;
  }

  // Count paired single quotes while ignoring word-internal apostrophes (`don't`, `it's`, `user's`).
  let singleQuotes = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "'") continue;
    const prev = i > 0 ? text[i - 1]! : "";
    const next = i + 1 < text.length ? text[i + 1]! : "";
    if (/[\p{L}\p{N}]/u.test(prev) && /[\p{L}\p{N}]/u.test(next)) continue;
    singleQuotes += 1;
  }
  return singleQuotes % 2 !== 0;
}

/**
 * Structural navigability check for parsed TUI approval options:
 * requires a unique cursor, strictly contiguous indices `1..N`, no unrecognised (`scope: null`)
 * sibling lines in unnumbered menus (guards wrapped continuation shifts), and no bottom-edge cut-off.
 */
export function isDialogOptionsNavigable(parsed: {
  readonly options: readonly ApprovalOptionDescriptor[];
  readonly highlightedOption: ApprovalOptionDescriptor | null;
  readonly ambiguousCursor?: boolean;
  readonly numbered?: boolean;
  readonly bottomCutOff?: boolean;
}): OptionsNavigabilityResult {
  if (parsed.options.length === 0) return { navigable: false, reason: "no_options" };
  if (parsed.ambiguousCursor) return { navigable: false, reason: "ambiguous_cursor" };
  if (!parsed.highlightedOption) return { navigable: false, reason: "no_cursor" };
  if (!hasContiguousIndices(parsed.options)) return { navigable: false, reason: "non_contiguous_indices" };
  if (!parsed.numbered && parsed.options.some((opt) => opt.scope === null)) {
    return { navigable: false, reason: "unnumbered_unrecognized_option" };
  }
  if (parsed.bottomCutOff) return { navigable: false, reason: "bottom_cutoff" };
  return { navigable: true };
}

export interface ParseHarnessOptionsContext {
  /**
   * Prompt question line (e.g. `lines[titleIdx]`). Used by Pi for inline `[y/n]` / `(y/n)` prompts, and by every
   * parser to recognise a workspace-trust dialog ("Do you trust the files in this folder?").
   */
  questionLine?: string;
  /** Additional cursor-marker lines observed outside `lines` (e.g. past a box border). */
  extraCursorCount?: number;
}

/** Any selection-cursor glyph across all supported harnesses; used for cross-cursor ambiguity detection. */
export const ANY_CURSOR_MARKER_RE = /^\s*[❯›>▶➤→]\s*/;

/** Typographic apostrophes and single quotes; Claude Code 2.1.35x prints `don’t` (U+2019) in its approval options. */
const TYPOGRAPHIC_APOSTROPHE_RE = /[\u2018\u2019\u201A\u201B\u02BC\u2032\uFF07]/g;
/** Non-breaking and narrow spaces, which would otherwise split multi-word wording such as `do not ask`. */
const NON_BREAKING_SPACE_RE = /[\u00A0\u2007\u202F]/g;

/**
 * Fold typographic apostrophes and non-breaking spaces to ASCII before matching option or question wording. Only the
 * classifiers see the folded text: labels, card text, screen hashes and button labels keep the CLI's own characters.
 */
export function normalizeOptionWording(text: string): string {
  return text.replace(TYPOGRAPHIC_APOSTROPHE_RE, "'").replace(NON_BREAKING_SPACE_RE, " ");
}

/**
 * "Yes, and …" adds something to the yes. Real one-time answers ("Yes", "Yes, proceed (y)", "Yes, run command") do
 * not, so an affirmative joined by "and" that matches no grant wording is unrecognised rather than one-time. The one
 * real exception keeps prompting for each action: Claude Code's plan approval "Yes, and manually approve edits".
 */
const CONJOINED_ADDITION_RE = /\band\b/i;
const ONE_TIME_ADDITION_RE = /^yes[.,]?\s+and\s+manually\s+approve\s+edits\b/i;

/** True when an affirmative label adds a clause with "and" that is not a known one-time answer, so it is never once. */
export function addsToAffirmative(label: string): boolean {
  const text = normalizeOptionWording(label.trim());
  return CONJOINED_ADDITION_RE.test(text) && !ONE_TIME_ADDITION_RE.test(text);
}

/**
 * Wording that limits a grant to the current session / conversation. Requires an explicit scope phrase
 * so directory paths or command names containing `session` / `conversation` do not turn persistent rules into session ones.
 */
const SESSION_QUALIFIER_RE =
  /\b(?:for|during|in) (?:(?:the )?rest of )?(?:this |the )?(?:session|conversation)(?![\w/-]|\.\w)|\bthis (?:session|conversation) only\b/i;
/**
 * Wording that widens a "yes" beyond this single action: remembered, automatic, mode-changing or folder-wide grants.
 * An affirmative option carrying any of these is never `"once"`.
 */
const GRANT_QUALIFIER_RE =
  /\b(?:always|don'?t ask|do not ask|never ask|remember|permanent(?:ly)?|auto[- ]?(?:approve|accept|run|mode)|switch(?:es|ing)? (?:to|into)|accept edits|bypass|without (?:asking|approval|prompting|confirmation)|all|every|from now on|(?:in|for|from|to|within) this (?:project|folder|directory|workspace|repo(?:sitory)?))\b/i;
/** Trusting something (a folder, a server, a tool) is saved for good. */
const TRUST_WORD_RE = /\btrust(?:ed|ing|s)?\b/i;
/**
 * Wording that switches the agent's mode or stops it prompting rather than remembering one rule: "switch to auto mode",
 * "accept edits", "auto-approve", "bypass", "without asking", or a grant over all/every/any action.
 */
const MODE_CHANGE_RE =
  /\b(?:modes?|switch(?:es|ing)? (?:to|into)|accept[- ]?edits|auto\w*|bypass\w*|yolo|dangerous\w*|skip\w* (?:\w+ )?(?:permissions?|approvals?|prompts?)|without (?:asking|approval|prompting|confirmation|permission)|all|every(?:thing)?|any(?:thing)?)\b/i;
/**
 * What a narrow remember-this-rule option names: a backtick-quoted literal, a filesystem path, or the command(s) of
 * this request ("this command", "similar commands", "commands that start with …").
 */
const NARROW_RULE_TARGET_RE =
  /`[^`]*\w[^`]*`|(?:^|[\s("'])(?:~|\.{1,2})?\/[\w.@%+-]+|\b(?:this|these|that|similar) commands?\b|\bcommands? (?:that )?start(?:s|ing)? with\b/i;

/**
 * True when a non-once, non-workspace-trust grant switches mode or disables prompting instead of remembering one narrow
 * rule for a specific command or path. Fails closed: wording that names no specific command or path, or that contains
 * a wildcard (`*`, `Bash(*)`, `.*`), counts as a mode change. Such options stay read-only on every card; the user can
 * still pick them in the terminal.
 */
export function isModeChangingOptionLabel(label: string): boolean {
  const text = normalizeOptionWording(label.trim());
  if (MODE_CHANGE_RE.test(text) || TRUST_WORD_RE.test(text) || text.includes("*")) return true;
  return !NARROW_RULE_TARGET_RE.test(text);
}

/**
 * Question of a workspace-trust dialog (Claude Code, Codex, Antigravity): "Do you trust the files in this folder?",
 * "Trust this folder?", "Is this a project you created or one you trust?". It must end right there, so a question
 * that bundles more ("trust this folder and enable its MCP servers?") is not a plain workspace-trust dialog.
 */
const WORKSPACE_TRUST_QUESTION_RE =
  /\btrust (?:(?:the (?:files|contents) (?:in|of) )?this (?:folder|project|workspace|directory|repo(?:sitory)?)|project folder)\s*\?|\bone you trust\s*\?/i;
/** The affirmative answer of a workspace-trust dialog, matched as the whole label. */
const WORKSPACE_TRUST_OPTION_RE =
  /^(?:yes(?:[.,!]?\s*(?:(?:i\s+)?trust this (?:folder|project|workspace|directory|repo(?:sitory)?)|proceed|continue))?|(?:i\s+)?trust(?:\s+(?:this (?:folder|project|workspace|directory|repo(?:sitory)?)|and\s+(?:continue|proceed)))?|proceed|continue)(?:\s*\([^)]*\))?[.!]?$/i;

/**
 * True when `label` carries wording that makes an approval wider than one action: session-scoped, remembered,
 * automatic, folder-wide or a trust grant. Shared with the Allow pre-write check in `tui-approvals.ts`.
 */
export function grantsBeyondOnce(label: string): boolean {
  const text = normalizeOptionWording(label);
  return SESSION_QUALIFIER_RE.test(text) || GRANT_QUALIFIER_RE.test(text) || TRUST_WORD_RE.test(text) || MODE_CHANGE_RE.test(text);
}

/**
 * What a "yes" to `questionLine` grants: `"workspace"` for a plain workspace-trust dialog, `"other"` when the question
 * asks to trust something else or something more (every affirmative is then a read-only persistent grant), else `null`.
 */
export function trustDialogKind(questionLine: string | undefined): "workspace" | "other" | null {
  if (questionLine === undefined) return null;
  const text = normalizeOptionWording(questionLine);
  if (WORKSPACE_TRUST_QUESTION_RE.test(text)) return "workspace";
  return TRUST_WORD_RE.test(text) ? "other" : null;
}

/** Common navigation/footer/status hints drawn below interactive TUI menus. */
const FOOTER_OR_STATUS_LINE_RE =
  /^(?:[↑↓←→/]+\s*(?:to\s+)?(?:navigate|move|select)|esc(?:ape)?\s+(?:to\s+)?(?:cancel|exit|back|dismiss)|ctrl\+c\s+(?:to\s+)?(?:cancel|exit|abort)|ctrl\+[a-z]\s+(?:to\s+)?(?:edit|expand|review|report|cancel|exit|abort)\b|tab\s+(?:to\s+)?amend|enter\s+(?:to\s+)?(?:confirm|continue|select)|press\s+(?:enter|esc|↑|↓)\b|use\s+(?:arrow|↑|↓)|[\u2800-\u28FF◐◓◑◒✢✳✶✻✽]|(?:auto|plan|manual|normal)\s*·|.*·\s*(?:enter\s+(?:to\s+)?(?:confirm|continue|select)|esc(?:ape)?\s+(?:to\s+)?(?:cancel|back)|tab\s+(?:to\s+)?amend))/i;

/** True when `line` is a TUI navigation footer or status bar row rather than dialog content or an option. */
export function isFooterOrStatusLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length > 0 && FOOTER_OR_STATUS_LINE_RE.test(trimmed);
}

/** Shell/code/diff body markers that cannot be sibling unnumbered options before a cursor. */
const COMMAND_BODY_LINE_RE = /^(?:\$\s|>\s|```|│|─|#|\/|~\/|\.\.?\/|[-=_]{2,}\s*$|@@\s|[-+])|(?:&&|\|\||<<)/;

interface ScannedRegion {
  /** Non-empty lines before the first dialog box boundary, paired with whether a blank line immediately preceded them. */
  entries: Array<{ line: string; afterBlank: boolean }>;
  totalCursorCount: number;
  ambiguousCursor: boolean;
  hasClosingBorder: boolean;
  /** Blank rows after the last non-blank line when no closing border was found (the region reaches the read's end). */
  trailingBlankRows: number;
}

interface Classified {
  scope: ApprovalOptionScope | null;
  workspaceTrust: boolean;
  /** Session/persistent grant that switches mode or disables prompting (see `isModeChangingOptionLabel`). */
  modeChange?: boolean;
}

type Classifier = (label: string) => Classified;

/** Per-harness wording: which labels answer no, which answer yes, and which grant "always" outright. */
interface OptionVocabulary {
  deny: RegExp;
  affirmative: RegExp;
  persistentStart: RegExp;
}

const UNRECOGNIZED: Classified = { scope: null, workspaceTrust: false };

/**
 * Classify one option label. An affirmative label is `"once"` only when it carries no session, grant or trust
 * qualifier; when the question asks for trust, every affirmative is a persistent trust grant.
 */
function classifyOption(label: string, vocab: OptionVocabulary, trustDialog: "workspace" | "other" | null): Classified {
  const text = normalizeOptionWording(label.trim());
  if (!text) return UNRECOGNIZED;
  if (vocab.deny.test(text)) return { scope: "deny", workspaceTrust: false };
  if (trustDialog === "workspace" && !SESSION_QUALIFIER_RE.test(text) && WORKSPACE_TRUST_OPTION_RE.test(text)) {
    return { scope: "persistent", workspaceTrust: true };
  }
  const grant = (scope: "session" | "persistent"): Classified =>
    isModeChangingOptionLabel(text) ? { scope, workspaceTrust: false, modeChange: true } : { scope, workspaceTrust: false };
  if (vocab.persistentStart.test(text)) return grant("persistent");
  if (!vocab.affirmative.test(text)) return UNRECOGNIZED;
  if (SESSION_QUALIFIER_RE.test(text)) return grant("session");
  if (trustDialog !== null || grantsBeyondOnce(text)) return grant("persistent");
  if (addsToAffirmative(text)) return UNRECOGNIZED;
  return { scope: "once", workspaceTrust: false };
}

function classifierFor(vocab: OptionVocabulary, opts?: ParseHarnessOptionsContext): Classifier {
  const trustDialog = trustDialogKind(opts?.questionLine);
  return (label) => classifyOption(label, vocab, trustDialog);
}

/**
 * Stage 1 invariant: only `"once"`, `"deny"` and the workspace-trust answer are actionable on mobile;
 * `"session"`, other `"persistent"`, and unrecognized (`null`) options are read-only.
 */
function isReadOnly(classified: Classified): boolean {
  switch (classified.scope) {
    case "once":
    case "deny":
      return false;
    case "persistent":
      return !classified.workspaceTrust;
    default:
      return true;
  }
}

function scanRegion(lines: readonly string[], extraCursorCount = 0): ScannedRegion {
  const entries: Array<{ line: string; afterBlank: boolean }> = [];
  let totalCursorCount = extraCursorCount;
  let boundaryIdx = -1;
  let sawBlank = false;
  let nestedBoxDepth = 0;

  let trailingBlankRows = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (isDialogFrameBoundary(line)) {
      if (BOX_TOP_BORDER_RE.test(line) && hasMatchingBoxBottom(lines, i)) {
        nestedBoxDepth += 1;
        sawBlank = true;
        continue;
      }
      if (BOX_BOTTOM_BORDER_RE.test(line) && nestedBoxDepth > 0) {
        nestedBoxDepth -= 1;
        sawBlank = true;
        continue;
      }
      if (nestedBoxDepth > 0) {
        continue;
      }
      boundaryIdx = i;
      break;
    }
    if (!line.trim()) {
      sawBlank = true;
      trailingBlankRows += 1;
      continue;
    }
    if (ANY_CURSOR_MARKER_RE.test(line)) {
      totalCursorCount += 1;
    }
    entries.push({ line, afterBlank: sawBlank });
    sawBlank = false;
    trailingBlankRows = 0;
  }

  // If a real dialog border ends the option scan early, any cursor marker drawn past it must still
  // count toward ambiguity so we fail closed rather than trusting a spoofed cursor above the border.
  if (boundaryIdx >= 0) {
    for (let i = boundaryIdx + 1; i < lines.length; i++) {
      const line = lines[i]!;
      if (ANY_CURSOR_MARKER_RE.test(line) && line.replace(ANY_CURSOR_MARKER_RE, "").trim().length > 0) {
        totalCursorCount += 1;
      }
    }
  }

  return {
    entries,
    totalCursorCount,
    ambiguousCursor: totalCursorCount > 1,
    hasClosingBorder: boundaryIdx >= 0,
    trailingBlankRows: boundaryIdx >= 0 ? 0 : trailingBlankRows,
  };
}

function buildArrowKeySequence(fromIdx: number, toIdx: number): readonly string[] {
  const delta = toIdx - fromIdx;
  if (delta === 0) return ["enter"];
  const key = delta > 0 ? "down" : "up";
  return [...Array<string>(Math.abs(delta)).fill(key), "enter"];
}

interface RawOption {
  index: number;
  label: string;
  hasCursor: boolean;
  numbered: boolean;
}

/**
 * Numbered options (`N.` / `N)`), with a wrapped label's continuation lines joined back onto it: a narrow terminal
 * may draw "❯ 2. Yes, allow this command" and "for the rest of this session" on two lines, and the scope must be
 * read from the whole label. A continuation is any non-empty line directly below an option (no blank line between)
 * that is not itself an option, a cursor line or a footer hint.
 */
function collectNumberedOptions(
  entries: ReadonlyArray<{ line: string; afterBlank: boolean }>,
  numberedRe: RegExp,
): { raw: RawOption[]; lastNumberedIdx: number; lastOptionEntryIdx: number } {
  let out: RawOption[] = [];
  let open: RawOption | null = null;
  let lastNumberedIdx = -1;
  let lastOptionEntryIdx = -1;
  for (let i = 0; i < entries.length; i++) {
    const { line, afterBlank } = entries[i]!;
    const trimmed = line.trim();
    if (FOOTER_OR_STATUS_LINE_RE.test(trimmed) || SCROLL_OVERFLOW_INDICATOR_RE.test(trimmed)) {
      open = null;
      continue;
    }
    const match = line.match(numberedRe);
    if (match) {
      const index = Number.parseInt(match[2]!, 10);
      const label = match[3]!.trim();
      if (label) {
        // If a fresh `1.` list starts below earlier numbered lines (e.g. an ordered list inside a
        // command or diff preview above the approval menu), keep the bottom-most option block.
        if (index === 1 && out.length > 0) {
          out = [];
        }
        open = { index, label, hasCursor: Boolean(match[1]), numbered: true };
        out.push(open);
        lastNumberedIdx = i;
        lastOptionEntryIdx = i;
      } else {
        open = null;
      }
      continue;
    }
    if (open && !afterBlank && !ANY_CURSOR_MARKER_RE.test(line)) {
      open.label = `${open.label} ${trimmed}`;
      lastOptionEntryIdx = i;
      continue;
    }
    open = null;
  }
  return { raw: out, lastNumberedIdx, lastOptionEntryIdx };
}

interface DescriptorOptions {
  /** Key for a non-highlighted numbered deny option: its digit (Claude) or Esc (Codex, Antigravity, Pi). */
  numberedDeny: "digit" | "esc";
  /** Model arrow-key navigation for unnumbered menus. */
  arrows: boolean;
}

function buildDescriptors(
  raw: readonly RawOption[],
  classify: Classifier,
  ambiguousCursor: boolean,
  descriptorOptions: DescriptorOptions,
): ApprovalOptionDescriptor[] {
  const classified = raw.map((item) => classify(item.label));
  const highlightedIdx = ambiguousCursor ? -1 : raw.findIndex((item) => item.hasCursor);

  // Unnumbered menus cannot tell a wrapped label from the next sibling option. If the line right below an
  // option is unrecognised it may be the rest of that label (e.g. "for the rest of this session" or "in this
  // project"), so any highlighted, once, session, or workspace-trust option above it fails closed.
  for (let i = 0; i < raw.length - 1; i++) {
    if (raw[i]!.numbered) continue;
    const next = classified[i + 1];
    if (!next || next.scope !== null) continue;
    const cur = classified[i]!;
    if (i === highlightedIdx || cur.scope === "once" || cur.scope === "session" || cur.workspaceTrust) {
      classified[i] = UNRECOGNIZED;
    }
  }

  return raw.map((item, i) => {
    const { scope, workspaceTrust, modeChange } = classified[i]!;
    const highlighted = i === highlightedIdx;
    const truncated = isOptionLabelTruncated(item.label);
    let keySequence: readonly string[] | null;
    if (scope === null) {
      keySequence = null;
    } else if (highlighted) {
      keySequence = ["enter"];
    } else if (scope === "deny" && !(item.numbered && descriptorOptions.numberedDeny === "digit" && item.index >= 1 && item.index <= 9)) {
      keySequence = ["esc"];
    } else if (item.numbered && item.index >= 1 && item.index <= 9) {
      keySequence = [String(item.index)];
    } else if (!item.numbered && descriptorOptions.arrows && highlightedIdx >= 0) {
      keySequence = buildArrowKeySequence(highlightedIdx, i);
    } else {
      keySequence = null;
    }
    return {
      index: item.index,
      scope,
      label: item.label,
      keySequence,
      highlighted,
      readOnly: isReadOnly(classified[i]!),
      ...(workspaceTrust ? { workspaceTrust: true } : {}),
      ...(modeChange ? { modeChange: true } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
  });
}

function collectUnnumberedSiblingCandidates(
  entries: ReadonlyArray<{ line: string; afterBlank: boolean }>,
  cursorRe: RegExp,
  classify: Classifier,
): { raw: RawOption[]; lastOptionEntryIdx: number } {
  const toRaw = (items: Array<{ label: string; hasCursor: boolean }>): RawOption[] =>
    items.map((item, i) => ({ index: i + 1, label: item.label, hasCursor: item.hasCursor, numbered: false }));

  const firstCursorIdx = entries.findIndex(({ line }) => cursorRe.test(line));
  if (firstCursorIdx >= 0) {
    const before: Array<{ label: string; hasCursor: boolean }> = [];
    for (let i = firstCursorIdx - 1; i >= 0; i--) {
      const { line } = entries[i]!;
      const trimmed = line.trim();
      if (!trimmed || FOOTER_OR_STATUS_LINE_RE.test(trimmed) || SCROLL_OVERFLOW_INDICATOR_RE.test(trimmed)) break;
      if (ANY_CURSOR_MARKER_RE.test(line)) break;
      const scope = classify(trimmed).scope;
      if (scope === null && COMMAND_BODY_LINE_RE.test(trimmed)) break;
      // Stop on a blank separator above the cursor unless the line is an explicit known option.
      if (entries[i + 1]?.afterBlank && scope === null) break;
      before.unshift({ label: trimmed, hasCursor: false });
    }

    const fromCursor: Array<{ label: string; hasCursor: boolean }> = [];
    let lastOptionEntryIdx = -1;
    for (let i = firstCursorIdx; i < entries.length; i++) {
      const { line, afterBlank } = entries[i]!;
      const trimmed = line.trim();
      if (!trimmed || FOOTER_OR_STATUS_LINE_RE.test(trimmed) || SCROLL_OVERFLOW_INDICATOR_RE.test(trimmed)) break;
      const cursorMatch = line.match(cursorRe);
      if (cursorMatch) {
        const label = cursorMatch[2]!.trim();
        if (label) {
          fromCursor.push({ label, hasCursor: true });
          lastOptionEntryIdx = i;
        }
        continue;
      }
      if (ANY_CURSOR_MARKER_RE.test(line)) continue;
      const scope = classify(trimmed).scope;
      if (afterBlank && scope === null) break;
      fromCursor.push({ label: trimmed, hasCursor: false });
      lastOptionEntryIdx = i;
    }

    return { raw: toRaw([...before, ...fromCursor]), lastOptionEntryIdx };
  }

  // No cursor visible: only treat lines as an unnumbered option menu when at least 2 known options appear.
  const knownCandidates: Array<{ label: string; hasCursor: boolean }> = [];
  let lastOptionEntryIdx = -1;
  for (let i = 0; i < entries.length; i++) {
    const { line } = entries[i]!;
    const trimmed = line.trim();
    if (!trimmed || FOOTER_OR_STATUS_LINE_RE.test(trimmed) || SCROLL_OVERFLOW_INDICATOR_RE.test(trimmed)) {
      if (knownCandidates.length > 0) break;
      continue;
    }
    if (ANY_CURSOR_MARKER_RE.test(line)) continue;
    if (classify(trimmed).scope !== null) {
      knownCandidates.push({ label: trimmed, hasCursor: false });
      lastOptionEntryIdx = i;
    } else if (knownCandidates.length > 0) {
      break;
    }
  }
  return knownCandidates.length >= 2
    ? { raw: toRaw(knownCandidates), lastOptionEntryIdx }
    : { raw: [], lastOptionEntryIdx: -1 };
}

/**
 * Blank rows below the menu needed as evidence that the read continues past it: one blank row may still be a gap
 * between options with the next one below the visible screen, two cannot be.
 */
const MIN_TRAILING_BLANK_ROWS_AFTER_MENU = 2;

function detectBottomEdgeOptionCutOff(
  region: ScannedRegion,
  lastOptionEntryIdx: number,
  options: readonly ApprovalOptionDescriptor[],
): boolean {
  const { entries } = region;
  if (options.length === 0 || lastOptionEntryIdx < 0 || region.hasClosingBorder) return false;
  // The menu ends above the last rows of the screen read, so nothing below it was cut off.
  if (region.trailingBlankRows >= MIN_TRAILING_BLANK_ROWS_AFTER_MENU) return false;
  for (let i = lastOptionEntryIdx + 1; i < entries.length; i++) {
    const trimmed = entries[i]!.line.trim();
    if (FOOTER_OR_STATUS_LINE_RE.test(trimmed) || SCROLL_OVERFLOW_INDICATOR_RE.test(trimmed)) {
      return false;
    }
  }
  if (lastOptionEntryIdx !== entries.length - 1) return false;
  return options[options.length - 1]!.scope !== "deny";
}

function shouldFallbackToUnnumbered(
  raw: readonly RawOption[],
  lastNumberedIdx: number,
  entries: ReadonlyArray<{ line: string; afterBlank: boolean }>,
  cursorRe: RegExp,
): boolean {
  if (raw.length === 0) return true;
  if (raw.some((item) => item.hasCursor)) return false;
  // Only fall back when an unnumbered cursor option appears below the numbered lines
  // (e.g. a markdown ordered list in the command body above an unnumbered approval menu).
  return entries.some(({ line }, idx) => idx > lastNumberedIdx && cursorRe.test(line));
}

function collectMenuOptions(
  entries: ReadonlyArray<{ line: string; afterBlank: boolean }>,
  numberedRe: RegExp,
  classify: Classifier,
  unnumbered?: { readonly cursorRe: RegExp; readonly requireCursor?: boolean },
): { raw: RawOption[]; lastOptionEntryIdx: number; numbered: boolean } {
  const res = collectNumberedOptions(entries, numberedRe);
  if (
    unnumbered &&
    shouldFallbackToUnnumbered(res.raw, res.lastNumberedIdx, entries, unnumbered.cursorRe) &&
    (!unnumbered.requireCursor || entries.some(({ line }) => unnumbered.cursorRe.test(line)))
  ) {
    const fb = collectUnnumberedSiblingCandidates(entries, unnumbered.cursorRe, classify);
    return { raw: fb.raw, lastOptionEntryIdx: fb.lastOptionEntryIdx, numbered: false };
  }
  return { raw: res.raw, lastOptionEntryIdx: res.lastOptionEntryIdx, numbered: res.raw.length > 0 };
}

function finishMenu(
  harness: ApprovalHarnessId,
  region: ScannedRegion,
  menu: { readonly raw: RawOption[]; readonly lastOptionEntryIdx: number; readonly numbered: boolean },
  classify: Classifier,
  descriptorOptions: DescriptorOptions,
): ParsedHarnessOptions {
  const options = buildDescriptors(menu.raw, classify, region.ambiguousCursor, descriptorOptions);
  const bottomCutOff = detectBottomEdgeOptionCutOff(region, menu.lastOptionEntryIdx, options);
  const parsed = finish(harness, options, region.ambiguousCursor, { numbered: menu.numbered, bottomCutOff });
  if (menu.numbered || menu.raw.length === 0) return parsed;
  const stableOptions = menu.raw.flatMap((item) => {
    const { scope, workspaceTrust } = classify(item.label);
    return scope === null ? [] : [{ label: item.label, scope, workspaceTrust, truncated: isOptionLabelTruncated(item.label) }];
  });
  return { ...parsed, stableOptions };
}

function finish(
  harness: ApprovalHarnessId,
  options: ApprovalOptionDescriptor[],
  ambiguousCursor: boolean,
  meta?: { readonly numbered: boolean; readonly bottomCutOff: boolean },
): ParsedHarnessOptions {
  const highlightedOption = ambiguousCursor ? null : (options.find((opt) => opt.highlighted) ?? null);
  return {
    harness,
    options,
    highlightedOption,
    ambiguousCursor,
    ...(meta ? { numbered: meta.numbered } : {}),
    ...(meta?.bottomCutOff ? { bottomCutOff: true } : {}),
  };
}

/** Strict, case-insensitive mapping from harness display label or id to a supported parser id. */
export function inferApprovalHarness(label: string): ApprovalHarnessId | null {
  const normalized = label.trim().toLowerCase();
  if (normalized === "claude" || normalized === "claude code") return "claude";
  if (normalized === "codex") return "codex";
  if (normalized === "agy" || normalized === "antigravity") return "agy";
  if (normalized === "pi") return "pi";
  return null;
}

// ---------------------------------------------------------------------------
// Claude Code parser (cursor strictly `❯`, numbered `1. ...`, `2. ...`)
// ---------------------------------------------------------------------------

const CLAUDE_CURSOR_RE = /^\s*(❯)\s*(.+)$/;
const CLAUDE_NUMBERED_OPTION_RE = /^\s*(?:(❯)\s*)?(\d+)\.\s+(.+)$/;
const CLAUDE_VOCABULARY: OptionVocabulary = {
  deny: /^(?:no|deny|cancel)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i,
  affirmative: /^(?:yes|allow|approve|proceed|run|confirm|trust)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i,
  persistentStart: /^always\s+(?:allow|approve|trust|run|accept)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i,
};

export function parseClaudeApprovalOptions(
  lines: readonly string[],
  opts?: ParseHarnessOptionsContext,
): ParsedHarnessOptions {
  const region = scanRegion(lines, opts?.extraCursorCount);
  const classify = classifierFor(CLAUDE_VOCABULARY, opts);
  // Fallback for unnumbered Claude menus ONLY when Claude's strict `❯` cursor is explicitly present.
  const menu = collectMenuOptions(region.entries, CLAUDE_NUMBERED_OPTION_RE, classify, {
    cursorRe: CLAUDE_CURSOR_RE,
    requireCursor: true,
  });
  return finishMenu("claude", region, menu, classify, { numberedDeny: "digit", arrows: true });
}

// ---------------------------------------------------------------------------
// Codex parser (cursor strictly `›`, numbered `1. ...` / `1) ...`)
// ---------------------------------------------------------------------------

const CODEX_NUMBERED_OPTION_RE = /^\s*(?:(›)\s*)?(\d+)[.)]\s+(.+)$/;
const CODEX_VOCABULARY: OptionVocabulary = {
  deny: /^(?:no|deny|cancel|skip|back)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i,
  affirmative: /^(?:yes|allow|approve|proceed|confirm|trust)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i,
  persistentStart: /^always\s+(?:allow|approve|trust|run|accept|proceed)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i,
};

export function parseCodexApprovalOptions(
  lines: readonly string[],
  opts?: ParseHarnessOptionsContext,
): ParsedHarnessOptions {
  const region = scanRegion(lines, opts?.extraCursorCount);
  const classify = classifierFor(CODEX_VOCABULARY, opts);
  const menu = collectMenuOptions(region.entries, CODEX_NUMBERED_OPTION_RE, classify);
  return finishMenu("codex", region, menu, classify, { numberedDeny: "esc", arrows: false });
}

// ---------------------------------------------------------------------------
// Antigravity parser (cursors `>`, `❯`, `›`; numbered & unnumbered sibling lists)
// ---------------------------------------------------------------------------

const AGY_CURSOR_RE = /^\s*([>❯›])\s*(.+)$/;
const AGY_NUMBERED_OPTION_RE = /^\s*(?:([>❯›])\s*)?(\d+)[.)]\s+(.+)$/;
const AGY_VOCABULARY: OptionVocabulary = {
  deny: /^(?:no|deny|cancel|reject|decline|exit|skip)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i,
  affirmative: /^(?:yes|allow|approve|proceed|run|confirm|trust)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i,
  persistentStart: /^always\s+(?:allow|approve|trust|run|accept|proceed)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i,
};

export function parseAgyApprovalOptions(
  lines: readonly string[],
  opts?: ParseHarnessOptionsContext,
): ParsedHarnessOptions {
  const region = scanRegion(lines, opts?.extraCursorCount);
  const classify = classifierFor(AGY_VOCABULARY, opts);
  const menu = collectMenuOptions(region.entries, AGY_NUMBERED_OPTION_RE, classify, { cursorRe: AGY_CURSOR_RE });
  return finishMenu("agy", region, menu, classify, { numberedDeny: "esc", arrows: true });
}

// ---------------------------------------------------------------------------
// Pi parser (cursors `❯`, `›`, `>`, `▶`; numbered, unnumbered, & inline [y/n])
// ---------------------------------------------------------------------------

const PI_CURSOR_RE = /^\s*([❯›>▶→])\s*(.+)$/;
const PI_NUMBERED_OPTION_RE = /^\s*(?:([❯›>▶→])\s*)?(\d+)[.)]\s+(.+)$/;
const PI_YN_PROMPT_RE = /(?:\[\s*y\s*\/\s*n\s*\]|\(\s*y\s*\/\s*n\s*\))/i;
const PI_VOCABULARY: OptionVocabulary = {
  deny: /^(?:no|deny|cancel|reject|decline|abort|skip|do not (?:trust|allow|proceed|run)|don't (?:trust|allow|proceed|run))(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i,
  affirmative: /^(?:yes|allow|approve|proceed|run|confirm|trust|ok)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i,
  persistentStart: /^always\s+(?:allow|approve|trust|run|accept|proceed)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i,
};

export function parsePiApprovalOptions(
  lines: readonly string[],
  opts?: ParseHarnessOptionsContext,
): ParsedHarnessOptions {
  const region = scanRegion(lines, opts?.extraCursorCount);
  const classify = classifierFor(PI_VOCABULARY, opts);
  const menu = collectMenuOptions(region.entries, PI_NUMBERED_OPTION_RE, classify, { cursorRe: PI_CURSOR_RE });
  if (menu.raw.length > 0) {
    return finishMenu("pi", region, menu, classify, { numberedDeny: "esc", arrows: true });
  }

  const hasInlineYn =
    (opts?.questionLine !== undefined && PI_YN_PROMPT_RE.test(opts.questionLine)) ||
    region.entries.some(({ line }) => PI_YN_PROMPT_RE.test(line));
  const options: ApprovalOptionDescriptor[] = hasInlineYn
    ? [
        { index: 1, scope: "once", label: "Yes", keySequence: ["y", "enter"], highlighted: false, readOnly: false },
        { index: 2, scope: "deny", label: "No", keySequence: ["n", "enter"], highlighted: false, readOnly: false },
      ]
    : [];
  return finish("pi", options, region.ambiguousCursor, { numbered: false, bottomCutOff: false });
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

/**
 * Parse TUI approval options strictly using the named harness's explicit parser.
 * Fails closed (empty options, no highlighted option) when `harness` is `null`.
 */
export function parseHarnessApprovalOptions(
  harness: ApprovalHarnessId | null,
  lines: readonly string[],
  opts?: ParseHarnessOptionsContext,
): ParsedHarnessOptions {
  if (harness === null) {
    const { ambiguousCursor } = scanRegion(lines, opts?.extraCursorCount);
    return {
      harness: null,
      options: [],
      highlightedOption: null,
      ambiguousCursor,
    };
  }
  switch (harness) {
    case "claude":
      return parseClaudeApprovalOptions(lines, opts);
    case "codex":
      return parseCodexApprovalOptions(lines, opts);
    case "agy":
      return parseAgyApprovalOptions(lines, opts);
    case "pi":
      return parsePiApprovalOptions(lines, opts);
  }
}
