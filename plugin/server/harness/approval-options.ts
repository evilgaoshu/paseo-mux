import type { ApprovalOptionDescriptor, ApprovalOptionScope } from "../../shared/decision.js";

export type ApprovalHarnessId = "claude" | "codex" | "agy" | "pi";

export interface ParsedHarnessOptions {
  harness: ApprovalHarnessId | null;
  options: ApprovalOptionDescriptor[];
  highlightedOption: ApprovalOptionDescriptor | null;
  ambiguousCursor: boolean;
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

/** True when `line` is a real Unicode TUI dialog/box border rather than command or diff content. */
export function isDialogBoundary(line: string): boolean {
  return (
    HORIZONTAL_RULE_RE.test(line) ||
    BOX_TOP_BORDER_RE.test(line) ||
    BOX_BOTTOM_BORDER_RE.test(line) ||
    BOX_INNER_SEPARATOR_RE.test(line)
  );
}

/** Any selection-cursor glyph across all supported harnesses; used for cross-cursor ambiguity detection. */
export const ANY_CURSOR_MARKER_RE = /^\s*[❯›>▶➤→]\s*/;

/** Wording that limits a grant to the current session / conversation. */
const SESSION_QUALIFIER_RE = /\b(?:session|conversation)\b/i;
/**
 * Wording that widens a "yes" beyond this single action: remembered, automatic, mode-changing or folder-wide grants.
 * An affirmative option carrying any of these is never `"once"`.
 */
const GRANT_QUALIFIER_RE =
  /\b(?:always|don'?t ask|do not ask|never ask|remember|permanent(?:ly)?|auto[- ]?(?:approve|accept|run|mode)|switch(?:es|ing)? (?:to|into)|accept edits|bypass|without (?:asking|approval|prompting|confirmation)|all|every|from now on|(?:in|for|from|to|within) this (?:project|folder|directory|workspace|repo(?:sitory)?))\b/i;
/** Trusting something (a folder, a server, a tool) is saved for good. */
const TRUST_WORD_RE = /\btrust(?:ed|ing|s)?\b/i;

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
  return SESSION_QUALIFIER_RE.test(label) || GRANT_QUALIFIER_RE.test(label) || TRUST_WORD_RE.test(label);
}

/**
 * What a "yes" to `questionLine` grants: `"workspace"` for a plain workspace-trust dialog, `"other"` when the question
 * asks to trust something else or something more (every affirmative is then a read-only persistent grant), else `null`.
 */
export function trustDialogKind(questionLine: string | undefined): "workspace" | "other" | null {
  if (questionLine === undefined) return null;
  if (WORKSPACE_TRUST_QUESTION_RE.test(questionLine)) return "workspace";
  return TRUST_WORD_RE.test(questionLine) ? "other" : null;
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
    } else if (isDialogBoundary(candidate) && !BOX_INNER_SEPARATOR_RE.test(candidate)) {
      return false;
    }
  }
  return false;
}

