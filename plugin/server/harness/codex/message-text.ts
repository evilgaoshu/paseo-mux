import { bounded, nonEmptyString, record } from "./values.js";

const FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})/;
const ENV_CONTEXT_OPEN_RE = /^[ \t]*<environment_context>[ \t]*$/;
const ENV_CONTEXT_CLOSE_RE = /^[ \t]*<\/environment_context>[ \t]*$/;
const ENV_CONTEXT_SINGLE_LINE_RE = /^[ \t]*<environment_context>.*<\/environment_context>[ \t]*$/;
const TURN_ABORTED_OPEN_RE = /^[ \t]*<turn_aborted>[ \t]*$/;
const TURN_ABORTED_CLOSE_RE = /^[ \t]*<\/turn_aborted>[ \t]*$/;
const TURN_ABORTED_SINGLE_LINE_RE = /^[ \t]*<turn_aborted>.*<\/turn_aborted>[ \t]*$/;
/** The message Codex adds after `$<name>` to hand the model that skill's file: the whole of one text, in this shape. */
const INJECTED_SKILL_RE = /^<skill>\n<name>[^\n]*<\/name>\n<path>[^\n]*<\/path>\n[\s\S]*<\/skill>$/;
/**
 * Instructions Codex hands the model as the user (goal continuations and goal changes among them; older releases used
 * `<goal_context>`). Codex hides such a message itself only when the wrapper is its whole text, so the same tags quoted
 * inside other text stay.
 */
const INTERNAL_CONTEXT_RE = /^(?:<codex_internal_context source="[a-z][a-z0-9_]*">[\s\S]*<\/codex_internal_context>|<goal_context>[\s\S]*<\/goal_context>)$/;
/** `content_item_kinds` of the goal messages Codex writes as the user; what somebody typed is `user.text`. */
const GOAL_ITEM_KINDS: ReadonlySet<unknown> = new Set(["user.goal", "goal.internal_context"]);
const AGENTS_MD_HEADER_RE = /^[ \t]*# AGENTS\.md instructions for .+\S/;
const INSTRUCTIONS_OPEN_RE = /^[ \t]*<INSTRUCTIONS>[ \t]*$/;
const INSTRUCTIONS_CLOSE_RE = /^[ \t]*<\/INSTRUCTIONS>[ \t]*$/;

function isMatchingFenceClose(line: string, fenceChar: string, fenceLen: number): boolean {
  const closeMatch = FENCE_OPEN_RE.exec(line);
  return (
    closeMatch !== null &&
    closeMatch[1]![0] === fenceChar &&
    closeMatch[1]!.length >= fenceLen &&
    line.slice(closeMatch[0].length).trim() === ""
  );
}

function findClosingTagLine(
  lines: readonly string[],
  startIdx: number,
  closeRe: RegExp,
  respectFences = false,
): number {
  let fenceChar: string | null = null;
  let fenceLen = 0;
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]!;
    if (respectFences) {
      if (fenceChar === null) {
        const openMatch = FENCE_OPEN_RE.exec(line);
        if (openMatch) {
          fenceChar = openMatch[1]![0]!;
          fenceLen = openMatch[1]!.length;
          continue;
        }
      } else {
        if (isMatchingFenceClose(line, fenceChar, fenceLen)) {
          fenceChar = null;
          fenceLen = 0;
        }
        continue;
      }
    }
    if (closeRe.test(line)) return i;
  }
  return -1;
}

/**
 * Strip confirmed Codex-injected context wrapper blocks from a `role: "user"` message text:
 * - `<environment_context>...</environment_context>`
 * - `# AGENTS.md instructions for <path>\n\n<INSTRUCTIONS>...</INSTRUCTIONS>`
 * - `<turn_aborted>...</turn_aborted>`
 * - an invoked skill's file (`<skill><name>…<path>…</skill>`), only when it is the whole text
 * - `<codex_internal_context source="…">…</codex_internal_context>` and the older `<goal_context>…</goal_context>`, only
 *   when it is the whole text and Codex does not mark it as `typed`
 *
 * Blocks inside markdown code fences, inline mentions/quotes, unclosed tags, and all other XML
 * tags are left untouched. Returns `""` when the entire text consists solely of injected blocks
 * and whitespace.
 */
