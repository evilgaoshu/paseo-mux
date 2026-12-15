import { hashGuardedScreen } from "../../backend/guarded-write.js";
import { GuardedSendKeysResultSchema, PaneReadResultSchema } from "../../backend/protocol.js";
import { extractErrorCode } from "../../log.js";
import type { InProcessResetConfirmation, PromptDeliveryContext } from "../types.js";

/**
 * Codex `/new` in a git checkout first asks where the new conversation should run (seen on codex-cli 0.177.4):
 *
 *   Where should the new conversation run?
 *
 * › 1. Use current Git worktree  Keep using the current working directory
 *   2. Create new Git worktree   Create a separate checkout of this repository in another directory
 *
 *   enter select · esc back
 *
 * Paseo's in-place `/new` keeps the pane and its working directory, so the only answer it ever gives is
 * `1. Use current Git worktree`. Real captures: `test/fixtures/tui/codex/new-worktree-picker-*`.
 */
const QUESTION = "Where should the new conversation run?";
const KEEP_SELECTED_RE = /^› 1\. Use current Git worktree(?: {2,}Keep using the current working directory)?$/;
const KEEP_UNSELECTED_RE = /^ {2}1\. Use current Git worktree(?: {2,}Keep using the current working directory)?$/;
const NEW_SELECTED_RE = /^› 2\. Create new Git worktree(?: {2,}\S.*)?$/;
const NEW_UNSELECTED_RE = /^ {2}2\. Create new Git worktree(?: {2,}\S.*)?$/;
const FOOTER_RE = /^ {2}enter select · esc back$/;

/** The screen read the parse and the guarded Enter both use, so the guard re-hashes exactly what was parsed. */
const SCREEN = { source: "visible", strip_ansi: true } as const;

export type CodexNewConversationPicker =
  | { readonly kind: "absent" }
  | { readonly kind: "keep_selected" }
  | { readonly kind: "unrecognised"; readonly reason: "cursor_not_on_keep" | "layout" | "repeated_question" };

/**
 * Parse the visible (ANSI-stripped) screen for the Codex `/new` worktree picker. `keep_selected` only when the
 * question, both options with the cursor on `1. Use current Git worktree`, and the key hint are the last
 * non-blank rows, in that order, with nothing else among or below them.
 */
export function parseCodexNewConversationPicker(screen: string): CodexNewConversationPicker {
  const lines = screen.split("\n").map((line) => line.trimEnd());
  const questionRows = lines.flatMap((line, index) => (line.trim() === QUESTION ? [index] : []));
  if (questionRows.length === 0) return { kind: "absent" };
  if (questionRows.length > 1) return { kind: "unrecognised", reason: "repeated_question" };
  const body = lines.slice(questionRows[0]! + 1).filter((line) => line.length > 0);
  if (body.length !== 3 || !FOOTER_RE.test(body[2]!)) return { kind: "unrecognised", reason: "layout" };
  const [first, second] = body as [string, string, string];
  if (KEEP_SELECTED_RE.test(first) && NEW_UNSELECTED_RE.test(second)) return { kind: "keep_selected" };
  if (KEEP_UNSELECTED_RE.test(first) && NEW_SELECTED_RE.test(second)) {
    return { kind: "unrecognised", reason: "cursor_not_on_keep" };
  }
  return { kind: "unrecognised", reason: "layout" };
}

/**
 * `HarnessAdapter.confirmInProcessReset` for Codex: when the `/new` worktree picker is open with
 * `1. Use current Git worktree` selected, press Enter through `pane.guarded_send_keys` pinned to the parsed screen
 * and the Codex PID. Anything else (no picker, another layout, the cursor elsewhere, an unreadable screen, a backend
 * without guarded writes, a guard refusal) sends no key.
 */
export async function confirmCodexNewConversation(
  target: { pid: number; paneId: string },
  ctx: PromptDeliveryContext,
): Promise<InProcessResetConfirmation> {
  let screen: string;
  try {
    const read = PaneReadResultSchema.safeParse(
      await ctx.request("pane.read", { pane_id: target.paneId, ...SCREEN }, { signal: ctx.signal }),
    );
    if (!read.success) return { type: "refused", reason: "unreadable_screen" };
    screen = read.data.read.text;
  } catch {
    return { type: "refused", reason: "unreadable_screen" };
  }

  const picker = parseCodexNewConversationPicker(screen);
  if (picker.kind === "absent") return { type: "absent" };
  if (picker.kind === "unrecognised") return { type: "refused", reason: picker.reason };
  if (ctx.capabilities?.(target.paneId).guardedWrite === "none") return { type: "refused", reason: "no_guarded_write" };

  let raw: unknown;
  try {
    raw = await ctx.request(
      "pane.guarded_send_keys",
      {
        pane_id: target.paneId,
        keys: ["enter"],
        expected_screen_hash: hashGuardedScreen(screen, "raw"),
        expected_pid: target.pid,
        screen: SCREEN,
        screen_hash_mode: "raw",
      },
      { signal: ctx.signal },
    );
  } catch (error) {
    return { type: "uncertain", message: `Answering the Codex /new worktree picker failed (${extractErrorCode(error)})` };
  }
  const result = GuardedSendKeysResultSchema.safeParse(raw);
  if (!result.success) return { type: "uncertain", message: "Unexpected pane.guarded_send_keys reply" };
  if (result.data.type === "rejected") return { type: "refused", reason: result.data.code };
  return { type: "confirmed" };
}
