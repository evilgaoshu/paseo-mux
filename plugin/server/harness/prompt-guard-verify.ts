import { normalizeComparisonText } from "./prompt-guard-box.js";
import { parseInputBox } from "./prompt-guard-parsers.js";
import { verifyScrolledComposerMatch } from "./prompt-guard-scrolled.js";
import type {
  GuardedPromptHarnessId,
  PastedInputCheck,
  VerifyPastedInputOptions,
} from "./prompt-guards.js";

/** Bare slash command prompt with no arguments (e.g. `/cost`, `/status`, `/compact`). */
const BARE_SLASH_COMMAND_RE = /^\/[A-Za-z][A-Za-z0-9:_-]*$/;
/** Slash command with a single non-whitespace argument (e.g. `/model gemini-4-neon-high`). */
const SLASH_COMMAND_WITH_SINGLE_ARG_RE = /^(\/[A-Za-z][A-Za-z0-9:_-]*)\s+(\S+)$/;

/** Collapsed paste badges emitted by Claude Code (`[Pasted text #1 +12 lines]` / `[Pasted text #1]`), Codex (`[Pasted Content 1234 chars]`), and Antigravity (`[Pasted text #1 1234 chars]` / `[Pasted text #1 +12 lines]`). */
const CLAUDE_PASTED_BADGE_RE = /^\[Pasted text #\d+(?: \+(\d+) lines?)?\]$/;
const CLAUDE_TRAILING_PASTED_BADGE_RE = /^([\s\S]*?)\[Pasted text #\d+(?: \+(\d+) lines?)?\]$/;
const CODEX_PASTED_BADGE_RE = /^\[Pasted Content (\d+) chars?\]$/i;
const CODEX_TRAILING_PASTED_BADGE_RE = /^([\s\S]*?)\[Pasted Content (\d+) chars?\]$/i;
const AGY_PASTED_BADGE_RE = /^\[Pasted text #\d+ (?:(\d+) chars?|\+(\d+) lines?)\]$/i;
const AGY_TRAILING_PASTED_BADGE_RE = /^([\s\S]*?)\[Pasted text #\d+ (?:(\d+) chars?|\+(\d+) lines?)\]$/i;
const LONG_PASTE_COLLAPSE_MIN_CHARS = 200;

/**
 * Recognised numbered TUI image attachment chip tokens allowed in leading prefixes when
 * `allowLeadingAttachments` is true (`[Image #1]`, `[image #2]`, `[Image 1]`, `[Attached image #1]`,
 * `<image 1>`). Bare no-number/no-path forms (`[Image]`, `<image>`) and arbitrary colon-chip text
 * are refused; colon chips require an exact match against `expectedAttachmentPaths`.
 */
const NUMBERED_ATTACHMENT_CHIP_RE = /^(?:\[(?:Image|image|Attached image)\s+#?\d+\]|<image\s+\d+>)/;

const NUMBERED_CHIP_PREFIXES: ReadonlyArray<{
  readonly prefix: string;
  readonly allowHash: boolean;
  readonly closeChar: "]" | ">";
}> = [
  { prefix: "[Attached image", allowHash: true, closeChar: "]" },
  { prefix: "[Image", allowHash: true, closeChar: "]" },
  { prefix: "[image", allowHash: true, closeChar: "]" },
  { prefix: "<image", allowHash: false, closeChar: ">" },
];

const COLON_CHIP_PREFIXES = ["[Attached image:", "[Image:", "[image:"] as const;

/**
 * Match an exact attachment path variant starting at `(startLine, startCol)` across display line
 * breaks. Every character on a line must match verbatim; a display wrap (`\n`) at the end of a
 * line matches either zero characters (mid-token wrap) or a single real space in `variant` whose
 * trailing/leading space was trimmed at the wrap boundary.
 */
function matchWrappedVariant(
  lines: readonly string[],
  startLine: number,
  startCol: number,
  variant: string,
): { line: number; col: number } | null {
  let l = startLine;
  let c = startCol;
  let vPos = 0;

  while (vPos < variant.length) {
    if (l >= lines.length) return null;
    const line = lines[l]!;
    const remLineLen = line.length - c;
    const remVariantLen = variant.length - vPos;

    if (remLineLen >= remVariantLen) {
      if (!line.startsWith(variant.slice(vPos), c)) return null;
      return { line: l, col: c + remVariantLen };
    }

    if (remLineLen === 0) return null;
    const remLine = line.slice(c);
    if (!variant.startsWith(remLine, vPos)) return null;
    vPos += remLineLen;
    l += 1;
    c = 0;
    // A display wrap at a real space inside the path loses that single space when lines are trimmed.
    if (vPos < variant.length && variant[vPos] === " ") {
      vPos += 1;
    }
  }

  return null;
}

function advancePastWhitespace(
  lines: readonly string[],
  line: number,
  col: number,
): { line: number; col: number } {
  let l = line;
  let c = col;
  while (l < lines.length) {
    const cur = lines[l]!;
    while (c < cur.length && /\s/.test(cur[c]!)) {
      c += 1;
    }
    if (c < cur.length) {
      return { line: l, col: c };
    }
    l += 1;
    c = 0;
  }
  return { line: l, col: 0 };
}

/**
 * Match a recognised numbered TUI attachment chip at `(startLine, startCol)` (e.g. `[Image #1]`,
 * `[image #2]`, `<image 1>`), allowing display line breaks inside the chip.
 */
function matchWrappedNumberedChip(
  lines: readonly string[],
  startLine: number,
  startCol: number,
): { line: number; col: number } | null {
  const firstLine = lines[startLine]!;
  const sameLineMatch = firstLine.slice(startCol).match(NUMBERED_ATTACHMENT_CHIP_RE);
  if (sameLineMatch) {
    return { line: startLine, col: startCol + sameLineMatch[0].length };
  }

  const openChar = firstLine[startCol];
  if (openChar !== "[" && openChar !== "<") return null;

  for (const spec of NUMBERED_CHIP_PREFIXES) {
    if (spec.prefix[0] !== openChar) continue;
    const prefixEnd = matchWrappedVariant(lines, startLine, startCol, spec.prefix);
    if (!prefixEnd) continue;

    // Numbered chips require whitespace (or a display line wrap) between the label and the number.
    const afterSep = advancePastWhitespace(lines, prefixEnd.line, prefixEnd.col);
    if (afterSep.line === prefixEnd.line && afterSep.col === prefixEnd.col) continue;
    if (afterSep.line >= lines.length) continue;

    let l = afterSep.line;
    let c = afterSep.col;

    if (spec.allowHash && lines[l]![c] === "#") {
      c += 1;
      if (c === lines[l]!.length) {
        l += 1;
        c = 0;
        if (l >= lines.length) continue;
      }
    }

    let digitCount = 0;
    while (l < lines.length) {
      const ch = lines[l]![c];
      if (ch !== undefined && ch >= "0" && ch <= "9") {
        digitCount += 1;
        c += 1;
        if (c === lines[l]!.length) {
          l += 1;
          c = 0;
        }
      } else {
        break;
      }
    }
    if (digitCount === 0) continue;

    if (l < lines.length && lines[l]![c] === spec.closeChar) {
      return { line: l, col: c + 1 };
    }
  }
  return null;
}

/**
 * Match a colon-form attachment chip (`[Image: <path>]`, `[image: <path>]`, or
 * `[Attached image: <path>]`) at `(startLine, startCol)` ONLY when the payload after `:` matches an
 * entry in `normalizedPaths` verbatim (preserving display-wrap semantics via `matchWrappedVariant`,
 * never accepting arbitrary free text).
 */
function matchWrappedColonChip(
  lines: readonly string[],
  startLine: number,
  startCol: number,
  normalizedPaths: readonly string[],
): { line: number; col: number } | null {
  if (normalizedPaths.length === 0) return null;
  if (lines[startLine]![startCol] !== "[") return null;

  for (const prefix of COLON_CHIP_PREFIXES) {
    const prefixEnd = matchWrappedVariant(lines, startLine, startCol, prefix);
    if (!prefixEnd) continue;

    const pathStart = advancePastWhitespace(lines, prefixEnd.line, prefixEnd.col);
    if (pathStart.line >= lines.length) return null;

    for (const p of normalizedPaths) {
      const chipEnd = matchWrappedVariant(lines, pathStart.line, pathStart.col, `${p}]`);
      if (chipEnd) return chipEnd;
    }
    return null;
  }
  return null;
}

/**
 * Match a recognised TUI attachment chip at `(startLine, startCol)`, allowing display line breaks
 * inside the chip (e.g. `[Image\n#1]` or `[Attached image:\n/tmp/img.png]`).
 */
function matchWrappedChip(
  lines: readonly string[],
  startLine: number,
  startCol: number,
  normalizedPaths: readonly string[],
): { line: number; col: number } | null {
  return (
    matchWrappedNumberedChip(lines, startLine, startCol) ??
    matchWrappedColonChip(lines, startLine, startCol, normalizedPaths)
  );
}

/**
 * Strictly validate that a leading prefix before `expectedText` (when `allowLeadingAttachments` is true)
 * consists ONLY of recognised TUI image chips (e.g. `[Image #1]` or `[Image: <expected path>]`) and/or
 * the exact attachment paths we pasted (preserving line breaks so terminal-wrapped paths match without
 * accepting literal spaces or leftover drafts).
 * Any leftover user draft text in the prefix fails this check.
 */
export function isOnlyAttachmentPrefix(
  prefix: string | readonly string[],
  expectedAttachmentPaths?: readonly string[],
): boolean {
  const rawLines = typeof prefix === "string" ? prefix.split("\n") : prefix;
  const lines = rawLines.map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length === 0) return true;

  const normalizedPaths = Array.from(
    new Set(
      (expectedAttachmentPaths ?? [])
        .map((p) => p.trim())
        .filter((p) => p.length > 0),
    ),
  )
    // Match longer paths first so one path doesn't partially match another.
    .sort((a, b) => b.length - a.length);

  let cursor = { line: 0, col: 0 };
  while (cursor.line < lines.length) {
    // 1. Recognised TUI attachment chip (`[Image #1]`, `[image #2]`, `<image 1>`, or `[Image: <expected path>]`)
    const chipEnd = matchWrappedChip(lines, cursor.line, cursor.col, normalizedPaths);
    if (chipEnd) {
      cursor = advancePastWhitespace(lines, chipEnd.line, chipEnd.col);
      continue;
    }

    // 2. Exact pasted attachment file path (optionally wrapped in single or double quotes)
    let matchedPath = false;
    for (const p of normalizedPaths) {
      const variants = [p, `'${p}'`, `"${p}"`];
      for (const variant of variants) {
        const end = matchWrappedVariant(lines, cursor.line, cursor.col, variant);
        if (!end) continue;
        const after = lines[end.line]!.slice(end.col);
        if (
          after.length === 0 ||
          /^\s/.test(after) ||
          matchWrappedChip(lines, end.line, end.col, normalizedPaths) !== null
        ) {
          cursor = advancePastWhitespace(lines, end.line, end.col);
          matchedPath = true;
          break;
        }
      }
      if (matchedPath) break;
    }
    if (matchedPath) continue;

    return false;
  }

  return true;
}

/**
 * Locate the start index in `rawLine` whose whitespace-normalized suffix equals `normalizedSuffix`,
 * preserving exact internal whitespace in the preceding prefix slice.
 */
function findNormalizedSuffixStart(rawLine: string, normalizedSuffix: string): number {
  let rawIdx = rawLine.length;
  let sufIdx = normalizedSuffix.length;
  while (sufIdx > 0) {
    if (rawIdx <= 0) return -1;
    const targetChar = normalizedSuffix[sufIdx - 1]!;
    if (targetChar === " ") {
      if (!/\s/.test(rawLine[rawIdx - 1]!)) return -1;
      while (rawIdx > 0 && /\s/.test(rawLine[rawIdx - 1]!)) {
        rawIdx--;
      }
      sufIdx--;
    } else {
      if (rawLine[rawIdx - 1] !== targetChar) return -1;
      rawIdx--;
      sufIdx--;
    }
  }
  return rawIdx;
}

/**
 * Linear O(N) segment matcher allowing each `\n` line break in `parsedText` to match either
 * zero characters (soft-wrapped CJK / long URLs) or a single space (word-boundary wrap / explicit newline),
 * while requiring exact character equality within every segment.
 *
 * When `allowLeadingAttachments` is true, returns the unmatched leading lines (preserving display
 * line breaks and exact internal whitespace) so the caller can strictly verify that the prefix
 * contains ONLY image chips / pasted attachment paths.
 */
function matchWrappedSegments(
  parsedText: string,
  expectedText: string,
  allowLeadingAttachments: boolean,
): { matched: true; leadingLines: readonly string[] } | { matched: false } {
  const rawLines = parsedText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const segments = rawLines.map((segment) => normalizeComparisonText(segment));
  const target = normalizeComparisonText(expectedText);

  if (!allowLeadingAttachments) {
    if (segments.length === 0) {
      return target.length === 0 ? { matched: true, leadingLines: [] } : { matched: false };
    }
    let pos = 0;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      if (i > 0 && target[pos] === " ") {
        pos++;
      }
      if (!target.startsWith(seg, pos)) {
        return { matched: false };
      }
      pos += seg.length;
    }
    return pos === target.length ? { matched: true, leadingLines: [] } : { matched: false };
  }

  if (target.length === 0 || segments.length === 0) return { matched: false };
  let end = target.length;
  for (let i = segments.length - 1; i >= 0 && end > 0; i--) {
    const seg = segments[i]!;
    if (i < segments.length - 1 && target[end - 1] === " ") {
      end--;
    }
    if (seg.length <= end) {
      if (target.slice(end - seg.length, end) !== seg) {
        return { matched: false };
      }
      end -= seg.length;
      if (end === 0) {
        return { matched: true, leadingLines: rawLines.slice(0, i) };
      }
    } else {
      const remaining = target.slice(0, end);
      if (!seg.endsWith(remaining)) {
        return { matched: false };
      }
      const rawLine = rawLines[i]!;
      const suffixStart = findNormalizedSuffixStart(rawLine, remaining);
      if (suffixStart < 0) {
        return { matched: false };
      }
      const sameLinePrefix = rawLine.slice(0, suffixStart);
      if (sameLinePrefix.length > 0 && !/\s$/.test(sameLinePrefix) && !/[\])>]$/.test(sameLinePrefix)) {
        return { matched: false };
      }
      const trimmedSameLinePrefix = sameLinePrefix.trimEnd();
      const leadingLines = trimmedSameLinePrefix
        ? [...rawLines.slice(0, i), trimmedSameLinePrefix]
        : rawLines.slice(0, i);
      return { matched: true, leadingLines };
    }
  }
  return { matched: false };
}

function claudeBadgeMatchesExtraLines(countGroup: string | undefined, expectedExtraLines: number): boolean {
  if (countGroup === undefined) return expectedExtraLines === 0;
  const badgeExtraLines = Number.parseInt(countGroup, 10);
  return badgeExtraLines > 0 && badgeExtraLines === expectedExtraLines;
}

function matchesClaudePasteBadge(
  trimmedActual: string,
  expectedExtraLines: number,
  options?: VerifyPastedInputOptions,
): boolean {
  const exact = trimmedActual.match(CLAUDE_PASTED_BADGE_RE);
  if (exact) {
    return claudeBadgeMatchesExtraLines(exact[1], expectedExtraLines);
  }
  if (options?.allowLeadingAttachments === true) {
    const trailing = trimmedActual.match(CLAUDE_TRAILING_PASTED_BADGE_RE);
    if (trailing && isOnlyAttachmentPrefix(trailing[1]!, options.expectedAttachmentPaths)) {
      return claudeBadgeMatchesExtraLines(trailing[2], expectedExtraLines);
    }
  }
  return false;
}

function matchesCodexPasteBadge(
  trimmedActual: string,
  expectedChars: number,
  options?: VerifyPastedInputOptions,
): boolean {
  const exact = trimmedActual.match(CODEX_PASTED_BADGE_RE);
  if (exact) {
    return Number.parseInt(exact[1]!, 10) === expectedChars;
  }
  if (options?.allowLeadingAttachments === true) {
    const trailing = trimmedActual.match(CODEX_TRAILING_PASTED_BADGE_RE);
    if (trailing && isOnlyAttachmentPrefix(trailing[1]!, options.expectedAttachmentPaths)) {
      return Number.parseInt(trailing[2]!, 10) === expectedChars;
    }
  }
  return false;
}

/** agy reports either the pasted character count or the number of newlines (`+N lines`, N > 0). */
function agyBadgeMatchesCount(
  charGroup: string | undefined,
  lineGroup: string | undefined,
  expectedChars: number,
  expectedExtraLines: number,
): boolean {
  if (charGroup !== undefined) return Number.parseInt(charGroup, 10) === expectedChars;
  const badgeExtraLines = Number.parseInt(lineGroup!, 10);
  return badgeExtraLines > 0 && badgeExtraLines === expectedExtraLines;
}

function matchesAgyPasteBadge(
  trimmedActual: string,
  expectedChars: number,
  expectedExtraLines: number,
  options?: VerifyPastedInputOptions,
): boolean {
  const exact = trimmedActual.match(AGY_PASTED_BADGE_RE);
  if (exact) {
    return agyBadgeMatchesCount(exact[1], exact[2], expectedChars, expectedExtraLines);
  }
  if (options?.allowLeadingAttachments === true) {
    const trailing = trimmedActual.match(AGY_TRAILING_PASTED_BADGE_RE);
    if (trailing && isOnlyAttachmentPrefix(trailing[1]!, options.expectedAttachmentPaths)) {
      return agyBadgeMatchesCount(trailing[2], trailing[3], expectedChars, expectedExtraLines);
    }
  }
  return false;
}

function matchesExpectedBoxText(
  harness: GuardedPromptHarnessId,
  boxText: string,
  expectedText: string,
  options?: VerifyPastedInputOptions,
): boolean {
  const allowLeading = options?.allowLeadingAttachments === true;
  const normalizedExpected = expectedText.replace(/\r\n?/g, "\n");
  const expectedExtraLines = normalizedExpected.split("\n").length - 1;
  const expectedChars = Array.from(normalizedExpected).length;
  const isLongOrMultiline = expectedExtraLines > 0 || expectedChars >= LONG_PASTE_COLLAPSE_MIN_CHARS;
  const trimmedActual = boxText.trim();

  // Handle collapsed paste badges emitted by Claude Code (`+M lines`), Codex (`N chars`), and
  // Antigravity (`#N M chars` / `#N +M lines`) for multi-line or long pastes, verifying the reported count matches.
  if (isLongOrMultiline) {
    if (harness === "claude" && matchesClaudePasteBadge(trimmedActual, expectedExtraLines, options)) {
      return true;
    }
    if (harness === "codex" && matchesCodexPasteBadge(trimmedActual, expectedChars, options)) {
      return true;
    }
    if (harness === "agy" && matchesAgyPasteBadge(trimmedActual, expectedChars, expectedExtraLines, options)) {
      return true;
    }
  }

  const res = matchWrappedSegments(boxText, expectedText, allowLeading);
  if (!res.matched) return false;
  if (!allowLeading) return true;
  return isOnlyAttachmentPrefix(res.leadingLines, options?.expectedAttachmentPaths);
}

function isBareSlashCommand(text: string): boolean {
  return BARE_SLASH_COMMAND_RE.test(text.trim());
}

export function verifyPastedInput(
  harness: GuardedPromptHarnessId,
  screenText: string,
  expectedText: string,
  options?: VerifyPastedInputOptions,
): PastedInputCheck {
  const parsed = parseInputBox(harness, screenText, { allowUnstyledSingleLineDraft: true });
  switch (parsed.kind) {
    case "completion_menu": {
      // Bare slash commands (e.g. `/cost`, `/status`, `/compact`) keep the TUI's slash menu open
      // while typed; Enter executes the highlighted row. Allow submission ONLY when the uniquely
      // cursor-highlighted slash row matches the exact command we typed (primary or explicit alias)
      // so partial prefixes like `/clea` never accidentally execute `/clear`.
      const trimmed = expectedText.trim();
      const trimmedCmd = trimmed.toLowerCase();
      if (
        parsed.menuKind === "slash" &&
        isBareSlashCommand(trimmed) &&
        parsed.highlightedSlashCommands?.includes(trimmedCmd) === true &&
        matchesExpectedBoxText(harness, parsed.text, expectedText, options)
      ) {
        return { ok: true };
      }
      // Slash commands with a single argument (e.g. `agy` `/model gemini-4-neon-high`) can also keep
      // a live argument picker open; Enter executes the highlighted candidate. Allow submission ONLY
      // when the uniquely cursor-highlighted candidate row's exact argument token equals the typed
      // argument so ambiguous prefixes like `/model gemini` or `/model gemini-4-carbon` stay refused.
      const singleArgMatch = trimmed.match(SLASH_COMMAND_WITH_SINGLE_ARG_RE);
      if (
        parsed.menuKind === "slash" &&
        singleArgMatch &&
        parsed.highlightedArgTokens?.includes(singleArgMatch[2]!.toLowerCase()) === true &&
        matchesExpectedBoxText(harness, parsed.text, expectedText, options)
      ) {
        return { ok: true };
      }
      return { ok: false, reason: "completion_menu" };
    }
    case "bash_mode":
      return { ok: false, reason: "bash_mode" };
    case "unknown":
      return { ok: false, reason: "unrecognised" };
    case "empty":
      return expectedText.trim() === "" ? { ok: true } : { ok: false, reason: "mismatch" };
    case "draft":
      if (parsed.scrolled) {
        return verifyScrolledComposerMatch(parsed.text, expectedText, parsed.scrolled, options)
          ? { ok: true }
          : { ok: false, reason: "mismatch" };
      }
      return matchesExpectedBoxText(harness, parsed.text, expectedText, options)
        ? { ok: true }
        : { ok: false, reason: "mismatch" };
  }
}
