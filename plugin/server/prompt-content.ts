import type { ProviderContent } from "@getpaseo/plugin/server/provider";
import { DISALLOWED_CONTROL_CHAR_RE, stripAnsi } from "./backend/shell-quote.js";

/**
 * Per-attachment rendered character cap (128 KiB / 131,072 UTF-16 code units).
 * Paseo's own `renderPromptAttachmentAsText` (`@getpaseo/server@0.21.1`) does not cap output because
 * native providers pass JSON over stdio/HTTP. Because `paseo-mux` pastes rendered attachments into
 * live terminal PTYs, this generous cap preserves full Paseo parity for real PRs, issues, reviews,
 * and handoff transcripts while preventing multi-megabyte attachments from stalling terminal paste.
 */
export const MAX_ATTACHMENT_TEXT_CHARS = 128 * 1024;

const TRUNCATION_NOTICE = "\n... [attachment truncated]";
const DISALLOWED_CONTROL_CHAR_GLOBAL_RE = new RegExp(DISALLOWED_CONTROL_CHAR_RE.source, "g");
const REVIEW_LINE_MARKERS = { add: "+", remove: "-", context: " " } as const;

interface ForgePromptSpec {
  readonly displayName: string;
  readonly changeRequestAbbrev: string;
  readonly changeRequestNumberPrefix: string;
  readonly issueNumberPrefix: string;
}

// Local mirror of `@getpaseo/protocol/forge-manifest` `FORGE_DEFINITIONS` + `getForgeDefinitionOrNeutral`:
// installed Paseo plugins run without `node_modules`, so runtime imports of `@getpaseo/protocol` cannot resolve.
const FORGE_PROMPT_SPECS: Readonly<Record<string, ForgePromptSpec>> = {
  github: { displayName: "GitHub", changeRequestAbbrev: "PR", changeRequestNumberPrefix: "#", issueNumberPrefix: "#" },
  gitlab: { displayName: "GitLab", changeRequestAbbrev: "MR", changeRequestNumberPrefix: "!", issueNumberPrefix: "#" },
  gitea: { displayName: "Gitea", changeRequestAbbrev: "PR", changeRequestNumberPrefix: "#", issueNumberPrefix: "#" },
  forgejo: { displayName: "Forgejo", changeRequestAbbrev: "PR", changeRequestNumberPrefix: "#", issueNumberPrefix: "#" },
  codeberg: { displayName: "Codeberg", changeRequestAbbrev: "PR", changeRequestNumberPrefix: "#", issueNumberPrefix: "#" },
};

function resolveForgeSpec(forge: string | undefined): ForgePromptSpec {
  // Matches `@getpaseo/protocol/messages` where `forge` defaults to `"github"` when omitted.
  const id = forge && forge.trim().length > 0 ? forge : "github";
  return (
    FORGE_PROMPT_SPECS[id] ?? {
      displayName: id,
      changeRequestAbbrev: "PR",
      changeRequestNumberPrefix: "#",
      issueNumberPrefix: "#",
    }
  );
}

function padLineNumber(lineNumber: number | null): string {
  return (lineNumber?.toString() ?? "-").padStart(2);
}

function sliceSafeUtf16(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  let end = maxChars;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function capAttachmentText(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length <= maxChars) return text;
  if (maxChars <= TRUNCATION_NOTICE.length) {
    return sliceSafeUtf16(text, maxChars);
  }
  return `${sliceSafeUtf16(text, maxChars - TRUNCATION_NOTICE.length)}${TRUNCATION_NOTICE}`;
}

/**
 * Sanitize rendered attachment text so external content (PR bodies, diffs, chat history) never fails
 * `prompt.ts`'s terminal control-character gate (`findDisallowedControlChar`).
 *
 * Strips ANSI escape sequences first, normalizes CR/CRLF line endings to LF, and replaces any
 * remaining non-whitespace C0/DEL control characters with U+FFFD while preserving tabs and newlines.
 */
export function sanitizeAttachmentText(text: string): string {
  return stripAnsi(text)
    .replace(/\r\n?/g, "\n")
    .replace(DISALLOWED_CONTROL_CHAR_GLOBAL_RE, "\uFFFD");
}

export type ProviderTextPart = Extract<ProviderContent, { type: "text" }>;

/**
 * Return `true` when a `text` content part is a Paseo `ProviderTextAttachment` (carrying attachment
 * metadata such as `mimeType`, `contextKind`, `title`, or `externalResource`) rather than plain
 * user-typed text (`{ type: "text", text }`).
 */
export function isTextAttachment(part: ProviderTextPart): boolean {
  return (
    ("mimeType" in part && part.mimeType !== undefined) ||
    ("contextKind" in part && part.contextKind !== undefined) ||
    ("title" in part && part.title !== undefined) ||
    ("externalResource" in part && part.externalResource !== undefined)
  );
}