interface Classified {
  scope: ApprovalOptionScope | null;
  workspaceTrust: boolean;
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
  const text = label.trim();
  if (!text) return UNRECOGNIZED;
  if (vocab.deny.test(text)) return { scope: "deny", workspaceTrust: false };
  if (trustDialog === "workspace" && !SESSION_QUALIFIER_RE.test(text) && WORKSPACE_TRUST_OPTION_RE.test(text)) {
    return { scope: "persistent", workspaceTrust: true };
  }
  if (vocab.persistentStart.test(text)) return { scope: "persistent", workspaceTrust: false };
  if (!vocab.affirmative.test(text)) return UNRECOGNIZED;
  if (SESSION_QUALIFIER_RE.test(text)) return { scope: "session", workspaceTrust: false };
  if (trustDialog !== null || GRANT_QUALIFIER_RE.test(text) || TRUST_WORD_RE.test(text)) {
    return { scope: "persistent", workspaceTrust: false };
  }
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

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (isDialogBoundary(line)) {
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
      continue;
    }
    if (ANY_CURSOR_MARKER_RE.test(line)) {
      totalCursorCount += 1;
    }
    entries.push({ line, afterBlank: sawBlank });
    sawBlank = false;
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
): { raw: RawOption[]; lastNumberedIdx: number } {
  let out: RawOption[] = [];
  let open: RawOption | null = null;
  let lastNumberedIdx = -1;
  for (let i = 0; i < entries.length; i++) {
    const { line, afterBlank } = entries[i]!;
    const trimmed = line.trim();
    if (FOOTER_OR_STATUS_LINE_RE.test(trimmed)) {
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
      } else {
        open = null;
      }
      continue;
    }
    if (open && !afterBlank && !ANY_CURSOR_MARKER_RE.test(line)) {
      open.label = `${open.label} ${trimmed}`;
      continue;
    }
    open = null;
  }
  return { raw: out, lastNumberedIdx };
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

  // Unnumbered menus cannot tell a wrapped label from the next sibling option. If the line right below the
  // highlighted option is unrecognised it may be the rest of that label (e.g. "for the rest of this session"),
  // so the highlighted option's scope is unknown: fail closed.
  if (highlightedIdx >= 0 && !raw[highlightedIdx]!.numbered) {
    const next = classified[highlightedIdx + 1];
    if (next && next.scope === null) classified[highlightedIdx] = UNRECOGNIZED;
  }

  return raw.map((item, i) => {
    const { scope, workspaceTrust } = classified[i]!;
    const highlighted = i === highlightedIdx;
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
    };
  });
}