export function stripCodexInjectedContext(text: string, typed = false): string {
  const normalized = text.replace(/\r\n?/g, "\n");
  const whole = normalized.trim();
  if (INJECTED_SKILL_RE.test(whole) || (!typed && INTERNAL_CONTEXT_RE.test(whole))) return "";
  const lines = normalized.split("\n");
  const kept: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  const collapseBoundaryBlankLine = (endIdx: number): number => {
    if (
      kept.length > 0 &&
      kept[kept.length - 1]!.trim() === "" &&
      endIdx + 1 < lines.length &&
      lines[endIdx + 1]!.trim() === ""
    ) {
      return endIdx + 1;
    }
    return endIdx;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (fenceChar !== null) {
      kept.push(line);
      if (isMatchingFenceClose(line, fenceChar, fenceLen)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const fenceOpen = FENCE_OPEN_RE.exec(line);
    if (fenceOpen) {
      fenceChar = fenceOpen[1]![0]!;
      fenceLen = fenceOpen[1]!.length;
      kept.push(line);
      continue;
    }

    if (ENV_CONTEXT_SINGLE_LINE_RE.test(line) || TURN_ABORTED_SINGLE_LINE_RE.test(line)) {
      i = collapseBoundaryBlankLine(i);
      continue;
    }

    if (ENV_CONTEXT_OPEN_RE.test(line)) {
      const end = findClosingTagLine(lines, i + 1, ENV_CONTEXT_CLOSE_RE);
      if (end !== -1) {
        i = collapseBoundaryBlankLine(end);
        continue;
      }
    }

    if (TURN_ABORTED_OPEN_RE.test(line)) {
      const end = findClosingTagLine(lines, i + 1, TURN_ABORTED_CLOSE_RE);
      if (end !== -1) {
        i = collapseBoundaryBlankLine(end);
        continue;
      }
    }

    if (AGENTS_MD_HEADER_RE.test(line)) {
      let nextIdx = i + 1;
      while (nextIdx < lines.length && lines[nextIdx]!.trim() === "") nextIdx++;
      if (nextIdx < lines.length && INSTRUCTIONS_OPEN_RE.test(lines[nextIdx]!)) {
        let end = findClosingTagLine(lines, nextIdx + 1, INSTRUCTIONS_CLOSE_RE, true);
        if (end === -1) end = findClosingTagLine(lines, nextIdx + 1, INSTRUCTIONS_CLOSE_RE, false);
        if (end !== -1) {
          i = collapseBoundaryBlankLine(end);
          continue;
        }
      }
    }

    kept.push(line);
  }

  return kept.join("\n").trim();
}

function isImagePart(block: unknown): boolean {
  const type = record(block)?.type;
  return type === "input_image" || type === "image";
}

function inputText(block: unknown): string | undefined {
  const part = record(block);
  return part?.type === "input_text" && typeof part.text === "string" ? part.text : undefined;
}

/**
 * The text parts Codex itself adds around an image: an `<image name=[Image #1] path="…">` (or `<image>`) part, the image
 * and an `</image>` part. Only that whole triplet counts, as in Codex's own rule for telling its labels from user text:
 * the same words typed by a user are one text part with no image around it.
 */
function imageLabelParts(content: readonly unknown[]): Set<number> {
  const labels = new Set<number>();
  for (let i = 1; i + 1 < content.length; i++) {
    if (!isImagePart(content[i]) || inputText(content[i + 1]) !== "</image>") continue;
    const open = inputText(content[i - 1]);
    if (open === "<image>" || (open?.startsWith("<image name=") && open.endsWith(">"))) labels.add(i - 1).add(i + 1);
  }
  return labels;
}

/**
 * Extract user-authored message text from a Codex `response_item` `message` (`role: "user"`),
 * stripping confirmed Codex-injected context blocks before bounding so large injections (such as
 * `AGENTS.md`) never truncate user text and injected-only messages return `undefined`. The labels Codex puts around an
 * attached image are dropped too; its `[Image #1]` placeholder stays, being part of what was typed into the input box.
 * `metadata` is the message's `internal_chat_message_metadata_passthrough`, which older rollouts do not have.
 */
export function extractCodexUserMessageText(content: unknown, metadata?: unknown, limit = 32_768): string | undefined {
  const kinds = record(metadata)?.content_item_kinds;
  const kindOf = (index: number): unknown => (Array.isArray(kinds) ? kinds[index] : undefined);
  if (typeof content === "string") {
    const cleaned = stripCodexInjectedContext(content);
    return cleaned ? bounded(cleaned, limit) : undefined;
  }
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  const labels = imageLabelParts(content);
  for (const [index, block] of content.entries()) {
    const part = record(block);
    if (!part || labels.has(index) || GOAL_ITEM_KINDS.has(kindOf(index))) continue;
    const text = nonEmptyString(part.text);
    if (text && (part.type === "input_text" || part.type === "output_text" || part.type === "text" || part.type === undefined)) {
      const cleaned = stripCodexInjectedContext(text, kindOf(index) === "user.text");
      if (cleaned) parts.push(cleaned);
    }
  }
  const joined = parts.join("\n").trim();
  if (joined) return bounded(joined, limit);
  if (content.some(isImagePart)) {
    return "[Image attached]";
  }
  return undefined;
}

/**
 * A `function_call_output` that answers no call: the objective Codex hands the model when a goal starts or changes.
 */
export function isCodexGoalContextOutput(payload: Record<string, unknown>): boolean {
  return !payload.call_id && payload.namespace === "agent" && payload.name === "goal_objective";
}

export function extractMessageText(content: unknown, limit = 32_768): string | undefined {
  if (typeof content === "string") return bounded(content, limit);
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    const part = record(block);
    if (!part) continue;
    const text = nonEmptyString(part.text);
    if (text && (part.type === "input_text" || part.type === "output_text" || part.type === "text" || part.type === undefined)) {
      parts.push(text);
    }
  }
  const joined = parts.join("\n").trim();
  if (joined) return bounded(joined, limit);
  if (content.some(isImagePart)) {
    return "[Image attached]";
  }
  return undefined;
}

export function extractReasoningText(payload: Record<string, unknown>, limit = 16_384): string | undefined {
  const parts: string[] = [];
  if (Array.isArray(payload.summary)) {
    for (const block of payload.summary) {
      const text = nonEmptyString(record(block)?.text);
      if (text) parts.push(text);
    }
  }
  if (!parts.length && Array.isArray(payload.content)) {
    for (const block of payload.content) {
      const text = nonEmptyString(record(block)?.text);
      if (text) parts.push(text);
    }
  }
  if (!parts.length) {
    const direct = nonEmptyString(payload.text) ?? nonEmptyString(payload.summary_text);
    if (direct) parts.push(direct);
  }
  const joined = parts.join("\n").trim();
  return joined ? bounded(joined, limit) : undefined;
}
