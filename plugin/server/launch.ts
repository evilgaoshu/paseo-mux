import type { BackendMethod, BackendParams, BackendRequestFn, BackendResults } from "./backend/pane-backend.js";
import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { richerRef } from "./binding.js";
import type { HarnessAdapter, HarnessHostContext } from "./harness/types.js";
import { randomBytes } from "node:crypto";
import { access, constants, realpath as defaultRealpath, stat } from "node:fs/promises";
import { basename, isAbsolute, normalize, sep } from "node:path";
import { sleep as defaultSleep } from "./backend/async.js";
import { BackendError } from "./backend/types.js";
import { isDefinitePreWriteStartError } from "./signal-guard.js";
import { attachHint, readHint } from "./backend/attach.js";
import { backendKindOfBackendId } from "./backend/composite.js";
import { supportsApprovals } from "./approvals.js";
import { ResumeError, resolveResumeTarget, type PastSessionDeps, type ResumeTarget } from "./past-sessions.js";
import { MUX_BACKEND_OPTION, MUX_RESUME_OPTION, MUX_WORKSPACE_OPTION } from "../shared/model.js";
import { remoteHostOf } from "../shared/remote.js";
import { launchBackendSchema, type BackendKind } from "../shared/rpc.js";
import type { BackendMode, LaunchBackend } from "../shared/settings.js";
import {
  AgentInfoResultSchema,
  AgentStartedResultSchema,
  PaneListResultSchema,
  PaneProcessInfoResultSchema,
  PaneReadResultSchema,
  TabCreatedResultSchema,
  WorkspaceCreatedResultSchema,
  type AgentInfo,
  type AgentSessionRef,
} from "./backend/protocol.js";

/**
 * Create path (P3): launch a harness agent in the backend and wait until it is ready.
 * Contract frozen from spike 5 (IMPLEMENTATION.md R25-R30). Harness-neutral:
 * only `adapter.launch` (the agent.start kind and args) is used.
 */

export interface LaunchDeps {
  /** One-shot backend request (client.request). Errors are BackendError with `.code`. */
  request: BackendRequestFn;
  /** Injected for tests; default Date.now / setTimeout. */
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Injected for tests; default random `paseo-<6 hex>`. */
  makeName?: () => string;
  /** Injected for tests; default fs.stat + fs.access(X_OK) on the path. Must reject for missing, non-directory, or non-enterable paths. */
  checkDirectory?: (path: string) => Promise<void>;
  /** Injected for tests; default fs.promises.realpath. Used only when reported and requested paths differ as strings. */
  realpath?: (path: string) => Promise<string>;
  /** Tests: host paths and process table used to check a session before it is resumed. */
  resume?: PastSessionDeps & { host?: HarnessHostContext };
  /** Effective `backendMode` setting (default `"auto"`). `defaultLaunchBackend` only applies when `backendMode === "auto"`. */
  backendMode?: BackendMode;
  /** Configured default target backend when `backendMode === "auto"` (default `"auto"`). */
  defaultLaunchBackend?: LaunchBackend;
}

/** Authoritative model/thinking observed or confirmed after an in-place reset (`null` = unknown/cleared; never seed stale request). */
export interface ResetResolvedConfig {
  readonly model?: string | null;
  readonly thinkingOption?: string | null;
}

/** Fresh local occupant process identity (PID + OS start-time instance ID) verified right after a Stage 2 reset. */
export interface FreshProcessIdentity {
  readonly pid: number;
  readonly instanceId: string;
}

/** Everything known about a launched agent; enough to persist a Binding. */
export interface LaunchResult {
  agentName: string;
  terminalId: string;
  paneId: string;
  tabId: string;
  workspaceId: string;
  /** `true` when this launch created the workspace (not just a tab). */
  createdWorkspace: boolean;
  cwd: string;
  /** Native session ref as reported by the backend; typically reported before ready (R27). */
  sessionRef: AgentSessionRef | null;
  /** Verified fresh local process left by a Stage 2 reset when a lazy-ref adapter has no `sessionRef` at turn 0. */
  freshProcess?: FreshProcessIdentity;
  /** Authoritative post-reset model/thinking observed or confirmed in the pane (overrides optimistic origin seed). */
  resolvedConfig?: ResetResolvedConfig;
  /** True when a post-reset TUI slash configure was already attempted for this fresh session (prevents resending on reuse). */
  configureAttempted?: boolean;
  /** A carried-over model that cannot be asked for, left out when the process was started. */
  omittedModel?: string;
}

