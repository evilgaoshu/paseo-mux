import { stripAnsi } from "../../backend/shell-quote.js";
import { parseClaudeModelNotice } from "./model-picker.js";
import { parseClaudeCommandRecord } from "./recorded-prompt.js";
import { record, string, type ClaudeEntry, type Row } from "./transcript.js";

const TASK_NOTIFICATION_PREFIX_RE = /^<task-notification(?:\s*\/?>|\s)/;
const SYNTHETIC_USER_PREFIX_RE =
  /^<(?:local-command-caveat|local-command-stdout|local-command-stderr|command-name|bash-input|bash-stdout|bash-stderr|task-notification)(?:\s*\/?>|\s)/;
const COMPACT_COMMAND_NAME_RE = /^<command-name>\s*\/compact\s*<\/command-name>(?:$|\s)/i;
const LOCAL_COMMAND_STDOUT_RE = /^<local-command-stdout>([\s\S]*?)<\/local-command-stdout>$/;
const LOCAL_COMMAND_STDERR_RE = /^<local-command-stderr>([\s\S]*?)<\/local-command-stderr>$/;
const COMPACT_SUCCESS_STDOUT_RE = /^(?:compacted(?:\b|$)|conversation compacted(?:\b|$))/i;
const COMPACT_FAILURE_WORD_RE = /\b(?:error|failed)\b/i;

const INTERRUPT_ESC_TEXT = "[Request interrupted by user]";
const INTERRUPT_TOOL_USE_TEXT = "[Request interrupted by user for tool use]";

export type ClaudeInterruptKind = "esc" | "tool_use";

export interface ClaudeInterruptContext {
  readonly turnActive: boolean;
  readonly hasPendingTools: boolean;
  readonly prevWasRejectedToolResult: boolean;
}

/**
 * True when a `user` entry is purely a Claude CLI synthetic wrapper rather than an actual prompt.
 *
 * Local commands (`/cost`, `/context`, `/clear`, etc.) in older Claude Code write `<command-name>` first
 * (and newer Claude Code 2.1.332+ writes `system` `subtype: "local_command"`), while `!` bash mode writes
 * `<bash-input>` / `<bash-stdout>` / `<bash-stderr>`.
 *
 * IMPORTANT: `<command-message>` is intentionally NOT matched here because custom slash commands and skills
 * that DO start a real model turn emit `<command-message>name</command-message>\n<command-name>/name</command-name>`
 * with `<command-message>` first.
 */
export function isSyntheticUserText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return SYNTHETIC_USER_PREFIX_RE.test(trimmed);
}

function hasHumanOrigin(raw: Row): boolean {
  return record(raw.origin)?.kind === "human" || raw.turnOrigin === "human";
}

/** `isSyntheticUserText`, except that a prompt recorded as human-typed may start with a quoted `<task-notification>`. */
export function isSyntheticUserEntryText(raw: Row, text: string): boolean {
  if (hasHumanOrigin(raw) && TASK_NOTIFICATION_PREFIX_RE.test(text.trimStart())) return false;
  return isSyntheticUserText(text);
}

/** True when a `user` entry carries a rejected or interrupted `tool_result` (e.g. Deny / Esc during tool use). */
export function isRejectedOrInterruptedToolResult(entry: ClaudeEntry): boolean {
  if (entry.type !== "user") return false;
  const toolUseResult = entry.raw.toolUseResult;
  if (record(toolUseResult)?.interrupted === true) return true;
  if (typeof toolUseResult === "string" && /\b(?:rejected|interrupted)\b/i.test(toolUseResult)) return true;
  const content = record(entry.raw.message)?.content;
  if (!Array.isArray(content)) return false;
  return content.some((block) => {
    const part = record(block);
    return part?.type === "tool_result" && part.is_error === true;
  });
}

function hasExplicitHumanPromptMarkers(raw: Row): boolean {
  if (typeof raw.promptSource === "string" && raw.promptSource.length > 0) return true;
  if (record(raw.origin)?.kind === "human") return true;
  if (raw.turnOrigin === "human") return true;
  if (typeof raw.rowSource === "string" && raw.rowSource !== "harness") return true;
  return false;
}

function hasExplicitHarnessInterruptMarkers(raw: Row): boolean {
  if (raw.rowSource === "harness") return true;
  if (typeof raw.interruptedMessageId === "string" && raw.interruptedMessageId.trim().length > 0) return true;
  return false;
}

