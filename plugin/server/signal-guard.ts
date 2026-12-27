import type { BackendCapabilities, BackendRequestFn } from "./backend/pane-backend.js";
import type { LiveLocalProcess } from "./backend/process-instance.js";
import type { PaneProcessInfo } from "./backend/protocol.js";
import { BackendError, DEFINITE_PRE_WRITE_ERRORS, isPreWriteBackendError } from "./backend/types.js";
import { isPlainShellProcess } from "./shell.js";

export type ParentShellCheckResult =
  | { ok: true; shellPid: number; parent: LiveLocalProcess }
  | { ok: false; reason: "direct_launch" }
  | { ok: false; reason: "non_shell_root"; detail: string }
  | { ok: false; reason: "unverifiable"; detail: string };

/**
 * Confirm that sending SIGTERM to `agentPid` will leave a surviving interactive shell
 * in the pane rather than closing the pane (direct-launch process or non-shell/wrapper root).
 *
 * Callers MUST confirm the pane is local before calling this function so `inspectLocalProcess`
 * never looks up a remote pane's PID in the local OS process table.
 */
export async function verifySurvivingParentShell(
  proc: Pick<PaneProcessInfo, "shell_pid">,
  agentPid: number,
  inspectLocalProcess: (pid: number) => Promise<LiveLocalProcess>,
): Promise<ParentShellCheckResult> {
  if (typeof proc.shell_pid === "number" && proc.shell_pid === agentPid) {
    return { ok: false, reason: "direct_launch" };
  }
  if (typeof proc.shell_pid !== "number" || !Number.isSafeInteger(proc.shell_pid) || proc.shell_pid <= 0) {
    return { ok: false, reason: "unverifiable", detail: `missing or invalid shell_pid (${String(proc.shell_pid)})` };
  }
  let parent: LiveLocalProcess | null | undefined;
  try {
    parent = await inspectLocalProcess(proc.shell_pid);
  } catch (error) {
    return {
      ok: false,
      reason: "unverifiable",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (!parent) {
    return { ok: false, reason: "unverifiable", detail: `parent process ${proc.shell_pid} could not be read` };
  }
  if (!isPlainShellProcess(parent)) {
    return { ok: false, reason: "non_shell_root", detail: parent.cmdline || parent.name };
  }
  return { ok: true, shellPid: proc.shell_pid, parent };
}

/**
 * Verify that `paneId` can accept automated writes (not copy-mode, dead, or hidden password prompt)
 * and still has `expectedPid` in the foreground BEFORE sending `SIGTERM`. Tolerates `unknown_method`
 * on minimal test backends without `pane.send_keys`.
 */
export async function verifyPaneWritableBeforeStop(params: {
  request: BackendRequestFn;
  paneId: string;
  expectedPid: number;
  signal?: AbortSignal;
}): Promise<void> {
  try {
    await params.request(
      "pane.send_keys",
      {
        pane_id: params.paneId,
        keys: [],
        check_writable: true,
        expected_pid: params.expectedPid,
      },
      params.signal ? { signal: params.signal } : undefined,
    );
  } catch (error) {
    if (error instanceof BackendError && error.code === "unknown_method") return;
    throw error;
  }
}

/**
 * Pre-write rejections of `agent.start` / `pane.reset_terminal` that are worth retrying for a short window:
 * `agent_pane_busy` (the backend still reports the old agent or a non-shell foreground) and `process_changed`
 * (the live foreground is not the expected idle shell RIGHT NOW, e.g. while a prompt hook such as `git status`
 * in PS1 runs as an external command). Every backend throws both before writing a single byte and re-reads the
 * live foreground on each call, so the retry re-verifies the shell each time; once the window ends the original
 * error stands. Never use this for an error that can follow a write.
 */
export function isRetryablePreWriteStartError(error: unknown): error is BackendError {
  return error instanceof BackendError && (error.code === "agent_pane_busy" || error.code === "process_changed");
}

/**
 * Reset dirty terminal emulator modes after a `SIGTERM` stop returns a pane to an idle shell,
 * only on backends whose `capabilities(paneId).resetTerminal` is true. Tolerates `unknown_method`
 * as defense in depth; all safety, identity, precondition, or transport errors throw so callers
 * fail closed before `agent.start`. A pre-write `process_changed` / `agent_pane_busy` is retried within
 * `retry.windowMs` (the foreground is re-verified live by the backend on every attempt).
 */
export async function resetTerminalAfterStop(params: {
  request: BackendRequestFn;
  capabilities?: (paneId?: string) => BackendCapabilities;
  paneId: string;
  expectedPid?: number;
  signal?: AbortSignal;
  retry?: { now: () => number; sleep: (ms: number) => Promise<void>; windowMs: number; pollMs: number };
}): Promise<void> {
  if (!params.capabilities?.(params.paneId)?.resetTerminal) return;
  const deadline = params.retry ? params.retry.now() + params.retry.windowMs : 0;
  for (;;) {
    try {
      await params.request(
        "pane.reset_terminal",
        {
          pane_id: params.paneId,
          ...(params.expectedPid !== undefined ? { expected_pid: params.expectedPid } : {}),
        },
        params.signal ? { signal: params.signal } : undefined,
      );
      return;
    } catch (error) {
      if (error instanceof BackendError && error.code === "unknown_method") return;
      if (params.retry && isRetryablePreWriteStartError(error) && params.retry.now() < deadline && !params.signal?.aborted) {
        await params.retry.sleep(params.retry.pollMs);
        continue;
      }
      throw error;
    }
  }
}

const DEFINITE_PRE_WRITE_START_EXTRA_ERRORS: ReadonlySet<string> = new Set([
  "invalid_request",
  "unsupported_agent_kind",
  "agent_pane_busy",
  "agent_name_taken",
]);

/**
 * True only when `error` is a `BackendError` proven to have rejected `agent.start` before writing
 * any bytes to the target PTY. Transport, timeout, and socket errors (`timeout`, `hc_timeout`,
 * `hc_closed`, `hc_unavailable`, `rex_timeout`, etc.) return `false` so callers observe instead of
 * retrying or misreporting `not_written`, unless the backend tagged them `preWrite` (they failed a lookup
 * before the launch command was sent).
 */
export function isDefinitePreWriteStartError(error: unknown): error is BackendError {
  return (
    error instanceof BackendError &&
    (isPreWriteBackendError(error) ||
      DEFINITE_PRE_WRITE_ERRORS.has(error.code) ||
      DEFINITE_PRE_WRITE_START_EXTRA_ERRORS.has(error.code))
  );
}