function collectUnnumberedSiblingCandidates(
  entries: ReadonlyArray<{ line: string; afterBlank: boolean }>,
  cursorRe: RegExp,
  classify: Classifier,
): RawOption[] {
  const toRaw = (items: Array<{ label: string; hasCursor: boolean }>): RawOption[] =>
    items.map((item, i) => ({ index: i + 1, label: item.label, hasCursor: item.hasCursor, numbered: false }));

  const firstCursorIdx = entries.findIndex(({ line }) => cursorRe.test(line));
  if (firstCursorIdx >= 0) {
    const before: Array<{ label: string; hasCursor: boolean }> = [];
    for (let i = firstCursorIdx - 1; i >= 0; i--) {
      const { line } = entries[i]!;
      const trimmed = line.trim();
      if (!trimmed || FOOTER_OR_STATUS_LINE_RE.test(trimmed)) break;
      if (ANY_CURSOR_MARKER_RE.test(line)) break;
      const scope = classify(trimmed).scope;
      if (scope === null && COMMAND_BODY_LINE_RE.test(trimmed)) break;
      // Stop on a blank separator above the cursor unless the line is an explicit known option.
      if (entries[i + 1]?.afterBlank && scope === null) break;
      before.unshift({ label: trimmed, hasCursor: false });
    }

    const fromCursor: Array<{ label: string; hasCursor: boolean }> = [];
    for (let i = firstCursorIdx; i < entries.length; i++) {
      const { line, afterBlank } = entries[i]!;
      const trimmed = line.trim();
      if (!trimmed || FOOTER_OR_STATUS_LINE_RE.test(trimmed)) break;
      const cursorMatch = line.match(cursorRe);
      if (cursorMatch) {
        const label = cursorMatch[2]!.trim();
        if (label) fromCursor.push({ label, hasCursor: true });
        continue;
      }
      if (ANY_CURSOR_MARKER_RE.test(line)) continue;
      const scope = classify(trimmed).scope;
      if (afterBlank && scope === null) break;
      fromCursor.push({ label: trimmed, hasCursor: false });
    }

    return toRaw([...before, ...fromCursor]);
  }

  // No cursor visible: only treat lines as an unnumbered option menu when at least 2 known options appear.
  const knownCandidates: Array<{ label: string; hasCursor: boolean }> = [];
  for (const { line } of entries) {
    const trimmed = line.trim();
    if (!trimmed || FOOTER_OR_STATUS_LINE_RE.test(trimmed)) {
      if (knownCandidates.length > 0) break;
      continue;
    }
    if (ANY_CURSOR_MARKER_RE.test(line)) continue;
    if (classify(trimmed).scope !== null) {
      knownCandidates.push({ label: trimmed, hasCursor: false });
    } else if (knownCandidates.length > 0) {
      break;
    }
  }
  return knownCandidates.length >= 2 ? toRaw(knownCandidates) : [];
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

function finish(
  harness: ApprovalHarnessId,
  options: ApprovalOptionDescriptor[],
  ambiguousCursor: boolean,
): ParsedHarnessOptions {
  const highlightedOption = ambiguousCursor ? null : (options.find((opt) => opt.highlighted) ?? null);
  return { harness, options, highlightedOption, ambiguousCursor };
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
  const { entries, ambiguousCursor } = scanRegion(lines, opts?.extraCursorCount);
  const classify = classifierFor(CLAUDE_VOCABULARY, opts);

  const numbered = collectNumberedOptions(entries, CLAUDE_NUMBERED_OPTION_RE);
  let raw = numbered.raw;
  // Fallback for unnumbered Claude menus ONLY when Claude's strict `❯` cursor is explicitly present.
  if (
    shouldFallbackToUnnumbered(raw, numbered.lastNumberedIdx, entries, CLAUDE_CURSOR_RE) &&
    entries.some(({ line }) => CLAUDE_CURSOR_RE.test(line))
  ) {
    raw = collectUnnumberedSiblingCandidates(entries, CLAUDE_CURSOR_RE, classify);
  }
  const options = buildDescriptors(raw, classify, ambiguousCursor, { numberedDeny: "digit", arrows: true });
  return finish("claude", options, ambiguousCursor);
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
  const { entries, ambiguousCursor } = scanRegion(lines, opts?.extraCursorCount);
  const classify = classifierFor(CODEX_VOCABULARY, opts);
  const { raw } = collectNumberedOptions(entries, CODEX_NUMBERED_OPTION_RE);
  const options = buildDescriptors(raw, classify, ambiguousCursor, { numberedDeny: "esc", arrows: false });
  return finish("codex", options, ambiguousCursor);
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
  const { entries, ambiguousCursor } = scanRegion(lines, opts?.extraCursorCount);
  const classify = classifierFor(AGY_VOCABULARY, opts);
  const numbered = collectNumberedOptions(entries, AGY_NUMBERED_OPTION_RE);
  let raw = numbered.raw;
  if (shouldFallbackToUnnumbered(raw, numbered.lastNumberedIdx, entries, AGY_CURSOR_RE)) {
    raw = collectUnnumberedSiblingCandidates(entries, AGY_CURSOR_RE, classify);
  }
  const options = buildDescriptors(raw, classify, ambiguousCursor, { numberedDeny: "esc", arrows: true });
  return finish("agy", options, ambiguousCursor);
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
  const { entries, ambiguousCursor } = scanRegion(lines, opts?.extraCursorCount);
  const classify = classifierFor(PI_VOCABULARY, opts);

  const numbered = collectNumberedOptions(entries, PI_NUMBERED_OPTION_RE);
  let raw = numbered.raw;
  if (shouldFallbackToUnnumbered(raw, numbered.lastNumberedIdx, entries, PI_CURSOR_RE)) {
    raw = collectUnnumberedSiblingCandidates(entries, PI_CURSOR_RE, classify);
  }
  if (raw.length > 0) {
    return finish("pi", buildDescriptors(raw, classify, ambiguousCursor, { numberedDeny: "esc", arrows: true }), ambiguousCursor);
  }

  const hasInlineYn =
    (opts?.questionLine !== undefined && PI_YN_PROMPT_RE.test(opts.questionLine)) ||
    entries.some(({ line }) => PI_YN_PROMPT_RE.test(line));
  const options: ApprovalOptionDescriptor[] = hasInlineYn
    ? [
        { index: 1, scope: "once", label: "Yes", keySequence: ["y", "enter"], highlighted: false, readOnly: false },
        { index: 2, scope: "deny", label: "No", keySequence: ["n", "enter"], highlighted: false, readOnly: false },
      ]
    : [];
  return finish("pi", options, ambiguousCursor);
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