function renderChangeRequestAttachment(input: {
  forge?: string;
  number: number;
  title: string;
  url: string;
  body?: string | null;
  projectPath?: string;
  baseRefName?: string | null;
  headRefName?: string | null;
}): string {
  const spec = resolveForgeSpec(input.forge);
  const lines = [
    `${spec.displayName} ${spec.changeRequestAbbrev} ${spec.changeRequestNumberPrefix}${input.number}: ${input.title}`,
    input.url,
  ];
  if (input.projectPath) {
    lines.push(`Project: ${input.projectPath}`);
  }
  if (input.baseRefName) {
    lines.push(`Base: ${input.baseRefName}`);
  }
  if (input.headRefName) {
    lines.push(`Head: ${input.headRefName}`);
  }
  if (input.body) {
    lines.push("", input.body);
  }
  return lines.join("\n");
}

function renderIssueAttachment(input: {
  forge?: string;
  number: number;
  title: string;
  url: string;
  body?: string | null;
  projectPath?: string;
}): string {
  const spec = resolveForgeSpec(input.forge);
  const lines = [
    `${spec.displayName} Issue ${spec.issueNumberPrefix}${input.number}: ${input.title}`,
    input.url,
  ];
  if (input.projectPath) {
    lines.push(`Project: ${input.projectPath}`);
  }
  if (input.body) {
    lines.push("", input.body);
  }
  return lines.join("\n");
}

function renderRawAttachment(part: ProviderContent): string | null {
  switch (part.type) {
    case "forge_change_request":
      return renderChangeRequestAttachment({
        forge: part.forge,
        number: part.number,
        title: part.title,
        url: part.url,
        body: part.body,
        projectPath: part.projectPath,
        baseRefName: part.baseRefName,
        headRefName: part.headRefName,
      });
    case "github_pr":
      return renderChangeRequestAttachment({
        forge: "github",
        number: part.number,
        title: part.title,
        url: part.url,
        body: part.body,
        baseRefName: part.baseRefName,
        headRefName: part.headRefName,
      });
    case "forge_issue":
      return renderIssueAttachment({
        forge: part.forge,
        number: part.number,
        title: part.title,
        url: part.url,
        body: part.body,
        projectPath: part.projectPath,
      });
    case "github_issue":
      return renderIssueAttachment({
        forge: "github",
        number: part.number,
        title: part.title,
        url: part.url,
        body: part.body,
      });
    case "review": {
      const lines = [`Paseo review attachment (${part.mode})`, `CWD: ${part.cwd}`];
      if (part.baseRef) {
        lines.push(`Base: ${part.baseRef}`);
      }
      part.comments.forEach((comment, index) => {
        lines.push(
          "",
          `Comment ${index + 1}: ${comment.filePath}:${comment.side}:${comment.lineNumber}`,
          comment.body,
          comment.context.hunkHeader,
        );
        const target = comment.context.targetLine;
        for (const line of comment.context.lines) {
          const isTarget =
            line.oldLineNumber === target.oldLineNumber &&
            line.newLineNumber === target.newLineNumber &&
            line.type === target.type &&
            line.content === target.content;
          const prefix = isTarget ? "> " : "  ";
          const oldLn = padLineNumber(line.oldLineNumber);
          const newLn = padLineNumber(line.newLineNumber);
          lines.push(`${prefix}${oldLn} ${newLn} ${REVIEW_LINE_MARKERS[line.type]}${line.content}`);
        }
      });
      return lines.join("\n");
    }
    case "text":
      return isTextAttachment(part) ? part.text : null;
    case "image":
    case "uploaded_file":
      return null;
    default:
      return null;
  }
}

export interface RenderProviderContentOptions {
  /** Override per-attachment character cap (defaults to `MAX_ATTACHMENT_TEXT_CHARS`). */
  maxChars?: number;
}

/**
 * Render a structured Paseo `ProviderContent` attachment (`forge_change_request`, `forge_issue`,
 * `github_pr`, `github_issue`, `review`, or `ProviderTextAttachment`) to sanitized plain text
 * matching Paseo's `renderPromptAttachmentAsText` (`@getpaseo/server@0.21.1`).
 *
 * Returns `null` for non-structured-text parts (`image`, `uploaded_file`, plain user-typed `text`,
 * or unknown part types).
 */
export function renderProviderContentAsText(
  part: ProviderContent,
  options: RenderProviderContentOptions = {},
): string | null {
  if (!part || typeof part !== "object") return null;
  const raw = renderRawAttachment(part);
  if (raw === null) return null;
  const maxChars = options.maxChars ?? MAX_ATTACHMENT_TEXT_CHARS;
  return capAttachmentText(sanitizeAttachmentText(raw), maxChars);
}
