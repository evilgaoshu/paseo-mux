import type { ApprovalOptionDescriptor, ApprovalOptionScope } from "../../shared/decision.js";

export type ApprovalHarnessId = "claude" | "codex" | "agy" | "pi";

export interface ParsedHarnessOptions {
  harness: ApprovalHarnessId | null;
  options: ApprovalOptionDescriptor[];
  highlightedOption: ApprovalOptionDescriptor | null;
  ambiguousCursor: boolean;
}

export interface ParseHarnessOptionsContext {
  /** Prompt question line (e.g. `lines[titleIdx]`), used by Pi for inline `[y/n]` / `(y/n)` prompts. */
  questionLine?: string;
  /** Additional cursor-marker lines observed outside `lines` (e.g. past a box border). */
  extraCursorCount?: number;
}

const BOX_BORDER_RE = /^[\s─━═\-_=│┃┌┐└┘├┤┬┴┼╭╮╰╯·•]+$/;
/** Any selection-cursor glyph across all supported harnesses; used for cross-cursor ambiguity detection. */
export const ANY_CURSOR_MARKER_RE = /^\s*[❯›>▶➤→]\s*/;

/**
 * Qualifiers that expand an approval beyond a single one-time action.
 * Never allow any option containing these qualifiers to be classified as `"once"`.
 */
