import { homedir } from "node:os";
import { realpath as defaultRealpath } from "node:fs/promises";
import { listLocalProcesses, readLocalProcessCwd, readLocalProcessEnv, type LocalProcess } from "./backend/local-processes.js";
import type { BackendRequestFn } from "./backend/pane-backend.js";
import { pidExists } from "./backend/process-instance.js";
import type { AgentInfo, AgentSessionRef } from "./backend/protocol.js";
import { listPaneTargets } from "./backend/targets.js";
import { sameSession } from "./binding.js";
import { DEFAULT_SCAN_LIMITS } from "./harness/kit/past-session-scan.js";
import type { PastSession, PastSessionContext, PastSessionListing, PastSessionSupport, SessionProcess } from "./harness/past-session-types.js";
import type { HarnessAdapter, HarnessHostContext } from "./harness/types.js";
import { remoteHostOf } from "../shared/remote.js";

/**
 * Resuming a saved session from `+ New`. Two processes on one session corrupt its transcript, so a session is resumed
 * only when no live process of this user has it open. A process whose session can't be read counts as "may have it open".
 */

/** Sessions the picker shows. */
export const PAST_SESSION_LIMIT = 30;
/** The launch looks further back, so a session does not drop out because newer ones appeared after the picker loaded. */
const RESOLVE_LIMIT = PAST_SESSION_LIMIT * 4;
/** A chat resuming its own session names it by native ref, and it may be far older than anything the picker shows. */
const REF_LIMIT = DEFAULT_SCAN_LIMITS.files;
/** After a start whose outcome is unknown the command may still run, with no process to see yet. */
const UNCERTAIN_START_HOLD_MS = 60_000;

export type SessionUse =
  | { readonly state: "free" }
  | { readonly state: "running"; readonly pid: number | null }
  /** `pid`: the process whose session could not be read; null when the process list itself could not be. */
  | { readonly state: "unknown"; readonly pid: number | null };

/** A refusal the user sees as it is. Never contains the requested id or a session title. */
export class ResumeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResumeError";
  }
}

export interface PastSessionDeps {
  /** Tests: replaces the live process table. */
  listProcesses?: () => Promise<readonly LocalProcess[]>;
  /** Tests: replaces the `kill(pid, 0)` check. */
  processAlive?: (pid: number) => boolean;
}

const baseName = (value: string): string => value.slice(value.lastIndexOf("/") + 1).replace(/^-/, "");

function isAgentProcess(adapter: HarnessAdapter, support: PastSessionSupport, proc: LocalProcess): boolean {
  return (
    support.processNames.includes(baseName(proc.name)) ||
    support.processNames.includes(baseName(proc.argv[0] ?? "")) ||
    adapter.isOccupant({
      pane_id: "",
      foreground_process_group_id: proc.pid,
      foreground_processes: [{ pid: proc.pid, name: proc.name, argv: [...proc.argv] }],
    })
  );
}

const namesSession = (argv: readonly string[], session: PastSession): boolean =>
  argv.some((arg) => arg === session.id || arg === session.ref.value || arg.endsWith(`=${session.id}`) || arg.endsWith(`=${session.ref.value}`));

/** Which of `sessions` a live process has open, by session id. Reads live processes each time and never throws. */
export async function sessionUse(
  adapter: HarnessAdapter,
  sessions: readonly PastSession[],
  ctx: PastSessionContext,
  deps: PastSessionDeps = {},
): Promise<Map<string, SessionUse>> {
  const support = adapter.pastSessions!;
  const all = (use: SessionUse) => new Map(sessions.map((session) => [session.id, use]));
  let processes: LocalProcess[];
  try {
    processes = (await (deps.listProcesses ?? listLocalProcesses)()).filter((proc) => isAgentProcess(adapter, support, proc));
  } catch {
    return all({ state: "unknown", pid: null });
  }
  const alive = deps.processAlive ?? pidExists;
  const parents = new Set(processes.map((proc) => proc.ppid));
  const evidence = await Promise.all(
    processes.map(async (proc) => {
      const target: SessionProcess = { ...proc, cwd: () => readLocalProcessCwd(proc.pid), env: () => readLocalProcessEnv(proc.pid) };
      const open = await support.openSessions(target, ctx).catch(() => null);
      return { proc, open, gone: open === null && !alive(proc.pid) };
    }),
  );
  return new Map(
    sessions.map((session): [string, SessionUse] => {
      let unknown: SessionUse | null = null;
      for (const { proc, open, gone } of evidence) {
        if (gone) continue;
        if (open?.some((value) => value === session.id || value === session.ref.value)) return [session.id, { state: "running", pid: proc.pid }];
        // The command line only says what the agent was started with, so it counts only when nothing newer is known. A
        // launcher script keeps the old command line too; there the agent below it decides.
        const startedWith = namesSession(proc.argv, session);
        if (startedWith && (open === null || (open.length === 0 && !parents.has(proc.pid)))) return [session.id, { state: "running", pid: proc.pid }];
        if (open === null) unknown ??= { state: "unknown", pid: proc.pid };
      }
      return [session.id, unknown ?? { state: "free" }];
    }),
  );
}

