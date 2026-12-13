import type { AgentSessionInfo, PaneProcessInfo } from "../backend/protocol.js";
import type { RequestOptions } from "../backend/types.js";
import { isPlainShellForeground } from "../shell.js";
import { blockCallJsonResult, blockCallPwdResult, blockCallTitleResult, enrichLocalProcess } from "./block-call.js";
import {
  buildInspectedBlock,
  detectRexAgentKind,
  inspectRexBlockForRefresh,
  resolveRexLocalHookStatus,
  stalePreservationCheck,
  type InspectedRexBlock,
  type RexBlockInspectDeps,
} from "./block-inspect.js";
import { resolveBlockSessionRef, resolveLocalBlockSessionRef } from "./block-session-ref.js";
import { toRexPaneId } from "./ids.js";
import {
  asRecord,
  asString,
  type RexBlockInspectState,
} from "./parse.js";
import {
  extractProgramStatusRecordsMap,
  parseProcessPayload,
  parseProgramStatusPayload,
} from "./parse-inspect.js";
import type { ParsedRexEvent, RexBlockRefreshScope } from "./parse-events.js";

export type RexBlockEventPatchResult =
  | { kind: "patched"; inspected: InspectedRexBlock }
  | { kind: "noop" }
  | { kind: "refresh"; scope: RexBlockRefreshScope };

/**
 * Incrementally patch a single block's cached inspection state directly from a Rex push event payload
 * (zero `rex` CLI subprocesses; preserves local `/proc`/ps-table enrichment and Layers 1-3 session resolution).
 */
