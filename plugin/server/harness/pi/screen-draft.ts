import { stripAnsi } from "../../backend/shell-quote.js";

const PI_PLAIN_RULE_RE = /^[─━═]{8,}$/;
const PI_TOP_OVERFLOW_RULE_RE = /^[─━═]{3,}\s*↑\s*\d+\s*more\s*[─━═]{3,}$/;
const PI_BOTTOM_OVERFLOW_RULE_RE = /^[─━═]{3,}\s*↓\s*\d+\s*more\s*[─━═]{3,}$/;
/**
 * Pi 1.10.0 `CustomEditor.renderTopBorder` embeds the working status/spinner in the editor's top border:
 * - `── ⠼ Working ────────────────────────────────────────────`
 * - `── ⠼ Working ──── ↑ 2 more ──────────────────────────────`
 * - `── ⠼ ──── ↑ 2 more ──────────────────────────────────────`
 * - `───⠼─────────────────────────────────────────────────────` (narrow terminal fallback)
 */
const PI_WORKING_TOP_RULE_RE =
  /^[─━═]{2,}\s+[\u2801-\u28FF](?:\s+[^\s\u2800-\u28FF].*?)?\s+[─━═]{3,}$|^[─━═]{1,3}[\u2801-\u28FF][─━═]{4,}$/;

const CURSOR_ONLY_RE = /^[█▏▎▍▌▋▊▉\s]*$/;
const EMPTY_PROMPT_RE = /^(?:pi>|[❯›>])\s*[█▏▎▍▌▋▊▉\s]*$/;
const DRAFT_PROMPT_RE = /^(?:pi>|[❯›])\s+\S/;

/**
 * Pi interactive overlays, selectors, and dialogs (`/model`, `/thinking`, `/settings`, `/trust`,
 * project trust prompt, bordered loaders, extension selectors/inputs) also wrap themselves in two
 * `DynamicBorder` horizontal rules. Unlike the editor box (which renders autocomplete *below* its
 * bottom border), these panels render keybinding hints inside the borders right above the bottom rule.
 */
const PI_PANEL_FOOTER_RE =
  /(?:^|[\s·(])(?:escape|esc)\/ctrl\+c\s+(?:to\s+)?(?:cancel|close|skip\b)|↑↓\s*navigate\b.*(?:enter|esc|ctrl\+c)/i;

function isTopEditorRule(trimmed: string): boolean {
  return (
    PI_PLAIN_RULE_RE.test(trimmed) ||
    PI_TOP_OVERFLOW_RULE_RE.test(trimmed) ||
    PI_WORKING_TOP_RULE_RE.test(trimmed)
  );
}

function isBottomEditorRule(trimmed: string): boolean {
  return PI_PLAIN_RULE_RE.test(trimmed) || PI_BOTTOM_OVERFLOW_RULE_RE.test(trimmed);
}

/**
 * Best-effort draft check over a visible Pi TUI screen when running in degraded backend fallback
 * (without the Pi input companion). Returns `"draft"` when unsent text is visible in Pi's editor
 * box or prompt line, `"empty"` when the editor box is clearly empty, or `"unknown"` otherwise
 * (including open Pi selector panels, trust dialogs, and truncated or unrecognised screens).
 */
export function detectPiScreenDraft(screenText: string): "draft" | "empty" | "unknown" {
  const rawLines = stripAnsi(screenText).split(/\r?\n/);
  while (rawLines.length > 0 && rawLines[rawLines.length - 1]!.trim() === "") {
    rawLines.pop();
  }
  if (rawLines.length === 0) return "unknown";

  const tailStart = Math.max(0, rawLines.length - 25);
  const ruleIndices: number[] = [];
  for (let i = tailStart; i < rawLines.length; i++) {
    const trimmed = rawLines[i]!.trim();
    if (isTopEditorRule(trimmed) || isBottomEditorRule(trimmed)) {
      ruleIndices.push(i);
    }
  }
  if (ruleIndices.length >= 2) {
    const bottomIdx = ruleIndices[ruleIndices.length - 1]!;
    const topIdx = ruleIndices[ruleIndices.length - 2]!;
    const topTrimmed = rawLines[topIdx]!.trim();
    const bottomTrimmed = rawLines[bottomIdx]!.trim();
    // No limit on lines below the box: Pi draws slash/@file autocomplete under the editor, above the footer.
    if (
      isTopEditorRule(topTrimmed) &&
      isBottomEditorRule(bottomTrimmed) &&
      bottomIdx - topIdx >= 2 &&
      bottomIdx - topIdx <= 16
    ) {
      const interior = rawLines.slice(topIdx + 1, bottomIdx);
      const nonEmptyInterior = interior.map((line) => line.trim()).filter((line) => line.length > 0);
      if (nonEmptyInterior.length >= 2 && PI_PANEL_FOOTER_RE.test(nonEmptyInterior[nonEmptyInterior.length - 1]!)) {
        return "unknown";
      }
      const hasDraft = nonEmptyInterior.some((trimmed) => !CURSOR_ONLY_RE.test(trimmed) && !EMPTY_PROMPT_RE.test(trimmed));
      return hasDraft ? "draft" : "empty";
    }
  }

  const lastLine = rawLines[rawLines.length - 1]!.trim();
  if (DRAFT_PROMPT_RE.test(lastLine)) return "draft";
  if (EMPTY_PROMPT_RE.test(lastLine)) return "empty";
  return "unknown";
}
