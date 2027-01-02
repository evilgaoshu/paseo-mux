import type { AgentProbeTable } from "../backend/agent-probes.js";
import { blockedOnOfReport, titleMsgOfReport } from "../backend/osc-status.js";
import type { AgentInfo, AgentStatus, PaneInfo, PaneProcessInfo } from "../backend/protocol.js";
import {
  classifyAuthScreen,
  isAuthBlockedReport,
  isScreenBlockedCandidateKind,
  type AuthScreen,
} from "../backend/screen-blocked.js";
import { checkReviewScreen, isOnlyReviewBlocked, REVIEW_REPORT_KIND } from "../backend/review-screen.js";
import { stripAnsi } from "../backend/shell-quote.js";
import type { RequestOptions } from "../backend/types.js";
import { isPlainShellForeground } from "../shell.js";
import { isTerminalProgramForeground } from "../terminal-programs.js";
import { blockCallJsonResult, blockCallPwdResult, blockCallTitleResult, enrichLocalProcess } from "./block-call.js";
import { resolveBlockSessionRef } from "./block-session-ref.js";
import { captureRexViaFormat } from "./capture.js";
import type { RexBlockRegistry, RexCoreConfig, RexTransport } from "./core.js";
import { toRexPaneId, toRexTabId, toRexWorkspaceId } from "./ids.js";
import {
  asRecord,
  rexBlockLabelName,
  type RawRexBlock,
  type RexBlockInspectState,
} from "./parse.js";
import {
  classifyRexProgramStatus,
  extractProgramStatusRecordsMap,
  listProgramStatuses,
  parseProcessPayload,
  parseProgramStatusPayload,
} from "./parse-inspect.js";
import type { RexBlockInspectOptions } from "./snapshot.js";

export interface InspectedRexBlock {
  pane: PaneInfo;
  agent: AgentInfo | null;
  proc: PaneProcessInfo;
  state: RexBlockInspectState;
}

export interface RexBlockInspectDeps {
  config: RexCoreConfig;
  transport: RexTransport;
  blocks: RexBlockRegistry;
}

/**
 * Detect the coding agent kind occupying a Rex block.
 * A plain interactive shell always yields `null` regardless of stale or forged OSC 7501 `status.app`;
 * shell wrappers (`sh -c ...`, wrapper scripts) still fall through to `probes.mapAppHint(statusApp)`, except when the
 * leader is a known program without a chat adapter, whose pane must stay a terminal whatever the hint says.
 */
export function detectRexAgentKind(
  proc: PaneProcessInfo,
  statusApp: string | null | undefined,
  probes: AgentProbeTable,
): string | null {
  if (isPlainShellForeground(proc)) return null;
  return probes.detectFromProcess(proc) ?? (isTerminalProgramForeground(proc) ? null : probes.mapAppHint(statusApp));
}

