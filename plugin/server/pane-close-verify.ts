import type { PaneCloseIdentity, PaneCloseSessionRef } from "../shared/rpc.js";
import type { AgentInfo, PaneProcessIdentityResult, PaneProcessInfo } from "./backend/protocol.js";
import { sessionRefOf } from "./binding.js";
import { isPlainShellForeground, programName } from "./shell.js";

export type PaneCloseVerifyResult =
  | { outcome: "match"; verifiedPid: number }
  | { outcome: "changed"; reason: string }
  | { outcome: "unverified"; reason: string };

export interface PaneCloseVerifyInput {
  expected: PaneCloseIdentity;
  /** Whether the live `agent.list` query succeeded. */
  agentListOk: boolean;
  /** Error message when `agentListOk === false`. */
  agentListError?: string | null;
  /** Live agent entry matching the target pane/terminal when `agentListOk === true`, else null. */
  liveAgent: AgentInfo | null;
  /** Live `pane.process_info` result when available, else null. */
  liveProcess: PaneProcessInfo | null;
  /** Error message when live `pane.process_info` failed. */
  liveProcessError?: string | null;
  /** Live `pane.process_identity` result when available, else null. */
  liveIdentity: PaneProcessIdentityResult | null;
  /** Error message when live `pane.process_identity` failed. */
  liveIdentityError?: string | null;
  /** Live process instance ID of the pane's root shell (`liveProcess.shell_pid`), when readable. */
  liveShellInstanceId: string | null;
  /** Remote host name when closing a remote pane via herdr-core / Rex (local OS start-time checks are skipped). */
  remoteHost?: string | null;
}

