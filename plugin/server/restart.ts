import type { BackendCapabilities, BackendRequestFn } from "./backend/pane-backend.js";
import { sameSession } from "./binding.js";
import type { HarnessAdapter } from "./harness/types.js";
import { randomBytes } from "node:crypto";
import { remoteHostOf } from "../shared/remote.js";
import {
  processInstanceId,
  readLiveLocalProcess,
  type LiveLocalProcess,
  type ProcessIdentityReadOptions,
} from "./backend/process-instance.js";
import { BackendError } from "./backend/types.js";
import { isPlainShellForeground } from "./shell.js";
import {
  isDefinitePreWriteStartError,
  isRetryablePreWriteStartError,
  resetTerminalAfterStop,
  verifyPaneWritableBeforeStop,
  verifySurvivingParentShell,
} from "./signal-guard.js";
import {
  AgentListResultSchema,
  AgentStartedResultSchema,
  PaneProcessIdentityResultSchema,
  PaneProcessInfoResultSchema,
  type AgentInfo,
  type PaneProcessIdentityResult,
} from "./backend/protocol.js";

/**
 * In-place restart of an idle harness agent so it loads extensions installed after it started (R35):
 * stop the process, then start the harness again in the same pane, resuming the same native session.
 * The terminal id, pane and session stay the same, so its Paseo chat keeps its binding. Never force-kills,
 * and never retries a start that might have succeeded.
 */

export interface RestartDeps {
  request: BackendRequestFn;
  /** Backend capabilities for the target pane(s). */
  capabilities?: (paneId?: string) => BackendCapabilities;
  /** Default: `process.kill`. */
  signal?(pid: number, signal: NodeJS.Signals): void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Live local process identity reader (default: `processInstanceId`). */
  readProcessInstanceId?: (pid: number, options?: ProcessIdentityReadOptions) => Promise<string>;
  /** Live local process inspector for confirming a surviving parent shell (default: `readLiveLocalProcess`). */
  inspectLocalProcess?: (pid: number) => Promise<LiveLocalProcess>;
}

export class RestartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RestartError";
  }
}

const EXIT_TIMEOUT_MS = 5_000;
const BUSY_WINDOW_MS = 3_000;
const READY_TIMEOUT_MS = 30_000;
const POLL_MS = 150;

