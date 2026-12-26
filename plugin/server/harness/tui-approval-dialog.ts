import { createHash } from "node:crypto";
import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import {
  APPROVAL_PROMPT_TITLE_RE,
  APPROVAL_SPINNER_GLYPHS_RE,
  SCROLL_OVERFLOW_INDICATOR_RE,
  collectUpperDialogContext,
  isApprovalDialogScreenCutOff,
  isDashedFrame,
  isSelfContainedBelowBodyDialog,
  locateApprovalDialog,
  type UpperDialogContext,
} from "../backend/approval-anchor.js";
import type { BlockedOn } from "../backend/protocol.js";
import { stripAnsi } from "../backend/shell-quote.js";
import { normalizeUpperDialogLinesForKey } from "./approval-key-normalize.js";
import {
  addsToAffirmative,
  BOX_BOTTOM_BORDER_RE,
  BOX_TOP_BORDER_RE,
  grantsBeyondOnce,
  hasMatchingBoxBottom,
  inferApprovalHarness,
  isDialogBoundary,
  isDialogOptionsNavigable,
  isFooterOrStatusLine,
  isOptionLabelTruncated,
  parseHarnessApprovalOptions,
  type ApprovalHarnessId,
  type ParsedHarnessOptions,
} from "./approval-options.js";
import {
  MAX_DIALOG_CHARS,
  extractCommandCandidate,
  extractDialogDetail,
  isBodySplitByTitle,
  truncateHead,
  withoutFollowUpQuestion,
  type ParsedCommandCandidate,
} from "./tui-approval-detail.js";
import type { ApprovalAllowScope, ApprovalOptionDescriptor } from "./types.js";

const MAX_DIALOG_LINES = 15;
const PROMPT_TITLE_RE = APPROVAL_PROMPT_TITLE_RE;
/** Selection cursor drawn in front of the highlighted option by Claude Code (❯), Codex (›) and Antigravity (>). */
const CURSOR_MARKER_RE = /^\s*[❯›>▶➤→]\s*/;
const NUMBERED_OPTION_RE = /^\s*(?:[❯›>▶➤→]\s*)?\d+[.)]\s+\S/;
/** A highlighted option Allow may confirm: a one-time yes. ("trust" is never one-time: trusting is saved.) */
const ONE_TIME_ALLOW_RE = /^(?:yes|allow|approve|proceed|run|confirm|ok)(?=$|[\s,;:!?()[\]]|\.(?:$|\s))/i;

export type DialogTruncationReason = "screen_cutoff" | "card_truncated";
export type DialogAnchorReason = "none" | "superseded" | "unclear";
export type AllowScopeDegradeReason =
  | "anchor_none"
  | "anchor_superseded"
  | "anchor_unclear"
  | "screen_cutoff"
  | "card_truncated"
  | "mixed_once_and_trust"
  | "ambiguous_cursor"
  | "grants_beyond_once"
  | "unrecognized_options"
  | "no_options";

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
  /** Why `key` is `null` when the dialog could not be anchored as live. */
  anchorReason?: DialogAnchorReason;
  /** Label of the uniquely selected option (numbering stripped), or `null` when none or multiple cursor lines are visible. */
  highlighted: string | null;
  /** Structured TUI options parsed by the harness-specific parser (empty when unrecognized or unknown harness). */
  options: ApprovalOptionDescriptor[];
  /** Cursor-stripped deterministic hash of `options`, or `null` when no options were parsed. */
  optionsKey?: string | null;
  /** True when `options` came from a numbered menu (`1. ...` / `1) ...`). */
  optionsNumbered?: boolean;
  /** True when the last option sits flush on the bottom visible row without a footer/border or trailing deny option. */
  optionsBottomCutOff?: boolean;
  /** True when `options` passed structural navigability checks. */
  optionsNavigable?: boolean;
  /** Uniquely highlighted option descriptor, or `null` when none or ambiguous. */
  highlightedOption: ApprovalOptionDescriptor | null;
  /** True when more than one selection cursor glyph was detected in the scan region. */
  ambiguousCursor?: boolean;
  /** True when the dialog is cut off on screen or truncated to fit the card (Allow must be refused with zero keys sent). */
  truncated: boolean;
  /** Why the dialog content is incomplete when `truncated` is true. */
  truncationReason?: DialogTruncationReason;
  /** True when the dialog itself was cut off on the terminal screen (`truncationReason === "screen_cutoff"`). */
  screenCutOff?: boolean;
  /** Extracted visible command lines when this dialog is a shell/command approval candidate; `null` otherwise. */
  commandCandidate?: ParsedCommandCandidate | null;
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

