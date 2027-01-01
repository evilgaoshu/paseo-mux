import {
  computeSgrStateBeforeLine,
  initialSgrState,
  normalizeScreen,
  parseAfterPromptGlyphAnsi,
  parseAnsiStyledLine,
  readPromptForegroundAsDefault,
  type NormalizedScreen,
} from "./prompt-guard-ansi.js";
import {
  APPROVAL_FOOTER_RE,
  TAIL_WINDOW_LINES,
  classifyPromptText,
  extractPromptFromBox,
  findBottomFramedBox,
  isFramedBoxAnApprovalDialog,
  looksLikeSelectionMenu,
  stripLineCursors,
  stripPromptLineCursors,
  type ExtractedPrompt,
} from "./prompt-guard-box.js";
import { codexFooterStart } from "./prompt-guard-codex-footer.js";
import {
  COMPLETION_CURSOR_ROW_RE,
  COMPLETION_HINT_RE,
  SLASH_COMPLETION_ROW_RE,
  buildSlashOverlay,
  detectCompletionOverlayAbove,
  detectCompletionOverlayBelow,
  formatCompletionMenu,
  isFileOrMentionCandidateLine,
  type DetectedOverlay,
  type FooterMatcher,
} from "./prompt-guard-overlays.js";
import {
  detectAgyScrolledComposer,
  detectCodexScrollbar,
  extractScrolledBoxBody,
  findScrolledRuledBox,
} from "./prompt-guard-scrolled.js";
import type {
  CompletionMenuKind,
  GuardedPromptHarnessId,
  ParsedInputBox,
  ParseInputBoxOptions,
} from "./prompt-guards.js";

// ---------------------------------------------------------------------------
// Per-harness prompt, placeholder, and footer patterns
// ---------------------------------------------------------------------------

const CLAUDE_PROMPT_LINE_RE = /^\s*(❯|>(?!>)|!)(.*)$/;
const CLAUDE_PLACEHOLDER_RE = /^Try\s+(?:"[^"\n]+"|“[^”\n]+”)$/;
const CLAUDE_EXPLICIT_FOOTER_RE =
  /^(?:[⏵⏸◯✓✗⚠!]\s*|>>\s*)?(?:\?\s*for\s+shortcuts\b|.*(?:accept edits|plan mode|manual mode|bypass permissions|shift\+tab\s+to\s+cycle|ctrl\+[a-z]\b|esc\s+to\s+(?:exit|interrupt)|tab\s+to\s+toggle|for\s+bash\s+mode|for\s+commands|for\s+files|context\s+left|auto-compact|background\s+task|press\s+ctrl-?c|thinking\s+(?:on|off)|ultrathink|ide\s+connected))/i;
const CLAUDE_STATUS_BAR_RE =
  /^(?:\S.*(?:·|\b\d+%|\$\d+\.\d+).*|(?:~\/|\/(?:Users|home|var|tmp|opt|etc)\/)\S*(?:\s+\([^)]+\))?(?:\s+.*)?)$/i;

const CODEX_PROMPT_LINE_RE = /^\s*([›»!])(.*)$/;
const CODEX_UNBORDERED_PROMPT_RE = /^(?:\s*([›»])|\s?(!))(.*)$/;
const isCodexPromptGlyph = (glyph: string): boolean => glyph === "›" || glyph === "»";
const CODEX_PLACEHOLDER_RE =
  /^(?:improve documentation in @filename|explain this codebase|find and fix a bug in @filename|write tests for @filename|summarize recent commits|ask codex to do anything|implement \{feature\})\.?$/i;
const CODEX_BASH_PLACEHOLDER_RE = /^run a local shell command\.?$/i;
/** Unicode Braille Patterns (`U+2800–U+28FF`), used by Codex's startup particle splash animation. */
const BRAILLE_CHAR_RE = /[\u2800-\u28ff]/g;

function stripBraille(text: string): string {
  return text.replace(BRAILLE_CHAR_RE, "");
}

/**
 * True when a non-ANSI Codex composer contains ONLY a known static placeholder on its first line
 * (after stripping Codex's startup Braille particle animation `U+2800–U+28FF`) and every
 * subsequent line inside the composer has ONLY Braille characters and whitespace remaining.
 *
 * Intentionally strict: any real draft text (with or without Braille) or Braille-only draft
 * without a known placeholder returns `false` so real user input is never overwritten.
 */