export function buildInspectedBlock(
  deps: Pick<RexBlockInspectDeps, "config" | "blocks">,
  state: RexBlockInspectState,
  startWriteEpoch?: number,
): InspectedRexBlock {
  const { config, blocks } = deps;
  const { block, pwd, titleRaw, progStatus, proc, agentKind, agentSession } = state;
  const paneId = toRexPaneId(block.id);
  const workspaceId = toRexWorkspaceId(block.sessionId);
  const tabId = toRexTabId(block.windowId);
  const rawClassified =
    agentKind !== null ? classifyRexProgramStatus(progStatus) : { status: "unknown" as const, rule: "no_agent" };
  const classified =
    state.authScreen === "in_progress" && rawClassified.status === "blocked"
      ? { status: "working" as const, rule: "osc_auth_in_progress" }
      : state.reviewPending && rawClassified.status === "blocked"
        ? { status: "idle" as const, rule: "osc_review_pending" }
        : rawClassified;
  const status: AgentStatus = classified.status;

  const persistedName = rexBlockLabelName(block.label, block.id);
  let customName: string | null;
  if (blocks.customNames.has(paneId)) {
    const localName = blocks.customNames.get(paneId) ?? null;
    const baseLabel = blocks.customNameBaseLabel.get(paneId);
    if (persistedName === localName || (baseLabel !== undefined && block.label !== baseLabel)) {
      blocks.customNames.delete(paneId);
      blocks.customNameBaseLabel.delete(paneId);
      customName = persistedName;
    } else {
      customName = localName;
    }
  } else {
    customName = persistedName;
  }
  const rawTitle = progStatus?.title?.trim() || titleMsgOfReport(progStatus) || titleRaw || block.label || null;
  const blockedOn = blockedOnOfReport(progStatus);
  const cwd = pwd ?? proc.foreground_processes[0]?.cwd ?? null;
  const fgCwd = proc.foreground_processes[0]?.cwd ?? cwd;
  const revision = blocks.revisionByBlock.get(paneId) ?? 1;

  // Fields shared by the pane row and its agent (or pending launch) row.
  const common = {
    pane_id: paneId,
    terminal_id: paneId,
    workspace_id: workspaceId,
    tab_id: tabId,
    focused: block.focused,
    cwd,
    foreground_cwd: fgCwd,
    terminal_title: titleRaw,
    terminal_title_stripped: titleRaw ? stripAnsi(titleRaw) : null,
    state_labels: {},
    tokens: {},
    revision,
    ...(state.stale ? { stale: true } : {}),
  };
  const pane: PaneInfo = {
    ...common,
    number: block.index + 1,
    restore_error: null,
    label: customName ?? rawTitle,
    agent: agentKind,
    title: rawTitle,
    display_agent: agentKind,
    agent_status: status,
    agent_session: agentSession,
    scroll: null,
  };

  if (agentKind !== null) {
    blocks.pendingLaunches.delete(paneId);
  }
  let pendingLaunch = blocks.pendingLaunches.get(paneId);
  if (pendingLaunch && config.now() - pendingLaunch.startedAt >= 60_000) {
    blocks.pendingLaunches.delete(paneId);
    pendingLaunch = undefined;
  }

  const seqState = blocks.blockStates.observe(paneId, status, startWriteEpoch, {
    stale: Boolean(state.stale),
    rule: classified.rule,
  });
  const seqs = { state_change_seq: seqState.stateChangeSeq, completion_seq: seqState.completionSeq };

  const agent: AgentInfo | null = agentKind
    ? {
        ...common,
        ...seqs,
        name: customName,
        agent: agentKind,
        title: rawTitle,
        display_agent: agentKind,
        agent_status: status,
        screen_detection_skipped: Boolean(progStatus?.state),
        agent_session: agentSession,
        ...(state.sessionUnreadable ? { agent_session_unreadable: true } : {}),
        ...(status === "blocked" && isAuthBlockedReport(progStatus) && state.authScreen !== "prompt"
          ? { blocked_unconfirmed: true }
          : {}),
        ...(status === "blocked" && blockedOn ? { blocked_on: blockedOn } : {}),
        ...(classified.rule === "osc_review_pending" ? { review_pending: true } : {}),
        launch_pending: false,
        interactive_ready: status === "idle" || status === "done",
      }
    : pendingLaunch
      ? {
          ...common,
          ...seqs,
          name: customName ?? pendingLaunch.name,
          agent: null,
          title: rawTitle ?? pendingLaunch.name,
          display_agent: pendingLaunch.kind,
          agent_status: "unknown",
          screen_detection_skipped: false,
          agent_session: null,
          launch_pending: true,
          interactive_ready: false,
        }
      : null;

  return { pane, agent, proc, state };
}

/** Consecutive probe failures for which a block's previous state is still reused (marked stale). */
export const MAX_STALE_PROBE_FAILURES = 3;
/**
 * Consecutive probe failures at which the overview drops the agent too. Below it an agent stays listed, stale and
 * without a status or process, so that a few failed probes are not taken for its exit.
 */
export const MAX_STALE_AGENT_FAILURES = 10;

/** Screen check for a sign-in `blocked` report; a failed or partial read proves nothing (`"unconfirmed"`). */
async function probeRexAuthScreen(
  transport: RexTransport,
  block: RawRexBlock,
  agentKind: string,
  options: RequestOptions,
): Promise<AuthScreen> {
  const content = await captureRexViaFormat(transport, block, { format: "text", unwrap: false }, options);
  return content === null ? "unconfirmed" : classifyAuthScreen(agentKind, stripAnsi(content));
}

/** Whether the block's only `blocked` report is an artifact to review and its screen proves the input box idle. */
export async function isRexReviewPending(
  transport: RexTransport,
  block: RawRexBlock,
  agentKind: string | null,
  programStatusRaw: unknown,
  options: RequestOptions,
): Promise<boolean> {
  if (agentKind !== REVIEW_REPORT_KIND || !isOnlyReviewBlocked(listProgramStatuses(programStatusRaw))) return false;
  const screen = await checkReviewScreen(async () => {
    const content = await captureRexViaFormat(transport, block, { format: "text", unwrap: false }, options);
    return content === null ? null : stripAnsi(content);
  });
  return screen === "idle";
}

/**
 * Inspect one block. A live inspection (validation and write checks) throws on a failed probe; an overview
 * inspection reuses the block's previous state, marked stale, for up to {@link MAX_STALE_PROBE_FAILURES} failures,
 * because a failed read never proves that an agent is gone.
 */