/**
 * Cursor-stripped deterministic hash over the parsed option list (`index`, `label`, `scope`, `workspaceTrust`, `truncated`).
 * Remains invariant across cursor movement while changing whenever any option's index, label, or scope changes.
 */
export function computeOptionsKey(options: readonly ApprovalOptionDescriptor[]): string | null {
  if (options.length === 0) return null;
  const payload = JSON.stringify(
    options.map((opt) => [
      opt.index,
      opt.label,
      opt.scope,
      opt.workspaceTrust === true,
      opt.truncated === true,
    ]),
  );
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

/**
 * Cursor-independent key for an unnumbered menu: its recognised options (label, unadjusted scope, trust, truncation)
 * in screen order. Unrecognised lines and indices are left out because which of them the sibling scan picks up depends
 * on the cursor; an unnumbered menu containing one is never navigable, and live identity checks still match the target
 * by index and label before any key is sent.
 */
export function computeUnnumberedOptionsKey(
  stableOptions: NonNullable<ParsedHarnessOptions["stableOptions"]>,
): string | null {
  if (stableOptions.length === 0) return null;
  const payload = JSON.stringify(["unnumbered", stableOptions.map((opt) => [opt.label, opt.scope, opt.workspaceTrust, opt.truncated])]);
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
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
    const target = withoutFollowUpQuestion(below)[0]?.trim().replace(/\s+/g, " ");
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
function unrecognizedDialog(lines: readonly string[], label: string, anchorReason: DialogAnchorReason): ParsedDialog {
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
    anchorReason,
    highlighted: null,
    options: [],
    optionsKey: null,
    optionsNumbered: false,
    optionsBottomCutOff: false,
    optionsNavigable: false,
    highlightedOption: null,
    ambiguousCursor: false,
    truncated: false,
    screenCutOff: false,
    commandCandidate: null,
  };
}

/**
 * True when an approval or workspace-trust dialog anchor is present on `plainScreen` and has not
 * been superseded by a later prompt or quoted as conversation prose — including `"unclear"`
 * dialogs where extra status rows sit below the options. Used by panel-marker detectors so a live
 * approval dialog is never mistaken for a closable panel (`Esc` would deny it).
 */
export function hasApprovalDialogOnScreen(plainScreen: string): boolean {
  const lines = plainScreen.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trimEnd());
  const anchor = locateApprovalDialog(lines);
  return anchor !== null && anchor.verdict !== "superseded";
}

/**
 * Build an adapter's `classifyBlockedScreen`. The question check runs first: a question can start like an approval
 * (`Do you want to …?`).
 */
export function createBlockedScreenClassifier(
  hasQuestionDialog?: (screenText: string) => boolean,
): (screenText: string) => BlockedOn | null {
  return (screenText) => {
    const plain = stripAnsi(screenText);
    if (hasQuestionDialog?.(plain)) return "question";
    return hasApprovalDialogOnScreen(plain) ? "approval" : null;
  };
}

