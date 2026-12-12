import type { AgentProbeTable } from "../backend/agent-probes.js";
import { buildLocalProcessIdentity, buildRemoteProcessIdentity } from "../backend/process-identity.js";
import { canonicalTtyDevicePath } from "../backend/ps-table-cache.js";
import { BackendError, isAbortedOrRetiredError, type RequestOptions } from "../backend/types.js";
import type {
  AgentInfo,
  AgentSessionInfo,
  AgentStatus,
  PaneInfo,
  PaneProcessIdentityResult,
  PaneProcessInfo,
  PaneProcessInfoResult,
} from "../backend/protocol.js";
import { extractSessionRefFromArgv, resolveLayeredSessionRef } from "../backend/session-ref.js";
import { stripAnsi } from "../backend/shell-quote.js";
import { isPlainShellForeground } from "../shell.js";
import { readRexSessionHook } from "./hooks.js";
import { parseRexPaneTarget, toRexPaneId, toRexTabId, toRexWorkspaceId } from "./ids.js";
import {
  asRecord,
  asString,
  extractProgramStatusRecordsMap,
  extractResumeRecords,
  mapRexProgramStatus,
  parseJsonSafe,
  parseProcessPayload,
  parseProgramStatusPayload,
  parseRexFileUrl,
  parseRexInputModePayload,
  parseRexModesPayload,
  parseRexSizePayload,
  rexBlockLabelName,
  type ParsedRexEvent,
  type RawRexBlock,
  type RexBlockInspectState,
  type RexBlockRefreshScope,
  type RexInputMode,
  type RexTerminalModes,
  type RexTerminalSize,
} from "./parse.js";
import type { RexBlockRegistry, RexCoreConfig, RexTransport } from "./core.js";
import type { RexHostSnapshots } from "./snapshot.js";

export interface InspectedRexBlock {
  pane: PaneInfo;
  agent: AgentInfo | null;
  proc: PaneProcessInfo;
  state: RexBlockInspectState;
}

export type RexBlockEventPatchResult =
  | { kind: "patched"; inspected: InspectedRexBlock }
  | { kind: "noop" }
  | { kind: "refresh"; scope: RexBlockRefreshScope };

export function isRexBlockNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; status?: unknown; stderr?: unknown; message?: unknown };
  const msg = `${typeof e.stderr === "string" ? e.stderr : ""} ${typeof e.message === "string" ? e.message : ""}`.toLowerCase();
  if (msg.includes("method_not_found") || msg.includes("no handler for method") || msg.includes("unknown block method")) {
    return false;
  }
  if (e.code === 3 || e.status === 3) return true;
  return msg.includes("not found") || msg.includes("invalid block id");
}

/**
 * Detect the coding agent kind occupying a Rex block.
 * A plain interactive shell always yields `null` regardless of stale or forged OSC 7501 `status.app`;
 * shell wrappers (`sh -c ...`, wrapper scripts) still fall through to `probes.mapAppHint(statusApp)`.
 */
export function detectRexAgentKind(
  proc: PaneProcessInfo,
  statusApp: string | null | undefined,
  probes: AgentProbeTable,
): string | null {
  if (isPlainShellForeground(proc)) return null;
  return probes.detectFromProcess(proc) ?? probes.mapAppHint(statusApp);
}

/** Block inspection, process identity and native session resolution of `RexClient`. */
export class RexInspector {
  private readonly config: RexCoreConfig;
  private readonly transport: RexTransport;
  private readonly snapshots: RexHostSnapshots;
  private readonly blocks: RexBlockRegistry;

  constructor(deps: {
    config: RexCoreConfig;
    transport: RexTransport;
    snapshots: RexHostSnapshots;
    blocks: RexBlockRegistry;
  }) {
    this.config = deps.config;
    this.transport = deps.transport;
    this.snapshots = deps.snapshots;
    this.blocks = deps.blocks;
  }