/**
 * Failure with everything the user needs to recover: what was created and how
 * to look at it. `resources` is omitted when nothing was created.
 */
export class LaunchError extends Error {
  constructor(
    message: string,
    readonly code: "invalid_cwd" | "cwd_mismatch" | "start_rejected" | "exited" | "not_ready" | "timeout" | "aborted" | "unreachable" | "resume_refused",
    readonly resources?: { workspaceId: string; tabId: string; paneId: string; terminalId: string; agentName?: string },
  ) {
    super(message);
    this.name = "LaunchError";
  }
}

type Resources = NonNullable<LaunchError["resources"]>;
type Created = { workspaceId: string; tabId: string; paneId: string; terminalId: string };

const START_TIMEOUT_MS = 30_000;
const DEADLINE_SLACK_MS = 1_000;
const POLL_MS = 150;
/** How long a ready agent may report no session, or another one, before a resume is taken as failed (or not checkable). */
const RESUMED_REF_GRACE_MS = 5_000;
const BUSY_RETRY_MS = 150;
const BUSY_WINDOW_MS = 2_000;
const GHOST_MS = 1_500;
/**
 * Grace period after pane creation before an idle shell is treated as a ghost exit.
 * Newly created panes start an interactive shell whose rc files (e.g. zsh + oh-my-zsh / p10k)
 * can take several seconds to finish before reading the queued launch command.
 */
const SHELL_INIT_GRACE_MS = 8_000;
const UNREACHABLE_MS = 5_000;
const MAX_NAMES = 3;
const PANE_TAIL_LINES = 5;

/** A blocked status the backend could not confirm (`blocked_unconfirmed`) counts only once it has lasted this long. */
export const UNCONFIRMED_BLOCKED_MS = 3_000;

/**
 * Whether a polled `blocked` status may be acted on. An agent verifying saved credentials reports `blocked` for a
 * moment before its screen says so, so one unconfirmed sample proves nothing; one that persists does.
 */
export function createBlockedGate(now: () => number): (info: AgentInfo) => boolean {
  let since: number | null = null;
  return (info) => {
    if (info.agent_status !== "blocked" || !info.blocked_unconfirmed) {
      since = null;
      return true;
    }
    since ??= now();
    return now() - since >= UNCONFIRMED_BLOCKED_MS;
  };
}

async function defaultCheckDirectory(path: string): Promise<void> {
  if (!(await stat(path)).isDirectory()) throw new Error(`${path} is not a directory`);
  await access(path, constants.X_OK);
}

