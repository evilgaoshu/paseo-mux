import { findDisallowedControlChar } from "../backend/shell-quote.js";

export type GuardedPromptHarnessId = "claude" | "codex" | "agy";

export type CompletionMenuKind = "slash" | "mention" | "other";

export interface ScrolledComposerInfo {
  /** True when the TUI indicates content is scrolled off above the visible viewport. */
  readonly topScrolled: boolean;
  /** Exact hidden line count above the viewport when reported by the TUI (e.g. `↑ N more`, `↑ N more lines`). */
  readonly topHiddenLines?: number;
  /** True when the TUI indicates content is scrolled off below the visible viewport. */
  readonly bottomScrolled: boolean;
  /** Exact hidden line count below the viewport when reported by the TUI (e.g. `↓ M more`). */
  readonly bottomHiddenLines?: number;
  /** Display-column width of the composer's framing rule / viewport. */
  readonly ruleWidth: number;
}

export type ParsedInputBox =
  | { kind: "empty" }
  | { kind: "draft"; text: string; scrolled?: ScrolledComposerInfo }
  | { kind: "bash_mode"; text: string }
  | {
      kind: "completion_menu";
      text: string;
      menuKind?: CompletionMenuKind;
      /** Lowercased commands (primary + parenthetical aliases) accepted by an explicitly cursor-highlighted slash row. */
      highlightedSlashCommands?: readonly string[];
      /** Lowercased exact argument token(s) accepted by a uniquely cursor-highlighted slash-argument row. */
      highlightedArgTokens?: readonly string[];
    }
  | { kind: "unknown"; /** True when the box chrome was recognised but unstyled single-line text could be a placeholder. */ boxRecognised?: true };

export interface ParseInputBoxOptions {
  /**
   * When `false` (default, used for plain-prompt pre-send checks), unrecognized single-line text in an
   * input box with NO ANSI color attributes returns `unknown` instead of `draft`, so gray placeholder
   * suggestions on non-ANSI backends never lock the user out.
   * When `true` (used by post-paste `verifyPastedInput` and by pre-send checks for slash inputs on
   * backends without `ansiScreenRead`), single-line unstyled text that is not a known static placeholder
   * is returned as `draft`.
   */
  allowUnstyledSingleLineDraft?: boolean;
}

export type PastedInputFailureReason =
  | "completion_menu"
  | "bash_mode"
  | "mismatch"
  | "unrecognised";

export type PastedInputCheck =
  | { ok: true }
  | { ok: false; reason: PastedInputFailureReason; detail?: string };

export interface VerifyPastedInputOptions {
  allowLeadingAttachments?: boolean;
  /** Exact attachment file paths pasted before follow-up text; strictly allowlisted in leading prefixes. */
  expectedAttachmentPaths?: readonly string[];
  /**
   * True ONLY when the pre-paste screen was positively proven to have no pre-existing user draft
   * (either `empty`, or on the attachments path a non-scrolled box holding solely the expected attachment prefix).
   * Required before accepting a scrolled composer tail; omitted/false fails closed.
   */
  preBoxVerifiedEmpty?: boolean;
}

export type LexicalHazard =
  | { kind: "trailing_mention"; token: string }
  | { kind: "leading_bang"; token: "!" }
  | { kind: "control_char"; codePoint: number };

export type WrittenNotSubmittedReason =
  | PastedInputFailureReason
  | "screen_changed"
  | "process_changed"
  | "unavailable";

/** Describes what actually landed in the terminal input box before delivery stopped. */
export type WrittenNotSubmittedSubject = "text" | "images" | "images_and_text";

/**
 * Trailing `@mention` lexical hazard (excludes email addresses like `user@example.com`).
 * Unicode-aware: `@文档/设计.md` or `@café` opens the TUI's mention menu just like ASCII paths.
 */
