import path from "node:path";
import { isActionableNonOnceOption } from "../../approvals-actions.js";
import { isOptionLabelTruncated } from "../approval-options.js";
import { sanitizeHookText } from "../kit/hook-text-sanitize.js";
import { computeAllowScope, type ParsedDialog } from "../tui-approval-dialog.js";
import { matchesHookCommandOnScreen } from "../tui-approval-hook.js";
import type { ApprovalOptionDescriptor } from "../types.js";
import type { AllowedClaudeHookTool } from "./hook-approval-format.js";

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const BASH_HEADER_RE = /^bash command$/i;
const WRITE_HEADER_RE = /^(?:create file|write file)$/i;
const EDIT_HEADER_RE = /^(?:edit file|file edit)$/i;
const NOTEBOOK_EDIT_HEADER_RE = /^edit notebook$/i;

/** Explicit truncation / elision rows that a TUI may draw inside a file/diff preview without hitting card-size limits. */
const BODY_TRUNCATION_LINE_RE =
  /^(?:…|\.{3,}|⋮|(?:\.{2,}|…)\s*\(?\+?\d+\s+(?:more\s+)?lines?\b.*|\(\+?\d+\s+(?:more\s+)?lines?\b.*|\[?\d+\s+lines?\s+(?:hidden|omitted|truncated)\]?)$/i;

/** Runtime-private raw match payload for file tools; NEVER stored on broker `meta`, logged, serialized, or exposed. */
export type HookFileScreenMatchTarget =
  | {
      readonly kind: "write";
      readonly filePath: string;
      readonly content: string;
      readonly cwd?: string;
    }
  | {
      readonly kind: "edit";
      readonly filePath: string;
      readonly oldString: string;
      readonly newString: string;
      readonly replaceAll: boolean;
      readonly cwd?: string;
    }
  | {
      readonly kind: "notebook_edit";
      readonly filePath: string;
      readonly newSource: string;
      readonly editMode?: string;
      readonly cwd?: string;
    };

/** Runtime-private raw match payload; NEVER stored on broker `meta`, logged, serialized, or exposed. */
export type HookScreenMatchTarget =
  | { readonly kind: "bash"; readonly command: string }
  | HookFileScreenMatchTarget;

/** Verified live screen dialog bound to an emitted main-thread hook approval card. */
export interface HookScreenBinding {
  readonly dialogKey: string;
  readonly optionsKey: string;
  readonly options: readonly ApprovalOptionDescriptor[];
  readonly optionsNavigable: true;
}

/** Minimal active main-thread hook entry metadata used for 1:1 live screen disambiguation. */
export interface HookScreenCandidateEntry {
  readonly requestId: string;
  readonly state: string;
  readonly truncated: boolean;
}

/** Unique live screen dialog binding matched to exactly one waiting, non-truncated main-thread hook entry. */
export interface UniqueHookScreenBindingMatch {
  readonly requestId: string;
  readonly binding: HookScreenBinding;
}

interface DiffLine {
  readonly kind: "ctx" | "del" | "add";
  readonly lineNum: number | null;
  readonly text: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reject any C0/DEL/C1 control char, ANSI ESC, bare CR, BiDi/zero-width spoofing char, or lone surrogate. */
function hasUnsafeDisplayChars(raw: string): boolean {
  return sanitizeHookText(raw) !== raw.replace(/\r\n/g, "\n");
}

function normalizeVisibleLine(line: string): string {
  return line.trim().replace(/[ \t]+/g, " ");
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function normalizeComparePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  const normalized = path.posix.normalize(trimmed.replace(/\\/g, "/"));
  if (!normalized || normalized === ".") return null;
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

function matchesDisplayedPath(displayedLine: string, rawFilePath: string, sessionCwd?: string): boolean {
  const displayed = normalizeComparePath(displayedLine);
  const normRaw = normalizeComparePath(rawFilePath);
  if (!displayed || !normRaw) return false;
  if (displayed === normRaw) return true;

  if (sessionCwd) {
    const normCwd = normalizeComparePath(sessionCwd);
    if (normCwd && path.posix.isAbsolute(normRaw) && path.posix.isAbsolute(normCwd)) {
      const rel = path.posix.relative(normCwd, normRaw);
      if (rel && rel !== "." && rel !== ".." && !rel.startsWith("../") && !path.posix.isAbsolute(rel)) {
        return displayed === rel;
      }
    }
  }
  return false;
}

function canonicalTargetFilePath(target: HookFileScreenMatchTarget): string | null {
  const normRaw = normalizeComparePath(target.filePath);
  if (!normRaw) return null;
  if (path.posix.isAbsolute(normRaw) || !target.cwd) return normRaw;
  const normCwd = normalizeComparePath(target.cwd);
  if (!normCwd || !path.posix.isAbsolute(normCwd)) return normRaw;
  return normalizeComparePath(path.posix.join(normCwd, normRaw));
}

function stripBoxBorders(rawLines: readonly string[]): string[] {
  const nonEmpty = rawLines.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return [];
  let lines = [...nonEmpty];
  if (lines.every((line) => /^\s*[│┃║](?: |$)/.test(line) || /^\s*[│┃║]\s*$/.test(line))) {
    lines = lines.map((line) => line.replace(/^\s*[│┃║] ?/, ""));
  }
  const stillNonEmpty = lines.filter((line) => line.trim().length > 0);
  if (stillNonEmpty.length > 0 && stillNonEmpty.every((line) => /(?:^| )[│┃║]\s*$/.test(line))) {
    lines = lines.map((line) => line.replace(/ ?[│┃║]\s*$/, ""));
  }
  return lines.map((line) => line.trim()).filter(Boolean);
}

/**
 * Extract the verified path line and visible body lines from a file-tool dialog when the dialog's
 * header matches `kind` strictly (pairwise disjoint across `Write`, `Edit`, `NotebookEdit`, `Bash`).
 */
function extractFileDialogParts(
  dialog: ParsedDialog,
  kind: HookFileScreenMatchTarget["kind"],
): { readonly pathLine: string; readonly bodyLines: readonly string[] } | null {
  if (dialog.key === null || dialog.truncated || dialog.screenCutOff || dialog.commandCandidate) return null;
  if (dialog.detail?.type !== "plain_text") return null;
  if (typeof dialog.detail.label !== "string" || typeof dialog.detail.text !== "string") return null;

  const label = dialog.detail.label.trim();
  const lines = stripBoxBorders(dialog.detail.text.split(/\r?\n/));
  if (lines.length === 0) return null;

  let contentLines = lines;
  if (kind === "write") {
    if (!WRITE_HEADER_RE.test(label)) return null;
  } else if (kind === "edit") {
    if (!EDIT_HEADER_RE.test(label)) return null;
  } else {
    if (NOTEBOOK_EDIT_HEADER_RE.test(label)) {
      contentLines = lines;
    } else if (label === "Approval details" && NOTEBOOK_EDIT_HEADER_RE.test(lines[0]!)) {
      // `KNOWN_DIALOG_HEADER_RE` in `approval-anchor.ts` does not classify `Edit notebook`,
      // so `parseDialog` falls back to `label: "Approval details"` with `Edit notebook` on row 0
      // and `dialog.titleLine` on the final row.
      let end = lines.length;
      const title = dialog.titleLine?.trim();
      if (title && end > 1 && lines[end - 1] === title) {
        end -= 1;
      }
      contentLines = lines.slice(1, end);
    } else {
      return null;
    }
  }

  if (contentLines.length < 2) return null;
  return { pathLine: contentLines[0]!, bodyLines: contentLines.slice(1) };
}

function splitExpectedSourceLines(raw: string): {
  readonly primary: readonly string[];
  readonly withTrailingBlank: readonly string[] | null;
} | null {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (normalized.trim().length === 0) return null;
  const hasTrailingNewline = normalized.endsWith("\n");
  const withoutSingleTrailing = hasTrailingNewline ? normalized.slice(0, -1) : normalized;
  const primary = withoutSingleTrailing.split("\n").map(normalizeVisibleLine);
  return {
    primary,
    withTrailingBlank: hasTrailingNewline ? [...primary, ""] : null,
  };
}

function matchesSourceBody(bodyLines: readonly string[], rawSource: string): boolean {
  if (bodyLines.length === 0) return false;
  const expected = splitExpectedSourceLines(rawSource);
  if (!expected) return false;

  // 1-based sequential numbered format (`1 hi`, `2 ...`), as rendered by Claude Code `Create file`.
  if (/^1(?:[ \t]+.*)?$/.test(bodyLines[0]!)) {
    const stripped: string[] = [];
    for (let i = 0; i < bodyLines.length; i++) {
      const line = bodyLines[i]!;
      if (BODY_TRUNCATION_LINE_RE.test(line)) return false;
      const match = /^(\d+)(?:[ \t]+(.*))?$/.exec(line);
      if (!match || Number.parseInt(match[1]!, 10) !== i + 1) return false;
      stripped.push(normalizeVisibleLine(match[2] ?? ""));
    }
    return (
      arraysEqual(stripped, expected.primary) ||
      (expected.withTrailingBlank !== null && arraysEqual(stripped, expected.withTrailingBlank))
    );
  }

  // Unnumbered full-source format (only when the dialog is NOT 1-based numbered and contains no diff/elision lines).
  const visible: string[] = [];
  for (const line of bodyLines) {
    if (BODY_TRUNCATION_LINE_RE.test(line)) return false;
    if (/^(?:\d+[ \t]+)?[+-](?:[ \t]+|$)/.test(line)) return false;
    visible.push(normalizeVisibleLine(line));
  }
  return arraysEqual(visible, expected.primary);
}

function parseDiffLines(bodyLines: readonly string[]): DiffLine[] | null {
  if (bodyLines.length === 0) return null;
  const parsed: DiffLine[] = [];
  let seenNumbered: boolean | null = null;
  let maxSeenLineNum = -1;

  for (const line of bodyLines) {
    if (BODY_TRUNCATION_LINE_RE.test(line)) return null;

    let entry: DiffLine | null = null;
    const numDel = /^(\d+)[ \t]+-(?:[ \t]+(.*))?$/.exec(line);
    if (numDel) {
      entry = { kind: "del", lineNum: Number.parseInt(numDel[1]!, 10), text: normalizeVisibleLine(numDel[2] ?? "") };
    } else {
      const numAdd = /^(\d+)[ \t]+\+(?:[ \t]+(.*))?$/.exec(line);
      if (numAdd) {
        entry = { kind: "add", lineNum: Number.parseInt(numAdd[1]!, 10), text: normalizeVisibleLine(numAdd[2] ?? "") };
      } else {
        const numCtx = /^(\d+)(?:[ \t]+(.*))?$/.exec(line);
        if (numCtx) {
          entry = { kind: "ctx", lineNum: Number.parseInt(numCtx[1]!, 10), text: normalizeVisibleLine(numCtx[2] ?? "") };
        } else if (!/^---(?:[ \t]|$)/.test(line) && /^-(?:[ \t]+(.*))?$/.test(line)) {
          const m = /^-(?:[ \t]+(.*))?$/.exec(line)!;
          entry = { kind: "del", lineNum: null, text: normalizeVisibleLine(m[1] ?? "") };
        } else if (!/^\+\+\+(?:[ \t]|$)/.test(line) && /^\+(?:[ \t]+(.*))?$/.test(line)) {
          const m = /^\+(?:[ \t]+(.*))?$/.exec(line)!;
          entry = { kind: "add", lineNum: null, text: normalizeVisibleLine(m[1] ?? "") };
        }
      }
    }

    if (!entry) return null;
    const isNumbered = entry.lineNum !== null;
    if (seenNumbered === null) {
      seenNumbered = isNumbered;
    } else if (seenNumbered !== isNumbered) {
      return null;
    }

    if (entry.lineNum !== null) {
      if (!Number.isSafeInteger(entry.lineNum) || entry.lineNum < 1) return null;
      const prev = parsed[parsed.length - 1];
      if (prev && prev.lineNum !== null) {
        if (prev.kind === entry.kind && entry.lineNum !== prev.lineNum + 1) return null;
        if (entry.lineNum > maxSeenLineNum + 1) return null;
      }
      if (entry.lineNum > maxSeenLineNum) maxSeenLineNum = entry.lineNum;
    }

    parsed.push(entry);
  }

  return parsed;
}

function splitEditSideLines(raw: string): string[] {
  if (raw.length === 0) return [];
  const normalized = raw.replace(/\r\n/g, "\n");
  const body = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return body.split("\n").map(normalizeVisibleLine);
}

function matchesEditSpan(
  beforeLines: readonly string[],
  afterLines: readonly string[],
  oldLines: readonly string[],
  newLines: readonly string[],
): boolean {
  if (arraysEqual(beforeLines, oldLines) && arraysEqual(afterLines, newLines)) {
    return true;
  }

  if (
    oldLines.length === 0 ||
    newLines.length === 0 ||
    beforeLines.length !== oldLines.length ||
    afterLines.length !== newLines.length
  ) {
    return false;
  }

  if (oldLines.length === 1 && newLines.length === 1) {
    const before = beforeLines[0]!;
    const after = afterLines[0]!;
    const oldText = oldLines[0]!;
    const newText = newLines[0]!;
    if (!oldText) return false;
    let idx = before.indexOf(oldText);
    while (idx >= 0) {
      if (before.slice(0, idx) + newText + before.slice(idx + oldText.length) === after) return true;
      idx = before.indexOf(oldText, idx + 1);
    }
    return false;
  }

  if (oldLines.length === 1 && newLines.length > 1) {
    const afterFirst = afterLines[0]!;
    const afterLast = afterLines[afterLines.length - 1]!;
    const newFirst = newLines[0]!;
    const newLast = newLines[newLines.length - 1]!;
    if (!afterFirst.endsWith(newFirst) || !afterLast.startsWith(newLast)) return false;
    for (let i = 1; i < newLines.length - 1; i++) {
      if (afterLines[i] !== newLines[i]) return false;
    }
    const linePrefix = afterFirst.slice(0, afterFirst.length - newFirst.length);
    const lineSuffix = afterLast.slice(newLast.length);
    return beforeLines[0] === linePrefix + oldLines[0]! + lineSuffix;
  }

  if (oldLines.length > 1 && newLines.length === 1) {
    const beforeFirst = beforeLines[0]!;
    const beforeLast = beforeLines[beforeLines.length - 1]!;
    const oldFirst = oldLines[0]!;
    const oldLast = oldLines[oldLines.length - 1]!;
    if (!beforeFirst.endsWith(oldFirst) || !beforeLast.startsWith(oldLast)) return false;
    for (let i = 1; i < oldLines.length - 1; i++) {
      if (beforeLines[i] !== oldLines[i]) return false;
    }
    const linePrefix = beforeFirst.slice(0, beforeFirst.length - oldFirst.length);
    const lineSuffix = beforeLast.slice(oldLast.length);
    return afterLines[0] === linePrefix + newLines[0]! + lineSuffix;
  }

  const beforeFirst = beforeLines[0]!;
  const afterFirst = afterLines[0]!;
  const oldFirst = oldLines[0]!;
  const newFirst = newLines[0]!;
  if (!beforeFirst.endsWith(oldFirst) || !afterFirst.endsWith(newFirst)) return false;
  const linePrefix = beforeFirst.slice(0, beforeFirst.length - oldFirst.length);
  if (afterFirst.slice(0, afterFirst.length - newFirst.length) !== linePrefix) return false;

  const beforeLast = beforeLines[beforeLines.length - 1]!;
  const afterLast = afterLines[afterLines.length - 1]!;
  const oldLast = oldLines[oldLines.length - 1]!;
  const newLast = newLines[newLines.length - 1]!;
  if (!beforeLast.startsWith(oldLast) || !afterLast.startsWith(newLast)) return false;
  const lineSuffix = beforeLast.slice(oldLast.length);
  if (afterLast.slice(newLast.length) !== lineSuffix) return false;

  for (let i = 1; i < oldLines.length - 1; i++) {
    if (beforeLines[i] !== oldLines[i]) return false;
  }
  for (let i = 1; i < newLines.length - 1; i++) {
    if (afterLines[i] !== newLines[i]) return false;
  }
  return true;
}

function matchesEditBody(bodyLines: readonly string[], oldString: string, newString: string): boolean {
  const diffLines = parseDiffLines(bodyLines);
  if (!diffLines) return false;

  let firstChangeIdx = -1;
  let lastChangeIdx = -1;
  for (let i = 0; i < diffLines.length; i++) {
    if (diffLines[i]!.kind !== "ctx") {
      if (firstChangeIdx < 0) firstChangeIdx = i;
      lastChangeIdx = i;
    }
  }
  if (firstChangeIdx < 0) return false;

  const oldLines = splitEditSideLines(oldString);
  const newLines = splitEditSideLines(newString);
  if (oldLines.length === 0 && newLines.length === 0) return false;

  for (let prefixCtx = 0; prefixCtx <= firstChangeIdx; prefixCtx++) {
    for (let suffixCtx = 0; suffixCtx <= diffLines.length - 1 - lastChangeIdx; suffixCtx++) {
      const slice = diffLines.slice(prefixCtx, diffLines.length - suffixCtx);
      const beforeLines: string[] = [];
      const afterLines: string[] = [];
      for (const entry of slice) {
        if (entry.kind !== "add") beforeLines.push(entry.text);
        if (entry.kind !== "del") afterLines.push(entry.text);
      }
      if (matchesEditSpan(beforeLines, afterLines, oldLines, newLines)) {
        return true;
      }
    }
  }
  return false;
}

function matchesNotebookBody(bodyLines: readonly string[], newSource: string): boolean {
  if (bodyLines.length === 0) return false;
  const expected = splitExpectedSourceLines(newSource);
  if (!expected) return false;

  const hasExplicitDiffMarker = bodyLines.some((line) => /^(?:\d+[ \t]+)?[+-](?:[ \t]+|$)/.test(line));
  if (hasExplicitDiffMarker) {
    const diffLines = parseDiffLines(bodyLines);
    if (!diffLines?.some((entry) => entry.kind === "add")) return false;
    // A numbered notebook diff whose first visible row is > 1 has omitted earlier cell lines -> refuse.
    if (diffLines[0]!.lineNum !== null && diffLines[0]!.lineNum !== 1) return false;
    const afterLines = diffLines.filter((entry) => entry.kind !== "del").map((entry) => entry.text);
    return (
      arraysEqual(afterLines, expected.primary) ||
      (expected.withTrailingBlank !== null && arraysEqual(afterLines, expected.withTrailingBlank))
    );
  }

  return matchesSourceBody(bodyLines, newSource);
}

/** Extract a runtime-private screen match target from validated `tool_input` (main-thread hooks only). */
export function extractHookScreenMatchTarget(
  toolName: AllowedClaudeHookTool,
  toolInput: unknown,
  sessionCwd?: string,
): HookScreenMatchTarget | null {
  if (!isPlainObject(toolInput)) return null;
  const trimmedCwd = typeof sessionCwd === "string" && sessionCwd.trim().length > 0 ? sessionCwd.trim() : undefined;

  if (toolName === "Bash") {
    const command = toolInput.command;
    if (typeof command !== "string" || command.trim().length === 0 || hasUnsafeDisplayChars(command)) return null;
    return { kind: "bash", command };
  }

  if (toolName === "Write") {
    const rawPath = toolInput.file_path;
    const content = toolInput.content;
    if (typeof rawPath !== "string" || rawPath.trim().length === 0 || typeof content !== "string") return null;
    if (content.trim().length === 0 || hasUnsafeDisplayChars(content)) return null;
    return { kind: "write", filePath: rawPath.trim(), content, ...(trimmedCwd ? { cwd: trimmedCwd } : {}) };
  }

  if (toolName === "Edit") {
    const rawPath = toolInput.file_path;
    const oldString = toolInput.old_string;
    const newString = toolInput.new_string;
    if (typeof rawPath !== "string" || rawPath.trim().length === 0) return null;
    if (typeof oldString !== "string" || typeof newString !== "string") return null;
    if (oldString === newString) return null;
    if (hasUnsafeDisplayChars(oldString) || hasUnsafeDisplayChars(newString)) return null;
    return {
      kind: "edit",
      filePath: rawPath.trim(),
      oldString,
      newString,
      replaceAll: toolInput.replace_all === true,
      ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
    };
  }

  const rawPath = typeof toolInput.notebook_path === "string" ? toolInput.notebook_path : toolInput.file_path;
  const newSource = toolInput.new_source;
  const editMode =
    typeof toolInput.edit_mode === "string" && toolInput.edit_mode.trim().length > 0
      ? toolInput.edit_mode.trim().toLowerCase()
      : undefined;
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) return null;
  if (typeof newSource !== "string" || newSource.trim().length === 0 || hasUnsafeDisplayChars(newSource)) return null;
  if (editMode === "delete") return null;
  return {
    kind: "notebook_edit",
    filePath: rawPath.trim(),
    newSource,
    ...(editMode ? { editMode } : {}),
    ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
  };
}

/**
 * Strict fail-closed matcher verifying a live `Bash` dialog carries the exact `Bash command` header,
 * is neither truncated nor cut off, and displays the full `command` with no unsafe control chars.
 */
export function matchHookBashDialogOnScreen(dialog: ParsedDialog, command: string): boolean {
  if (dialog.key === null || dialog.truncated || dialog.screenCutOff) return false;
  if (!dialog.commandCandidate || typeof dialog.commandCandidate.header !== "string") return false;
  if (!BASH_HEADER_RE.test(dialog.commandCandidate.header.trim())) return false;
  if (typeof command !== "string" || command.trim().length === 0 || hasUnsafeDisplayChars(command)) return false;
  return matchesHookCommandOnScreen(dialog, command);
}

/**
 * Strict fail-closed matcher verifying a live file-tool dialog (`Write` / `Edit` / `NotebookEdit`):
 * - header matches the tool strictly (pairwise disjoint: no `Write` <-> `Edit file`, etc.)
 * - path matches `filePath` (or exact `sessionCwd`-relative path when inside `sessionCwd`)
 * - visible body/diff lines provably match this hook's `tool_input` content with zero truncation/elision
 */
export function matchHookFileDialogOnScreen(dialog: ParsedDialog, target: HookFileScreenMatchTarget): boolean {
  const parts = extractFileDialogParts(dialog, target.kind);
  if (!parts) return false;
  if (!matchesDisplayedPath(parts.pathLine, target.filePath, target.cwd)) return false;

  if (target.kind === "write") {
    if (hasUnsafeDisplayChars(target.content)) return false;
    return matchesSourceBody(parts.bodyLines, target.content);
  }
  if (target.kind === "edit") {
    if (target.replaceAll || target.oldString === target.newString) return false;
    if (hasUnsafeDisplayChars(target.oldString) || hasUnsafeDisplayChars(target.newString)) return false;
    return matchesEditBody(parts.bodyLines, target.oldString, target.newString);
  }
  if (target.editMode === "delete" || hasUnsafeDisplayChars(target.newSource)) return false;
  return matchesNotebookBody(parts.bodyLines, target.newSource);
}

/** Match a live parsed screen dialog to a waiting main-thread hook request when secondary non-once options exist. */
export function matchHookScreenDialog(
  dialog: ParsedDialog,
  target: HookScreenMatchTarget,
): HookScreenBinding | null {
  if (dialog.key === null || dialog.truncated || dialog.screenCutOff) return null;
  if (dialog.optionsNavigable !== true || !dialog.optionsKey || dialog.options.length === 0) return null;
  if (computeAllowScope(dialog) !== "once") return null;
  if (
    dialog.options.some(
      (opt) =>
        (opt.scope === "once" || opt.scope === "session" || opt.scope === "persistent") &&
        (opt.truncated || isOptionLabelTruncated(opt.label)),
    )
  ) {
    return null;
  }
  // Bind only when the card could offer a button: a narrow rule whose verbatim text fits (never a mode change, such as
  // switching to auto mode or accept edits, and never workspace trust).
  if (!dialog.options.some((opt) => isActionableNonOnceOption(opt))) return null;

  const matched =
    target.kind === "bash"
      ? matchHookBashDialogOnScreen(dialog, target.command)
      : matchHookFileDialogOnScreen(dialog, target);
  if (!matched) return null;

  return {
    dialogKey: dialog.key,
    optionsKey: dialog.optionsKey,
    options: dialog.options,
    optionsNavigable: true,
  };
}

function hasTruncatedFilePathConflict(
  matchedTarget: HookScreenMatchTarget,
  other: HookScreenCandidateEntry,
  otherTarget: HookScreenMatchTarget,
): boolean {
  if (!other.truncated) return false;
  if (matchedTarget.kind === "bash" || otherTarget.kind === "bash") return false;
  const matchedPath = canonicalTargetFilePath(matchedTarget);
  const otherPath = canonicalTargetFilePath(otherTarget);
  return matchedPath !== null && otherPath !== null && matchedPath === otherPath;
}

/**
 * Match a live parsed screen dialog against ALL active owned main-thread hook entries on a session
 * and return a binding ONLY when the dialog matches a unique entry that is `waiting` and not truncated.
 *
 * Fail-closed: if multiple active main-thread entries exist and any lacks a match target, if >= 2
 * entries match the live screen dialog, or if another truncated file entry targets the same file path,
 * returns `null` so NONE of them bind secondary screen options.
 */
export function resolveUniqueHookScreenBinding(
  dialog: ParsedDialog,
  mainThreadEntries: readonly HookScreenCandidateEntry[],
  getMatchTarget: (requestId: string) => HookScreenMatchTarget | undefined,
): UniqueHookScreenBindingMatch | null {
  if (mainThreadEntries.length === 0) return null;
  if (dialog.key === null || dialog.truncated || dialog.screenCutOff) return null;
  const resolvedTargets: Array<{ readonly entry: HookScreenCandidateEntry; readonly target: HookScreenMatchTarget }> = [];
  const matches: Array<{
    readonly entry: HookScreenCandidateEntry;
    readonly target: HookScreenMatchTarget;
    readonly binding: HookScreenBinding;
  }> = [];

  for (const entry of mainThreadEntries) {
    const target = getMatchTarget(entry.requestId);
    if (!target) {
      if (mainThreadEntries.length > 1) return null;
      continue;
    }
    resolvedTargets.push({ entry, target });
    const binding = matchHookScreenDialog(dialog, target);
    if (binding) {
      matches.push({ entry, target, binding });
      if (matches.length > 1) return null;
    }
  }
  if (matches.length !== 1) return null;
  const single = matches[0]!;
  if (single.entry.state !== "waiting" || single.entry.truncated) return null;
  for (const other of resolvedTargets) {
    if (other.entry.requestId === single.entry.requestId) continue;
    if (hasTruncatedFilePathConflict(single.target, other.entry, other.target)) return null;
  }
  return { requestId: single.entry.requestId, binding: single.binding };
}

/**
 * Post-fallback uniqueness check using `selfMatchTarget` snapshotted before `broker.fallback`:
 * requires `selfMatchTarget` to match `dialog` and ZERO other active main-thread entries to match
 * (failing closed if any other active entry lacks a match target or is a truncated file edit on the same path).
 */
export function isUniqueHookScreenMatchForPostFallback(
  dialog: ParsedDialog,
  selfRequestId: string,
  selfMatchTarget: HookScreenMatchTarget,
  otherMainThreadEntries: readonly HookScreenCandidateEntry[],
  getMatchTarget: (requestId: string) => HookScreenMatchTarget | undefined,
): boolean {
  if (matchHookScreenDialog(dialog, selfMatchTarget) === null) return false;
  for (const other of otherMainThreadEntries) {
    if (other.requestId === selfRequestId) continue;
    const target = getMatchTarget(other.requestId);
    if (!target) return false;
    if (matchHookScreenDialog(dialog, target) !== null) return false;
    if (hasTruncatedFilePathConflict(selfMatchTarget, other, target)) return false;
  }
  return true;
}