const PERSISTENT_OR_SESSION_QUALIFIER_RE =
  /\b(?:always|don'?t ask|do not ask|never ask|session|conversation|remember|permanent(?:ly)?|auto[- ]?(?:approve|accept|run)|all\s+(?:edits|commands|files|tools)|all|every|from now on)\b/i;

/** Common navigation/footer/status hints drawn below interactive TUI menus. */
const FOOTER_OR_STATUS_LINE_RE =
  /^(?:[↑↓←→/]+\s*(?:to\s+)?(?:navigate|move|select)|esc\s+(?:to\s+)?(?:cancel|exit|back|dismiss)|ctrl\+c\s+(?:to\s+)?(?:cancel|exit|abort)|tab\s+(?:to\s+)?amend|enter\s+(?:to\s+)?confirm|press\s+(?:enter|esc|↑|↓)\b|use\s+(?:arrow|↑|↓)|[\u2800-\u28FF]|auto\s*·|.*·\s*(?:enter\s+(?:to\s+)?confirm|esc\s+(?:to\s+)?cancel|tab\s+(?:to\s+)?amend))/i;

/** Shell/code body markers that cannot be sibling unnumbered options before a cursor. */
const COMMAND_BODY_LINE_RE = /^(?:\$\s|>\s|```|│|─|#|\/|~\/|\.\.?\/)|(?:&&|\|\||<<)/;

interface ScannedRegion {
  /** Non-empty lines before the first box boundary, paired with whether a blank line immediately preceded them. */
  entries: Array<{ line: string; afterBlank: boolean }>;
  totalCursorCount: number;
  ambiguousCursor: boolean;
}

function isBoundary(line: string): boolean {
  return line.trim().length > 0 && BOX_BORDER_RE.test(line);
}

/**
 * Stage 1 invariant: only `"once"` and `"deny"` are actionable on mobile;
 * `"session"`, `"persistent"`, and unrecognized (`null`) options are read-only.
 */
function isReadOnlyScope(scope: ApprovalOptionScope | null): boolean {
  return scope === null || scope === "session" || scope === "persistent";
}

function scanRegion(lines: readonly string[], extraCursorCount = 0): ScannedRegion {
  const entries: Array<{ line: string; afterBlank: boolean }> = [];
  let totalCursorCount = extraCursorCount;
  let boundaryIdx = -1;
  let sawBlank = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (isBoundary(line)) {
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

  // A border-like line (e.g. `-----` inside a command body) can end the option scan early;
  // any cursor marker drawn past it must still count toward ambiguity so we fail closed.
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
const CLAUDE_DENY_RE = /^(?:no|deny|cancel)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i;
const CLAUDE_AFFIRMATIVE_RE = /^(?:yes|allow|approve|proceed|run|confirm|trust)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i;
const CLAUDE_SESSION_RE = /\b(?:during this session|for this session|for the rest of this session|in this session|this session)\b/i;
const CLAUDE_PERSISTENT_START_RE = /^always\s+(?:allow|approve|trust|run|accept)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i;
const CLAUDE_PERSISTENT_RE = /\b(?:don'?t ask again|do not ask again|never ask again|always allow|allow always|always)\b/i;
const CLAUDE_ONCE_RE =
  /^(?:yes(?:[.,!]?\s*(?:proceed|once|this time|allow once|run once|continue|(?:i\s+)?trust\b.*|(?:allow|run)\s+this\s+(?:command|tool|edit|file|action)))?|allow(?:\s+once)?|approve(?:\s+once)?|proceed|run\s+once|confirm)(?:\s*\([^)]*\))?[.,!]?$/i;

function classifyClaudeOption(label: string): ApprovalOptionScope | null {
  const text = label.trim();
  if (!text) return null;
  if (CLAUDE_DENY_RE.test(text)) return "deny";
  if (CLAUDE_AFFIRMATIVE_RE.test(text) && CLAUDE_SESSION_RE.test(text)) return "session";
  if (CLAUDE_PERSISTENT_START_RE.test(text) || (CLAUDE_AFFIRMATIVE_RE.test(text) && CLAUDE_PERSISTENT_RE.test(text))) {
    return "persistent";
  }
  if (!PERSISTENT_OR_SESSION_QUALIFIER_RE.test(text) && CLAUDE_ONCE_RE.test(text)) {
    return "once";
  }
  return null;
}

export function parseClaudeApprovalOptions(
  lines: readonly string[],
  opts?: ParseHarnessOptionsContext,
): ParsedHarnessOptions {
  const { entries, ambiguousCursor } = scanRegion(lines, opts?.extraCursorCount);
  const options: ApprovalOptionDescriptor[] = [];

  for (const { line } of entries) {
    if (FOOTER_OR_STATUS_LINE_RE.test(line.trim())) continue;
    const match = line.match(CLAUDE_NUMBERED_OPTION_RE);
    if (!match) continue;
    const hasCursor = Boolean(match[1]);
    const index = Number.parseInt(match[2]!, 10);
    const label = match[3]!.trim();
    if (!label) continue;

    const scope = classifyClaudeOption(label);
    const highlighted = !ambiguousCursor && hasCursor;
    const readOnly = isReadOnlyScope(scope);
    let keySequence: readonly string[] | null;
    if (scope === null) {
      keySequence = null;
    } else if (highlighted) {
      keySequence = ["enter"];
    } else if (index >= 1 && index <= 9) {
      keySequence = [String(index)];
    } else if (scope === "deny") {
      keySequence = ["esc"];
    } else {
      keySequence = null;
    }

    options.push({ index, scope, label, keySequence, highlighted, readOnly });
  }

  // Fallback for unnumbered Claude menus ONLY when Claude's strict `❯` cursor is explicitly present.
  if (options.length === 0 && entries.some(({ line }) => CLAUDE_CURSOR_RE.test(line))) {
    const unnumbered = collectUnnumberedSiblingCandidates(entries, CLAUDE_CURSOR_RE, classifyClaudeOption);
    for (let i = 0; i < unnumbered.length; i++) {
      const candidate = unnumbered[i]!;
      const scope = classifyClaudeOption(candidate.label);
      const highlighted = !ambiguousCursor && candidate.hasCursor;
      const readOnly = isReadOnlyScope(scope);
      let keySequence: readonly string[] | null;
      if (scope === null) {
        keySequence = null;
      } else if (highlighted) {
        keySequence = ["enter"];
      } else if (scope === "deny") {
        keySequence = ["esc"];
      } else {
        keySequence = null;
      }
      options.push({
        index: i + 1,
        scope,
        label: candidate.label,
        keySequence,
        highlighted,
        readOnly,
      });
    }
  }

  const highlightedOption = ambiguousCursor ? null : (options.find((opt) => opt.highlighted) ?? null);
  return { harness: "claude", options, highlightedOption, ambiguousCursor };
}

// ---------------------------------------------------------------------------
// Codex parser (cursor strictly `›`, numbered `1. ...` / `1) ...`)
// ---------------------------------------------------------------------------

const CODEX_NUMBERED_OPTION_RE = /^\s*(?:(›)\s*)?(\d+)[.)]\s+(.+)$/;
const CODEX_DENY_RE = /^(?:no|deny|cancel|skip)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i;
const CODEX_AFFIRMATIVE_RE = /^(?:yes|allow|approve|proceed|confirm|trust)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i;
const CODEX_SESSION_RE = /\b(?:for this session|during this session|in this session|this session)\b/i;
const CODEX_PERSISTENT_START_RE = /^always\s+(?:allow|approve|trust|run|accept|proceed)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i;
const CODEX_PERSISTENT_RE = /\b(?:don'?t ask again|do not ask again|never ask again|always allow|allow always|always)\b/i;
const CODEX_ONCE_RE =
  /^(?:yes(?:[.,!]?\s*(?:proceed|continue|once|this time|allow once|run once|(?:i\s+)?trust\b.*))?|approve(?:\s+once)?|allow(?:\s+once)?|proceed|confirm)(?:\s*\([^)]*\))?[.,!]?$/i;

function classifyCodexOption(label: string): ApprovalOptionScope | null {
  const text = label.trim();
  if (!text) return null;
  if (CODEX_DENY_RE.test(text)) return "deny";
  if (CODEX_AFFIRMATIVE_RE.test(text) && CODEX_SESSION_RE.test(text)) return "session";
  if (CODEX_PERSISTENT_START_RE.test(text) || (CODEX_AFFIRMATIVE_RE.test(text) && CODEX_PERSISTENT_RE.test(text))) {
    return "persistent";
  }
  if (!PERSISTENT_OR_SESSION_QUALIFIER_RE.test(text) && CODEX_ONCE_RE.test(text)) {
    return "once";
  }
  return null;
}

export function parseCodexApprovalOptions(
  lines: readonly string[],
  opts?: ParseHarnessOptionsContext,
): ParsedHarnessOptions {
  const { entries, ambiguousCursor } = scanRegion(lines, opts?.extraCursorCount);
  const options: ApprovalOptionDescriptor[] = [];

  for (const { line } of entries) {
    const match = line.match(CODEX_NUMBERED_OPTION_RE);
    if (!match) continue;
    const hasCursor = Boolean(match[1]);
    const index = Number.parseInt(match[2]!, 10);
    const label = match[3]!.trim();
    if (!label) continue;

    const scope = classifyCodexOption(label);
    const highlighted = !ambiguousCursor && hasCursor;
    const readOnly = isReadOnlyScope(scope);
    let keySequence: readonly string[] | null;
    if (scope === null) {
      keySequence = null;
    } else if (highlighted) {
      keySequence = ["enter"];
    } else if (scope === "deny") {
      keySequence = ["esc"];
    } else if (index >= 1 && index <= 9) {
      keySequence = [String(index)];
    } else {
      keySequence = null;
    }

    options.push({ index, scope, label, keySequence, highlighted, readOnly });
  }

  const highlightedOption = ambiguousCursor ? null : (options.find((opt) => opt.highlighted) ?? null);
  return { harness: "codex", options, highlightedOption, ambiguousCursor };
}

// ---------------------------------------------------------------------------
// Antigravity parser (cursors `>`, `❯`, `›`; numbered & unnumbered sibling lists)
// ---------------------------------------------------------------------------

const AGY_CURSOR_RE = /^\s*([>❯›])\s*(.+)$/;
const AGY_NUMBERED_OPTION_RE = /^\s*(?:([>❯›])\s*)?(\d+)[.)]\s+(.+)$/;
const AGY_DENY_RE = /^(?:no|deny|cancel|reject|decline|exit|skip)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i;
const AGY_AFFIRMATIVE_RE = /^(?:yes|allow|approve|proceed|run|confirm|trust)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i;
const AGY_SESSION_RE = /\b(?:for this session|during this session|in this session|this session|for this conversation)\b/i;
const AGY_PERSISTENT_START_RE = /^always\s+(?:allow|approve|trust|run|accept|proceed)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i;
const AGY_PERSISTENT_RE =
  /\b(?:don'?t ask again|do not ask again|never ask again|always allow|allow always|always|remember|permanent(?:ly)?)\b/i;
const AGY_ONCE_RE =
  /^(?:yes(?:[.,!]?\s*(?:proceed|continue|once|this time|allow once|run once|(?:i\s+)?trust\b.*|(?:allow|run)\s+this\s+(?:command|tool|edit|file|action)))?|allow(?:\s+once)?|approve(?:\s+once)?|proceed|run(?:\s+once)?|confirm|trust(?:\s+this\s+(?:folder|project|workspace))?)(?:\s*\([^)]*\))?[.,!]?$/i;

function classifyAgyOption(label: string): ApprovalOptionScope | null {
  const text = label.trim();
  if (!text) return null;
  if (AGY_DENY_RE.test(text)) return "deny";
  if (AGY_AFFIRMATIVE_RE.test(text) && AGY_SESSION_RE.test(text)) return "session";
  if (AGY_PERSISTENT_START_RE.test(text) || (AGY_AFFIRMATIVE_RE.test(text) && AGY_PERSISTENT_RE.test(text))) {
    return "persistent";
  }
  if (!PERSISTENT_OR_SESSION_QUALIFIER_RE.test(text) && AGY_ONCE_RE.test(text)) {
    return "once";
  }
  return null;
}

interface RawMenuCandidate {
  label: string;
  hasCursor: boolean;
}

function collectUnnumberedSiblingCandidates(
  entries: ReadonlyArray<{ line: string; afterBlank: boolean }>,
  cursorRe: RegExp,
  classify: (label: string) => ApprovalOptionScope | null,
): RawMenuCandidate[] {
  const firstCursorIdx = entries.findIndex(({ line }) => cursorRe.test(line));
  if (firstCursorIdx >= 0) {
    const before: RawMenuCandidate[] = [];
    for (let i = firstCursorIdx - 1; i >= 0; i--) {
      const { line } = entries[i]!;
      const trimmed = line.trim();
      if (!trimmed || FOOTER_OR_STATUS_LINE_RE.test(trimmed)) break;
      if (ANY_CURSOR_MARKER_RE.test(line)) break;
      const scope = classify(trimmed);
      if (scope === null && COMMAND_BODY_LINE_RE.test(trimmed)) break;
      // Stop on a blank separator above the cursor unless the line is an explicit known option.
      if (entries[i + 1]?.afterBlank && scope === null) break;
      before.unshift({ label: trimmed, hasCursor: false });
    }

    const fromCursor: RawMenuCandidate[] = [];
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
      const scope = classify(trimmed);
      if (afterBlank && scope === null) break;
      fromCursor.push({ label: trimmed, hasCursor: false });
    }

    return [...before, ...fromCursor];
  }

  // No cursor visible: only treat lines as an unnumbered option menu when at least 2 known options appear.
  const knownCandidates: RawMenuCandidate[] = [];
  for (const { line } of entries) {
    const trimmed = line.trim();
    if (!trimmed || FOOTER_OR_STATUS_LINE_RE.test(trimmed)) {
      if (knownCandidates.length > 0) break;
      continue;
    }
    if (ANY_CURSOR_MARKER_RE.test(line)) continue;
    if (classify(trimmed) !== null) {
      knownCandidates.push({ label: trimmed, hasCursor: false });
    } else if (knownCandidates.length > 0) {
      break;
    }
  }
  return knownCandidates.length >= 2 ? knownCandidates : [];
}

function finalizeMenuOptions(
  rawOptions: ReadonlyArray<{ index: number; label: string; hasCursor: boolean; numbered: boolean }>,
  classify: (label: string) => ApprovalOptionScope | null,
  ambiguousCursor: boolean,
): ApprovalOptionDescriptor[] {
  const highlightedIdx = ambiguousCursor ? -1 : rawOptions.findIndex((item) => item.hasCursor);
  return rawOptions.map((item, i) => {
    const scope = classify(item.label);
    const highlighted = !ambiguousCursor && item.hasCursor;
    const readOnly = isReadOnlyScope(scope);
    let keySequence: readonly string[] | null;
    if (scope === null) {
      keySequence = null;
    } else if (highlighted) {
      keySequence = ["enter"];
    } else if (scope === "deny") {
      keySequence = ["esc"];
    } else if (item.numbered && item.index >= 1 && item.index <= 9) {
      keySequence = [String(item.index)];
    } else if (!item.numbered && highlightedIdx >= 0) {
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
      readOnly,
    };
  });
}

export function parseAgyApprovalOptions(
  lines: readonly string[],
  opts?: ParseHarnessOptionsContext,
): ParsedHarnessOptions {
  const { entries, ambiguousCursor } = scanRegion(lines, opts?.extraCursorCount);

  const numbered: Array<{ index: number; label: string; hasCursor: boolean; numbered: boolean }> = [];
  for (const { line } of entries) {
    const trimmed = line.trim();
    if (FOOTER_OR_STATUS_LINE_RE.test(trimmed)) continue;
    const match = line.match(AGY_NUMBERED_OPTION_RE);
    if (!match) continue;
    const label = match[3]!.trim();
    if (!label) continue;
    numbered.push({
      index: Number.parseInt(match[2]!, 10),
      label,
      hasCursor: Boolean(match[1]),
      numbered: true,
    });
  }

  let options: ApprovalOptionDescriptor[];
  if (numbered.length > 0) {
    options = finalizeMenuOptions(numbered, classifyAgyOption, ambiguousCursor);
  } else {
    const unnumbered = collectUnnumberedSiblingCandidates(entries, AGY_CURSOR_RE, classifyAgyOption).map(
      (candidate, i) => ({
        index: i + 1,
        label: candidate.label,
        hasCursor: candidate.hasCursor,
        numbered: false,
      }),
    );
    options = finalizeMenuOptions(unnumbered, classifyAgyOption, ambiguousCursor);
  }

  const highlightedOption = ambiguousCursor ? null : (options.find((opt) => opt.highlighted) ?? null);
  return { harness: "agy", options, highlightedOption, ambiguousCursor };
}

// ---------------------------------------------------------------------------
// Pi parser (cursors `❯`, `›`, `>`, `▶`; numbered, unnumbered, & inline [y/n])
// ---------------------------------------------------------------------------

const PI_CURSOR_RE = /^\s*([❯›>▶])\s*(.+)$/;
const PI_NUMBERED_OPTION_RE = /^\s*(?:([❯›>▶])\s*)?(\d+)[.)]\s+(.+)$/;
const PI_YN_PROMPT_RE = /(?:\[\s*y\s*\/\s*n\s*\]|\(\s*y\s*\/\s*n\s*\))/i;
const PI_DENY_RE = /^(?:no|deny|cancel|reject|decline|abort|skip)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i;
const PI_AFFIRMATIVE_RE = /^(?:yes|allow|approve|proceed|run|confirm|trust|ok)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i;
const PI_SESSION_RE = /\b(?:for (?:this )?session|during this session|in this session|this session)\b/i;
const PI_PERSISTENT_START_RE = /^always\s+(?:allow|approve|trust|run|accept|proceed)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i;
const PI_PERSISTENT_RE =
  /\b(?:don'?t ask again|do not ask again|never ask again|always allow|allow always|always|remember|permanent(?:ly)?)\b/i;
const PI_ONCE_RE =
  /^(?:yes(?:[.,!]?\s*(?:proceed|continue|once|this time|allow once|run once|(?:i\s+)?trust\b.*|(?:allow|run)\s+this\s+(?:command|tool|edit|file|action)))?|allow(?:\s+once)?|approve(?:\s+once)?|proceed|run(?:\s+once)?|confirm|ok)(?:\s*\([^)]*\))?[.,!]?$/i;

function classifyPiOption(label: string): ApprovalOptionScope | null {
  const text = label.trim();
  if (!text) return null;
  if (PI_DENY_RE.test(text)) return "deny";
  if (PI_AFFIRMATIVE_RE.test(text) && PI_SESSION_RE.test(text)) return "session";
  if (PI_PERSISTENT_START_RE.test(text) || (PI_AFFIRMATIVE_RE.test(text) && PI_PERSISTENT_RE.test(text))) {
    return "persistent";
  }
  if (!PERSISTENT_OR_SESSION_QUALIFIER_RE.test(text) && PI_ONCE_RE.test(text)) {
    return "once";
  }
  return null;
}

export function parsePiApprovalOptions(
  lines: readonly string[],
  opts?: ParseHarnessOptionsContext,
): ParsedHarnessOptions {
  const { entries, ambiguousCursor } = scanRegion(lines, opts?.extraCursorCount);

  const numbered: Array<{ index: number; label: string; hasCursor: boolean; numbered: boolean }> = [];
  for (const { line } of entries) {
    const trimmed = line.trim();
    if (FOOTER_OR_STATUS_LINE_RE.test(trimmed)) continue;
    const match = line.match(PI_NUMBERED_OPTION_RE);
    if (!match) continue;
    const label = match[3]!.trim();
    if (!label) continue;
    numbered.push({
      index: Number.parseInt(match[2]!, 10),
      label,
      hasCursor: Boolean(match[1]),
      numbered: true,
    });
  }

  let options: ApprovalOptionDescriptor[];
  if (numbered.length > 0) {
    options = finalizeMenuOptions(numbered, classifyPiOption, ambiguousCursor);
  } else {
    const unnumbered = collectUnnumberedSiblingCandidates(entries, PI_CURSOR_RE, classifyPiOption).map(
      (candidate, i) => ({
        index: i + 1,
        label: candidate.label,
        hasCursor: candidate.hasCursor,
        numbered: false,
      }),
    );
    if (unnumbered.length > 0) {
      options = finalizeMenuOptions(unnumbered, classifyPiOption, ambiguousCursor);
    } else {
      const hasInlineYn =
        (opts?.questionLine !== undefined && PI_YN_PROMPT_RE.test(opts.questionLine)) ||
        entries.some(({ line }) => PI_YN_PROMPT_RE.test(line));
      options = hasInlineYn
        ? [
            {
              index: 1,
              scope: "once",
              label: "Yes",
              keySequence: ["y", "enter"],
              highlighted: false,
              readOnly: false,
            },
            {
              index: 2,
              scope: "deny",
              label: "No",
              keySequence: ["n", "enter"],
              highlighted: false,
              readOnly: false,
            },
          ]
        : [];
    }
  }

  const highlightedOption = ambiguousCursor ? null : (options.find((opt) => opt.highlighted) ?? null);
  return { harness: "pi", options, highlightedOption, ambiguousCursor };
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
