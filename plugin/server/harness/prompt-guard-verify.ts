import { normalizeComparisonText } from "./prompt-guard-box.js";
import { parseInputBox } from "./prompt-guard-parsers.js";
import type {
  GuardedPromptHarnessId,
  PastedInputCheck,
  VerifyPastedInputOptions,
} from "./prompt-guards.js";

/** Bare slash command prompt with no arguments (e.g. `/cost`, `/status`, `/compact`). */
const BARE_SLASH_COMMAND_RE = /^\/[A-Za-z][A-Za-z0-9:_-]*$/;
/** Slash command with a single non-whitespace argument (e.g. `/model gemini-4-neon-high`). */
const SLASH_COMMAND_WITH_SINGLE_ARG_RE = /^(\/[A-Za-z][A-Za-z0-9:_-]*)\s+(\S+)$/;

/** Collapsed paste badges emitted by Claude Code (`[Pasted text #1 +12 lines]` / `[Pasted text #1]`) and Codex (`[Pasted Content 1234 chars]`). */
const CLAUDE_PASTED_BADGE_RE = /^\[Pasted text #\d+(?: \+(\d+) lines?)?\]$/;
const CLAUDE_TRAILING_PASTED_BADGE_RE = /^([\s\S]*?)\[Pasted text #\d+(?: \+(\d+) lines?)?\]$/;
const CODEX_PASTED_BADGE_RE = /^\[Pasted Content (\d+) chars?\]$/i;
const CODEX_TRAILING_PASTED_BADGE_RE = /^([\s\S]*?)\[Pasted Content (\d+) chars?\]$/i;
const LONG_PASTE_COLLAPSE_MIN_CHARS = 200;

/** Recognised TUI image attachment chip tokens allowed in leading prefixes when `allowLeadingAttachments` is true. */
const ATTACHMENT_CHIP_RE = /^(?:\[(?:Image|image|Attached image)(?:\s+#?\d+|\s*:\s*[^\]]+)?\]|<image(?:\s+\d+)?>)/;

/**
 * Strictly validate that a leading prefix before `expectedText` (when `allowLeadingAttachments` is true)
 * consists ONLY of recognised TUI image chips (e.g. `[Image #1]`) and/or the exact attachment paths we pasted.
 * Any leftover user draft text in the prefix fails this check.
 */
function isOnlyAttachmentPrefix(
  prefix: string,
  expectedAttachmentPaths?: readonly string[],
): boolean {
  let rest = normalizeComparisonText(prefix);
  const normalizedPaths = (expectedAttachmentPaths ?? [])
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    // Match longer paths first so one path doesn't partially match another.
    .sort((a, b) => b.length - a.length);

  while (rest.length > 0) {
    // 1. Recognised TUI attachment chip (`[Image #1]`, `[image #2]`, `<image 1>`, etc.)
    const chipMatch = rest.match(ATTACHMENT_CHIP_RE);
    if (chipMatch) {
      rest = rest.slice(chipMatch[0].length).trimStart();
      continue;
    }

    // 2. Exact pasted attachment file path (optionally wrapped in single or double quotes)
    let matchedPath = false;
    for (const p of normalizedPaths) {
      const variants = [p, `'${p}'`, `"${p}"`];
      for (const variant of variants) {
        if (rest.startsWith(variant)) {
          const after = rest.slice(variant.length);
          if (after.length === 0 || /^\s/.test(after) || ATTACHMENT_CHIP_RE.test(after)) {
            rest = after.trimStart();
            matchedPath = true;
            break;
          }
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
 * Linear O(N) segment matcher allowing each `\n` line break in `parsedText` to match either
 * zero characters (soft-wrapped CJK / long URLs) or a single space (word-boundary wrap / explicit newline),
 * while requiring exact character equality within every segment.
 *
 * When `allowLeadingAttachments` is true, returns the unmatched leading prefix (or `null` on mismatch)
 * so the caller can strictly verify that the prefix contains ONLY image chips / pasted attachment paths.
 */
function matchWrappedSegments(
  parsedText: string,
  expectedText: string,
  allowLeadingAttachments: boolean,
): { matched: true; leadingPrefix: string } | { matched: false } {
  const segments = parsedText
    .split("\n")
    .map((segment) => normalizeComparisonText(segment))
    .filter((segment) => segment.length > 0);
  const target = normalizeComparisonText(expectedText);

  if (!allowLeadingAttachments) {
    if (segments.length === 0) {
      return target.length === 0 ? { matched: true, leadingPrefix: "" } : { matched: false };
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
    return pos === target.length ? { matched: true, leadingPrefix: "" } : { matched: false };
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
        const leadingPrefix = segments.slice(0, i).join(" ");
        return { matched: true, leadingPrefix };
      }
    } else {
      const remaining = target.slice(0, end);
      if (!seg.endsWith(remaining)) {
        return { matched: false };
      }
      const sameLinePrefix = seg.slice(0, seg.length - remaining.length);
      if (sameLinePrefix.length > 0 && !sameLinePrefix.endsWith(" ") && !/[\])>]$/.test(sameLinePrefix)) {
        return { matched: false };
      }
      const earlierLines = segments.slice(0, i).join(" ");
      const leadingPrefix = [earlierLines, sameLinePrefix.trimEnd()].filter(Boolean).join(" ");
      return { matched: true, leadingPrefix };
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

  // Handle collapsed paste badges emitted by Claude Code (`+M lines`) and Codex (`N chars`) for
  // multi-line or long pastes, verifying the reported count matches what we actually pasted.
  if (isLongOrMultiline) {
    if (harness === "claude" && matchesClaudePasteBadge(trimmedActual, expectedExtraLines, options)) {
      return true;
    }
    if (harness === "codex" && matchesCodexPasteBadge(trimmedActual, expectedChars, options)) {
      return true;
    }
  }

  const res = matchWrappedSegments(boxText, expectedText, allowLeading);
  if (!res.matched) return false;
  if (!allowLeading) return true;
  return isOnlyAttachmentPrefix(res.leadingPrefix, options?.expectedAttachmentPaths);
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
      return matchesExpectedBoxText(harness, parsed.text, expectedText, options)
        ? { ok: true }
        : { ok: false, reason: "mismatch" };
  }
}