export async function restartAgent(deps: RestartDeps, adapter: HarnessAdapter, target: { terminalId: string; paneId: string }): Promise<{ pid: number }> {
  const remoteHost = remoteHostOf(target.terminalId) ?? remoteHostOf(target.paneId);
  if (remoteHost) {
    throw new RestartError(`Agents on remote host ${remoteHost} can't be restarted from this Paseo daemon.`);
  }
  const launch = adapter.launch;
  if (!launch) throw new RestartError(`${adapter.label} agents can't be restarted from Paseo.`);
  const kind = launch.kind;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const kill = deps.signal ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));
  const readInstanceId =
    deps.readProcessInstanceId ?? ((pid: number, options?: ProcessIdentityReadOptions) => processInstanceId(pid, options));
  const inspectLocal = deps.inspectLocalProcess ?? ((pid: number) => readLiveLocalProcess(pid));
  // Targeted (`terminal_id`) so backends read live state instead of their short-lived overview cache: the idle check
  // below gates a SIGTERM, and a cached "idle" for an agent that just started working must not let it through.
  const agents = async () => AgentListResultSchema.parse(await deps.request("agent.list", { terminal_id: target.terminalId })).agents;
  const foreground = async () => PaneProcessInfoResultSchema.parse(await deps.request("pane.process_info", { pane_id: target.paneId })).process_info;

  const agent = (await agents()).find((candidate) => candidate.terminal_id === target.terminalId);
  if (!agent) throw new RestartError("The agent is no longer running in its terminal.");
  if (agent.agent !== kind) throw new RestartError(`This pane no longer runs ${adapter.label}.`);
  if (agent.pane_id !== target.paneId) throw new RestartError("The agent moved to another pane; refresh and try again.");
  if (agent.agent_status !== "idle" && agent.agent_status !== "done") {
    throw new RestartError(`Only an idle or finished agent can be restarted; this one is ${agent.agent_status}.`);
  }
  const ref = agent.agent_session;
  if (!ref) throw new RestartError(`${adapter.label} reports no saved session for this agent, so a restart couldn't resume it.`);
  if (!adapter.resumeArgs) throw new RestartError(`${adapter.label} agents can't be restarted from Paseo.`);
  const args = adapter.resumeArgs({ kind: ref.kind, value: ref.value });

  const before = await foreground();
  if (before.foreground_unknown) {
    throw new RestartError("Could not verify the pane's foreground process before restart; nothing was changed.");
  }
  const pid = before.foreground_process_group_id;
  if (!pid || !adapter.isOccupant(before)) throw new RestartError(`The pane's foreground process isn't ${adapter.label}; nothing was changed.`);
  // Verify remote/host status via the backend process-identity contract before sending any local signal.
  // Never inspect local `/proc` or call local `process.kill` for a remote pane.
  let identityCheck: PaneProcessIdentityResult | null = null;
  try {
    const raw = await deps.request("pane.process_identity", { pane_id: target.paneId });
    const parsed = PaneProcessIdentityResultSchema.safeParse(raw);
    if (parsed.success) identityCheck = parsed.data;
  } catch (error) {
    // A backend without the identity contract falls back to the prefix check above; anything else aborts the restart.
    if (!(error instanceof BackendError && error.code === "unknown_method")) throw error;
  }
  if (identityCheck && (identityCheck.remote || identityCheck.host !== null)) {
    throw new RestartError(`Agents on remote host ${identityCheck.host ?? "unknown"} can't be restarted from this Paseo daemon.`);
  }
  if (identityCheck && identityCheck.pid !== null && identityCheck.pid !== pid) {
    throw new RestartError("The pane's foreground process changed before restart; nothing was changed.");
  }

  let initialInstanceId: string;
  try {
    initialInstanceId = await readInstanceId(pid, { fresh: true });
  } catch (error) {
    throw new RestartError(
      `Could not verify the agent process identity before restart (${error instanceof Error ? error.message : String(error)}); nothing was changed.`,
    );
  }
  if (identityCheck?.instanceId && identityCheck.instanceId !== initialInstanceId) {
    throw new RestartError("The pane's foreground process changed before restart; nothing was changed.");
  }

  const shellCheck = await verifySurvivingParentShell(before, pid, inspectLocal);
  if (!shellCheck.ok) {
    if (shellCheck.reason === "direct_launch") {
      throw new RestartError(
        `${adapter.label} is running directly as the pane's root process, so restarting it would close the pane. Restart it manually in the terminal.`,
      );
    }
    if (shellCheck.reason === "non_shell_root") {
      throw new RestartError(
        `The pane's root process is not an interactive shell, so stopping ${adapter.label} would close the pane. Restart it manually in the terminal.`,
      );
    }
    throw new RestartError(
      `Could not confirm a surviving interactive shell behind ${adapter.label}; nothing was changed. Restart it manually in the terminal.`,
    );
  }

  // Final pre-kill re-verification: confirm agent status, pane occupancy, surviving parent shell PID,
  // and live process start time right before sending SIGTERM.
  const preKillAgent = (await agents()).find((candidate) => candidate.terminal_id === target.terminalId);
  if (!preKillAgent) throw new RestartError("The agent is no longer running in its terminal.");
  if (preKillAgent.agent !== kind) throw new RestartError(`This pane no longer runs ${adapter.label}.`);
  if (preKillAgent.pane_id !== target.paneId) throw new RestartError("The agent moved to another pane; refresh and try again.");
  if (preKillAgent.agent_status !== "idle" && preKillAgent.agent_status !== "done") {
    throw new RestartError(`Only an idle or finished agent can be restarted; this one is ${preKillAgent.agent_status}.`);
  }

  const preKill = await foreground();
  if (preKill.foreground_unknown) {
    throw new RestartError("Could not verify the pane's foreground process before restart; nothing was changed.");
  }
  if (
    preKill.foreground_process_group_id !== pid ||
    !adapter.isOccupant(preKill) ||
    preKill.shell_pid !== shellCheck.shellPid
  ) {
    throw new RestartError("The pane's foreground process changed before restart; nothing was changed.");
  }

  let currentInstanceId: string;
  try {
    currentInstanceId = await readInstanceId(pid, { fresh: true });
  } catch (error) {
    throw new RestartError(
      `Could not verify the agent process identity before restart (${error instanceof Error ? error.message : String(error)}); nothing was changed.`,
    );
  }
  if (currentInstanceId !== initialInstanceId) {
    throw new RestartError("The pane's foreground process changed before restart; nothing was changed.");
  }

  // Verify the pane can accept automated writes (not in copy-mode, dead, or at a hidden password prompt)
  // and still has the expected foreground PID BEFORE sending SIGTERM so nothing is killed if relaunch would fail.
  try {
    await verifyPaneWritableBeforeStop({ request: deps.request, paneId: target.paneId, expectedPid: pid });
  } catch (error) {
    throw new RestartError(
      `Pane ${target.paneId} is not writable before restart (${error instanceof Error ? error.message : String(error)}); nothing was changed.`,
    );
  }

  kill(pid, "SIGTERM");
  let afterExit = before;
  let exited = false;
  for (const deadline = now() + EXIT_TIMEOUT_MS; ;) {
    await sleep(POLL_MS);
    afterExit = await foreground();
    if (!afterExit.foreground_unknown && !adapter.isOccupant(afterExit)) {
      exited = true;
      // A prompt hook (`git status` in PS1) may briefly own the foreground: keep polling for the idle shell, so the
      // terminal reset and the `expected_pid` check below always run against a verified shell.
      if (isPlainShellForeground(afterExit) && afterExit.foreground_process_group_id) break;
    }
    if (now() >= deadline) {
      if (!exited) throw new RestartError(`${adapter.label} didn't exit within ${EXIT_TIMEOUT_MS / 1000} s; nothing was started. Check the pane in a terminal.`);
      throw new RestartError(`${adapter.label} stopped, but the pane did not return to an idle shell prompt within ${EXIT_TIMEOUT_MS / 1000} s; nothing was started. Run \`${[kind, ...args].join(" ")}\` in the pane.`);
    }
  }

  // Reset dirty terminal emulator modes on backends that require it (e.g. clearing leftover
  // alternate-screen / Kitty / bracketed-paste modes after SIGTERM). Shell line clearing
  // (\x05\x15) happens inside `agent.start` as raw bytes so key encoding never leaks CSI-u.
  const shellPid = afterExit.foreground_process_group_id as number;
  try {
    await resetTerminalAfterStop({
      request: deps.request,
      capabilities: deps.capabilities,
      paneId: target.paneId,
      expectedPid: shellPid,
      retry: { now, sleep, windowMs: BUSY_WINDOW_MS, pollMs: POLL_MS },
    });
  } catch (error) {
    throw new RestartError(
      `${adapter.label} stopped, but resetting the terminal failed: ${error instanceof Error ? error.message : String(error)}. Run \`${[kind, ...args].join(" ")}\` in the pane.`,
    );
  }

  // The pane is back at its shell; the backend may still report the old agent for a moment (agent_pane_busy).
  // Manually started agents can be unnamed, but the backend's agent.start requires a name.
  const params = {
    kind,
    pane_id: target.paneId,
    timeout_ms: READY_TIMEOUT_MS,
    args,
    name: agent.name ?? `paseo-${randomBytes(6).toString("hex")}`,
    expected_pid: shellPid,
  };
  let startError: unknown;
  for (const deadline = now() + BUSY_WINDOW_MS; ;) {
    try {
      AgentStartedResultSchema.parse(await deps.request("agent.start", params));
      break;
    } catch (error) {
      // Rejected before any byte was written (backends re-verify the live foreground and `expected_pid` first), so
      // a brief foreground change (a prompt hook running an external command) is retried; never after a write.
      if (isRetryablePreWriteStartError(error) && now() < deadline) {
        await sleep(POLL_MS);
        continue;
      }
      // A timed-out or transport-error reply (including `hc_timeout`, `hc_closed`, `hc_unavailable`,
      // `rex_timeout`, etc.) does not prove the start failed. Observe the process below without ever
      // resending `agent.start`. Definite pre-write rejections fail immediately with the manual command.
      if (!isDefinitePreWriteStartError(error)) {
        startError = error;
        break;
      }
      throw new RestartError(`${adapter.label} stopped, but starting it again failed: ${error.message}. Run \`${[kind, ...args].join(" ")}\` in the pane.`);
    }
  }

  for (const deadline = now() + READY_TIMEOUT_MS; ;) {
    await sleep(POLL_MS);
    const restarted: AgentInfo | undefined = (await agents()).find((candidate) => candidate.pane_id === target.paneId);
    const sessionMatches = restarted?.agent_session != null
      ? sameSession(adapter, restarted.agent_session, ref)
      : adapter.sessionRefTiming === "lazy";
    // While `launch_pending`, the backend refuses prompts: reporting success then would lose the next message.
    if (restarted?.terminal_id === target.terminalId && restarted.agent === kind && !restarted.launch_pending &&
        sessionMatches &&
        (restarted.agent_status === "idle" || restarted.agent_status === "done")) {
      const after = await foreground();
      const nextPid = after.foreground_process_group_id;
      if (after.pane_id === target.paneId && nextPid && nextPid !== pid && adapter.isOccupant(after)) {
        // `interactive_ready` can lag behind a working TUI; the process-local companion proves that input is enabled.
        const identity = await adapter.inspectInput({ pid: nextPid, ref: { kind: ref.kind, value: ref.value } }).catch(() => null);
        if (identity?.pid === nextPid) return { pid: nextPid };
      }
    }
    if (now() >= deadline) throw new RestartError(`${adapter.label} was started again but input couldn't be verified after ${READY_TIMEOUT_MS / 1000} s; check the pane in a terminal.${startError ? ` Start response: ${String(startError)}` : ""}`);
  }
}
