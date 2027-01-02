/** Pure helpers for duplicate-chat archiving, the close / restart confirm buttons and pane-close toast messages. */

/**
 * How long a confirming button ignores presses after it appears. It can appear under the finger that just pressed the
 * trigger, so the second half of a double tap would confirm something the user has not read.
 */
export const CONFIRM_TAP_GUARD_MS = 500;

/** Monotonic where the platform has it (browsers and React Native do). */
export function tapClock(): number {
  // Typed by hand: the client's type libraries declare no `performance`.
  const { performance } = globalThis as { performance?: { now(): number } };
  return performance ? performance.now() : Date.now();
}

/** Either direction counts as elapsed, so a wall clock that is set back cannot hold the button. */
export function tappedTooSoon(shownAt: number, now = tapClock()): boolean {
  return Math.abs(now - shownAt) < CONFIRM_TAP_GUARD_MS;
}

/**
 * Chats to archive for a row's "Archive duplicate chats" action: the server's duplicate list
 * without the row's primary chat (the one the row opens), de-duplicated, in order.
 */
export function duplicateChatsToArchive(agent: { paseoAgentId: string | null; duplicateChatIds: readonly string[] }): string[] {
  const ids = new Set<string>();
  for (const id of agent.duplicateChatIds) if (id && id !== agent.paseoAgentId) ids.add(id);
  return [...ids];
}

/** The part of an overview agent row the archive re-check reads. */
interface DuplicateRow {
  terminalId: string;
  paneId: string;
  paseoAgentId: string | null;
  duplicateChatIds: readonly string[];
}

export type DuplicateArchivePlan =
  | { skip: null; archive: string[] }
  | { skip: "mux-unavailable" | "chats-unavailable"; archive: []; detail: string }
  | { skip: "agent-gone" | "owner-changed" | "none-left"; archive: [] };

/** The part of a fresh `mux.overview` answer the archive re-check reads. */
interface FreshOverview {
  connection: { status: "connected" } | { status: "unavailable"; error: string };
  chatError: string | null;
  workspaces: readonly { tabs: readonly { agents: readonly DuplicateRow[] }[] }[];
}

/**
 * Re-check an "Archive duplicate chats" tap against a fresh overview before archiving anything. Only ids
 * the user was shown AND the fresh row still lists as duplicates are archived, and only when the same
 * terminal and pane still has the same owner chat: if the owner changed (another chat became the newest)
 * the shown list may now contain the chat in use, so nothing is archived. A degraded overview (the backend
 * unreachable, or Paseo's chat list unavailable so every row looks chat-less) archives nothing and says why.
 */
export function freshDuplicatesToArchive(shown: DuplicateRow, overview: FreshOverview): DuplicateArchivePlan {
  if (overview.connection.status === "unavailable") return { skip: "mux-unavailable", archive: [], detail: overview.connection.error };
  if (overview.chatError !== null) return { skip: "chats-unavailable", archive: [], detail: overview.chatError };
  const fresh = overview.workspaces
    .flatMap((workspace) => workspace.tabs.flatMap((tab) => tab.agents))
    .find((agent) => agent.terminalId === shown.terminalId && agent.paneId === shown.paneId);
  if (!fresh) return { skip: "agent-gone", archive: [] };
  if (fresh.paseoAgentId !== shown.paseoAgentId) return { skip: "owner-changed", archive: [] };
  const stillShown = new Set(duplicateChatsToArchive(shown));
  const archive = duplicateChatsToArchive(fresh).filter((id) => stillShown.has(id));
  return archive.length === 0 ? { skip: "none-left", archive: [] } : { skip: null, archive };
}

/** Toast text when the re-check archived nothing. */
export function duplicateArchiveSkippedMessage(plan: Exclude<DuplicateArchivePlan, { skip: null }>): string {
  switch (plan.skip) {
    case "mux-unavailable":
      return `Nothing archived: the backend couldn't be reached to check the chats (${plan.detail}).`;
    case "chats-unavailable":
      return `Nothing archived: Paseo's chat list is unavailable, so the chats can't be checked (${plan.detail}).`;
    case "agent-gone":
      return "Nothing archived: this agent is no longer listed.";
    case "owner-changed":
      return "Nothing archived: the agent's chat changed since this list was shown. Check the row and try again.";
    case "none-left":
      return "Nothing archived: those duplicate chats are already gone.";
  }
}

/**
 * Toast text for a partly failed archive, with the first failure's reason; null when every archive
 * worked (or none was tried). `total` is the number of chats the server tried to archive.
 */
export function archiveFailureMessage(total: number, failures: readonly { error: string }[]): string | null {
  if (failures.length === 0) return null;
  return `Couldn't archive ${failures.length} of ${total} duplicate chats: ${failures[0]!.error}`;
}

/** Button text for archiving `count` duplicate chats. */
export function archiveDuplicatesLabel(count: number): string {
  return `Archive ${count} duplicate ${count === 1 ? "chat" : "chats"}`;
}

/**
 * Toast text and variant after `mux.pane.close` settles. Reports a warning when the server refused to close
 * because the pane changed, surfaces a warning with the first error when any linked chat failed to archive,
 * and confirms success when the pane closed cleanly.
 */
export function paneCloseToast(result: {
  closed?: boolean;
  status?: "closed" | "changed" | "unverified";
  reason?: string;
  archived: readonly string[];
  archiveFailures: readonly { error: string }[];
}): { message: string; variant: "success" | "warning" } {
  if (result.closed === false) {
    const detail = result.reason?.trim();
    return {
      message: detail || "This pane changed; nothing was closed.",
      variant: "warning",
    };
  }
  const failed = result.archiveFailures.length;
  if (failed > 0) {
    const total = result.archived.length + failed;
    return {
      message: `Pane closed, but couldn't archive ${failed} of ${total} linked ${total === 1 ? "chat" : "chats"}: ${result.archiveFailures[0]!.error}`,
      variant: "warning",
    };
  }
  return { message: "Pane closed", variant: "success" };
}
