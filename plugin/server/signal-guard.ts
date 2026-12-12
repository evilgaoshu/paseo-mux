import type { LiveLocalProcess } from "./backend/process-instance.js";
import type { PaneProcessInfo } from "./backend/protocol.js";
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