/** Whether `ref`, as a backend reports it, is this session. */
export function isSessionRef(adapter: HarnessAdapter, session: PastSession, ref: AgentSessionRef): boolean {
  if (ref.kind === "id") return ref.value === session.id;
  return (
    (session.ref.kind === "path" && adapter.nativeSessionKey(ref) === adapter.nativeSessionKey(session.ref)) ||
    // A path to the session's own file, where the adapter resumes by id.
    (session.ref.kind === "id" && ref.value.includes(session.id))
  );
}

/** The local pane whose agent reports this session, if any. */
export function paneOfSession(adapter: HarnessAdapter, session: PastSession, agents: readonly AgentInfo[]): AgentInfo | null {
  return (
    agents.find(
      (agent) =>
        remoteHostOf(agent.terminal_id) === null &&
        remoteHostOf(agent.pane_id) === null &&
        agent.agent === adapter.launch?.kind &&
        agent.agent_session != null &&
        isSessionRef(adapter, session, agent.agent_session),
    ) ?? null
  );
}

/** Why a session can't be resumed now, or null when it can. */
export function resumeRefusal(adapter: HarnessAdapter, use: SessionUse): string | null {
  if (use.state === "free") return null;
  if (use.state === "running") {
    return `This session is already open in a running ${adapter.label}${use.pid === null ? "" : ` (PID ${use.pid})`}. Resuming it a second time would corrupt it. Open that chat instead, or quit that ${adapter.label} first.`;
  }
  if (use.pid === null) return "Mux couldn't read this machine's process list, so it can't tell whether this session is still running. Nothing was started.";
  const hint = adapter.pastSessions?.unknownHint;
  return `Mux couldn't tell which session a running ${adapter.label} (PID ${use.pid}) has open, and it may be this one.${hint ? ` ${hint}` : ""} Quit that ${adapter.label}, or try again in a moment.`;
}

/** Sessions being started, by adapter and native session: between typing the command and the agent showing up as a process. */
const holds = new Map<string, { adapterId: string; ref: AgentSessionRef; until: number }>();
const holdKey = (adapter: HarnessAdapter, ref: AgentSessionRef) => `${adapter.id}\0${adapter.nativeSessionKey(ref)}`;
/** By key, or as one session written another way (a restart holds what the backend reports, a resume what is listed). */
const isHeld = (adapter: HarnessAdapter, ref: AgentSessionRef, now: () => number = Date.now): boolean => {
  const key = holdKey(adapter, ref);
  return [...holds].some(([held, hold]) =>
    hold.until > now() && (held === key || (hold.adapterId === adapter.id && sameSession(adapter, hold.ref, ref))));
};

/** Reserve a session for one start. Null when another start holds it. `release(true)` keeps it for a while longer. */
export function holdSession(adapter: HarnessAdapter, ref: AgentSessionRef, now: () => number = Date.now): ((uncertain?: boolean) => void) | null {
  const key = holdKey(adapter, ref);
  if (isHeld(adapter, ref, now)) return null;
  const holdUntil = (until: number) => holds.set(key, { adapterId: adapter.id, ref: { kind: ref.kind, value: ref.value }, until });
  holdUntil(Number.POSITIVE_INFINITY);
  let released = false;
  return (uncertain = false) => {
    if (released) return;
    released = true;
    if (uncertain) holdUntil(now() + UNCERTAIN_START_HOLD_MS);
    else holds.delete(key);
  };
}

export async function listPastSessions(
  adapter: HarnessAdapter,
  cwd: string,
  options: { host: HarnessHostContext; signal?: AbortSignal; limit?: number } & PastSessionDeps,
): Promise<PastSessionListing & { use: Map<string, SessionUse> }> {
  const ctx = { cwd, host: options.host, ...(options.signal ? { signal: options.signal } : {}) };
  const listing = await adapter.pastSessions!.list({ ...ctx, limit: options.limit ?? PAST_SESSION_LIMIT });
  return { ...listing, use: listing.sessions.length > 0 ? await sessionUse(adapter, listing.sessions, ctx, options) : new Map() };
}