export function parseDialog(screenText: string, label: string, harness?: ApprovalHarnessId): ParsedDialog {
  const lines = screenText.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trimEnd());

  const anchor = locateApprovalDialog(lines);
  if (!anchor) return unrecognizedDialog(lines, label, "none");
  if (anchor.verdict === "superseded") return unrecognizedDialog(lines, label, "superseded");
  const { titleIdx, lowerEnd, lastOptionOrCursorIdx } = anchor;

  const upper = collectUpperDialogContext(lines, anchor);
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
      // A spinner-glyph row above the options is previewed text like any other, never skipped.
      if (i > lastOptionOrCursorIdx && (isFooterOrStatusLine(line) || isScrollIndicator)) {
        if (inOptions) {
          scanResumeIdx = i + 1;
          break;
        }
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
  const bottomCutOffWithoutDeny =
    Boolean(parsedOptions.bottomCutOff) &&
    !parsedOptions.options.some((opt) => opt.scope === "deny");
  const screenCutOff =
    isApprovalDialogScreenCutOff(titleLine, upper, {
      hasBelowContext: effectiveBelow.length > 0,
      hasLowerScrollIndicator,
    }) || bottomCutOffWithoutDeny;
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
      upperLines: recoveredRaw.filter((line) => !isDashedFrame(line)),
    };
  } else {
    effectiveUpper = upper;
  }
  const previewResult = buildAnchoredPreview(effectiveUpper.upperLines, lowerLines, previewFirstOptionIdx);
  // Too much unexplained text below to be sure this is the live dialog: keep its excerpt in `preview`, but the card
  // (`contextPreview` / `detail`) shows the bottom of the screen and nothing can be approved.
  if (anchor.verdict === "unclear") return { ...unrecognizedDialog(lines, label, "unclear"), preview: previewResult.text };
  const contextPreviewResult =
    parsedOptions.options.length > 0
      ? buildAnchoredPreview(effectiveUpper.upperLines, lowerLines.slice(0, optionStartIdx), -1)
      : previewResult;
  // Under a displaced title, what reads as "the command" is a fragment: show everything found and offer no candidate.
  const displaced = upper.stopReason === "displaced" || isBodySplitByTitle(effectiveUpper, effectiveBelow);
  const detailResult = displaced
    ? {
        detail: { type: "plain_text" as const, label: "Approval details", text: contextPreviewResult.text },
        truncated: false,
      }
    : extractDialogDetail(effectiveUpper, titleLine, effectiveBelow, contextPreviewResult.text);
  const commandCandidate = displaced
    ? null
    : extractCommandCandidate(effectiveUpper, titleLine, effectiveBelow, screenCutOff);
  // The card shows `contextPreview` and lists the options separately, so only what the card renders counts: the combined
  // preview overflowing MAX_DIALOG_CHARS does not hide anything from the user (per-option cut-offs are `opt.truncated`).
  const cardTruncated = contextPreviewResult.truncated || detailResult.truncated;
  const truncated = screenCutOff || cardTruncated;
  const truncationReason: DialogTruncationReason | undefined = screenCutOff
    ? "screen_cutoff"
    : cardTruncated
      ? "card_truncated"
      : undefined;
  const fingerprint = hashPreview(previewResult.text, label);
  const keyUpperLines = normalizeUpperDialogLinesForKey(resolvedHarness, effectiveUpper.upperRawLines);
  const key = [...keyUpperLines, titleLine, ...effectiveBelow].map(normalizeKeyLine).filter(Boolean).join("\n");
  // Unnumbered menus parse differently depending on where the cursor sits, so their key uses `stableOptions`.
  const optionsKey =
    parsedOptions.numbered === false && parsedOptions.options.length > 0 && parsedOptions.stableOptions
      ? computeUnnumberedOptionsKey(parsedOptions.stableOptions)
      : computeOptionsKey(parsedOptions.options);
  const optionsNavigable = isDialogOptionsNavigable(parsedOptions).navigable;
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
    optionsKey,
    optionsNumbered: parsedOptions.numbered === true,
    optionsBottomCutOff: parsedOptions.bottomCutOff === true,
    optionsNavigable,
    highlightedOption: parsedOptions.highlightedOption,
    ambiguousCursor: parsedOptions.ambiguousCursor,
    truncated,
    ...(truncationReason ? { truncationReason } : {}),
    screenCutOff,
    commandCandidate,
  };
}

