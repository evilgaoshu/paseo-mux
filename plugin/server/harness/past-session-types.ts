import type { LocalProcess } from "../backend/local-processes.js";
import type { AgentSessionRef } from "../backend/protocol.js";
import type { HarnessHostContext } from "./types.js";

/** One saved session of an agent in one folder. `title` is user content: only the session picker may show it. */
export interface PastSession {
  /** The agent's own session id. The client only ever sends this back. */
  readonly id: string;
  /** What `resumeArgs` gets, and what a pane that has the session open reports. */
  readonly ref: AgentSessionRef;
  /** The session's title or the start of its first prompt; null when neither was found within the read limits. */
  readonly title: string | null;
  readonly updatedAtMs: number;
}

export interface PastSessionListing {
  /** Newest first. */
  readonly sessions: readonly PastSession[];
  /** True when a limit was reached, so older sessions may be missing. */
  readonly truncated: boolean;
}

export interface PastSessionContext {
  /** Real path of the folder. */
  readonly cwd: string;
  readonly host: HarnessHostContext;
  readonly signal?: AbortSignal;
}

/** A live process of this agent, inside or outside a known pane. */
export interface SessionProcess extends LocalProcess {
  cwd(): Promise<string | null>;
  /** Null when this platform or process does not show it. */
  env(): Promise<Readonly<Record<string, string>> | null>;
}

/** Optional capability: find an agent's saved sessions for a folder and tell which of them a live process has open. */
export interface PastSessionSupport {
  /** Executable names of every process that can have a session open, including background ones. */
  readonly processNames: readonly string[];
  /** Strict format check, before the id is compared with anything on disk. */
  isSessionId(value: string): boolean;
  /**
   * Saved sessions whose recorded folder is `cwd`, without sub-agent sessions. Reads a bounded number of files and bytes,
   * skips files it can't read or parse, and never logs their content.
   */
  list(ctx: PastSessionContext & { readonly limit: number }): Promise<PastSessionListing>;
  /**
   * Session ids (or session file paths) `process` has open. `[]` = it was read and has none of this user's sessions
   * open; null = it could not be told.
   */
  openSessions(process: SessionProcess, ctx: PastSessionContext): Promise<readonly string[] | null>;
  /** Why sessions can't be resumed on this host now, or null. */
  unavailableReason?(host: HarnessHostContext): Promise<string | null>;
  /** Added to the refusal when a live process's session could not be told. */
  readonly unknownHint?: string;
}

export interface PastSessionCapable {
  /** Optional: list and resume saved sessions from `+ New`. Requires `launch` and `resumeArgs`. */
  readonly pastSessions?: PastSessionSupport;
}
