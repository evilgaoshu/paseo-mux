import { BackendError, rethrowAsPreWrite, type AgentPromptParams } from "../backend/types.js";
import type { AgentInfo, AgentInfoResult } from "../backend/protocol.js";
import type { AgentProbeTable } from "../backend/agent-probes.js";
import { isPlainShellForeground } from "../shell.js";
import { isHerdrCoreId, parseHcPaneId } from "./ids.js";
import { buildProcessInfo, detectHcAgentKind, effectiveHcStatus, mapHcStatusState, type HcTerminal } from "./parse.js";

/** The live reads {@link verifyHcPromptTarget} needs from the herdr-core client. */
export interface HcPromptReads {
  readonly probes: AgentProbeTable;
  liveTerminal(addr: string): Promise<HcTerminal | null>;
  mapTerminal(term: HcTerminal): Promise<{ agent: AgentInfo | null }>;
  agentGet(target: string): Promise<AgentInfoResult>;
  assertNotAtScript(addr: string, term: HcTerminal): Promise<void>;
}

/**
 * Every check that must pass right before `terminal.send` types a prompt: the live terminal, its foreground occupant
 * (and `expectedPid`), blocked/working status, and the launch-script check. Reads only, so each failure is pre-write.
 * Called again before a resend: nothing from the earlier call may be reused.
 */
export async function verifyHcPromptTarget(
  reads: HcPromptReads,
  params: AgentPromptParams & { allowWorking?: boolean },
): Promise<{ agent: AgentInfo; addr: string }> {
  const hcAddr = isHerdrCoreId(params.target) ? parseHcPaneId(params.target) : null;
  let agent: AgentInfo;
  let addr: string;
  let liveTerm: HcTerminal | null;
  const notSent = rethrowAsPreWrite(`Could not verify agent ${params.target}; the prompt was not sent`);

  if (hcAddr) {
    liveTerm = await reads.liveTerminal(hcAddr).catch(notSent);
    if (!liveTerm) {
      throw new BackendError("agent_not_found", `herdr-core agent not found: ${params.target}`);
    }
    const proc = buildProcessInfo(liveTerm, null);
    if (isPlainShellForeground(proc)) {
      throw new BackendError("agent_not_ready", `agent ${params.target} is no longer the pane foreground process`);
    }
    const mapped = await reads.mapTerminal(liveTerm).catch(notSent);
    if (!mapped.agent) {
      throw new BackendError("agent_not_found", `herdr-core agent not found: ${params.target}`);
    }
    agent = mapped.agent;
    addr = hcAddr;
  } else {
    const resolved = await reads.agentGet(params.target).catch(notSent);
    agent = resolved.agent;
    addr = parseHcPaneId(agent.pane_id)!;
    liveTerm = await reads.liveTerminal(addr).catch(notSent);
  }

  if (agent.agent_status === "blocked") {
    throw new BackendError("agent_blocked", `agent ${params.target} is blocked and requires interactive input`);
  }
  if ((agent.agent_status === "working" && !params.allowWorking) || agent.launch_pending || !agent.agent) {
    throw new BackendError("agent_not_ready", `agent ${params.target} is not ready for input`);
  }

  // Re-verify live foreground occupant, status, and optional expected_pid right before writing so we never
  // send a prompt into a shell, a different process, or a newly blocked agent.
  if (!liveTerm) {
    throw new BackendError("agent_not_ready", `agent ${params.target} is no longer the pane foreground process`);
  }
  const liveStatus = mapHcStatusState(effectiveHcStatus(liveTerm));
  if (liveStatus === "blocked") {
    throw new BackendError("agent_blocked", `agent ${params.target} is blocked and requires interactive input`);
  }
  if (liveStatus === "working" && !params.allowWorking) {
    throw new BackendError("agent_not_ready", `agent ${params.target} is not ready for input`);
  }
  const liveProc = buildProcessInfo(liveTerm, null);
  if (liveProc.foreground_unknown) {
    if (params.expectedPid !== undefined) {
      throw new BackendError("process_changed", "The foreground process in the terminal changed");
    }
    throw new BackendError("agent_not_ready", `Could not verify the foreground process for agent ${params.target}`);
  }
  const liveKind = detectHcAgentKind(liveTerm, liveProc, reads.probes);
  if (isPlainShellForeground(liveProc) || !liveKind || liveKind !== agent.agent) {
    throw new BackendError("agent_not_ready", `agent ${params.target} is no longer the pane foreground process`);
  }
  if (params.expectedPid !== undefined && liveProc.foreground_process_group_id !== params.expectedPid) {
    throw new BackendError("process_changed", "The foreground process in the terminal changed");
  }

  await reads.assertNotAtScript(addr, liveTerm);
  return { agent, addr };
}