export async function applyRexBlockEvent(
  deps: RexBlockInspectDeps,
  state: RexBlockInspectState,
  event: ParsedRexEvent,
  _options: RequestOptions,
): Promise<RexBlockEventPatchResult> {
  const { config, blocks } = deps;
  const paneId = toRexPaneId(state.block.id, state.block.host);
  const startWriteEpoch = blocks.blockStates.writeEpochOf(paneId);

  if (event.kind === "block_program_status_changed") {
    const nextRecords = new Map(state.progStatusRecords);
    if (event.records !== undefined) {
      nextRecords.clear();
      for (const item of event.records) {
        const rec = asRecord(item);
        if (rec && asString(rec.state)) {
          nextRecords.set(asString(rec.id) ?? "", rec);
        }
      }
    } else if (event.cleared) {
      const id = event.record ? asString(event.record.id) : undefined;
      if (id !== undefined) {
        nextRecords.delete(id);
      } else {
        nextRecords.clear();
      }
    } else if (event.record) {
      nextRecords.set(asString(event.record.id) ?? "", event.record);
    }

    const nextProgStatus = parseProgramStatusPayload([...nextRecords.values()]);
    const probes = config.getProbes();
    const nextAgentKind = detectRexAgentKind(state.proc, nextProgStatus?.app, probes);
    let nextAgentSession = state.agentSession;
    if (!nextAgentKind) {
      nextAgentSession = null;
    } else if (nextAgentKind !== state.agentKind) {
      nextAgentSession = await resolveLocalBlockSessionRef(config, state.block, nextAgentKind, state.proc);
    }
    const nextState: RexBlockInspectState = {
      ...state,
      progStatusRecords: nextRecords,
      progStatus: nextProgStatus,
      agentKind: nextAgentKind,
      agentSession: nextAgentSession,
      stale: false,
      lastFreshAt: config.now(),
      consecutiveFailures: 0,
    };
    const hookResult = config.preferHookStatus() ? await resolveRexLocalHookStatus(config, nextState) : undefined;
    return { kind: "patched", inspected: buildInspectedBlock(deps, nextState, startWriteEpoch, hookResult) };
  }

  if (event.kind === "block_title_changed") {
    const nextState: RexBlockInspectState = {
      ...state,
      titleRaw: event.title,
    };
    const hookResult = config.preferHookStatus() ? await resolveRexLocalHookStatus(config, nextState) : undefined;
    return { kind: "patched", inspected: buildInspectedBlock(deps, nextState, startWriteEpoch, hookResult) };
  }

  if (event.kind === "block_pwd_changed") {
    let nextProc = state.proc;
    const fg0 = state.proc.foreground_processes[0];
    if (fg0 && fg0.cwd === state.pwd) {
      nextProc = {
        ...state.proc,
        foreground_processes: [
          { ...fg0, cwd: event.pwd },
          ...state.proc.foreground_processes.slice(1),
        ],
      };
    }
    const nextState: RexBlockInspectState = {
      ...state,
      pwd: event.pwd,
      proc: nextProc,
    };
    const hookResult = config.preferHookStatus() ? await resolveRexLocalHookStatus(config, nextState) : undefined;
    return { kind: "patched", inspected: buildInspectedBlock(deps, nextState, startWriteEpoch, hookResult) };
  }

  if (event.kind === "block_label_changed") {
    blocks.customNames.delete(paneId);
    blocks.customNameBaseLabel.delete(paneId);
    const nextState: RexBlockInspectState = {
      ...state,
      block: { ...state.block, label: event.label },
    };
    const hookResult = config.preferHookStatus() ? await resolveRexLocalHookStatus(config, nextState) : undefined;
    return { kind: "patched", inspected: buildInspectedBlock(deps, nextState, startWriteEpoch, hookResult) };
  }

  if (event.kind === "block_process_changed") {
    if (
      event.generation !== null &&
      state.processGeneration !== null &&
      event.generation < state.processGeneration
    ) {
      return { kind: "noop" };
    }

    const nextProc = parseProcessPayload(paneId, event.payload, state.pwd);
    if (nextProc.shell_pid === null && state.proc.shell_pid !== null) {
      nextProc.shell_pid = state.proc.shell_pid;
    }
    if (!nextProc.tty && state.proc.tty) {
      nextProc.tty = state.proc.tty;
    }
    if (!state.block.host) {
      await enrichLocalProcess(config, nextProc, event.payload);
    }

    const nextRecords = new Map(state.progStatusRecords);
    let nextProgStatus = state.progStatus;
    const probes = config.getProbes();
    if (isPlainShellForeground(nextProc)) {
      nextRecords.clear();
      nextProgStatus = null;
    }

    const nextAgentKind = detectRexAgentKind(nextProc, nextProgStatus?.app, probes);
    if (nextAgentKind !== null && state.agentKind !== null && nextAgentKind !== state.agentKind && nextProgStatus?.app) {
      const statusKind = probes.mapAppHint(nextProgStatus.app);
      if (statusKind && statusKind !== nextAgentKind) {
        nextRecords.clear();
        nextProgStatus = null;
      }
    }

    const prevFgPid = state.proc.foreground_processes[0]?.pid ?? null;
    const nextFgPid = nextProc.foreground_processes[0]?.pid ?? null;
    if (!nextAgentKind || nextFgPid !== prevFgPid) {
      blocks.liveResumePidByBlock.delete(paneId);
    }
    let nextAgentSession: AgentSessionInfo | null = null;
    if (nextAgentKind) {
      if (nextAgentKind === state.agentKind && nextFgPid === prevFgPid && state.agentSession !== null) {
        nextAgentSession = state.agentSession;
      } else {
        // Resolve via Layers 1-3 (hook / argv / PID probe, zero `rex` CLI calls); OSC 7577 resume changes
        // are announced separately by Rex via `program_resume_changed`.
        nextAgentSession = await resolveLocalBlockSessionRef(config, state.block, nextAgentKind, nextProc);
        if (!nextAgentSession && nextAgentKind === state.agentKind && nextFgPid === prevFgPid) {
          nextAgentSession = state.agentSession;
        }
      }
    }

    const nextState: RexBlockInspectState = {
      ...state,
      proc: nextProc,
      progStatusRecords: nextRecords,
      progStatus: nextProgStatus,
      agentKind: nextAgentKind,
      agentSession: nextAgentSession,
      processGeneration: event.generation ?? state.processGeneration,
      stale: false,
      lastFreshAt: config.now(),
      consecutiveFailures: 0,
    };
    const hookResult = config.preferHookStatus() ? await resolveRexLocalHookStatus(config, nextState) : undefined;
    return { kind: "patched", inspected: buildInspectedBlock(deps, nextState, startWriteEpoch, hookResult) };
  }

  if (event.kind === "block_child_exited") {
    const nextProc: PaneProcessInfo = {
      pane_id: state.proc.pane_id,
      shell_pid: state.proc.shell_pid,
      foreground_process_group_id: null,
      tty: state.proc.tty,
      foreground_processes: [],
    };
    blocks.pendingLaunches.delete(paneId);
    blocks.liveResumePidByBlock.delete(paneId);
    const nextState: RexBlockInspectState = {
      ...state,
      proc: nextProc,
      progStatusRecords: new Map(),
      progStatus: null,
      agentKind: null,
      agentSession: null,
      stale: false,
      lastFreshAt: config.now(),
      consecutiveFailures: 0,
    };
    return { kind: "patched", inspected: buildInspectedBlock(deps, nextState, startWriteEpoch) };
  }

  return { kind: "refresh", scope: "all" };
}