  /**
   * Live by default: identity checks (validation, restart, launch) must not see a pid that outlived an agent restart
   * by a cache TTL. Only overview reads (`cached`, e.g. cross-backend dedup probes) may use the snapshot cache.
   */
  async paneProcessInfo(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessInfoResult> {
    const target = parseRexPaneTarget(paneId);
    if (!target) throw new BackendError("pane_not_found", `Invalid Rex pane_id: ${paneId}`);
    if (cached) {
      const fresh = this.snapshots.freshHostSnapshot(target.host ?? "");
      if (fresh) {
        const hit = fresh.processByPaneId.get(paneId);
        if (hit) {
          return { type: "pane_process_info", process_info: hit };
        }
      }
    }
    const block = await this.resolveBlockTarget(paneId, options, !cached);
    const [procRaw, pwd] = await Promise.all([
      this.blockCallJson(block.host, block.sessionId, block.id, "process", options),
      this.blockCallPwd(block.host, block.sessionId, block.id, options),
    ]);
    const proc = parseProcessPayload(toRexPaneId(block.id, block.host), procRaw, pwd);
    if (!block.host) {
      await this.enrichLocalProcess(proc, procRaw);
    }
    return {
      type: "pane_process_info",
      process_info: proc,
    };
  }

  async inspectProcessIdentity(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessIdentityResult> {
    const target = parseRexPaneTarget(paneId);
    if (!target) throw new BackendError("pane_not_found", `Invalid Rex pane_id: ${paneId}`);
    if (target.host !== null) {
      // Remote Rex pane: NEVER read local `/proc` or run local `/bin/ps`.
      if (cached) {
        const snap = this.snapshots.freshHostSnapshot(target.host);
        if (snap) {
          const hit = snap.processByPaneId.get(paneId);
          if (hit) {
            return buildRemoteProcessIdentity({
              host: target.host,
              pid: hit.foreground_process_group_id ?? hit.shell_pid ?? null,
              tty: hit.tty ?? null,
              unsupportedReason: "Rex remote process API does not expose a process start-time or instance identity",
            });
          }
        }
      }
      const block = await this.resolveBlockTarget(paneId, options, !cached);
      const procRaw = await this.blockCallJson(block.host, block.sessionId, block.id, "process", options);
      const proc = parseProcessPayload(toRexPaneId(block.id, block.host), procRaw, null);
      return buildRemoteProcessIdentity({
        host: target.host,
        pid: proc.foreground_process_group_id ?? proc.shell_pid ?? null,
        tty: proc.tty ?? null,
        unsupportedReason: "Rex remote process API does not expose a process start-time or instance identity",
      });
    }
    const { process_info: proc } = await this.paneProcessInfo(paneId, options, cached);
    const pid = proc.foreground_process_group_id ?? proc.shell_pid ?? null;
    return buildLocalProcessIdentity({
      pid,
      tty: proc.tty ?? null,
      cached,
      readProcessInstanceId: this.config.readProcessInstanceId,
    });
  }

  private buildInspectedBlock(state: RexBlockInspectState, startWriteEpoch?: number): InspectedRexBlock {
    const { block, pwd, titleRaw, progStatus, proc, agentKind, agentSession } = state;
    const paneId = toRexPaneId(block.id, block.host);
    const workspaceId = toRexWorkspaceId(block.sessionId, block.host);
    const tabId = toRexTabId(block.windowId, block.host);
    const status: AgentStatus = agentKind !== null ? mapRexProgramStatus(progStatus) : "unknown";

    const persistedName = rexBlockLabelName(block.label, block.id);
    let customName: string | null;
    if (this.blocks.customNames.has(paneId)) {
      const localName = this.blocks.customNames.get(paneId) ?? null;
      const baseLabel = this.blocks.customNameBaseLabel.get(paneId);
      if (persistedName === localName || (baseLabel !== undefined && block.label !== baseLabel)) {
        this.blocks.customNames.delete(paneId);
        this.blocks.customNameBaseLabel.delete(paneId);
        customName = persistedName;
      } else {
        customName = localName;
      }
    } else {
      customName = persistedName;
    }
    const rawTitle = progStatus?.title?.trim() || progStatus?.msg?.trim() || titleRaw || block.label || null;
    const cwd = pwd ?? proc.foreground_processes[0]?.cwd ?? null;
    const fgCwd = proc.foreground_processes[0]?.cwd ?? cwd;
    const revision = this.blocks.revisionByBlock.get(paneId) ?? 1;

    const pane: PaneInfo = {
      pane_id: paneId,
      terminal_id: paneId,
      workspace_id: workspaceId,
      tab_id: tabId,
      focused: block.focused,
      number: block.index + 1,
      cwd,
      foreground_cwd: fgCwd,
      restore_error: null,
      label: customName ?? rawTitle,
      agent: agentKind,
      title: rawTitle,
      terminal_title: titleRaw,
      terminal_title_stripped: titleRaw ? stripAnsi(titleRaw) : null,
      display_agent: agentKind,
      agent_status: status,
      state_labels: {},
      tokens: {},
      agent_session: agentSession,
      scroll: null,
      revision,
    };

    if (agentKind !== null) {
      this.blocks.pendingLaunches.delete(paneId);
    }
    const rawPending = this.blocks.pendingLaunches.get(paneId);
    let pendingLaunch: typeof rawPending;
    if (rawPending && Date.now() - rawPending.startedAt < 60_000) {
      pendingLaunch = rawPending;
    } else if (rawPending) {
      this.blocks.pendingLaunches.delete(paneId);
    }

    const seqState = this.blocks.blockStates.observe(paneId, status, startWriteEpoch);

    const agent: AgentInfo | null = agentKind
      ? {
          terminal_id: paneId,
          name: customName,
          agent: agentKind,
          title: rawTitle,
          terminal_title: titleRaw,
          terminal_title_stripped: titleRaw ? stripAnsi(titleRaw) : null,
          display_agent: agentKind,
          agent_status: status,
          screen_detection_skipped: Boolean(progStatus?.state),
          state_labels: {},
          tokens: {},
          agent_session: agentSession,
          workspace_id: workspaceId,
          tab_id: tabId,
          pane_id: paneId,
          focused: block.focused,
          launch_pending: false,
          interactive_ready: status === "idle" || status === "done",
          state_change_seq: seqState.stateChangeSeq,
          completion_seq: seqState.completionSeq,
          cwd,
          foreground_cwd: fgCwd,
          revision,
        }
      : pendingLaunch
        ? {
            terminal_id: paneId,
            name: customName ?? pendingLaunch.name,
            agent: null,
            title: rawTitle ?? pendingLaunch.name,
            terminal_title: titleRaw,
            terminal_title_stripped: titleRaw ? stripAnsi(titleRaw) : null,
            display_agent: pendingLaunch.kind,
            agent_status: "unknown",
            screen_detection_skipped: false,
            state_labels: {},
            tokens: {},
            agent_session: null,
            workspace_id: workspaceId,
            tab_id: tabId,
            pane_id: paneId,
            focused: block.focused,
            launch_pending: true,
            interactive_ready: false,
            state_change_seq: seqState.stateChangeSeq,
            completion_seq: seqState.completionSeq,
            cwd,
            foreground_cwd: fgCwd,
            revision,
          }
        : null;

    return { pane, agent, proc, state };
  }

  async inspectBlock(
    block: RawRexBlock,
    options: RequestOptions,
  ): Promise<InspectedRexBlock> {
    const paneId = toRexPaneId(block.id, block.host);
    const startWriteEpoch = this.blocks.blockStates.writeEpochOf(paneId);

    const [procRaw, pwd, titleRaw, progStatusRaw] = await Promise.all([
      this.blockCallJson(block.host, block.sessionId, block.id, "process", options),
      this.blockCallPwd(block.host, block.sessionId, block.id, options),
      this.blockCallTitle(block.host, block.sessionId, block.id, options),
      this.blockCallJson(block.host, block.sessionId, block.id, "program_status", options),
    ]);

    const proc = parseProcessPayload(paneId, procRaw, pwd);
    if (!block.host) {
      await this.enrichLocalProcess(proc, procRaw);
    }
    const progStatusRecords = extractProgramStatusRecordsMap(progStatusRaw);
    const progStatus = parseProgramStatusPayload([...progStatusRecords.values()]);
    const probes = this.config.getProbes();
    const agentKind = detectRexAgentKind(proc, progStatus?.app, probes);

    let agentSession: AgentSessionInfo | null = null;
    if (agentKind) {
      agentSession = await this.resolveBlockSessionRef(block, agentKind, proc, options);
    }

    return this.buildInspectedBlock(
      {
        block,
        pwd,
        titleRaw,
        progStatusRecords,
        progStatus,
        proc,
        agentKind,
        agentSession,
        processGeneration: null,
      },
      startWriteEpoch,
    );
  }

  /** Targeted single-block full inspect that returns `null` when the block no longer exists. */
  async inspectBlockForRefresh(
    block: RawRexBlock,
    options: RequestOptions,
  ): Promise<InspectedRexBlock | null> {
    const paneId = toRexPaneId(block.id, block.host);
    const startWriteEpoch = this.blocks.blockStates.writeEpochOf(paneId);
    const notFound = { hit: false };

    const [procRaw, pwd, titleRaw, progStatusRaw] = await Promise.all([
      this.blockCallJson(block.host, block.sessionId, block.id, "process", options, notFound),
      this.blockCallPwd(block.host, block.sessionId, block.id, options, notFound),
      this.blockCallTitle(block.host, block.sessionId, block.id, options, notFound),
      this.blockCallJson(block.host, block.sessionId, block.id, "program_status", options, notFound),
    ]);
    if (notFound.hit) return null;

    const proc = parseProcessPayload(paneId, procRaw, pwd);
    if (!block.host) {
      await this.enrichLocalProcess(proc, procRaw);
    }
    const progStatusRecords = extractProgramStatusRecordsMap(progStatusRaw);
    const progStatus = parseProgramStatusPayload([...progStatusRecords.values()]);
    const probes = this.config.getProbes();
    const agentKind = detectRexAgentKind(proc, progStatus?.app, probes);

    let agentSession: AgentSessionInfo | null = null;
    if (agentKind) {
      agentSession = await this.resolveBlockSessionRef(block, agentKind, proc, options);
    }

    return this.buildInspectedBlock(
      {
        block,
        pwd,
        titleRaw,
        progStatusRecords,
        progStatus,
        proc,
        agentKind,
        agentSession,
        processGeneration: null,
      },
      startWriteEpoch,
    );
  }

  /**
   * Incrementally patch a single block's cached inspection state directly from a Rex push event payload
   * (zero `rex` CLI subprocesses; preserves local `/proc`/ps-table enrichment and Layers 1-3 session resolution).
   */
  async applyBlockEvent(
    state: RexBlockInspectState,
    event: ParsedRexEvent,
    _options: RequestOptions,
  ): Promise<RexBlockEventPatchResult> {
    const paneId = toRexPaneId(state.block.id, state.block.host);
    const startWriteEpoch = this.blocks.blockStates.writeEpochOf(paneId);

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
      const probes = this.config.getProbes();
      const nextAgentKind = detectRexAgentKind(state.proc, nextProgStatus?.app, probes);
      let nextAgentSession = state.agentSession;
      if (!nextAgentKind) {
        nextAgentSession = null;
      } else if (nextAgentKind !== state.agentKind) {
        nextAgentSession = await this.resolveLocalBlockSessionRef(state.block, nextAgentKind, state.proc);
      }
      const nextState: RexBlockInspectState = {
        ...state,
        progStatusRecords: nextRecords,
        progStatus: nextProgStatus,
        agentKind: nextAgentKind,
        agentSession: nextAgentSession,
      };
      return { kind: "patched", inspected: this.buildInspectedBlock(nextState, startWriteEpoch) };
    }

    if (event.kind === "block_title_changed") {
      const nextState: RexBlockInspectState = {
        ...state,
        titleRaw: event.title,
      };
      return { kind: "patched", inspected: this.buildInspectedBlock(nextState, startWriteEpoch) };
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
      return { kind: "patched", inspected: this.buildInspectedBlock(nextState, startWriteEpoch) };
    }

    if (event.kind === "block_label_changed") {
      this.blocks.customNames.delete(paneId);
      this.blocks.customNameBaseLabel.delete(paneId);
      const nextState: RexBlockInspectState = {
        ...state,
        block: { ...state.block, label: event.label },
      };
      return { kind: "patched", inspected: this.buildInspectedBlock(nextState, startWriteEpoch) };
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
        await this.enrichLocalProcess(nextProc, event.payload);
      }

      const nextRecords = new Map(state.progStatusRecords);
      let nextProgStatus = state.progStatus;
      const probes = this.config.getProbes();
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
        this.blocks.liveResumePidByBlock.delete(paneId);
      }
      let nextAgentSession: AgentSessionInfo | null = null;
      if (nextAgentKind) {
        if (nextAgentKind === state.agentKind && nextFgPid === prevFgPid && state.agentSession !== null) {
          nextAgentSession = state.agentSession;
        } else {
          // Resolve via Layers 1-3 (hook / argv / PID probe, zero `rex` CLI calls); OSC 7577 resume changes
          // are announced separately by Rex via `program_resume_changed`.
          nextAgentSession = await this.resolveLocalBlockSessionRef(state.block, nextAgentKind, nextProc);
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
      };
      return { kind: "patched", inspected: this.buildInspectedBlock(nextState, startWriteEpoch) };
    }

    if (event.kind === "block_child_exited") {
      const nextProc: PaneProcessInfo = {
        ...state.proc,
        foreground_process_group_id: null,
        foreground_processes: [],
      };
      this.blocks.pendingLaunches.delete(paneId);
      this.blocks.liveResumePidByBlock.delete(paneId);
      const nextState: RexBlockInspectState = {
        ...state,
        proc: nextProc,
        progStatusRecords: new Map(),
        progStatus: null,
        agentKind: null,
        agentSession: null,
      };
      return { kind: "patched", inspected: this.buildInspectedBlock(nextState, startWriteEpoch) };
    }

    return { kind: "refresh", scope: "all" };
  }