/**
 * Classify a `user` entry as a Claude Code Esc / Deny interrupt marker (`"esc"` or `"tool_use"`),
 * or `null` when it is a normal user prompt or unrelated entry.
 *
 * Structural evidence is prioritized so a real user typing `[Request interrupted by user]` is NEVER
 * misclassified:
 * - Real typed prompts in Claude Code store `message.content` as a plain string and carry human-prompt
 *   markers (`promptSource`, `origin.kind === "human"`, `turnOrigin === "human"`).
 * - Claude Code interrupt markers store `message.content` as a block array containing a single exact
 *   interrupt text block (optionally alongside `tool_result` blocks) and, on Claude 2.1.332+, carry
 *   `rowSource: "harness"` (and `interruptedMessageId` when interrupting an assistant message).
 * - On older Claude Code builds without `rowSource`, a single-block array matching the exact interrupt
 *   text with no human-prompt markers is accepted only when contextual evidence confirms an active turn
 *   or a rejected/interrupted tool result.
 */
export function classifyClaudeInterruptEntry(
  entry: ClaudeEntry,
  context: ClaudeInterruptContext,
): ClaudeInterruptKind | null {
  if (entry.type !== "user") return null;
  if (entry.raw.isMeta === true || entry.raw.isCompactSummary === true) return null;
  if (hasExplicitHumanPromptMarkers(entry.raw)) return null;

  const content = record(entry.raw.message)?.content;
  // Real typed prompts use string content; Claude Code's interrupt markers are always array text blocks.
  if (!Array.isArray(content) || content.length === 0) return null;

  let nonToolBlocks = 0;
  let interruptKind: ClaudeInterruptKind | null = null;
  let hasRejectedToolResultInSameEntry = false;
  for (const block of content) {
    const part = record(block);
    if (!part) return null;
    if (part.type === "tool_result") {
      if (part.is_error === true) hasRejectedToolResultInSameEntry = true;
      continue;
    }
    nonToolBlocks++;
    if (nonToolBlocks > 1 || part.type !== "text" || typeof part.text !== "string") return null;
    const trimmed = part.text.trim();
    if (trimmed === INTERRUPT_ESC_TEXT) interruptKind = "esc";
    else if (trimmed === INTERRUPT_TOOL_USE_TEXT) interruptKind = "tool_use";
    else return null;
  }
  if (!interruptKind) return null;

  if (hasExplicitHarnessInterruptMarkers(entry.raw)) return interruptKind;

  if (interruptKind === "tool_use") {
    const sameEntryInterrupted =
      hasRejectedToolResultInSameEntry ||
      record(entry.raw.toolUseResult)?.interrupted === true ||
      (typeof entry.raw.toolUseResult === "string" && /\b(?:rejected|interrupted)\b/i.test(entry.raw.toolUseResult));
    return sameEntryInterrupted || context.prevWasRejectedToolResult || context.hasPendingTools || context.turnActive
      ? "tool_use"
      : null;
  }

  return context.turnActive || context.hasPendingTools ? "esc" : null;
}

/**
 * The `Goal set: …` line that Claude Code queues for the model when `/goal` is run during a turn. Nobody typed it: it
 * keeps the turn working but is never shown as a user message.
 */
function isGoalNotice(originKind: unknown, text: unknown): boolean {
  return originKind === "auto-continuation" && typeof text === "string" && text.startsWith("Goal set: ");
}

/**
 * True when a `queued_command` attachment was queued by Claude Code itself, not typed by the user: a sub-agent's report
 * or another session's message (`<agent-message …>`) that arrived during a turn. Unlike a `user` entry, the markers sit
 * inside `attachment`. The text alone proves nothing, because a user may paste such a block.
 */
function isInjectedQueuedPrompt(attachment: Row): boolean {
  const originKind = record(attachment.origin)?.kind;
  if (originKind === "human") return false;
  return attachment.isMeta === true || originKind === "peer" || isGoalNotice(originKind, attachment.prompt);
}

/** True when an `attachment` is a prompt the user queued while a turn was running. */
export function isUserQueuedPrompt(attachment: Row | undefined): attachment is Row {
  return (
    attachment?.type === "queued_command" && attachment.commandMode === "prompt" && !isInjectedQueuedPrompt(attachment)
  );
}

/**
 * The custom command, skill or goal a `user` entry records, or null. Claude Code writes such a record without
 * `promptSource`; the same tags typed or pasted by a person are an ordinary prompt and carry one.
 */
export function claudeRecordedCommand(entry: ClaudeEntry): { name: string; text: string } | null {
  if (entry.goalPrompt !== undefined) return { name: "goal", text: entry.goalPrompt };
  if (entry.type !== "user" || entry.raw.promptSource !== undefined) return null;
  const content = record(entry.raw.message)?.content;
  return typeof content === "string" ? parseClaudeCommandRecord(content) : null;
}

