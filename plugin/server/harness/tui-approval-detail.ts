import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import {
  isDashedFrame,
  KNOWN_DIALOG_HEADER_RE,
  type UpperDialogContext,
} from "../backend/approval-anchor.js";
import { trustDialogKind } from "./approval-options.js";

export const MAX_DIALOG_CHARS = 1200;
const COMMAND_HEADER_RE = /^(?:command|bash command|shell command|run command)$/i;
const NON_COMMAND_QUESTION_RE =
  /\b(?:create|edit|write|make (?:this|these) edits?|modify|overwrite|delete file|read file|fetch|trust)\b/i;
const COMMAND_QUESTION_RE =
  /\b(?:run (?:this|the following) command|allow (?:this )?(?:\S+ )?command|execute (?:this|the following) command)\b[^?\n]*\?/i;
const FOLLOWUP_QUESTION_RE = /^(?:run|execute|allow|proceed|do you|would you)\b.*\?$/i;
const REQUESTING_INLINE_TARGET_RE = /requesting permission(?:\s+for)?:\s*(.+)$/i;
const PATH_LINE_RE = /^\s*(?:~\/|\/|[A-Za-z]:\\)/;
/** A row Codex draws between its question and the `$ …` command. */
const COMMAND_META_ROW_RE = /^\s*(?:thread|environment|reason|permission rule):/i;

/** Visible command excerpt extracted from a recognised shell/command approval dialog for strict hook matching. */
export interface ParsedCommandCandidate {
  readonly header: string | null;
  readonly visibleLines: readonly string[];
}

export function truncateHead(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  return maxChars > 1 ? `${text.slice(0, maxChars - 1)}…` : text.slice(0, maxChars);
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

function extractDashedBlock(upperRawLines: readonly string[]): string | null {
  const dividerIndices: number[] = [];
  for (let i = 0; i < upperRawLines.length; i++) {
    if (isDashedFrame(upperRawLines[i]!)) dividerIndices.push(i);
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

/**
 * `below` without the follow-up question a CLI draws itself (`Run this command?`). Only the last row can be one, and
 * only in column 0: a command row that reads like a question stays.
 */
export function withoutFollowUpQuestion(below: readonly string[]): string[] {
  const last = below.at(-1);
  const drawnByCli = last !== undefined && !/^\s/.test(last) && FOLLOWUP_QUESTION_RE.test(last.trim());
  return drawnByCli ? below.slice(0, -1) : [...below];
}

/**
 * The command rows drawn below the question. Rows are left out only when they are known to be the CLI's own: its
 * follow-up question, and Codex's (possibly wrapped) meta rows above `$ …`. Anywhere else `$` is command text.
 */
function extractCommandFromBelow(titleLine: string, upper: UpperDialogContext, below: readonly string[]): string | null {
  let rows = withoutFollowUpQuestion(below);
  const dollarIdx = /requesting permission/i.test(titleLine) ? -1 : rows.findIndex((row) => /^\s*\$(?:\s|$)/.test(row));
  const afterMeta =
    dollarIdx === 0 ||
    (dollarIdx > 0 && [rows[0]!, titleLine, ...upper.upperLines].some((row) => COMMAND_META_ROW_RE.test(row)));
  if (afterMeta) rows = [rows[dollarIdx]!.replace(/^\s*\$/, ""), ...rows.slice(dollarIdx + 1)];
  return rows.map((row) => row.trim()).join("\n").trim() || null;
}

/**
 * Whether `below` is only the tail of a body that starts above the title: a question-shaped command row can end up as
 * the title. A framed body is bounded by its dividers instead.
 */
export function isBodySplitByTitle(upper: UpperDialogContext, below: readonly string[]): boolean {
  if (below.length === 0 || upper.upperRawLines.some(isDashedFrame)) return false;
  return upper.upperLines.some((row) => /^\s*\$(?:\s|$)/.test(row)) || !below.some((row) => /[\p{L}\p{N}]/u.test(row));
}

export function extractCommandCandidate(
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
    if (isDashedFrame(upper.upperRawLines[i]!)) dividerIndices.push(i);
  }

  let rawLines: string[] = [];
  if (dividerIndices.length >= 2) {
    const start = dividerIndices[dividerIndices.length - 2]!;
    const end = dividerIndices[dividerIndices.length - 1]!;
    rawLines = upper.upperRawLines.slice(start + 1, end);
  } else if (dividerIndices.length === 1 && screenCutOff) {
    rawLines = upper.upperRawLines.slice(0, dividerIndices[0]!);
  } else if (below.length > 0) {
    const fromBelow = extractCommandFromBelow(titleLine, upper, below);
    const inline = titleLine.match(REQUESTING_INLINE_TARGET_RE)?.[1]?.trim();
    if (fromBelow) rawLines = [...(inline ? [inline] : []), ...fromBelow.split("\n")];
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

export function extractDialogDetail(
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
    // An inline target and the rows below it are one command, as are a framed block and anything drawn after it.
    const inline = questionLine.match(REQUESTING_INLINE_TARGET_RE)?.[1]?.trim();
    const fromBelow = extractCommandFromBelow(questionLine, upper, below);
    const framed = fromBelow ? extractDashedBlock(upper.upperRawLines) : null;
    let command: string | null = [framed, inline, fromBelow].filter(Boolean).join("\n") || null;
    if (!command && isCommandHeader) {
      command = extractDashedBlock(upper.upperRawLines);
      if (!command) {
        const bodyLines = (COMMAND_HEADER_RE.test(upperHeader) ? upper.upperLines.slice(1) : upper.upperLines)
          .map((line) => line.trim())
          .filter(Boolean);
        // Leading `Reason:` rows are the CLI's; a later one is a row of the command.
        const start = bodyLines.findIndex((line) => !/^reason:/i.test(line));
        if (start >= 0) {
          command = bodyLines.slice(start).join("\n");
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

  // With a framed body above the question, rows below it add to that body and never replace it.
  const hasFramedBody = upper.upperRawLines.some(isDashedFrame);
  const bodyFromBelow = withoutFollowUpQuestion(below)
    .map((line) => line.trim())
    .filter(Boolean);

  if (dialogHeader) {
    const bodyFromUpper = (upperHeader === dialogHeader ? upper.upperLines.slice(1) : upper.upperLines)
      .map((line) => line.trim())
      .filter(Boolean);
    const body = hasFramedBody
      ? [...bodyFromUpper, ...bodyFromBelow]
      : bodyFromBelow.length > 0
        ? bodyFromBelow
        : bodyFromUpper;
    const text = body.join("\n") || questionLine.trim();
    return {
      detail: {
        type: "plain_text",
        label: dialogHeader,
        text: truncateHead(text, MAX_DIALOG_CHARS),
      },
      truncated: text.length > MAX_DIALOG_CHARS,
    };
  }

  const belowTarget = hasFramedBody ? "" : bodyFromBelow.join("\n");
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