function normalizePath(path: string): string {
  const normalized = normalize(path);
  return normalized.length > 1 && normalized.endsWith(sep) ? normalized.slice(0, -1) : normalized;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNotFound(error: unknown): boolean {
  return error instanceof BackendError && error.code === "agent_not_found";
}

export async function launchAgent(
  deps: LaunchDeps,
  adapter: HarnessAdapter,
  config: ProviderSessionConfig,
  signal: AbortSignal,
): Promise<LaunchResult> {
  const launch = adapter.launch;
  if (!launch) throw new LaunchError(`${adapter.label} agents can't be created from Paseo.`, "start_rejected");
  let launchArgs: string[];
  try {
    launchArgs = launch.args(config);
  } catch (error) {
    throw new LaunchError(describe(error), "start_rejected");
  }
  const kind = launch.kind;
  const now = deps.now ?? Date.now;
  const sleepFn = deps.sleep ?? defaultSleep;
  const makeName = deps.makeName ?? (() => `paseo-${randomBytes(3).toString("hex")}`);
  const checkDirectory = deps.checkDirectory ?? defaultCheckDirectory;
  const realpath = deps.realpath ?? defaultRealpath;
  const realOf = async (path: string): Promise<string | null> => {
    try {
      return await realpath(path);
    } catch {
      return null;
    }
  };
  const cwd = config.cwd;

  let created: Created | undefined;
  let createdWorkspace = false;
  let agentName: string | undefined;
  /** True once an agent.start request has been sent that might have taken effect. */
  let startAttempted = false;
  /** The saved session to resume, or null for a new one. Reserved until this launch ends. */
  let resume: ResumeTarget | null = null;
  /** Nothing is left that could still open the session unseen: the agent is up, was never started, or exited. */
  let startSettled = true;

  const call = <M extends BackendMethod>(method: M, params?: BackendParams[M]): Promise<BackendResults[M]> =>
    deps.request(method, params, { signal });
  const resources = (): Resources | undefined => (created ? { ...created, ...(agentName ? { agentName } : {}) } : undefined);
  const where = (code?: LaunchError["code"]): string => {
    if (!created) return "";
    const base = `workspace ${created.workspaceId}, tab ${created.tabId}, pane ${created.paneId}`;
    // After an exit (or a dead the backend) the named agent is gone, so only the pane can still be inspected.
    const read = readHint(created.paneId);
    const attach = attachHint(created.paneId);
    if (code === "exited" || code === "unreachable") return read ? `${base}; inspect the pane with: ${read}` : base;
    return agentName && attach ? `${base}; attach with: ${attach}` : base;
  };
  const fail = (code: LaunchError["code"], message: string): LaunchError => {
    if (code === "start_rejected" || code === "exited") startSettled = true;
    const place = where(code);
    return new LaunchError(place ? `${message} (${place})` : message, code, resources());
  };
  const abortedError = (): LaunchError => fail("aborted", "Launch aborted");
  const sleep = async (ms: number): Promise<void> => {
    try {
      await sleepFn(ms, signal);
    } catch {
      // The abort check that follows decides what to do.
    }
  };

  /** Start of the current run of consecutive transport failures (no reply at all from the backend); null while replies arrive. */
  let transportDownSince: number | null = null;
  /** Records a reply of any kind (including error replies): the backend is reachable. */
  const noteReply = (): void => {
    transportDownSince = null;
  };
  /** Records a failure to get any reply; throws "unreachable" once it has lasted UNREACHABLE_MS. */
  const noteTransportFailure = (error: unknown): void => {
    const at = now();
    transportDownSince ??= at;
    if (at - transportDownSince >= UNREACHABLE_MS) {
      throw fail(
        "unreachable",
        `The terminal backend became unreachable during launch (no reply for ${Math.round((at - transportDownSince) / 1000)}s: ${describe(error)}); the agent was probably stopped with it. Check the terminal backend and the pane`,
      );
    }
  };

  /** Best-effort diagnostic: last few non-empty lines of the pane. Never throws. */
  const paneTail = async (): Promise<string> => {
    if (!created) return "";
    try {
      const reply = PaneReadResultSchema.parse(
        await deps.request("pane.read", { pane_id: created.paneId, source: "recent", lines: 40, strip_ansi: true }),
      );
      const lines = reply.read.text.split("\n").map((line) => line.trimEnd()).filter((line) => line.trim() !== "");
      return lines.slice(-PANE_TAIL_LINES).join("\n");
    } catch {
      return "";
    }
  };
  const exitedError = async (reason: string): Promise<LaunchError> => {
    const tail = await paneTail();
    return fail("exited", tail ? `${reason}. Last pane output:\n${tail}\n` : reason);
  };

  /** Close what this launch created; only legal before agent.start was attempted. */
  const cleanup = async (): Promise<void> => {
    if (!created || startAttempted) return;
    try {
      if (createdWorkspace) await deps.request("workspace.close", { workspace_id: created.workspaceId });
      else await deps.request("tab.close", { tab_id: created.tabId });
    } catch {
      // Best effort.
    }
  };

  try {
    // 1. Validate the directory; the backend would silently substitute $HOME.
    if (!isAbsolute(cwd)) throw new LaunchError(`Working directory must be an absolute path: ${cwd}`, "invalid_cwd");
    try {
      await checkDirectory(cwd);
    } catch (error) {
      throw new LaunchError(`Working directory does not exist, is not a directory, or is not accessible: ${cwd} (${describe(error)})`, "invalid_cwd");
    }
    if (signal.aborted) throw abortedError();
    const resumeOption = config.providerOptions?.[MUX_RESUME_OPTION];
    if (resumeOption !== undefined && resumeOption !== null) {
      resume = await resolveResumeTarget(adapter, resumeOption, cwd, { ...deps.resume, request: deps.request, signal, realpath });
      launchArgs = [...resume.args, ...launchArgs];
    }

    // 1b. Parse optional launch routing overrides (`muxWorkspaceId` / `muxBackend`) and `defaultLaunchBackend`.
    const rawWorkspaceOpt = config.providerOptions?.[MUX_WORKSPACE_OPTION];
    let targetWorkspaceId: string | null = null;
    if (rawWorkspaceOpt !== undefined && rawWorkspaceOpt !== null) {
      if (typeof rawWorkspaceOpt !== "string" || !rawWorkspaceOpt.trim()) {
        throw new LaunchError(`Invalid ${MUX_WORKSPACE_OPTION} option: expected a non-empty workspace id`, "start_rejected");
      }
      targetWorkspaceId = rawWorkspaceOpt.trim();
      const remoteHost = remoteHostOf(targetWorkspaceId);
      if (remoteHost) {
        throw new LaunchError(
          `Can't launch a local agent in remote workspace ${targetWorkspaceId} on host ${remoteHost}`,
          "start_rejected",
        );
      }
    }

    const rawBackendOpt = config.providerOptions?.[MUX_BACKEND_OPTION];
    let explicitBackend: LaunchBackend | null = null;
    if (rawBackendOpt !== undefined && rawBackendOpt !== null) {
      const parsed = launchBackendSchema.safeParse(rawBackendOpt);
      if (!parsed.success) {
        throw new LaunchError(
          `Invalid ${MUX_BACKEND_OPTION} option: expected one of auto, herdr-core, rex, tmux`,
          "start_rejected",
        );
      }
      explicitBackend = parsed.data;
    }

    if (targetWorkspaceId && explicitBackend && explicitBackend !== "auto") {
      const wsBackend = backendKindOfBackendId(targetWorkspaceId);
      if (wsBackend && wsBackend !== explicitBackend) {
        throw new LaunchError(
          `Workspace ${targetWorkspaceId} belongs to ${wsBackend}, which conflicts with requested backend ${explicitBackend}`,
          "start_rejected",
        );
      }
    }

    const backendMode: BackendMode = deps.backendMode ?? "auto";
    const effectiveBackend: LaunchBackend =
      explicitBackend !== null
        ? explicitBackend
        : backendMode === "auto"
          ? (deps.defaultLaunchBackend ?? "auto")
          : "auto";
    const targetBackend: BackendKind | null = effectiveBackend === "auto" ? null : effectiveBackend;

    // 2. Pick a place:
    //    - Explicit `muxWorkspaceId`: route directly to that workspace's backend for `tab.create` (no cwd reverse lookup).
    //    - Explicit/default specific backend: look up existing cwd panes and create workspace strictly on that backend (no silent fallback).
    //    - `"auto"`: existing behavior — first local pane rooted at cwd across enabled backends, else new workspace in priority order.
    const wanted = normalizePath(cwd);
    // Same directory under another spelling (symlink): realpath both sides, but only when the strings differ.
    let wantedReal: Promise<string | null> | undefined;
    const sameDirectory = async (reported: string): Promise<boolean> => {
      if (normalizePath(reported) === wanted) return true;
      wantedReal ??= realOf(cwd);
      const real = await realOf(reported);
      return real !== null && real === (await wantedReal);
    };
    let rootPane: { pane_id: string; terminal_id: string; workspace_id: string; tab_id: string; cwd?: string | null; foreground_cwd?: string | null };
    try {
      if (targetWorkspaceId) {
        const reply = TabCreatedResultSchema.parse(
          await call("tab.create", { workspace_id: targetWorkspaceId, cwd, focus: false, label: "paseo" }),
        );
        rootPane = reply.root_pane;
        created = { workspaceId: reply.tab.workspace_id, tabId: reply.tab.tab_id, paneId: rootPane.pane_id, terminalId: rootPane.terminal_id };
      } else {
        const panes = PaneListResultSchema.parse(
          await call("pane.list", targetBackend ? { backend: targetBackend, fresh: true } : { fresh: true }),
        ).panes;
        let host: (typeof panes)[number] | undefined;
        for (const pane of panes) {
          if (remoteHostOf(pane.terminal_id) !== null) continue;
          if (targetBackend) {
            const paneBackend = backendKindOfBackendId(pane.workspace_id) ?? backendKindOfBackendId(pane.pane_id);
            if (paneBackend !== null && paneBackend !== targetBackend) continue;
          }
          if (pane.cwd != null && (await sameDirectory(pane.cwd))) {
            host = pane;
            break;
          }
        }
        if (host) {
          const reply = TabCreatedResultSchema.parse(
            await call("tab.create", { workspace_id: host.workspace_id, cwd, focus: false, label: "paseo" }),
          );
          rootPane = reply.root_pane;
          created = { workspaceId: reply.tab.workspace_id, tabId: reply.tab.tab_id, paneId: rootPane.pane_id, terminalId: rootPane.terminal_id };
        } else {
          const reply = WorkspaceCreatedResultSchema.parse(
            await call("workspace.create", {
              cwd,
              label: basename(cwd) || cwd,
              focus: false,
              ...(targetBackend ? { backend: targetBackend } : {}),
            }),
          );
          rootPane = reply.root_pane;
          createdWorkspace = true;
          created = { workspaceId: reply.workspace.workspace_id, tabId: reply.tab.tab_id, paneId: rootPane.pane_id, terminalId: rootPane.terminal_id };
        }
      }
    } catch (error) {
      if (error instanceof LaunchError) throw error;
      if (signal.aborted) throw abortedError();
      const targetLabel = targetWorkspaceId
        ? `in workspace ${targetWorkspaceId}`
        : targetBackend
          ? `on ${targetBackend} for ${cwd}`
          : `for ${cwd}`;
      throw new LaunchError(`The terminal backend could not create a pane ${targetLabel}: ${describe(error)}`, "start_rejected");
    }
    const paneCreatedAt = now();

    // 3. The backend falls back to $HOME for bad cwds; verify, and undo if it did.
    const actual = rootPane.cwd ?? rootPane.foreground_cwd;
    if (actual == null || !(await sameDirectory(actual))) {
      const made = created;
      await cleanup();
      created = undefined;
      throw new LaunchError(
        `The terminal backend started the pane in ${actual ?? "an unknown directory"} instead of ${cwd}; closed the new ${createdWorkspace ? "workspace" : "tab"} ${createdWorkspace ? made.workspaceId : made.tabId}`,
        "cwd_mismatch",
      );
    }
    if (signal.aborted) {
      await cleanup();
      const message = "Launch aborted before the agent was started; closed the new pane";
      created = undefined;
      throw new LaunchError(message, "aborted");
    }
    const target = created;

    // 4. Start the agent. Only definite rejections are retried; an ambiguous failure
    //    goes straight to polling because the command may already be typed.
    let name = makeName();
    let namesUsed = 1;
    let startOk = false;
    let startedAt = now();
    for (;;) {
      if (!startAttempted && resume) {
        // Someone may have opened the session while the pane was being created.
        try {
          await resume.verify();
        } catch (error) {
          await cleanup();
          created = undefined;
          throw signal.aborted ? abortedError() : error;
        }
      }
      agentName = name;
      startedAt = now();
      startAttempted = true;
      startSettled = false;
      try {
        AgentStartedResultSchema.parse(
          await call("agent.start", {
            name,
            kind,
            pane_id: target.paneId,
            args: launchArgs,
            timeout_ms: START_TIMEOUT_MS,
          }),
        );
        startOk = true;
        break;
      } catch (error) {
        if (signal.aborted) throw abortedError();
        if (error instanceof BackendError && error.code === "agent_pane_busy") {
          if (now() - paneCreatedAt < BUSY_WINDOW_MS) {
            startAttempted = false; // rejected before anything was typed
            startSettled = true;
            await sleep(BUSY_RETRY_MS);
            if (signal.aborted) {
              await cleanup();
              created = undefined;
              throw new LaunchError("Launch aborted before the agent was started; closed the new pane", "aborted");
            }
            continue;
          }
          throw fail("start_rejected", `The terminal backend kept reporting the new pane as busy: ${error.message}`);
        }
        if (error instanceof BackendError && error.code === "agent_name_taken" && namesUsed < MAX_NAMES) {
          name = makeName();
          namesUsed += 1;
          continue;
        }
        if (!isDefinitePreWriteStartError(error)) {
          noteTransportFailure(error); // starts the unreachable clock; polling decides whether the backend comes back
          break; // Unknown whether the start happened: reconcile by polling.
        }
        throw fail("start_rejected", `The terminal backend rejected agent.start (${error.code}): ${error.message}`);
      }
    }

    // 5. Poll until ready or a failure predicate fires.
    const deadline = startedAt + START_TIMEOUT_MS + DEADLINE_SLACK_MS;
    let registered = startOk; // the name is known to exist in the backend
    let agentEverSet = false;
    let ghostSince: number | null = null;

    const allowBlocked = supportsApprovals(adapter);
    const blockedCounts = createBlockedGate(now);
    const readyOf = (info: AgentInfo): boolean =>
      info.agent === kind && info.interactive_ready && (info.agent_status === "idle" || info.agent_status === "done");
    const resultOf = (info: AgentInfo): LaunchResult => ({
      agentName: name,
      terminalId: target.terminalId,
      paneId: target.paneId,
      tabId: target.tabId,
      workspaceId: target.workspaceId,
      createdWorkspace,
      cwd,
      sessionRef: info.agent_session ? { kind: info.agent_session.kind, value: info.agent_session.value } satisfies AgentSessionRef : null,
    });

    let refMissingSince: number | null = null;
    /**
     * The result for a ready agent. A resume first waits for the agent to report the requested session: null = keep
     * polling. An agent that reports none in time is returned as it is; one in another session is an error.
     */
    const readyResult = (info: AgentInfo): LaunchResult | null => {
      const result = resultOf(info);
      if (!resume) return result;
      // The chat keeps the listed session file when the agent only names that session another way.
      if (result.sessionRef && resume.matches(result.sessionRef)) return { ...result, sessionRef: richerRef(adapter, resume.ref, result.sessionRef) };
      refMissingSince ??= now();
      if (now() - refMissingSince < RESUMED_REF_GRACE_MS) return null;
      if (!result.sessionRef) return result;
      throw fail("not_ready", `${adapter.label} started, but opened a different session than the one you picked`);
    };

    const getAgent = async (key: string): Promise<AgentInfo | null> => {
      let reply: unknown;
      try {
        reply = await call("agent.get", { target: key });
      } catch (error) {
        if (signal.aborted) throw abortedError();
        if (!(error instanceof BackendError)) noteTransportFailure(error);
        else noteReply();
        if (isNotFound(error)) return null;
        throw error;
      }
      noteReply();
      return AgentInfoResultSchema.parse(reply).agent;
    };

    // Verify the live foreground process matches the harness adapter before returning ready.
    // Backends that parse status signals (e.g. OSC 7501) ahead of their foreground-process poll
    // can otherwise report `interactive_ready` while `pane.process_info` still shows an exec/wrapper
    // shim, causing `SessionValidator.validateOnOpen()` to immediately freeze the new session.
    const occupantReady = async (): Promise<boolean> => {
      let reply: unknown;
      try {
        reply = await call("pane.process_info", { pane_id: target.paneId });
      } catch (error) {
        if (signal.aborted) throw abortedError();
        if (!(error instanceof BackendError)) noteTransportFailure(error);
        else noteReply();
        return false;
      }
      noteReply();
      const parsed = PaneProcessInfoResultSchema.safeParse(reply);
      if (!parsed.success) return false;
      const info = parsed.data.process_info;
      return (
        info.pane_id === target.paneId &&
        !info.foreground_unknown &&
        Boolean(info.foreground_process_group_id) &&
        adapter.isOccupant(info)
      );
    };

    for (;;) {
      if (signal.aborted) throw abortedError();
      const tick = now();
      let ready: LaunchResult | null = null;
      let byName: AgentInfo | null | undefined;
      try {
        byName = await getAgent(name);
      } catch (error) {
        if (error instanceof LaunchError) throw error;
        byName = undefined; // transient failure: try again until the deadline
      }

      if (byName) {
        registered = true;
        if (byName.terminal_id !== target.terminalId || (byName.name != null && byName.name !== name)) {
          throw fail("not_ready", `Agent ${name} no longer matches the launched terminal`);
        }
        if (byName.agent) agentEverSet = true;
        if (byName.agent && byName.agent !== kind) {
          throw fail("not_ready", `The terminal backend detected agent "${byName.agent}" in the pane instead of "${kind}"`);
        }
        if (blockedCounts(byName) && byName.agent_status === "blocked") {
          if (!allowBlocked || byName.agent !== kind) {
            throw fail("not_ready", `Agent ${name} is blocked waiting for input before it is ready`);
          }
          if (await occupantReady()) ready = readyResult(byName);
        } else if (readyOf(byName) && (await occupantReady())) {
          ready = readyResult(byName);
        }

        if (byName.launch_pending && !byName.agent && !agentEverSet) {
          // GHOST: the process exited before the backend ever detected it.
          let idle = false;
          try {
            const info = PaneProcessInfoResultSchema.parse(await call("pane.process_info", { pane_id: target.paneId })).process_info;
            idle = info.shell_pid != null && info.foreground_process_group_id === info.shell_pid;
          } catch {
            if (signal.aborted) throw abortedError();
          }
          if (!idle) ghostSince = null;
          else {
            ghostSince ??= tick;
            if (now() - ghostSince >= GHOST_MS && now() - paneCreatedAt >= SHELL_INIT_GRACE_MS) {
              throw await exitedError(`${kind} exited right after starting`);
            }
          }
        } else {
          ghostSince = null;
        }
      } else if (byName === null) {
        // Name is gone (or never registered). Look at the pane.
        let byPane: AgentInfo | null | undefined;
        try {
          byPane = await getAgent(target.paneId);
        } catch (error) {
          if (error instanceof LaunchError) throw error;
          byPane = undefined;
        }
        if (byPane === null && registered) {
          throw await exitedError(`${kind} exited before it became ready`);
        }
        if (byPane) {
          if (byPane.terminal_id !== target.terminalId || (byPane.name != null && byPane.name !== name)) {
            throw fail("not_ready", `The pane now hosts a different agent than the one launched`);
          }
          if (byPane.agent && byPane.agent !== kind) {
            throw fail("not_ready", `The terminal backend detected agent "${byPane.agent}" in the pane instead of "${kind}"`);
          }
          if (byPane.agent === kind) {
            // TIMEOUT ORPHAN (or unnamed after a lost start reply): re-attach our name.
            try {
              await call("agent.rename", { target: target.paneId, name });
            } catch (error) {
              if (signal.aborted) throw abortedError();
              throw fail("timeout", `${kind} is running but the terminal backend would not re-attach the name ${name}: ${describe(error)}`);
            }
            registered = true;
            agentEverSet = true;
            if (blockedCounts(byPane) && byPane.agent_status === "blocked") {
              if (!allowBlocked) {
                throw fail("not_ready", `Agent ${name} is blocked waiting for input before it is ready`);
              }
              if (await occupantReady()) ready = readyResult(byPane);
            } else if (readyOf(byPane) && (await occupantReady())) {
              ready = readyResult(byPane);
            }
          }
        }
      }

      if (ready) {
        startSettled = true;
        return ready;
      }
      if (now() >= deadline) {
        throw fail(
          "timeout",
          `Agent ${name} was not ready within ${Math.round((START_TIMEOUT_MS + DEADLINE_SLACK_MS) / 1000)}s; ${kind} may still be starting`,
        );
      }
      await sleep(POLL_MS);
    }
  } catch (error) {
    if (error instanceof LaunchError) throw error;
    if (signal.aborted) throw abortedError();
    if (error instanceof ResumeError) throw new LaunchError(error.message, "resume_refused");
    throw fail(startAttempted ? "not_ready" : "start_rejected", `Unexpected launch failure: ${describe(error)}`);
  } finally {
    // After an unclear start the command may still run, so nobody else may start this session yet.
    resume?.release(!startSettled);
  }
}