function isCodexPlaceholderWithOptionalBraille(
  firstLineText: string,
  subsequentLines: readonly string[],
): boolean {
  if (!CODEX_PLACEHOLDER_RE.test(stripBraille(firstLineText).trim())) {
    return false;
  }
  return subsequentLines.every((line) => stripBraille(line).trim() === "");
}
const CODEX_EXPLICIT_FOOTER_RE =
  /^(?:(?!\s*[›»!]).)*(?:\?\s*for\s+shortcuts\b|\b\d+%\s*(?:context\s+)?left\b|\btab\s+to\s+queue\b|\bctrl\+[a-z]\b|\benter\s+to\s+steer\b|\brun\s+a\s+local\s+shell\s+command\b|\b(?:workspace-write|danger-full-access|full\s+access|read-only|on-request|auto-edit)\b|\bcontext\s+left\b|\btokens\s+used\b)/i;
/**
 * Codex status line that replaces the shortcuts hint once text is typed or shell mode is on (real Codex 0.172:
 * `⚠ 2 warnings · f2 to view`, `Shell mode · ⚠ 2 warnings · f2 to view`), or centered `U L T R A` at ultra effort.
 */
const CODEX_STATUS_LINE_RE = /^\s*(?=\S)(?:shell\s+mode\s*(?:·\s*)?)?(?:⚠\s*\d+\s+warnings?\s*·\s*f\d+\s+to\s+view)?\s*$/i;
const CODEX_ULTRA_FOOTER_RE = /^\s*U\s+L\s+T\s+R\s+A\s*$/;
const CODEX_MODEL_FOOTER_RE =
  /^\s*(?:gpt-[a-z0-9._-]+|o[134](?:-[a-z0-9._-]+)?|codex(?:-[a-z0-9._-]+)?)(?:\s*·|\s+\S|\s*$)/i;

const AGY_PROMPT_LINE_RE = /^\s*(>(?!>)|❯|›|!)(.*)$/;
/**
 * Exact idle placeholder strings observed in real Antigravity (`agy 1.5.28`) captures across permission modes.
 * Kept strictly scoped to these observed strings so unknown unstyled text still fails closed as `unknown`.
 */
const AGY_PLACEHOLDER_RE =
  /^(?:Auto mode: edits & safe commands auto-approved|Plan mode: research & plan only|Accept-edits mode: file edits auto-approved) \(shift\+tab to cycle\)$/;
const AGY_EXPLICIT_FOOTER_RE =
  /(?:\?\s*for\s+shortcuts\b|\bshift\+tab\b|\bctrl\+[a-z]\b|\bcontext\b.*\b\d+%|\b\d+%\s*(?:context\s+)?left\b|\bauto\s*·|\bplanning\s*·|\bfast\s*·|\besc\s+to\s+(?:exit|interrupt)\b)/i;
const AGY_STATUS_BAR_RE = /^\s*(?:gemini[\s-]?[0-9a-z._-]*\b.*|\S.*(?:·|\b\d+%|\$\d+\.\d+).*)$/i;

// ---------------------------------------------------------------------------
// Per-harness parsers
// ---------------------------------------------------------------------------

const CLAUDE_FOOTER_MATCHER: FooterMatcher = {
  isExplicitFooter: (line) => CLAUDE_EXPLICIT_FOOTER_RE.test(line.trim()),
  isStatusBar: (line) => CLAUDE_STATUS_BAR_RE.test(line.trim()),
};

function isClaudeFooterLine(line: string): boolean {
  return CLAUDE_FOOTER_MATCHER.isExplicitFooter(line) || CLAUDE_FOOTER_MATCHER.isStatusBar(line);
}

