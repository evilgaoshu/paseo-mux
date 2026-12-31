import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import type { ProviderInput, ProviderSessionSummary } from "@getpaseo/plugin/server/provider";
import type { AgentInfo } from "./backend/protocol.js";
import { endedBinding, persistenceOf } from "./binding.js";
import type { HarnessAdapter, HarnessHostContext } from "./harness/types.js";
import { createLogger, extractErrorCode } from "./log.js";
import { listPastSessions, paneOfSession, PAST_SESSION_LIMIT, type PastSessionDeps } from "./past-sessions.js";

const log = createLogger("session");

export interface EndedSessionDeps extends PastSessionDeps {
  host?: HarnessHostContext;
}

/**
 * Import-list rows for the saved sessions of `input.cwd` that no one is seen to run, after the `listed` live rows and
 * within the same limit. Opening such a row starts nothing: the chat waits to resume the session (see `ChatResume`).
 * A failure lists none, so the live rows stay. Titles are user content: they go into the row and nowhere else.
 */
export async function discoverEndedSessions(
  adapter: HarnessAdapter,
  agents: readonly AgentInfo[],
  input: Extract<ProviderInput, { type: "sessions" }>,
  listed: number,
  options: EndedSessionDeps & { signal?: AbortSignal } = {},
): Promise<ProviderSessionSummary[]> {
  const { signal, host = { home: homedir(), env: process.env } } = options;
  const room = (input.limit ?? Number.POSITIVE_INFINITY) - listed;
  const support = adapter.pastSessions;
  // The saved sessions are listed by folder.
  if (!input.cwd || room <= 0 || !adapter.launch || !adapter.resumeArgs || !support) return [];
  try {
    if (await support.unavailableReason?.(host)) return [];
    const cwd = await realpath(input.cwd).catch(() => input.cwd!);
    const { sessions, use } = await listPastSessions(adapter, cwd, { ...options, host, limit: PAST_SESSION_LIMIT });
    return sessions
      // Without a title nothing was said in it, for example right after `/clear`.
      .filter((session) => session.title !== null && use.get(session.id)!.state !== "running" && !paneOfSession(adapter, session, agents))
      .slice(0, room)
      .map((session): ProviderSessionSummary => ({
        persistence: persistenceOf(endedBinding(adapter.id, session, cwd)),
        cwd,
        title: session.title!,
        // `unknown` is not "not running": a process may have it open, and the resume on the first message checks again.
        description: use.get(session.id)!.state === "free"
          ? `${adapter.label} · not running · resumes in a new pane when you send a message`
          : `${adapter.label} · may be running · checked again when you send a message`,
        updatedAt: new Date(session.updatedAtMs).toISOString(),
      }));
  } catch (error) {
    signal?.throwIfAborted();
    log.warn("saved_sessions_list_failed", { adapter: adapter.id, backendErrorCode: extractErrorCode(error) });
    return [];
  }
}