function positivePid(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function nonEmpty(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function sameSessionRef(expected: PaneCloseSessionRef, actual: PaneCloseSessionRef | null): boolean {
  return actual !== null && expected.kind === actual.kind && expected.value === actual.value;
}

function liveProgramNameOf(proc: PaneProcessInfo | null): string | null {
  if (!proc || proc.foreground_unknown) return null;
  const leader =
    (proc.foreground_process_group_id != null
      ? proc.foreground_processes.find((p) => p.pid === proc.foreground_process_group_id)
      : undefined) ?? proc.foreground_processes[0];
  if (!leader?.name) return null;
  return nonEmpty(programName(leader.name));
}

function formatReadFailure(prefix: string, detail: string | null | undefined): string {
  const cleaned = nonEmpty(detail);
  return cleaned ? `${prefix} (${cleaned}).` : `${prefix}.`;
}

/**
 * Pure identity verification comparing the pane identity the user confirmed closing against live backend
 * and OS process reads.
 *
 * Confirmed mismatches ALWAYS win over unreadable/missing checks (`"changed"` takes precedence over
 * `"unverified"`), and `"changed"` is never bypassable by `confirmUnverified`.
 *
 * Plain shell rule:
 * A plain shell pane matches if and only if no agent is detected, the live foreground is still a plain
 * interactive shell (`isPlainShellForeground`), and both the pane's root shell instance (`shellInstanceId`)
 * and the foreground shell instance (`processInstanceId`) still match the expected shell. Running a command
 * that finishes and returns to the same shell prompt preserves both instance IDs and matches; running a
 * foreground command (e.g. vim, build, subshell, agent) or restarting the pane/tmux server changes them
 * and reports `changed`.
 */
export function verifyPaneCloseIdentity(input: PaneCloseVerifyInput): PaneCloseVerifyResult {
  const {
    expected,
    agentListOk,
    agentListError,
    liveAgent,
    liveProcess,
    liveProcessError,
    liveIdentity,
    liveIdentityError,
    liveShellInstanceId,
    remoteHost,
  } = input;

  const isRemote = nonEmpty(remoteHost) !== null;
  const procFgPid =
    liveProcess && !liveProcess.foreground_unknown ? positivePid(liveProcess.foreground_process_group_id) : null;
  const identityPid =
    liveIdentity && (isRemote ? liveIdentity.remote : !liveIdentity.remote) ? positivePid(liveIdentity.pid) : null;
  const livePid = procFgPid ?? identityPid;
  const liveInstanceId =
    liveIdentity?.supported && (isRemote ? liveIdentity.remote : !liveIdentity.remote)
      ? nonEmpty(liveIdentity.instanceId)
      : null;

  const pidDisagreedBetweenReads = procFgPid !== null && identityPid !== null && procFgPid !== identityPid;

  // --- Mode 1: Agent pane (`expected.plain === false`) -------------------------------------------------------
  if (!expected.plain) {
    if (agentListOk) {
      if (!liveAgent?.agent) {
        return { outcome: "changed", reason: "The agent is no longer running in this pane; nothing was closed." };
      }
      if (expected.agentKind && liveAgent.agent !== expected.agentKind) {
        return { outcome: "changed", reason: "A different agent is now running in this pane; nothing was closed." };
      }
    }
    if (liveProcess && !liveProcess.foreground_unknown && isPlainShellForeground(liveProcess)) {
      return { outcome: "changed", reason: "The agent exited to a shell prompt; nothing was closed." };
    }
    if (expected.sessionRef && agentListOk && liveAgent) {
      const liveRef = sessionRefOf(liveAgent);
      if (!sameSessionRef(expected.sessionRef, liveRef)) {
        return { outcome: "changed", reason: "The session running in this pane changed; nothing was closed." };
      }
    }
    if (pidDisagreedBetweenReads) {
      return { outcome: "changed", reason: "The process running in this pane changed; nothing was closed." };
    }

    const expectedPid = positivePid(expected.pid);
    const expectedInstanceId = nonEmpty(expected.processInstanceId);
    if (expectedInstanceId) {
      if (liveInstanceId && liveInstanceId !== expectedInstanceId) {
        return { outcome: "changed", reason: "The process running in this pane changed; nothing was closed." };
      }
      if (expectedPid !== null && livePid !== null && livePid !== expectedPid) {
        return { outcome: "changed", reason: "The process running in this pane changed; nothing was closed." };
      }
    } else if (expectedPid !== null && livePid !== null && livePid !== expectedPid) {
      return { outcome: "changed", reason: "The process running in this pane changed; nothing was closed." };
    }

    if (!agentListOk) {
      return { outcome: "unverified", reason: formatReadFailure("Could not verify the live agent in this pane", agentListError) };
    }
    if (!liveProcess) {
      return { outcome: "unverified", reason: formatReadFailure("Could not inspect the live process in this pane", liveProcessError) };
    }
    if (liveProcess.foreground_unknown) {
      return { outcome: "unverified", reason: "Could not verify the foreground process in this pane." };
    }
    if (isRemote) {
      if (expectedPid === null) {
        return {
          outcome: "unverified",
          reason: "Missing baseline process PID for this remote pane; cannot verify whether the process was replaced.",
        };
      }
      if (livePid === null) {
        return { outcome: "unverified", reason: "Could not determine the live foreground process PID for this pane." };
      }
      return { outcome: "match", verifiedPid: livePid };
    }
    if (!expectedInstanceId) {
      return {
        outcome: "unverified",
        reason: "Missing baseline process instance identity for this pane; cannot verify whether the process was replaced.",
      };
    }
    if (!liveInstanceId) {
      return {
        outcome: "unverified",
        reason: formatReadFailure("Could not verify the live process instance identity for this pane", liveIdentityError),
      };
    }
    if (livePid === null) {
      return { outcome: "unverified", reason: "Could not determine the live foreground process PID for this pane." };
    }
    return { outcome: "match", verifiedPid: livePid };
  }

  // --- Mode 2: Plain interactive shell pane (`expected.plain === true && expected.isShell === true`) ---------
  if (expected.isShell === true) {
    if (agentListOk && liveAgent?.agent) {
      return { outcome: "changed", reason: "An agent is now running in this shell pane; nothing was closed." };
    }
    if (liveProcess && !liveProcess.foreground_unknown && !isPlainShellForeground(liveProcess)) {
      return { outcome: "changed", reason: "A foreground program is now running in this shell pane; nothing was closed." };
    }
    if (pidDisagreedBetweenReads) {
      return { outcome: "changed", reason: "The foreground process in this shell pane changed; nothing was closed." };
    }

    const expectedShellId = nonEmpty(expected.shellInstanceId) ?? nonEmpty(expected.processInstanceId);
    const expectedShellPid = positivePid(expected.shellPid) ?? positivePid(expected.pid);
    const liveShellPid = positivePid(liveProcess?.shell_pid);
    const effectiveLiveShellId =
      nonEmpty(liveShellInstanceId) ?? (liveShellPid !== null && livePid === liveShellPid ? liveInstanceId : null);

    if (expectedShellId && effectiveLiveShellId && effectiveLiveShellId !== expectedShellId) {
      return { outcome: "changed", reason: "The shell in this pane was restarted or replaced; nothing was closed." };
    }
    if (expectedShellPid !== null && liveShellPid !== null && liveShellPid !== expectedShellPid) {
      return { outcome: "changed", reason: "The shell in this pane was restarted or replaced; nothing was closed." };
    }

    const expectedFgId = nonEmpty(expected.processInstanceId) ?? expectedShellId;
    const expectedFgPid = positivePid(expected.pid);
    if (expectedFgId && liveInstanceId && liveInstanceId !== expectedFgId) {
      return { outcome: "changed", reason: "A different foreground shell is now running in this pane; nothing was closed." };
    }
    if (expectedFgPid !== null && livePid !== null && livePid !== expectedFgPid) {
      return { outcome: "changed", reason: "The foreground shell in this pane changed; nothing was closed." };
    }

    if (!agentListOk) {
      return { outcome: "unverified", reason: formatReadFailure("Could not verify whether an agent started in this pane", agentListError) };
    }
    if (!liveProcess) {
      return { outcome: "unverified", reason: formatReadFailure("Could not inspect the live process in this pane", liveProcessError) };
    }
    if (liveProcess.foreground_unknown) {
      return { outcome: "unverified", reason: "Could not verify the foreground process in this pane." };
    }
    if (isRemote) {
      if (expectedShellPid === null && expectedFgPid === null) {
        return {
          outcome: "unverified",
          reason: "Missing baseline shell PID for this remote pane; cannot verify whether the shell was replaced.",
        };
      }
      if (livePid === null) {
        return { outcome: "unverified", reason: "Could not determine the live foreground process PID for this pane." };
      }
      return { outcome: "match", verifiedPid: livePid };
    }
    if (!expectedShellId || !effectiveLiveShellId) {
      return { outcome: "unverified", reason: "Could not verify the root shell instance identity for this pane." };
    }
    if (!expectedFgId || !liveInstanceId) {
      return {
        outcome: "unverified",
        reason: formatReadFailure("Could not verify the live foreground shell instance identity for this pane", liveIdentityError),
      };
    }
    if (livePid === null) {
      return { outcome: "unverified", reason: "Could not determine the live foreground process PID for this pane." };
    }
    return { outcome: "match", verifiedPid: livePid };
  }

  // --- Mode 3: Plain non-shell program pane (`expected.plain === true && !expected.isShell`) -----------------
  if (agentListOk && liveAgent?.agent) {
    return { outcome: "changed", reason: "An agent is now running in this pane; nothing was closed." };
  }
  if (liveProcess && !liveProcess.foreground_unknown && isPlainShellForeground(liveProcess)) {
    return { outcome: "changed", reason: "The program in this pane exited to a shell prompt; nothing was closed." };
  }
  if (pidDisagreedBetweenReads) {
    return { outcome: "changed", reason: "The process running in this pane changed; nothing was closed." };
  }

  const expectedProgram = expected.program ? nonEmpty(programName(expected.program)) : null;
  const liveProgram = liveProgramNameOf(liveProcess);
  if (expectedProgram && liveProgram && liveProgram !== expectedProgram) {
    return { outcome: "changed", reason: "A different program is now running in this pane; nothing was closed." };
  }

  const expectedPid = positivePid(expected.pid);
  const expectedInstanceId = nonEmpty(expected.processInstanceId);
  if (expectedInstanceId && liveInstanceId && liveInstanceId !== expectedInstanceId) {
    return { outcome: "changed", reason: "The process running in this pane changed; nothing was closed." };
  }
  if (expectedPid !== null && livePid !== null && livePid !== expectedPid) {
    return { outcome: "changed", reason: "The process running in this pane changed; nothing was closed." };
  }

  if (!agentListOk) {
    return { outcome: "unverified", reason: formatReadFailure("Could not verify the live agent state for this pane", agentListError) };
  }
  if (!liveProcess) {
    return { outcome: "unverified", reason: formatReadFailure("Could not inspect the live process in this pane", liveProcessError) };
  }
  if (liveProcess.foreground_unknown) {
    return { outcome: "unverified", reason: "Could not verify the foreground process in this pane." };
  }
  if (isRemote) {
    if (expectedPid === null) {
      return {
        outcome: "unverified",
        reason: "Missing baseline process PID for this remote pane; cannot verify whether the process was replaced.",
      };
    }
    if (livePid === null) {
      return { outcome: "unverified", reason: "Could not determine the live foreground process PID for this pane." };
    }
    return { outcome: "match", verifiedPid: livePid };
  }
  if (!expectedInstanceId) {
    return {
      outcome: "unverified",
      reason: "Missing baseline process instance identity for this pane; cannot verify whether the process was replaced.",
    };
  }
  if (!liveInstanceId) {
    return {
      outcome: "unverified",
      reason: formatReadFailure("Could not verify the live process instance identity for this pane", liveIdentityError),
    };
  }
  if (livePid === null) {
    return { outcome: "unverified", reason: "Could not determine the live foreground process PID for this pane." };
  }
  return { outcome: "match", verifiedPid: livePid };
}