function parseClaudeInputBox(screen: NormalizedScreen, options: ParseInputBoxOptions): ParsedInputBox {
  const box = findBottomFramedBox(screen, CLAUDE_PROMPT_LINE_RE);
  const scrolledMatch = findScrolledRuledBox(screen, CLAUDE_PROMPT_LINE_RE);
  const useScrolled =
    scrolledMatch !== null &&
    (box === null ||
      scrolledMatch.box.bottomIdx > box.bottomIdx ||
      (scrolledMatch.box.bottomIdx === box.bottomIdx && scrolledMatch.box.topIdx > box.topIdx));

  if (useScrolled && scrolledMatch) {
    const { box: sBox, scrolled } = scrolledMatch;
    if (isFramedBoxAnApprovalDialog(screen.lines, sBox, isClaudeFooterLine)) {
      return { kind: "unknown" };
    }
    let effectiveText: string;
    if (scrolled.topScrolled) {
      const body = extractScrolledBoxBody(screen, sBox);
      if (!body) return { kind: "unknown" };
      if (body.isBashMode) {
        return { kind: "bash_mode", text: body.text };
      }
      effectiveText = body.text;
    } else {
      const prompt = extractPromptFromBox(screen, sBox, CLAUDE_PROMPT_LINE_RE);
      if (!prompt) return { kind: "unknown" };
      if (prompt.glyph === "!") {
        return { kind: "bash_mode", text: prompt.nonDimText };
      }
      effectiveText = screen.hasAnsiSgr && prompt.nonDimText.length > 0 ? prompt.nonDimText : prompt.text;
    }
    const belowLines = screen.lines.slice(sBox.bottomIdx + 1);
    const overlay =
      detectCompletionOverlayAbove(screen.lines, sBox.topIdx, effectiveText, CLAUDE_FOOTER_MATCHER) ??
      detectCompletionOverlayBelow(belowLines, effectiveText, CLAUDE_FOOTER_MATCHER);
    if (overlay) {
      return formatCompletionMenu(effectiveText, overlay);
    }
    return { kind: "draft", text: effectiveText, scrolled };
  }

  if (!box) return { kind: "unknown" };
  if (isFramedBoxAnApprovalDialog(screen.lines, box, isClaudeFooterLine)) {
    return { kind: "unknown" };
  }

  const prompt = extractPromptFromBox(screen, box, CLAUDE_PROMPT_LINE_RE);
  if (!prompt) return { kind: "unknown" };

  if (prompt.glyph === "!") {
    return { kind: "bash_mode", text: prompt.nonDimText };
  }

  const classified = classifyPromptText(
    prompt,
    screen.hasAnsiSgr,
    (text) => CLAUDE_PLACEHOLDER_RE.test(text),
    options,
  );
  const effectiveText = classified.kind === "draft" ? classified.text : classified.kind === "unknown" ? prompt.text : "";

  const belowLines = screen.lines.slice(box.bottomIdx + 1);
  const overlay =
    detectCompletionOverlayAbove(screen.lines, box.topIdx, effectiveText, CLAUDE_FOOTER_MATCHER) ??
    detectCompletionOverlayBelow(belowLines, effectiveText, CLAUDE_FOOTER_MATCHER);
  if (overlay) {
    return formatCompletionMenu(effectiveText, overlay);
  }

  return classified;
}

const CODEX_FOOTER_MATCHER: FooterMatcher = {
  isExplicitFooter: (line) =>
    CODEX_EXPLICIT_FOOTER_RE.test(line.trim()) || CODEX_STATUS_LINE_RE.test(line) || CODEX_ULTRA_FOOTER_RE.test(line),
  isStatusBar: (line) => !CODEX_PROMPT_LINE_RE.test(line) && CODEX_MODEL_FOOTER_RE.test(line.trim()),
};

function isCodexFooterLine(line: string): boolean {
  if (CODEX_PROMPT_LINE_RE.test(line)) return false;
  return CODEX_FOOTER_MATCHER.isExplicitFooter(line) || CODEX_FOOTER_MATCHER.isStatusBar(line);
}

