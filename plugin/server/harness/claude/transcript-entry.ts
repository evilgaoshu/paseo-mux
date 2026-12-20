import { record, string, type ClaudeEntry, type Row } from "./transcript.js";

const TASK_NOTIFICATION_PREFIX_RE = /^<task-notification(?:\s*\/?>|\s)/;
const SYNTHETIC_USER_PREFIX_RE =
  /^<(?:local-command-caveat|local-command-stdout|local-command-stderr|command-name|bash-input|bash-stdout|bash-stderr|task-notification)(?:\s*\/?>|\s)/;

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

export function extractUserPromptText(entry: ClaudeEntry): string | undefined {
  if (entry.type === "attachment") {
    const attachment = record(entry.raw.attachment);
    if (attachment?.type === "queued_command" && attachment.commandMode === "prompt") {
      const text = string(attachment.prompt);
      return text && !isSyntheticUserText(text) ? text : undefined;
    }
    return undefined;
  }
  if (entry.type !== "user") return undefined;
  if (entry.raw.isMeta === true || entry.raw.isCompactSummary === true) return undefined;
  if (record(entry.raw.origin)?.kind === "task-notification" || entry.raw.turnOrigin === "task_notification") {
    return undefined;
  }
  const message = record(entry.raw.message);
  if (!message) return undefined;
  const content = message.content;
  if (typeof content === "string") {
    return isSyntheticUserEntryText(entry.raw, content) ? undefined : content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    let hasImage = false;
    for (const block of content) {
      const part = record(block);
      if (part?.type === "text" && typeof part.text === "string" && part.text) {
        parts.push(part.text);
      } else if (part?.type === "image") {
        hasImage = true;
      }
    }
    const joined = parts.join("\n");
    if (joined && !isSyntheticUserEntryText(entry.raw, joined)) return joined;
    if (!joined && hasImage) return "[Image attached]";
  }
  return undefined;
}

export function isClaudeTaskNotificationEntry(entry: ClaudeEntry): boolean {
  if (entry.type === "attachment") {
    const attachment = record(entry.raw.attachment);
    return (
      attachment?.type === "queued_command" &&
      typeof attachment.prompt === "string" &&
      TASK_NOTIFICATION_PREFIX_RE.test(attachment.prompt.trimStart())
    );
  }
  if (entry.type !== "user") return false;
  if (entry.raw.isMeta === true || entry.raw.isCompactSummary === true) return false;
  const originKind = string(record(entry.raw.origin)?.kind);
  const turnOrigin = string(entry.raw.turnOrigin);
  if (hasHumanOrigin(entry.raw)) return false;
  if (originKind === "task-notification" || turnOrigin === "task_notification") return true;
  const content = record(entry.raw.message)?.content;
  if (typeof content === "string") {
    return TASK_NOTIFICATION_PREFIX_RE.test(content.trimStart());
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      const part = record(block);
      if (part?.type === "text" && typeof part.text === "string" && part.text) {
        parts.push(part.text);
      }
    }
    const joined = parts.join("\n").trimStart();
    return joined.length > 0 && TASK_NOTIFICATION_PREFIX_RE.test(joined);
  }
  return false;
}

export function hasToolResultBlocks(entry: ClaudeEntry): boolean {
  if (entry.type !== "user") return false;
  const content = record(entry.raw.message)?.content;
  return Array.isArray(content) && content.some((block) => record(block)?.type === "tool_result");
}