/** A validated session to resume. The caller must `release` it. */
export interface ResumeTarget {
  /** Resume arguments, to go before any other launch argument. */
  readonly args: readonly string[];
  /** Check once more that nothing has the session open; throws {@link ResumeError}. Call right before starting the agent. */
  verify(): Promise<void>;
  matches(ref: AgentSessionRef): boolean;
  /** The requested session's own ref, as the listing writes it. */
  readonly ref: AgentSessionRef;
  /** `uncertain`: the start may still happen. */
  release(uncertain?: boolean): void;
}

const asSessionRef = (value: unknown): AgentSessionRef | null => {
  if (typeof value !== "object" || value === null) return null;
  const { kind, value: name } = value as { kind?: unknown; value?: unknown };
  return (kind === "id" || kind === "path") && typeof name === "string" && name ? { kind, value: name } : null;
};

type ResumeOptions = { request: BackendRequestFn; host?: HarnessHostContext; signal?: AbortSignal; realpath?: (path: string) => Promise<string> } & PastSessionDeps;

/** The saved session `requested` (an id, or a chat's own native ref) in a fresh listing for this agent and folder. Throws {@link ResumeError}. */
async function findSession(adapter: HarnessAdapter, requested: unknown, cwd: string, options: ResumeOptions): Promise<{ session: PastSession; ctx: PastSessionContext }> {
  const support = adapter.pastSessions;
  if (!support || !adapter.resumeArgs) throw new ResumeError(`${adapter.label} sessions can't be resumed from Paseo.`);
  const ref = asSessionRef(requested);
  if (!ref && (typeof requested !== "string" || !support.isSessionId(requested))) throw new ResumeError(`That is not a valid ${adapter.label} session. Nothing was started.`);
  const host = options.host ?? { home: homedir(), env: process.env };
  const unavailable = await support.unavailableReason?.(host);
  if (unavailable) throw new ResumeError(unavailable);
  const ctx: PastSessionContext = {
    cwd: await (options.realpath ?? defaultRealpath)(cwd).catch(() => cwd),
    host,
    ...(options.signal ? { signal: options.signal } : {}),
  };
  const { sessions } = await support.list({ ...ctx, limit: ref ? REF_LIMIT : RESOLVE_LIMIT });
  const session = sessions.find((candidate) => (ref ? isSessionRef(adapter, candidate, ref) : candidate.id === requested));
  if (!session) throw new ResumeError(`${adapter.label} has no saved session with that id in this folder any more. Nothing was started.`);
  return { session, ctx };
}

/** Why `session` can't be resumed now, from a fresh read of the panes and the live processes, or null. */
async function refusalNow(adapter: HarnessAdapter, session: PastSession, ctx: PastSessionContext, options: ResumeOptions): Promise<string | null> {
  const pane = paneOfSession(adapter, session, await listPaneTargets(options.request, options.signal ? { signal: options.signal } : {}));
  return resumeRefusal(adapter, pane ? { state: "running", pid: null } : (await sessionUse(adapter, [session], ctx, options)).get(session.id)!);
}

/**
 * Whether a chat's saved session is positively not in use: it is listed, no pane reports it, no process has it open and
 * nothing is starting it. Starts and reserves nothing; anything that can't be read is no.
 */
export async function isSessionFree(adapter: HarnessAdapter, ref: AgentSessionRef, cwd: string, options: ResumeOptions): Promise<boolean> {
  try {
    const { session, ctx } = await findSession(adapter, ref, cwd, options);
    return (await refusalNow(adapter, session, ctx, options)) === null && !isHeld(adapter, session.ref);
  } catch {
    return false;
  }
}

/** Look the requested session up (see `findSession`) and reserve it. Throws {@link ResumeError} before anything is started. */
export async function resolveResumeTarget(adapter: HarnessAdapter, requested: unknown, cwd: string, options: ResumeOptions): Promise<ResumeTarget> {
  const { session, ctx } = await findSession(adapter, requested, cwd, options);
  const args = adapter.resumeArgs!(session.ref);
  const release = holdSession(adapter, session.ref);
  if (!release) throw new ResumeError("This session is already being started, or an earlier start had no clear result. Nothing was started; try again in a minute.");
  const verify = async (): Promise<void> => {
    const refusal = await refusalNow(adapter, session, ctx, options);
    if (refusal) throw new ResumeError(refusal);
  };
  try {
    await verify();
  } catch (error) {
    release();
    throw error;
  }
  return { args, verify, ref: session.ref, matches: (ref) => isSessionRef(adapter, session, ref), release };
}