export async function inspectRexBlock(
  deps: RexBlockInspectDeps,
  block: RawRexBlock,
  options: RequestOptions,
  inspectOptions: RexBlockInspectOptions = {},
): Promise<InspectedRexBlock | null> {
  const { config, transport, blocks } = deps;
  const paneId = toRexPaneId(block.id);
  const startWriteEpoch = blocks.blockStates.writeEpochOf(paneId);

  const [procRes, pwdRes, titleRes, progStatusRes] = await Promise.all([
    blockCallJsonResult(transport, block.sessionId, block.id, "process", options),
    blockCallPwdResult(transport, block.sessionId, block.id, options),
    blockCallTitleResult(transport, block.sessionId, block.id, options),
    blockCallJsonResult(transport, block.sessionId, block.id, "program_status", options),
  ]);
  if ([procRes, pwdRes, titleRes, progStatusRes].some((res) => res.status === "not_found")) return null;
  if (inspectOptions.live) {
    if (procRes.status === "failed") throw procRes.error;
    if (progStatusRes.status === "failed") throw progStatusRes.error;
  }

  const prevState = inspectOptions.live ? undefined : inspectOptions.prevState;
  const nextFailures = (prevState?.consecutiveFailures ?? 0) + 1;
  const canPreserve = prevState !== undefined && nextFailures < MAX_STALE_PROBE_FAILURES;
  const keptAgent = prevState?.agentKind && nextFailures < MAX_STALE_AGENT_FAILURES ? prevState : undefined;
  const pwd = pwdRes.status === "ok" ? pwdRes.value : pwdRes.status === "failed" && canPreserve ? prevState.pwd : null;
  const titleRaw =
    titleRes.status === "ok" ? titleRes.value : titleRes.status === "failed" && canPreserve ? prevState.titleRaw : null;

  if (procRes.status === "failed") {
    if (canPreserve) {
      return buildInspectedBlock(
        deps,
        { ...prevState, block, pwd, titleRaw, stale: true, consecutiveFailures: nextFailures },
        startWriteEpoch,
      );
    }
    const proc = parseProcessPayload(paneId, null, pwd);
    const state = {
      block,
      pwd,
      titleRaw,
      progStatus: null,
      proc,
      agentKind: keptAgent?.agentKind ?? null,
      agentSession: keptAgent?.agentSession ?? null,
      sessionUnreadable: Boolean(keptAgent),
      stale: Boolean(keptAgent),
      consecutiveFailures: nextFailures,
    };
    return buildInspectedBlock(deps, state, startWriteEpoch);
  }

  const procRaw = procRes.status === "ok" ? procRes.value : null;
  const proc = parseProcessPayload(paneId, procRaw, pwd);
  await enrichLocalProcess(config, proc, procRaw);
  const probes = config.getProbes();

  let progStatus: RexBlockInspectState["progStatus"] = null;
  let stale = false;
  let failures = 0;
  let keptKind: string | null = null;
  if (progStatusRes.status === "failed") {
    const confirmedChildExited =
      procRes.status === "ok" && proc.foreground_processes.length === 0 && asRecord(procRaw)?.last_exit != null;
    if (!isPlainShellForeground(proc) && !confirmedChildExited) {
      const detectedFromProc = probes.detectFromProcess(proc);
      const kindConflict = Boolean(detectedFromProc && prevState?.agentKind && detectedFromProc !== prevState.agentKind);
      if (canPreserve && !kindConflict) {
        progStatus = prevState.progStatus;
        stale = true;
      }
      // An agent known by its status report only is not gone because that report cannot be read.
      const lastPid = keptAgent?.proc.foreground_process_group_id;
      if (!kindConflict && !isTerminalProgramForeground(proc) && (lastPid == null || lastPid === proc.foreground_process_group_id)) {
        keptKind = keptAgent?.agentKind ?? null;
      }
      failures = kindConflict ? 0 : nextFailures;
    }
  } else {
    const progStatusRaw = progStatusRes.status === "ok" ? progStatusRes.value : null;
    progStatus = parseProgramStatusPayload([...extractProgramStatusRecordsMap(progStatusRaw).values()]);
  }

  const detectedKind = detectRexAgentKind(proc, progStatus?.app, probes);
  if (!detectedKind && keptKind) stale = true;
  const agentKind = detectedKind ?? keptKind;
  const authScreen = stale
    ? prevState?.authScreen
    : agentKind !== null && !proc.foreground_unknown && isScreenBlockedCandidateKind(agentKind) && isAuthBlockedReport(progStatus)
      ? await probeRexAuthScreen(transport, block, agentKind, options)
      : undefined;
  const reviewPending = stale
    ? prevState?.reviewPending
    : progStatusRes.status === "ok" && !proc.foreground_unknown
      ? await isRexReviewPending(transport, block, agentKind, progStatusRes.value, options)
      : undefined;
  let sessionUnreadable = false;
  const agentSession = agentKind
    ? await resolveBlockSessionRef(config, block, agentKind, proc, () => { sessionUnreadable = true; })
    : null;
  const nextState: RexBlockInspectState = {
    block,
    pwd,
    titleRaw,
    progStatus,
    proc,
    agentKind,
    agentSession,
    authScreen,
    reviewPending,
    sessionUnreadable,
    stale,
    consecutiveFailures: failures,
  };
  return buildInspectedBlock(deps, nextState, startWriteEpoch);
}