/**
 * Narrow targeted single-block refresh: fetches only the requested `rex block call` fields instead of
 * scanning every session/window/block on the host (or all 4-5 methods when only one field changed).
 * Returns `null` if the block was not found so the caller falls back to a full host reconcile.
 */
export async function refreshRexBlockState(
  deps: RexBlockInspectDeps,
  state: RexBlockInspectState,
  scopes: ReadonlySet<RexBlockRefreshScope>,
  options: RequestOptions,
): Promise<InspectedRexBlock | null> {
  if (scopes.has("all")) {
    return inspectRexBlockForRefresh(deps, state.block, options, state);
  }

  const { config, transport, blocks } = deps;
  const { block } = state;
  const paneId = toRexPaneId(block.id, block.host);
  const startWriteEpoch = blocks.blockStates.writeEpochOf(paneId);

  const needProcess = scopes.has("process");
  const needPwd = scopes.has("pwd");
  const needTitle = scopes.has("title");
  const needProgStatus = scopes.has("program_status");
  const needResume = scopes.has("program_resume");

  const [procRes, pwdRes, titleRes, progStatusRes] = await Promise.all([
    needProcess ? blockCallJsonResult(transport, block.host, block.sessionId, block.id, "process", options) : Promise.resolve(undefined),
    needPwd ? blockCallPwdResult(transport, block.host, block.sessionId, block.id, options) : Promise.resolve(undefined),
    needTitle ? blockCallTitleResult(transport, block.host, block.sessionId, block.id, options) : Promise.resolve(undefined),
    needProgStatus ? blockCallJsonResult(transport, block.host, block.sessionId, block.id, "program_status", options) : Promise.resolve(undefined),
  ]);
  if (
    procRes?.status === "not_found" ||
    pwdRes?.status === "not_found" ||
    titleRes?.status === "not_found" ||
    progStatusRes?.status === "not_found"
  ) {
    return null;
  }

  const nowMs = config.now();
  const { canPreserve, withinAge, nextFailures, origin } = stalePreservationCheck(config, state);

  const nextPwd = needPwd
    ? pwdRes?.status === "ok"
      ? pwdRes.value
      : pwdRes?.status === "failed" && withinAge
        ? state.pwd
        : null
    : state.pwd;
  const nextTitle = needTitle
    ? titleRes?.status === "ok"
      ? titleRes.value
      : titleRes?.status === "failed" && withinAge
        ? state.titleRaw
        : null
    : state.titleRaw;

  const procFailed = needProcess && procRes?.status === "failed";
  const progStatusFailed = needProgStatus && progStatusRes?.status === "failed";

  if (procFailed) {
    if (canPreserve) {
      return buildInspectedBlock(
        deps,
        {
          ...state,
          pwd: nextPwd,
          titleRaw: nextTitle,
          stale: true,
          lastFreshAt: origin,
          consecutiveFailures: nextFailures,
        },
        startWriteEpoch,
      );
    }
    const degradedProc = parseProcessPayload(paneId, null, nextPwd);
    return buildInspectedBlock(
      deps,
      {
        block,
        pwd: nextPwd,
        titleRaw: nextTitle,
        progStatusRecords: new Map(),
        progStatus: null,
        proc: degradedProc,
        agentKind: null,
        agentSession: null,
        processGeneration: null,
        stale: false,
        lastFreshAt: 0,
        consecutiveFailures: nextFailures,
      },
      startWriteEpoch,
    );
  }

  let nextProc = state.proc;
  let procRaw: unknown = null;
  if (needProcess) {
    procRaw = procRes?.status === "ok" ? procRes.value : null;
    nextProc = parseProcessPayload(paneId, procRaw, nextPwd);
    if (!block.host) {
      await enrichLocalProcess(config, nextProc, procRaw);
    }
  } else if (needPwd) {
    const fg0 = state.proc.foreground_processes[0];
    if (fg0 && fg0.cwd === state.pwd) {
      nextProc = {
        ...state.proc,
        foreground_processes: [{ ...fg0, cwd: nextPwd }, ...state.proc.foreground_processes.slice(1)],
      };
    }
  }

  const probes = config.getProbes();
  let stale = Boolean(state.stale);
  let lastFreshAt = origin;
  let consecutiveFailures = state.consecutiveFailures ?? 0;

  const confirmedChildExited =
    needProcess &&
    procRes?.status === "ok" &&
    nextProc.foreground_processes.length === 0 &&
    asRecord(procRaw)?.last_exit != null;
  const detectedFromProc = needProcess ? probes.detectFromProcess(nextProc) : null;
  const kindConflict = Boolean(detectedFromProc && state.agentKind && detectedFromProc !== state.agentKind);

  let nextProgStatusRecords: Map<string, Record<string, unknown>>;
  let nextProgStatus: RexBlockInspectState["progStatus"];
  if (needProcess && (isPlainShellForeground(nextProc) || confirmedChildExited)) {
    nextProgStatusRecords = new Map();
    nextProgStatus = null;
    stale = false;
    lastFreshAt = nowMs;
    consecutiveFailures = 0;
  } else if (progStatusFailed) {
    if (canPreserve && !kindConflict) {
      nextProgStatusRecords = new Map(state.progStatusRecords);
      nextProgStatus = state.progStatus;
      stale = true;
      lastFreshAt = origin;
      consecutiveFailures = nextFailures;
    } else {
      nextProgStatusRecords = new Map();
      nextProgStatus = null;
      stale = false;
      lastFreshAt = kindConflict ? nowMs : 0;
      consecutiveFailures = kindConflict ? 0 : nextFailures;
    }
  } else if (needProgStatus) {
    nextProgStatusRecords = extractProgramStatusRecordsMap(progStatusRes?.status === "ok" ? progStatusRes.value : null);
    nextProgStatus = parseProgramStatusPayload([...nextProgStatusRecords.values()]);
    stale = false;
    lastFreshAt = nowMs;
    consecutiveFailures = 0;
  } else {
    if (kindConflict) {
      nextProgStatusRecords = new Map();
      nextProgStatus = null;
    } else {
      nextProgStatusRecords = new Map(state.progStatusRecords);
      nextProgStatus = state.progStatus;
    }
    if (needProcess) {
      stale = false;
      lastFreshAt = nowMs;
      consecutiveFailures = 0;
    }
  }

  const nextAgentKind = detectRexAgentKind(nextProc, nextProgStatus?.app, probes);

  const prevFgPid = state.proc.foreground_processes[0]?.pid ?? null;
  const nextFgPid = nextProc.foreground_processes[0]?.pid ?? null;
  if (!nextAgentKind || (needProcess && nextFgPid !== prevFgPid)) {
    blocks.liveResumePidByBlock.delete(paneId);
  }
  let nextAgentSession = state.agentSession;
  if (!nextAgentKind) {
    nextAgentSession = null;
  } else if (needResume || nextAgentKind !== state.agentKind || (needProcess && nextFgPid !== prevFgPid)) {
    nextAgentSession = await resolveBlockSessionRef(
      deps,
      block,
      nextAgentKind,
      nextProc,
      options,
      withinAge ? state : undefined,
      {
        explicitResumeEvent: needResume,
      },
    );
  }

  const nextState: RexBlockInspectState = {
    block,
    pwd: nextPwd,
    titleRaw: nextTitle,
    progStatusRecords: nextProgStatusRecords,
    progStatus: nextProgStatus,
    proc: nextProc,
    agentKind: nextAgentKind,
    agentSession: nextAgentSession,
    processGeneration: needProcess ? null : state.processGeneration,
    stale,
    lastFreshAt,
    consecutiveFailures,
  };
  const hookResult = config.preferHookStatus() ? await resolveRexLocalHookStatus(config, nextState) : undefined;
  return buildInspectedBlock(deps, nextState, startWriteEpoch, hookResult);
}