/**
 * A recorded prompt's text and whether it holds an image. Claude Code writes a string, or content blocks when an image
 * came with it (also for a queued prompt); text parts are joined with "\n". Undefined for any other shape.
 */
export function claudePromptContent(content: unknown): { text: string; hasImage: boolean } | undefined {
  if (typeof content === "string") return { text: content, hasImage: false };
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  let hasImage = false;
  for (const block of content) {
    const part = record(block);
    if (part?.type === "text" && typeof part.text === "string" && part.text) parts.push(part.text);
    else if (part?.type === "image") hasImage = true;
  }
  return { text: parts.join("\n"), hasImage };
}

const IMAGE_ONLY_TEXT = "[Image attached]";

export function extractUserPromptText(entry: ClaudeEntry): string | undefined {
  if (entry.type === "attachment") {
    const attachment = record(entry.raw.attachment);
    const prompt = isUserQueuedPrompt(attachment) ? claudePromptContent(attachment.prompt) : undefined;
    if (prompt?.text) return isSyntheticUserText(prompt.text) ? undefined : prompt.text;
    return prompt?.hasImage ? IMAGE_ONLY_TEXT : undefined;
  }
  if (entry.type !== "user") return undefined;
  if (entry.raw.isMeta === true || entry.raw.isCompactSummary === true) return undefined;
  if (record(entry.raw.origin)?.kind === "task-notification" || entry.raw.turnOrigin === "task_notification") {
    return undefined;
  }
  const message = record(entry.raw.message);
  if (!message) return undefined;
  const content = message.content;
  if (isGoalNotice(record(entry.raw.origin)?.kind, content)) return undefined;
  if (typeof content === "string") {
    // Before the synthetic check: a goal's record reads like that of a local command.
    const command = claudeRecordedCommand(entry);
    if (command) return command.text;
    return isSyntheticUserEntryText(entry.raw, content) ? undefined : content;
  }
  const blocks = claudePromptContent(content);
  if (blocks?.text) return isSyntheticUserEntryText(entry.raw, blocks.text) ? undefined : blocks.text;
  return blocks?.hasImage ? IMAGE_ONLY_TEXT : undefined;
}

/**
 * True when an entry the user did not write still gives the model work: a `<task-notification>`, or a message from
 * another agent queued during a turn. It keeps the turn working but is never shown as a user message.
 * A `queueTranscriptOnly` entry is only recorded (the report of a sub-agent that already handed it back): no turn follows.
 */
export function isClaudeSystemTurnEntry(entry: ClaudeEntry): boolean {
  if (entry.type === "attachment") {
    const attachment = record(entry.raw.attachment);
    if (attachment?.type !== "queued_command") return false;
    const prompt = claudePromptContent(attachment.prompt);
    if (!prompt) return false;
    if (attachment.commandMode === "prompt" && isInjectedQueuedPrompt(attachment)) return true;
    return TASK_NOTIFICATION_PREFIX_RE.test(prompt.text.trimStart());
  }
  if (entry.type !== "user") return false;
  if (entry.raw.isMeta === true || entry.raw.isCompactSummary === true) return false;
  if (entry.raw.queueTranscriptOnly === true) return false;
  const originKind = string(record(entry.raw.origin)?.kind);
  const turnOrigin = string(entry.raw.turnOrigin);
  if (hasHumanOrigin(entry.raw)) return false;
  if (originKind === "task-notification" || turnOrigin === "task_notification") return true;
  if (isGoalNotice(originKind, record(entry.raw.message)?.content)) return true;
  const content = claudePromptContent(record(entry.raw.message)?.content);
  return content !== undefined && TASK_NOTIFICATION_PREFIX_RE.test(content.text.trimStart());
}

export function hasToolResultBlocks(entry: ClaudeEntry): boolean {
  if (entry.type !== "user") return false;
  const content = record(entry.raw.message)?.content;
  return Array.isArray(content) && content.some((block) => record(block)?.type === "tool_result");
}

function extractLocalCommandRawText(entry: ClaudeEntry): string | undefined {
  if (entry.type === "user") {
    if (entry.raw.isMeta === true || entry.raw.isCompactSummary === true) return undefined;
    if (hasHumanOrigin(entry.raw)) return undefined;
    return string(record(entry.raw.message)?.content);
  }
  if (entry.type === "system" && string(entry.raw.subtype) === "local_command") {
    return string(entry.raw.content);
  }
  return undefined;
}

/** Model (and effort, when named) that a `/model` receipt says the session now runs; `null` for every other entry. */
export function claudeModelSwitchReceipt(entry: ClaudeEntry): { modelId: string | null; effort: string | null } | null {
  const stdout = LOCAL_COMMAND_STDOUT_RE.exec(extractLocalCommandRawText(entry)?.trim() ?? "");
  return stdout ? parseClaudeModelNotice(stdout[1]!) : null;
}