  /**
   * Narrow targeted single-block refresh: fetches only the requested `rex block call` fields instead of
   * scanning every session/window/block on the host (or all 4-5 methods when only one field changed).
   * Returns `null` if the block was not found so the caller falls back to a full host reconcile.
   */
  async refreshBlockState(
    state: RexBlockInspectState,
    scopes: ReadonlySet<RexBlockRefreshScope>,
    options: RequestOptions,
  ): Promise<InspectedRexBlock | null> {
    if (scopes.has("all")) {
      return this.inspectBlockForRefresh(state.block, options);
    }

    const { block } = state;
    const paneId = toRexPaneId(block.id, block.host);
    const startWriteEpoch = this.blocks.blockStates.writeEpochOf(paneId);
    const notFound = { hit: false };

    const needProcess = scopes.has("process");
    const needPwd = scopes.has("pwd");
    const needTitle = scopes.has("title");
    const needProgStatus = scopes.has("program_status");
    const needResume = scopes.has("program_resume");

    const [procRaw, pwdRes, titleRes, progStatusRaw] = await Promise.all([
      needProcess ? this.blockCallJson(block.host, block.sessionId, block.id, "process", options, notFound) : Promise.resolve(undefined),
      needPwd ? this.blockCallPwd(block.host, block.sessionId, block.id, options, notFound) : Promise.resolve(undefined),
      needTitle ? this.blockCallTitle(block.host, block.sessionId, block.id, options, notFound) : Promise.resolve(undefined),
      needProgStatus ? this.blockCallJson(block.host, block.sessionId, block.id, "program_status", options, notFound) : Promise.resolve(undefined),
    ]);
    if (notFound.hit) return null;

    const nextPwd = needPwd ? (pwdRes ?? null) : state.pwd;
    const nextTitle = needTitle ? (titleRes ?? null) : state.titleRaw;

    let nextProc = state.proc;
    if (needProcess) {
      nextProc = parseProcessPayload(paneId, procRaw, nextPwd);
      if (!block.host) {
        await this.enrichLocalProcess(nextProc, procRaw);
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

    const nextProgStatusRecords = needProgStatus
      ? extractProgramStatusRecordsMap(progStatusRaw)
      : new Map(state.progStatusRecords);
    let nextProgStatus = needProgStatus
      ? parseProgramStatusPayload([...nextProgStatusRecords.values()])
      : state.progStatus;

    const probes = this.config.getProbes();
    if (needProcess && isPlainShellForeground(nextProc)) {
      nextProgStatusRecords.clear();
      nextProgStatus = null;
    }
    const nextAgentKind = detectRexAgentKind(nextProc, nextProgStatus?.app, probes);

    const prevFgPid = state.proc.foreground_processes[0]?.pid ?? null;
    const nextFgPid = nextProc.foreground_processes[0]?.pid ?? null;
    if (!nextAgentKind || (needProcess && nextFgPid !== prevFgPid)) {
      this.blocks.liveResumePidByBlock.delete(paneId);
    }
    let nextAgentSession = state.agentSession;
    if (!nextAgentKind) {
      nextAgentSession = null;
    } else if (needResume || nextAgentKind !== state.agentKind || (needProcess && nextFgPid !== prevFgPid)) {
      nextAgentSession = await this.resolveBlockSessionRef(block, nextAgentKind, nextProc, options, {
        explicitResumeEvent: needResume,
      });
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
    };
    return this.buildInspectedBlock(nextState, startWriteEpoch);
  }

  /** Query `com.superlogical.terminal.input_mode` (`echo`, `canonical`, `signals`); `null` when unsupported (e.g. Windows). */
  async inspectInputMode(
    block: Pick<RawRexBlock, "host" | "sessionId" | "id">,
    options: RequestOptions,
  ): Promise<RexInputMode | null> {
    const raw = await this.blockCallJson(block.host, block.sessionId, block.id, "input_mode", options);
    return parseRexInputModePayload(raw);
  }

  /** Query `com.superlogical.terminal.modes` (`screen: primary|alternate`, `bracketed_paste`); `null` when unsupported. */
  async inspectTerminalModes(
    block: Pick<RawRexBlock, "host" | "sessionId" | "id">,
    options: RequestOptions,
  ): Promise<RexTerminalModes | null> {
    const raw = await this.blockCallJson(block.host, block.sessionId, block.id, "modes", options);
    return parseRexModesPayload(raw);
  }

  /** Query `input_mode` and `modes` in parallel right before automated writes. */
  async inspectWriteState(
    block: Pick<RawRexBlock, "host" | "sessionId" | "id">,
    options: RequestOptions,
  ): Promise<{ inputMode: RexInputMode | null; modes: RexTerminalModes | null }> {
    const [inputMode, modes] = await Promise.all([
      this.inspectInputMode(block, options),
      this.inspectTerminalModes(block, options),
    ]);
    return { inputMode, modes };
  }

  /** Query `com.superlogical.terminal.size` (`columns`, `rows`) for `source: "visible"` viewport slicing; `null` when unsupported. */
  async inspectBlockSize(
    block: Pick<RawRexBlock, "host" | "sessionId" | "id">,
    options: RequestOptions,
  ): Promise<RexTerminalSize | null> {
    const raw = await this.blockCallJson(block.host, block.sessionId, block.id, "size", options);
    return parseRexSizePayload(raw);
  }

  /** Live, uncached foreground process and OSC 7501 status check performed immediately before prompt writes. */
  async inspectLiveForeground(
    block: RawRexBlock,
    options: RequestOptions,
  ): Promise<{ proc: PaneProcessInfo; agentKind: string | null; status: AgentStatus }> {
    const paneId = toRexPaneId(block.id, block.host);
    const [procRaw, progStatusRaw] = await Promise.all([
      this.blockCallJson(block.host, block.sessionId, block.id, "process", options),
      this.blockCallJson(block.host, block.sessionId, block.id, "program_status", options),
    ]);
    const proc = parseProcessPayload(paneId, procRaw, null);
    if (!block.host) {
      await this.enrichLocalProcess(proc, procRaw, { skipTty: true });
    }
    const progStatus = parseProgramStatusPayload(progStatusRaw);
    const probes = this.config.getProbes();
    const agentKind = detectRexAgentKind(proc, progStatus?.app, probes);
    const status: AgentStatus = agentKind !== null ? mapRexProgramStatus(progStatus) : "unknown";
    return { proc, agentKind, status };
  }

  /** Layers 1-3 session resolution only (hook / argv / local PID probe) — never spawns a `rex` CLI subprocess. */
  private resolveLocalBlockSessionRef(
    block: RawRexBlock,
    agentKind: string,
    proc: PaneProcessInfo,
  ): Promise<AgentSessionInfo | null> {
    const fgProc = proc.foreground_processes[0];
    return resolveLayeredSessionRef({
      agentKind,
      argvSourcePrefix: "rex",
      isLocal: !block.host,
      readHook: (livePids) => readRexSessionHook(block.id, agentKind, this.config.hookOpts, livePids),
      foregroundArgv: fgProc?.argv,
      proc,
      pidContext: { home: this.config.hookOpts.home, env: this.config.hookOpts.env },
      probes: this.config.getProbes(),
    });
  }

  private async resolveBlockSessionRef(
    block: RawRexBlock,
    agentKind: string,
    proc: PaneProcessInfo,
    options: RequestOptions,
    behavior: { explicitResumeEvent?: boolean } = {},
  ): Promise<AgentSessionInfo | null> {
    const fgProc = proc.foreground_processes[0];
    const paneId = toRexPaneId(block.id, block.host);
    const fgPid = fgProc?.pid ?? proc.foreground_process_group_id ?? null;
    return resolveLayeredSessionRef({
      agentKind,
      argvSourcePrefix: "rex",
      isLocal: !block.host,
      readHook: (livePids) => readRexSessionHook(block.id, agentKind, this.config.hookOpts, livePids),
      readLiveResume: async (livePids) => {
        // Native OSC 7577 `program_resume_records` (works for both local and remote Rex using Rex's own `proc` PIDs).
        const resumeRaw = await this.blockCallJson(block.host, block.sessionId, block.id, "program_resume_records", options);
        if (resumeRaw === null) return { kind: "absent" };
        const probes = this.config.getProbes();
        const matches: Array<{ chosen: boolean; info: AgentSessionInfo }> = [];
        for (const rec of extractResumeRecords(resumeRaw)) {
          if (rec.program) {
            const recKind = probes.mapAppHint(rec.program);
            if (recKind && recKind !== agentKind && probes.entries.some((entry) => entry.kind === recKind)) {
              continue;
            }
          }
          // Reject stale records whose owner PID does not belong to the live foreground job.
          if (rec.ownerPid !== null && livePids !== null && !livePids.has(rec.ownerPid)) {
            continue;
          }
          const ref = extractSessionRefFromArgv(agentKind, rec.argv);
          if (!ref) continue;
          matches.push({
            chosen: rec.chosen,
            info: { source: `rex:resume:${agentKind}`, agent: agentKind, ...ref },
          });
        }
        if (matches.length === 0) {
          if (fgPid !== null && (behavior.explicitResumeEvent || this.blocks.liveResumePidByBlock.get(paneId) === fgPid)) {
            if (behavior.explicitResumeEvent) this.blocks.liveResumePidByBlock.set(paneId, fgPid);
            return { kind: "cleared" };
          }
          return { kind: "absent" };
        }
        const chosen = matches.filter((m) => m.chosen);
        const pool = chosen.length > 0 ? chosen : matches;
        const first = pool[0]!.info;
        for (let i = 1; i < pool.length; i++) {
          const other = pool[i]!.info;
          if (other.kind !== first.kind || other.value !== first.value) {
            return { kind: "ambiguous" };
          }
        }
        if (fgPid !== null) this.blocks.liveResumePidByBlock.set(paneId, fgPid);
        return { kind: "ref", info: first };
      },
      liveResumeLocalOnly: false,
      foregroundArgv: fgProc?.argv,
      proc,
      pidContext: { home: this.config.hookOpts.home, env: this.config.hookOpts.env },
      probes: this.config.getProbes(),
    });
  }

  async resolveBlockTarget(paneId: string, options: RequestOptions, fresh = false): Promise<RawRexBlock> {
    const target = parseRexPaneTarget(paneId);
    if (!target) throw new BackendError("pane_not_found", `Invalid Rex pane_id: ${paneId}`);
    if (!fresh) {
      const cached = this.snapshots.freshHostSnapshot(target.host ?? "");
      if (cached) {
        const hit = cached.blocks.find((b) => b.id === target.id);
        if (hit) return hit;
      }
    }
    const blocks = await this.snapshots.rawListBlocksFor(target.host, options, { throwOnRemoteError: fresh });
    const match = blocks.find((b) => b.id === target.id);
    if (!match) throw new BackendError("pane_not_found", `Rex block not found: ${paneId}`);
    return match;
  }

  private async blockCallJson(
    host: string | null,
    sessionId: string,
    blockId: string,
    method: string,
    options: RequestOptions,
    notFound?: { hit: boolean },
  ): Promise<unknown> {
    try {
      const { stdout } = await this.transport.runServerFor(host, ["block", "call", "-s", sessionId, "-b", blockId, method], {
        signal: options.signal,
      });
      return parseJsonSafe(stdout);
    } catch (error) {
      if (isAbortedOrRetiredError(error)) throw error;
      if (notFound && isRexBlockNotFoundError(error)) notFound.hit = true;
      return null;
    }
  }

  private async blockCallPwd(
    host: string | null,
    sessionId: string,
    blockId: string,
    options: RequestOptions,
    notFound?: { hit: boolean },
  ): Promise<string | null> {
    try {
      const { stdout } = await this.transport.runServerFor(host, ["block", "call", "-s", sessionId, "-b", blockId, "pwd"], {
        signal: options.signal,
      });
      const trimmed = stdout.trim();
      if (!trimmed) return null;
      const parsed = parseJsonSafe(trimmed);
      if (typeof parsed === "string") return parseRexFileUrl(parsed);
      const obj = asRecord(parsed);
      if (obj) return parseRexFileUrl(asString(obj.pwd) ?? asString(obj.url) ?? asString(obj.path));
      return parseRexFileUrl(trimmed);
    } catch (error) {
      if (isAbortedOrRetiredError(error)) throw error;
      if (notFound && isRexBlockNotFoundError(error)) notFound.hit = true;
      return null;
    }
  }

  private async blockCallTitle(
    host: string | null,
    sessionId: string,
    blockId: string,
    options: RequestOptions,
    notFound?: { hit: boolean },
  ): Promise<string | null> {
    try {
      const { stdout } = await this.transport.runServerFor(host, ["block", "call", "-s", sessionId, "-b", blockId, "title"], {
        signal: options.signal,
      });
      const trimmed = stdout.trim();
      if (!trimmed) return null;
      const parsed = parseJsonSafe(trimmed);
      if (typeof parsed === "string") return parsed.trim() || null;
      const obj = asRecord(parsed);
      if (obj) return asString(obj.title)?.trim() || null;
      return trimmed;
    } catch (error) {
      if (isAbortedOrRetiredError(error)) throw error;
      if (notFound && isRexBlockNotFoundError(error)) notFound.hit = true;
      return null;
    }
  }

  private async enrichLocalProcess(
    proc: PaneProcessInfo,
    procRaw: unknown,
    options: { skipTty?: boolean } = {},
  ): Promise<void> {
    const fg = proc.foreground_processes[0];
    const rawObj = asRecord(procRaw);
    const fgRaw = asRecord(rawObj?.foreground) ?? asRecord(rawObj?.foreground_process);
    const hasExplicitMultiArgv = Array.isArray(fgRaw?.argv) && fgRaw.argv.length > 1;
    const needArgv = Boolean(fg && !hasExplicitMultiArgv);
    const needTty = !options.skipTty && !proc.tty;
    if (!needArgv && !needTty) return;

    const ttyCandidates: number[] = [];
    if (needTty) {
      for (const candidate of [fg?.pid, proc.foreground_process_group_id, proc.shell_pid]) {
        if (typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate > 0 && !ttyCandidates.includes(candidate)) {
          ttyCandidates.push(candidate);
        }
      }
    }

    const [fullArgv, primaryTty] = await Promise.all([
      needArgv && fg ? this.config.readProcArgv(fg.pid).catch(() => null) : Promise.resolve(null),
      ttyCandidates[0] !== undefined ? this.config.readProcTty(ttyCandidates[0]).catch(() => null) : Promise.resolve(null),
    ]);

    if (fg && fullArgv && fullArgv.length > 0) {
      const currentLen = fg.argv?.length ?? 0;
      if (currentLen <= 1 || fullArgv.length > currentLen) {
        fg.argv = fullArgv;
        fg.argv0 = fullArgv[0] ?? fg.argv0;
        fg.cmdline = fullArgv.join(" ");
      }
    }

    if (needTty) {
      let resolvedTty = canonicalTtyDevicePath(primaryTty);
      if (!resolvedTty) {
        for (let i = 1; i < ttyCandidates.length; i++) {
          const fallback = await this.config.readProcTty(ttyCandidates[i]!).catch(() => null);
          resolvedTty = canonicalTtyDevicePath(fallback);
          if (resolvedTty) break;
        }
      }
      if (resolvedTty) {
        proc.tty = resolvedTty;
      }
    }
  }
}
