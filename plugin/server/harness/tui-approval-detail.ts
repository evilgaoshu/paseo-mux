import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import {
  DASHED_DIVIDER_RE,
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
export const FOLLOWUP_QUESTION_RE = /^(?:run|execute|allow|proceed|do you|would you)\b.*\?$/i;
const REQUESTING_INLINE_TARGET_RE = /requesting permission(?:\s+for)?:\s*(.+)$/i;
const PATH_LINE_RE = /^\s*(?:~\/|\/|[A-Za-z]:\\)/;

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