/**
 * True when an entry is Claude Code's synthetic `/compact` command invocation (`<command-name>/compact</command-name>`).
 * Excludes human-origin prompts and unrelated slash commands.
 */
export function isClaudeManualCompactCommandEntry(entry: ClaudeEntry): boolean {
  const raw = extractLocalCommandRawText(entry);
  if (!raw) return false;
  return COMPACT_COMMAND_NAME_RE.test(raw.trim());
}

function isNonCompactCommandRun(entry: ClaudeEntry): boolean {
  if (entry.type !== "system") return false;
  const command = string(record(entry.raw.commandRun)?.command)?.trim();
  if (!command) return false;
  return command.replace(/^\/+/, "").toLowerCase() !== "compact";
}

function isFailedCommandOutcome(entry: ClaudeEntry): boolean {
  return entry.type === "system" && string(record(entry.raw.commandOutcome)?.kind)?.trim().toLowerCase() === "failed";
}

/**
 * True when an entry is a successful `<local-command-stdout>` receipt for manual `/compact`
 * (e.g. `<local-command-stdout>\x1b[2mCompacted (ctrl+o to see full summary)\x1b[22m</local-command-stdout>`).
 * Strips ANSI escapes and evaluates the first non-empty line so trailing PreCompact hook output
 * containing words such as `"failed"` or `"error"` does not hide a successful compaction, while still
 * rejecting `<local-command-stderr>`, failed `commandOutcome`, failure words on the first line, and
 * non-compaction stdout such as `"Not enough messages to compact."`.
 */
export function isClaudeSuccessfulCompactStdoutEntry(entry: ClaudeEntry): boolean {
  if (isFailedCommandOutcome(entry) || isNonCompactCommandRun(entry)) {
    return false;
  }
  const raw = extractLocalCommandRawText(entry);
  if (!raw) return false;
  const match = LOCAL_COMMAND_STDOUT_RE.exec(raw.trim());
  if (!match) return false;
  const plain = stripAnsi(match[1]!).trim();
  if (!plain) return false;
  const firstLine = plain.split(/\r?\n/, 1)[0]!.trim();
  if (!firstLine || COMPACT_FAILURE_WORD_RE.test(firstLine)) return false;
  return COMPACT_SUCCESS_STDOUT_RE.test(firstLine);
}

export type ClaudeNonSuccessCompactReceiptKind = "noop" | "failed";

/**
 * Classify a non-success local `/compact` termination receipt (its direct `parentUuid` match against
 * a tracked `/compact` command UUID is enforced by `foldClaudeObservation`):
 * - `"noop"`: non-error `<local-command-stdout>` receipt that did not report compaction success
 *   (e.g. `<local-command-stdout>Not enough messages to compact.</local-command-stdout>`).
 * - `"failed"`: `system/local_command` with `commandOutcome.kind === "failed"`, non-empty
 *   `<local-command-stderr>`, or `<local-command-stdout>` whose first non-empty line contains a
 *   failure word (`error` / `failed`).
 * - `null`: successful compaction stdout (handled by {@link isClaudeSuccessfulCompactStdoutEntry}),
 *   human-origin prompts, non-compact `commandRun`, or non-receipt entries.
 */
export function classifyClaudeNonSuccessCompactReceipt(
  entry: ClaudeEntry,
): ClaudeNonSuccessCompactReceiptKind | null {
  if (isNonCompactCommandRun(entry) || isClaudeSuccessfulCompactStdoutEntry(entry)) {
    return null;
  }
  if (entry.type === "system" && string(entry.raw.subtype) === "local_command" && isFailedCommandOutcome(entry)) {
    return "failed";
  }
  const raw = extractLocalCommandRawText(entry);
  if (!raw) return null;
  const trimmed = raw.trim();
  const stderrMatch = LOCAL_COMMAND_STDERR_RE.exec(trimmed);
  if (stderrMatch) {
    return stripAnsi(stderrMatch[1]!).trim().length > 0 ? "failed" : null;
  }
  const stdoutMatch = LOCAL_COMMAND_STDOUT_RE.exec(trimmed);
  if (!stdoutMatch) return null;
  const plain = stripAnsi(stdoutMatch[1]!).trim();
  if (!plain) return null;
  const firstLine = plain.split(/\r?\n/, 1)[0]!.trim();
  if (!firstLine) return null;
  return COMPACT_FAILURE_WORD_RE.test(firstLine) ? "failed" : "noop";
}