const TRAILING_MENTION_RE = /(?:^|[\s([{"'])(@[\p{L}\p{M}\p{N}._/-]*)$/u;

export function checkLexicalPromptHazard(_harness: GuardedPromptHarnessId, text: string): LexicalHazard | null {
  const controlChar = findDisallowedControlChar(text);
  if (controlChar !== null) {
    return { kind: "control_char", codePoint: controlChar };
  }

  const trimmed = text.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("!")) {
    return { kind: "leading_bang", token: "!" };
  }

  const trimmedEnd = text.trimEnd();
  const mentionMatch = trimmedEnd.match(TRAILING_MENTION_RE);
  if (mentionMatch) {
    return { kind: "trailing_mention", token: mentionMatch[1]! };
  }

  return null;
}

export function formatDraftQuote(text: string, maxChars = 80): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  if (maxChars <= 0) return "";
  if (maxChars === 1) return "…";
  return `${collapsed.slice(0, maxChars - 1)}…`;
}

export function formatPreSendRejection(
  harnessLabel: string,
  parsed: Exclude<ParsedInputBox, { kind: "empty" | "unknown" }>,
  /** The draft was read without styling and could not be checked: it may be a grey suggestion. */
  unverified = false,
): string {
  const hasText = parsed.text.trim().length > 0;
  switch (parsed.kind) {
    case "draft":
      if (unverified) {
        // No key press dismisses a suggestion (measured on Claude Code): it returns whenever the box is empty.
        return `Terminal input shows "${formatDraftQuote(parsed.text)}", which may be an unsent draft or ${harnessLabel}'s grey suggestion. Send or clear a draft in the terminal, then send again; if it is a suggestion, type your command or message in the terminal instead (typing replaces it).`;
      }
      return `Terminal input already has a draft ("${formatDraftQuote(parsed.text)}"); clear or send it in the terminal before sending from Paseo.`;
    case "bash_mode":
      return hasText
        ? `Terminal input is in shell/bash mode ("${formatDraftQuote(parsed.text)}"); exit shell mode or clear it in the terminal before sending from Paseo.`
        : "Terminal input is in shell/bash mode; exit shell mode in the terminal before sending from Paseo.";
    case "completion_menu":
      return hasText
        ? `Terminal input has an open completion menu ("${formatDraftQuote(parsed.text)}"); dismiss or clear it in the terminal before sending from Paseo.`
        : "Terminal input has an open completion menu; dismiss it in the terminal before sending from Paseo.";
  }
}

export function formatLexicalRejection(harnessLabel: string, hazard: LexicalHazard): string {
  switch (hazard.kind) {
    case "trailing_mention":
      return `Prompt ends with "${hazard.token}", which can open ${harnessLabel}'s completion menu and swallow Enter; rephrase or send it directly in the terminal.`;
    case "leading_bang":
      return `Prompt starts with "!", which switches ${harnessLabel} into bash/shell mode; rephrase or send it directly in the terminal.`;
    case "control_char": {
      const hex = `0x${hazard.codePoint.toString(16).toUpperCase().padStart(2, "0")}`;
      return `Prompt contains a control character (${hex}), which cannot be safely sent to ${harnessLabel}; remove it or send it directly in the terminal.`;
    }
  }
}

export function formatWrittenNotSubmitted(
  reason: WrittenNotSubmittedReason,
  detail?: string,
  subject: WrittenNotSubmittedSubject = "text",
): string {
  const prefix =
    subject === "images"
      ? "Attached images are sitting in the terminal input, unsent"
      : subject === "images_and_text"
        ? "Attached images and prompt text are sitting in the terminal input, unsent"
        : "Prompt text is sitting in the terminal input, unsent";
  const pronoun = subject === "text" ? "it" : "them";
  const trimmedDetail = detail?.trim().replace(/\.+$/, "");

  switch (reason) {
    case "completion_menu":
      return `${prefix} — a completion menu opened after pasting. Submit or clear ${pronoun} in the terminal.`;
    case "bash_mode":
      return `${prefix} — the terminal switched to shell/bash mode after pasting. Submit or clear ${pronoun} in the terminal.`;
    case "mismatch":
      return `${prefix} — the input box did not match the pasted text. Submit or clear ${pronoun} in the terminal.`;
    case "unrecognised":
      return `${prefix} — Paseo could not verify the input box after pasting. Submit or clear ${pronoun} in the terminal.`;
    case "screen_changed":
      return subject === "images"
        ? `${prefix} — the terminal screen changed before the follow-up prompt could be sent. Submit or clear ${pronoun} in the terminal.`
        : `${prefix} — the terminal screen changed before Enter could be sent. Submit or clear ${pronoun} in the terminal.`;
    case "process_changed":
      return subject === "images"
        ? `${prefix} — the foreground process changed before the follow-up prompt could be sent. Submit or clear ${pronoun} in the terminal.`
        : `${prefix} — the foreground process changed before Enter could be sent. Submit or clear ${pronoun} in the terminal.`;
    case "unavailable":
      return subject === "images"
        ? `${prefix} — the follow-up prompt could not be sent${trimmedDetail ? `: ${trimmedDetail}` : ""}. Submit or clear ${pronoun} in the terminal.`
        : `${prefix} — Paseo could not verify the terminal before pressing Enter${trimmedDetail ? `: ${trimmedDetail}` : ""}. Submit or clear ${pronoun} in the terminal.`;
  }
}