function classifyCodexCandidateRow(line: string, boxText: string): CompletionMenuKind | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (COMPLETION_HINT_RE.test(trimmed)) {
    return /(?:^|[\s([{"'])@/.test(boxText) ? "mention" : boxText.trimStart().startsWith("/") ? "slash" : "other";
  }
  if (isCodexFooterLine(trimmed)) return null;
  if (SLASH_COMPLETION_ROW_RE.test(line)) return "slash";
  if (COMPLETION_CURSOR_ROW_RE.test(line)) {
    return isFileOrMentionCandidateLine(line) ? "mention" : "other";
  }
  const hasAtTrigger = /(?:^|[\s([{"'])@/.test(boxText);
  if (hasAtTrigger && isFileOrMentionCandidateLine(line)) return "mention";
  return null;
}

function parseCodexUnborderedComposer(
  screen: NormalizedScreen,
  options: ParseInputBoxOptions,
  /** Where the footer starts. Rows proven to be one are neither the composer nor its text, whatever they hold. */
  footerAt = codexFooterStart(screen),
): ParsedInputBox {
  const { lines, rawLines, hasAnsiSgr } = screen;
  const tailStart = Math.max(0, lines.length - TAIL_WINDOW_LINES);
  const bottom12 = lines.slice(Math.max(0, lines.length - 12));
  const hasApprovalFooter = bottom12.some((l) => APPROVAL_FOOTER_RE.test(l) && !isCodexFooterLine(l));
  if (hasApprovalFooter || looksLikeSelectionMenu(bottom12)) {
    return { kind: "unknown" };
  }

  // Locate the bottommost `›` or column-0/1 `!` prompt line in the tail window.
  let promptIdx = -1;
  for (let i = footerAt - 1; i >= tailStart; i--) {
    const line = lines[i]!;
    if (CODEX_UNBORDERED_PROMPT_RE.test(line)) {
      promptIdx = i;
      break;
    }
  }
  if (promptIdx < 0) return { kind: "unknown" };

  // If the matched line starts with `!` (e.g. a wrapped/continuation line `!isValid(x)`),
  // check if a `›` composer line sits directly above it in the same contiguous block.
  if (lines[promptIdx]!.trimStart().startsWith("!")) {
    let scan = promptIdx - 1;
    while (scan >= tailStart && promptIdx - scan <= 12) {
      const candidate = lines[scan]!;
      const trimmed = candidate.trim();
      if (trimmed === "" || isCodexFooterLine(trimmed)) break;
      if (isCodexPromptGlyph(candidate.trimStart()[0] ?? "")) {
        promptIdx = scan;
        break;
      }
      scan--;
    }
  }

  // When a completion popup below the composer draws its own `›` cursor on a highlighted row,
  // walk upward across contiguous candidate rows to find the true composer `›`/`»` line above it.
  if (isCodexPromptGlyph(lines[promptIdx]!.trimStart()[0] ?? "")) {
    let scan = promptIdx - 1;
    let sawNonPrompt = false;
    while (scan >= tailStart && promptIdx - scan <= 12) {
      const candidate = lines[scan]!;
      const trimmed = candidate.trim();
      if (trimmed === "") break;
      if (CODEX_UNBORDERED_PROMPT_RE.test(candidate)) {
        const lowerLine = lines[promptIdx]!;
        const upperMatch = candidate.match(CODEX_UNBORDERED_PROMPT_RE)!;
        const rawUpperText = stripPromptLineCursors(upperMatch[3]!);
        const upperText = CODEX_PLACEHOLDER_RE.test(rawUpperText) ? "" : rawUpperText;
        const lowerLooksLikeCandidate =
          SLASH_COMPLETION_ROW_RE.test(lowerLine) ||
          isFileOrMentionCandidateLine(lowerLine) ||
          COMPLETION_HINT_RE.test(lowerLine) ||
          sawNonPrompt ||
          /(?:^|[\s([{"'])@/.test(upperText) ||
          upperText.startsWith("/");
        if (lowerLooksLikeCandidate) {
          promptIdx = scan;
        }
        break;
      }
      if (SLASH_COMPLETION_ROW_RE.test(candidate) || isFileOrMentionCandidateLine(candidate)) {
        sawNonPrompt = true;
        scan--;
        continue;
      }
      break;
    }
  }

  const promptMatch = lines[promptIdx]!.match(CODEX_UNBORDERED_PROMPT_RE);
  if (!promptMatch) return { kind: "unknown" };

  const glyph = promptMatch[1] ?? promptMatch[2]!;
  const rawFirstText = stripPromptLineCursors(promptMatch[3]!);

  // Extract ANSI non-dim text for the first prompt line, carrying SGR state from preceding lines.
  const sgrState = hasAnsiSgr ? computeSgrStateBeforeLine(rawLines, promptIdx) : initialSgrState();
  const firstAnsi = hasAnsiSgr
    ? parseAfterPromptGlyphAnsi(rawLines[promptIdx]!, CODEX_PROMPT_LINE_RE, sgrState)
    : null;
  const firstNonDim = firstAnsi ? stripPromptLineCursors(firstAnsi.nonDim) : rawFirstText;
  const firstLineIsDimPlaceholder =
    hasAnsiSgr && rawFirstText.length > 0 && firstNonDim.length === 0 && (firstAnsi?.hadDimChars ?? false);
  const firstLineMatchesStaticPlaceholder =
    !hasAnsiSgr && isCodexPromptGlyph(glyph) && CODEX_PLACEHOLDER_RE.test(stripBraille(rawFirstText).trim());
  const firstTextForScan = firstLineIsDimPlaceholder || firstLineMatchesStaticPlaceholder ? "" : firstNonDim;

  const afterLines = lines.slice(promptIdx + 1, footerAt);
  const afterRawLines = rawLines.slice(promptIdx + 1);

  // Separate trailing Codex footer lines from intermediate lines between composer and footer.
  let footerStart = afterLines.length;
  while (footerStart > 0) {
    const line = afterLines[footerStart - 1]!.trim();
    if (line === "" || isCodexFooterLine(line)) {
      footerStart--;
    } else {
      break;
    }
  }
  const hasFooter = footerAt < lines.length || afterLines.slice(footerStart).some((l) => isCodexFooterLine(l));
  const middleLines = afterLines.slice(0, footerStart);

  // Check whether middle lines contain a completion popup.
  const middleNonEmpty = middleLines.map((l) => stripLineCursors(l)).filter((l) => l.trim().length > 0);
  let belowOverlay: CompletionMenuKind | null = null;
  let completionStartIdx = middleLines.length;

  let runningBoxText = firstTextForScan;
  for (let i = 0; i < middleLines.length; i++) {
    const line = stripLineCursors(middleLines[i]!);
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const candidateKind = classifyCodexCandidateRow(line, runningBoxText);
    if (candidateKind) {
      belowOverlay = candidateKind;
      completionStartIdx = i;
      break;
    }
    runningBoxText = runningBoxText ? `${runningBoxText}\n${trimmed}` : trimmed;
  }

  // Unbordered Codex composer must be anchored by a Codex footer or an unmistakable completion popup.
  if (!hasFooter && !belowOverlay) {
    return { kind: "unknown" };
  }

  const composerMiddleLines = middleLines.slice(0, completionStartIdx).map((l) => stripLineCursors(l));
  const firstLineIsExactStaticPlaceholder = !hasAnsiSgr && isCodexPromptGlyph(glyph) && CODEX_PLACEHOLDER_RE.test(rawFirstText);
  const firstLineIsBrailleStaticPlaceholder =
    !hasAnsiSgr &&
    isCodexPromptGlyph(glyph) &&
    !firstLineIsExactStaticPlaceholder &&
    isCodexPlaceholderWithOptionalBraille(rawFirstText, composerMiddleLines);
  const firstLineIsStaticPlaceholder = firstLineIsExactStaticPlaceholder || firstLineIsBrailleStaticPlaceholder;
  const isFirstLinePlaceholder = firstLineIsDimPlaceholder || firstLineIsStaticPlaceholder;
  const firstText = isFirstLinePlaceholder ? "" : firstNonDim;

  // Collect all draft lines between the composer and any popup/footer (preserving multi-paragraph drafts).
  // A verified placeholder line (with at most Braille startup-animation particles beneath it on non-ANSI
  // screens) never has continuation draft lines.
  const draftParts: string[] = [];
  const plainParts: string[] = [];
  if (!firstLineIsStaticPlaceholder && rawFirstText.length > 0) plainParts.push(rawFirstText);
  if (firstText.length > 0) draftParts.push(firstText);
  let sawAnyDim = firstAnsi?.hadDimChars ?? false;

  if (!isFirstLinePlaceholder) {
    for (let i = 0; i < completionStartIdx; i++) {
      const plainClean = stripLineCursors(middleLines[i]!).trim();
      if (plainClean.length > 0) plainParts.push(plainClean);
      if (hasAnsiSgr) {
        const parsedLine = parseAnsiStyledLine(afterRawLines[i]!, sgrState);
        if (parsedLine.hadDimChars) sawAnyDim = true;
        const nonDimClean = stripLineCursors(parsedLine.nonDim).trim();
        if (nonDimClean.length > 0) draftParts.push(nonDimClean);
      } else if (plainClean.length > 0) {
        draftParts.push(plainClean);
      }
    }
  }

  const joinedText = draftParts.join("\n");
  const joinedPlain = plainParts.join("\n");

  if (glyph === "!") {
    const bashText = draftParts.length === 1 && CODEX_BASH_PLACEHOLDER_RE.test(joinedText) ? "" : joinedText;
    return { kind: "bash_mode", text: bashText };
  }
  if (firstText.startsWith("!")) {
    const afterBang = firstText.slice(1).trimStart();
    const rest = draftParts.slice(1);
    const bashParts = afterBang ? [afterBang, ...rest] : rest;
    const bashText = bashParts.join("\n");
    const finalBash = bashParts.length === 1 && CODEX_BASH_PLACEHOLDER_RE.test(bashText) ? "" : bashText;
    return { kind: "bash_mode", text: finalBash };
  }

  const promptSummary: ExtractedPrompt = {
    glyph,
    text: joinedPlain,
    nonDimText: joinedText,
    allTextDim: joinedPlain.length > 0 && joinedText.length === 0 && sawAnyDim,
    lineCount: draftParts.length || plainParts.length,
    firstLineText: rawFirstText,
    subsequentLines: composerMiddleLines,
  };
  const classified = classifyPromptText(
    promptSummary,
    hasAnsiSgr,
    (text) => CODEX_PLACEHOLDER_RE.test(text),
    options,
  );
  const effectiveText =
    classified.kind === "draft" ? classified.text : classified.kind === "unknown" ? joinedPlain : "";

  // Real Codex 0.172 draws its `/` and `@` popups above the unframed composer with one blank line in between
  // (`› /model  choose …`, blank, `› /mo`). Look past that single blank line; this can only add refusals.
  const aboveTopIdx = promptIdx >= 2 && lines[promptIdx - 1]!.trim() === "" ? promptIdx - 1 : promptIdx;
  const aboveOverlay = detectCompletionOverlayAbove(lines, aboveTopIdx, effectiveText, CODEX_FOOTER_MATCHER);
  let overlay: DetectedOverlay | null = aboveOverlay;
  if (!overlay && belowOverlay && middleNonEmpty.length > 0) {
    overlay = belowOverlay === "slash" ? buildSlashOverlay(middleLines.slice(completionStartIdx)) : { kind: belowOverlay };
  }
  if (overlay) {
    return formatCompletionMenu(effectiveText, overlay);
  }

  // A plain read cannot tell a footer from a draft's last paragraph that reads like one, and in a very small pane Codex
  // draws no footer. A message goes out over an empty box or one unrecognised line, so neither rests on the footer
  // alone: an empty box shows its placeholder beside `›`, and one line that cannot be read without the footer is a draft.
  const writable = classified.kind === "unknown" || (classified.kind === "empty" && rawFirstText === "");
  if (writable && footerAt < lines.length) {
    const unaided = parseCodexUnborderedComposer(screen, options, lines.length);
    return classified.kind === "unknown" && unaided.kind === "unknown" && !unaided.boxRecognised
      ? { kind: "draft", text: joinedPlain }
      : unaided;
  }

  return classified;
}

function parseCodexInputBox(screen: NormalizedScreen, options: ParseInputBoxOptions): ParsedInputBox {
  const box = findBottomFramedBox(screen, CODEX_PROMPT_LINE_RE);
  if (box) {
    if (isFramedBoxAnApprovalDialog(screen.lines, box, isCodexFooterLine)) {
      return { kind: "unknown" };
    }
    const prompt = extractPromptFromBox(screen, box, CODEX_PROMPT_LINE_RE);
    if (!prompt) return { kind: "unknown" };

    if (prompt.glyph === "!") {
      const bashText =
        prompt.lineCount === 1 && CODEX_BASH_PLACEHOLDER_RE.test(prompt.nonDimText) ? "" : prompt.nonDimText;
      return { kind: "bash_mode", text: bashText };
    }
    if (prompt.nonDimText.startsWith("!")) {
      const afterBang = prompt.nonDimText.slice(1).trimStart();
      const bashText = CODEX_BASH_PLACEHOLDER_RE.test(afterBang) ? "" : afterBang;
      return { kind: "bash_mode", text: bashText };
    }

    const isStaticBraillePlaceholder =
      !screen.hasAnsiSgr &&
      isCodexPromptGlyph(prompt.glyph) &&
      isCodexPlaceholderWithOptionalBraille(prompt.firstLineText, prompt.subsequentLines);
    const classified = isStaticBraillePlaceholder
      ? ({ kind: "empty" } as const)
      : classifyPromptText(
          prompt,
          screen.hasAnsiSgr,
          (text) => CODEX_PLACEHOLDER_RE.test(text),
          options,
        );
    // Also when no text is visible: a draft scrolled to its blank rows is not an empty box.
    const visibleText = classified.kind === "draft" ? classified.text : classified.kind === "unknown" ? prompt.text : "";
    const scrolledDetection = detectCodexScrollbar(screen, box, visibleText);
    const effectiveText = scrolledDetection ? scrolledDetection.text : visibleText;

    const belowLines = screen.lines.slice(box.bottomIdx + 1);
    const overlay =
      detectCompletionOverlayAbove(screen.lines, box.topIdx, effectiveText, CODEX_FOOTER_MATCHER) ??
      detectCompletionOverlayBelow(belowLines, effectiveText, CODEX_FOOTER_MATCHER);
    if (overlay) {
      return formatCompletionMenu(effectiveText, overlay);
    }

    if (scrolledDetection) {
      return { kind: "draft", text: scrolledDetection.text, scrolled: scrolledDetection.scrolled };
    }

    return classified;
  }

  return parseCodexUnborderedComposer(screen, options);
}

const AGY_FOOTER_MATCHER: FooterMatcher = {
  isExplicitFooter: (line) => AGY_EXPLICIT_FOOTER_RE.test(line.trim()),
  isStatusBar: (line) => AGY_STATUS_BAR_RE.test(line.trim()),
};

function isAgyFooterLine(line: string): boolean {
  return AGY_FOOTER_MATCHER.isExplicitFooter(line) || AGY_FOOTER_MATCHER.isStatusBar(line);
}

function parseAgyInputBox(screen: NormalizedScreen, options: ParseInputBoxOptions): ParsedInputBox {
  const box = findBottomFramedBox(screen, AGY_PROMPT_LINE_RE);
  if (!box) return { kind: "unknown" };
  if (isFramedBoxAnApprovalDialog(screen.lines, box, isAgyFooterLine)) {
    return { kind: "unknown" };
  }

  const prompt = extractPromptFromBox(screen, box, AGY_PROMPT_LINE_RE);
  if (!prompt) return { kind: "unknown" };

  if (prompt.glyph === "!") {
    return { kind: "bash_mode", text: prompt.nonDimText };
  }

  const scrolledDetection = detectAgyScrolledComposer(screen, box, prompt);
  if (scrolledDetection) {
    const belowLines = screen.lines.slice(box.bottomIdx + 1);
    const overlay =
      detectCompletionOverlayBelow(belowLines, scrolledDetection.text, AGY_FOOTER_MATCHER) ??
      detectCompletionOverlayAbove(screen.lines, box.topIdx, scrolledDetection.text, AGY_FOOTER_MATCHER);
    if (overlay) {
      return formatCompletionMenu(scrolledDetection.text, overlay);
    }
    return { kind: "draft", text: scrolledDetection.text, scrolled: scrolledDetection.scrolled };
  }

  const classified = classifyPromptText(
    prompt,
    screen.hasAnsiSgr,
    (text) => AGY_PLACEHOLDER_RE.test(text),
    options,
  );
  const effectiveText =
    classified.kind === "draft" ? classified.text : classified.kind === "unknown" ? prompt.text : "";

  const belowLines = screen.lines.slice(box.bottomIdx + 1);
  const overlay =
    detectCompletionOverlayBelow(belowLines, effectiveText, AGY_FOOTER_MATCHER) ??
    detectCompletionOverlayAbove(screen.lines, box.topIdx, effectiveText, AGY_FOOTER_MATCHER);
  if (overlay) {
    return formatCompletionMenu(effectiveText, overlay);
  }

  return classified;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * When the terminal reports its colours, Codex 0.180.0 paints its composer, typed text included, in an explicit one: the
 * terminal's foreground, adjusted for contrast (measured on herdr-core, tmux and Rex; 0.177.4 left typed text at the
 * default). A grey one would read as a placeholder, which Codex always draws dim, so it is read as the default colour.
 */
export function normalizeComposerColor(harness: GuardedPromptHarnessId, screenText: string): string {
  return harness === "codex" ? readPromptForegroundAsDefault(screenText, CODEX_PROMPT_LINE_RE) : screenText;
}

export function parseInputBox(
  harness: GuardedPromptHarnessId,
  screenText: string,
  options: ParseInputBoxOptions = {},
): ParsedInputBox {
  const screen = normalizeScreen(normalizeComposerColor(harness, screenText));
  if (screen.lines.length === 0) return { kind: "unknown" };

  switch (harness) {
    case "claude":
      return parseClaudeInputBox(screen, options);
    case "codex":
      return parseCodexInputBox(screen, options);
    case "agy":
      return parseAgyInputBox(screen, options);
  }
}