export function formatCardReason(dialog: ParsedDialog): string {
  return dialog.options.length > 0 || dialog.key === null ? dialog.contextPreview : dialog.preview;
}

export function formatCardDetail(dialog: ParsedDialog): ProviderToolCallDetail | undefined {
  if (!dialog.detail) return undefined;
  if (!dialog.truncated || dialog.detail.type !== "plain_text") return dialog.detail;
  const tag = dialog.truncationReason === "card_truncated" ? "truncated" : "incomplete";
  return { ...dialog.detail, label: `${dialog.detail.label} (${tag})` };
}

/** True when `option` is a one-time approval (never "always" / "don't ask again" / "for this session" / "trust"). */
export function isOneTimeAllowOption(option: string | null): boolean {
  if (!option) return false;
  const text = option.trim();
  return ONE_TIME_ALLOW_RE.test(text) && !grantsBeyondOnce(text) && !addsToAffirmative(text);
}

export function isConfirmableOnceOption(opt: ApprovalOptionDescriptor | null | undefined): boolean {
  return Boolean(
    opt &&
      opt.scope === "once" &&
      !opt.readOnly &&
      !opt.truncated &&
      !isOptionLabelTruncated(opt.label) &&
      isOneTimeAllowOption(opt.label),
  );
}

export function isWorkspaceTrustOption(opt: ApprovalOptionDescriptor | null | undefined): boolean {
  return Boolean(
    opt?.workspaceTrust === true &&
      opt.scope === "persistent" &&
      !opt.readOnly &&
      !opt.truncated &&
      !isOptionLabelTruncated(opt.label),
  );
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
 * Privacy-safe reason explaining why a parsed dialog degraded to `allowScope: "none"` (Deny-only),
 * or `null` when the dialog is actionable (`"once"` or `"trust"`).
 */
export function classifyAllowScopeDegradeReason(
  dialog: ParsedDialog,
  effectiveTruncation?: { readonly truncated: boolean; readonly truncationReason?: DialogTruncationReason },
): AllowScopeDegradeReason | null {
  const truncated = effectiveTruncation ? effectiveTruncation.truncated : dialog.truncated;
  const truncationReason = effectiveTruncation ? effectiveTruncation.truncationReason : dialog.truncationReason;
  if (dialog.key === null) {
    if (dialog.anchorReason === "superseded") return "anchor_superseded";
    if (dialog.anchorReason === "unclear") return "anchor_unclear";
    return "anchor_none";
  }
  if (truncated) {
    return truncationReason === "card_truncated" ? "card_truncated" : "screen_cutoff";
  }
  const hasOnce = dialog.options.some((opt) => isConfirmableOnceOption(opt));
  const hasTrust = dialog.options.some((opt) => isWorkspaceTrustOption(opt));
  if (hasOnce && hasTrust) return "mixed_once_and_trust";
  if (hasTrust || hasOnce) return null;
  if (dialog.options.length === 0) return dialog.ambiguousCursor ? "ambiguous_cursor" : "no_options";
  if (dialog.options.some((opt) => opt.scope === "session" || opt.scope === "persistent")) {
    return "grants_beyond_once";
  }
  if (dialog.ambiguousCursor) return "ambiguous_cursor";
  return "unrecognized_options";
}

/**
 * When a workspace-trust dialog defaults the cursor to a deny option (e.g. Claude Code 2.1.x puts `❯ No, exit`
 * above `Yes, I trust this folder`), Allow may move the cursor to the single exact workspace-trust option,
 * verify on screen that it became highlighted, and only then confirm with Enter.
 */
export function findNavigableWorkspaceTrustTarget(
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
