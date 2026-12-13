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
import { MAX_REMOTE_STALE_FAILURES } from "./transport.js";
import type { RexBlockRegistry, RexCoreConfig, RexTransport } from "./core.js";
import type { RexBlockInspectOptions, RexHostSnapshots } from "./snapshot.js";

type BlockCallResult<T> =
  | { status: "ok"; value: T }
  | { status: "unsupported" }
  | { status: "not_found"; error: unknown }
  | { status: "failed"; error: unknown };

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

export function isRexMethodNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { stderr?: unknown; message?: unknown };
  const msg = `${typeof e.stderr === "string" ? e.stderr : ""} ${typeof e.message === "string" ? e.message : ""}`.toLowerCase();
  return (
    msg.includes("method_not_found") ||
    msg.includes("no handler for method") ||
    msg.includes("unknown block method")
  );
}

export function isRexBlockNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if (isRexMethodNotFoundError(error)) return false;
  const e = error as { code?: unknown; status?: unknown; stderr?: unknown; message?: unknown };
  const msg = `${typeof e.stderr === "string" ? e.stderr : ""} ${typeof e.message === "string" ? e.message : ""}`.toLowerCase();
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
      const snap = this.snapshots.cachedHostSnapshotForOverview(target.host);
      if (snap) {
        const hit = snap.processByPaneId.get(paneId);
        if (hit) {
          return { type: "pane_process_info", process_info: hit };
        }
      }
    }
    const block = await this.resolveBlockTarget(paneId, options, !cached);
    const [procRes, pwdRes] = await Promise.all([
      this.blockCallJsonResult(block.host, block.sessionId, block.id, "process", options),
      this.blockCallPwdResult(block.host, block.sessionId, block.id, options),
    ]);
    if (procRes.status === "not_found" || pwdRes.status === "not_found") {
      throw new BackendError("pane_not_found", `Rex block not found: ${paneId}`);
    }
    if (procRes.status === "failed") {
      throw procRes.error;
    }
    const procRaw = procRes.status === "ok" ? procRes.value : null;
    const pwd = pwdRes.status === "ok" ? pwdRes.value : null;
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
        const snap = this.snapshots.cachedHostSnapshotForOverview(target.host);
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
      const procRes = await this.blockCallJsonResult(block.host, block.sessionId, block.id, "process", options);
      if (procRes.status === "not_found") {
        throw new BackendError("pane_not_found", `Rex block not found: ${paneId}`);
      }
      if (procRes.status === "failed") {
        throw procRes.error;
      }
      const proc = parseProcessPayload(
        toRexPaneId(block.id, block.host),
        procRes.status === "ok" ? procRes.value : null,
        null,
      );
      if (!cached && proc.foreground_unknown) {
        throw new BackendError("unavailable", `Could not verify foreground process identity for Rex pane ${paneId}`);
      }
      return buildRemoteProcessIdentity({
        host: target.host,
        pid: proc.foreground_process_group_id ?? (cached ? proc.shell_pid : null) ?? null,
        tty: proc.tty ?? null,
        unsupportedReason: "Rex remote process API does not expose a process start-time or instance identity",
      });
    }
    const { process_info: proc } = await this.paneProcessInfo(paneId, options, cached);
    if (!cached && proc.foreground_unknown) {
      throw new BackendError("unavailable", `Could not verify foreground process identity for Rex pane ${paneId}`);
    }
    const pid = proc.foreground_process_group_id ?? (cached ? proc.shell_pid : null) ?? null;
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
      ...(state.stale ? { stale: true } : {}),
    };

    if (agentKind !== null) {
      this.blocks.pendingLaunches.delete(paneId);
    }
    const rawPending = this.blocks.pendingLaunches.get(paneId);
    let pendingLaunch: typeof rawPending;
    if (rawPending && this.config.now() - rawPending.startedAt < 60_000) {
      pendingLaunch = rawPending;
    } else if (rawPending) {
      this.blocks.pendingLaunches.delete(paneId);
    }

    const seqState = this.blocks.blockStates.observe(paneId, status, startWriteEpoch, { stale: Boolean(state.stale) });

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
          ...(state.stale ? { stale: true } : {}),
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
            ...(state.stale ? { stale: true } : {}),
          }
        : null;

    return { pane, agent, proc, state };
  }

  private stalePreservationCheck(
    prevState: RexBlockInspectState | undefined,
    hostFailures = 0,
  ): { canPreserve: boolean; withinAge: boolean; nextFailures: number; origin: number } {
    const prevFailures = Math.max(prevState?.consecutiveFailures ?? 0, hostFailures);
    const nextFailures = prevFailures + 1;
    const nowMs = this.config.now();
    const origin = prevState?.lastFreshAt ?? 0;
    const maxAge = this.config.remoteMaxStaleMs;
    const age = origin > 0 ? nowMs - origin : Number.POSITIVE_INFINITY;
    const withinAge = Boolean(prevState) && maxAge > 0 && age >= 0 && age < maxAge;
    const canPreserve = withinAge && nextFailures < MAX_REMOTE_STALE_FAILURES;
    return { canPreserve, withinAge, nextFailures, origin };
  }

  async inspectBlock(
    block: RawRexBlock,
    options: RequestOptions,
    inspectOptions: RexBlockInspectOptions = {},
  ): Promise<InspectedRexBlock | null> {
    const paneId = toRexPaneId(block.id, block.host);
    const startWriteEpoch = this.blocks.blockStates.writeEpochOf(paneId);

    const [procRes, pwdRes, titleRes, progStatusRes] = await Promise.all([
      this.blockCallJsonResult(block.host, block.sessionId, block.id, "process", options),
      this.blockCallPwdResult(block.host, block.sessionId, block.id, options),
      this.blockCallTitleResult(block.host, block.sessionId, block.id, options),
      this.blockCallJsonResult(block.host, block.sessionId, block.id, "program_status", options),
    ]);

    if (
      procRes.status === "not_found" ||
      pwdRes.status === "not_found" ||
      titleRes.status === "not_found" ||
      progStatusRes.status === "not_found"
    ) {
      return null;
    }

    const nowMs = this.config.now();

    if (inspectOptions.live) {
      if (procRes.status === "failed") throw procRes.error;
      if (progStatusRes.status === "failed") throw progStatusRes.error;
      const procRaw = procRes.status === "ok" ? procRes.value : null;
      const pwd = pwdRes.status === "ok" ? pwdRes.value : null;
      const titleRaw = titleRes.status === "ok" ? titleRes.value : null;
      const progStatusRaw = progStatusRes.status === "ok" ? progStatusRes.value : null;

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
          stale: false,
          lastFreshAt: nowMs,
          consecutiveFailures: 0,
        },
        startWriteEpoch,
      );
    }

    const prevState = inspectOptions.prevState;
    const { canPreserve, withinAge, nextFailures, origin } = this.stalePreservationCheck(
      prevState,
      inspectOptions.hostFailures ?? 0,
    );

    const pwd =
      pwdRes.status === "ok"
        ? pwdRes.value
        : pwdRes.status === "failed" && withinAge && prevState
          ? prevState.pwd
          : null;
    const titleRaw =
      titleRes.status === "ok"
        ? titleRes.value
        : titleRes.status === "failed" && withinAge && prevState
          ? prevState.titleRaw
          : null;

    if (procRes.status === "failed") {
      if (canPreserve && prevState) {
        return this.buildInspectedBlock(
          {
            ...prevState,
            block,
            pwd,
            titleRaw,
            stale: true,
            lastFreshAt: origin,
            consecutiveFailures: nextFailures,
          },
          startWriteEpoch,
        );
      }
      const proc = parseProcessPayload(paneId, null, pwd);
      return this.buildInspectedBlock(
        {
          block,
          pwd,
          titleRaw,
          progStatusRecords: new Map(),
          progStatus: null,
          proc,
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

    const procRaw = procRes.status === "ok" ? procRes.value : null;
    const proc = parseProcessPayload(paneId, procRaw, pwd);
    if (!block.host) {
      await this.enrichLocalProcess(proc, procRaw);
    }
    const probes = this.config.getProbes();

    if (progStatusRes.status === "failed") {
      const confirmedChildExited =
        procRes.status === "ok" &&
        proc.foreground_processes.length === 0 &&
        asRecord(procRaw)?.last_exit != null;
      if (isPlainShellForeground(proc) || confirmedChildExited) {
        return this.buildInspectedBlock(
          {
            block,
            pwd,
            titleRaw,
            progStatusRecords: new Map(),
            progStatus: null,
            proc,
            agentKind: null,
            agentSession: null,
            processGeneration: null,
            stale: false,
            lastFreshAt: nowMs,
            consecutiveFailures: 0,
          },
          startWriteEpoch,
        );
      }
      const detectedFromProc = probes.detectFromProcess(proc);
      const kindConflict = Boolean(detectedFromProc && prevState?.agentKind && detectedFromProc !== prevState.agentKind);
      if (canPreserve && prevState && !kindConflict) {
        const progStatusRecords = new Map(prevState.progStatusRecords);
        const progStatus = prevState.progStatus;
        const agentKind = detectRexAgentKind(proc, progStatus?.app, probes);
        let agentSession: AgentSessionInfo | null = null;
        if (agentKind) {
          agentSession = await this.resolveBlockSessionRef(block, agentKind, proc, options, prevState);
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
            stale: true,
            lastFreshAt: origin,
            consecutiveFailures: nextFailures,
          },
          startWriteEpoch,
        );
      }
      const agentKind = detectRexAgentKind(proc, null, probes);
      let agentSession: AgentSessionInfo | null = null;
      if (agentKind) {
        agentSession = await this.resolveBlockSessionRef(block, agentKind, proc, options, prevState);
      }
      return this.buildInspectedBlock(
        {
          block,
          pwd,
          titleRaw,
          progStatusRecords: new Map(),
          progStatus: null,
          proc,
          agentKind,
          agentSession,
          processGeneration: null,
          stale: false,
          lastFreshAt: kindConflict ? nowMs : 0,
          consecutiveFailures: kindConflict ? 0 : nextFailures,
        },
        startWriteEpoch,
      );
    }

    const progStatusRaw = progStatusRes.status === "ok" ? progStatusRes.value : null;
    const progStatusRecords = extractProgramStatusRecordsMap(progStatusRaw);
    const progStatus = parseProgramStatusPayload([...progStatusRecords.values()]);
    const agentKind = detectRexAgentKind(proc, progStatus?.app, probes);

    let agentSession: AgentSessionInfo | null = null;
    if (agentKind) {
      agentSession = await this.resolveBlockSessionRef(block, agentKind, proc, options, prevState);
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
        stale: false,
        lastFreshAt: nowMs,
        consecutiveFailures: 0,
      },
      startWriteEpoch,
    );
  }

  /** Targeted single-block full inspect that returns `null` when the block no longer exists. */
  async inspectBlockForRefresh(
    block: RawRexBlock,
    options: RequestOptions,
    prevState?: RexBlockInspectState,
  ): Promise<InspectedRexBlock | null> {
    return this.inspectBlock(block, options, { prevState });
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
        stale: false,
        lastFreshAt: this.config.now(),
        consecutiveFailures: 0,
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
        stale: false,
        lastFreshAt: this.config.now(),
        consecutiveFailures: 0,
      };
      return { kind: "patched", inspected: this.buildInspectedBlock(nextState, startWriteEpoch) };
    }

    if (event.kind === "block_child_exited") {
      const nextProc: PaneProcessInfo = {
        pane_id: state.proc.pane_id,
        shell_pid: state.proc.shell_pid,
        foreground_process_group_id: null,
        tty: state.proc.tty,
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
        stale: false,
        lastFreshAt: this.config.now(),
        consecutiveFailures: 0,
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
      return this.inspectBlockForRefresh(state.block, options, state);
    }

    const { block } = state;
    const paneId = toRexPaneId(block.id, block.host);
    const startWriteEpoch = this.blocks.blockStates.writeEpochOf(paneId);

    const needProcess = scopes.has("process");
    const needPwd = scopes.has("pwd");
    const needTitle = scopes.has("title");
    const needProgStatus = scopes.has("program_status");
    const needResume = scopes.has("program_resume");

    const [procRes, pwdRes, titleRes, progStatusRes] = await Promise.all([
      needProcess ? this.blockCallJsonResult(block.host, block.sessionId, block.id, "process", options) : Promise.resolve(undefined),
      needPwd ? this.blockCallPwdResult(block.host, block.sessionId, block.id, options) : Promise.resolve(undefined),
      needTitle ? this.blockCallTitleResult(block.host, block.sessionId, block.id, options) : Promise.resolve(undefined),
      needProgStatus ? this.blockCallJsonResult(block.host, block.sessionId, block.id, "program_status", options) : Promise.resolve(undefined),
    ]);
    if (
      procRes?.status === "not_found" ||
      pwdRes?.status === "not_found" ||
      titleRes?.status === "not_found" ||
      progStatusRes?.status === "not_found"
    ) {
      return null;
    }

    const nowMs = this.config.now();
    const { canPreserve, nextFailures, origin } = this.stalePreservationCheck(state);

    const nextPwd = needPwd
      ? pwdRes?.status === "ok"
        ? pwdRes.value
        : pwdRes?.status === "failed"
          ? state.pwd
          : null
      : state.pwd;
    const nextTitle = needTitle
      ? titleRes?.status === "ok"
        ? titleRes.value
        : titleRes?.status === "failed"
          ? state.titleRaw
          : null
      : state.titleRaw;

    const procFailed = needProcess && procRes?.status === "failed";
    const progStatusFailed = needProgStatus && progStatusRes?.status === "failed";

    if (procFailed) {
      if (canPreserve) {
        return this.buildInspectedBlock(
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
      return this.buildInspectedBlock(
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
    if (needProcess) {
      const procRaw = procRes?.status === "ok" ? procRes.value : null;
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

    const probes = this.config.getProbes();
    let stale = Boolean(state.stale);
    let lastFreshAt = state.lastFreshAt ?? nowMs;
    let consecutiveFailures = state.consecutiveFailures ?? 0;

    let nextProgStatusRecords: Map<string, Record<string, unknown>>;
    let nextProgStatus: RexBlockInspectState["progStatus"];
    if (needProcess && isPlainShellForeground(nextProc)) {
      nextProgStatusRecords = new Map();
      nextProgStatus = null;
      stale = false;
      lastFreshAt = nowMs;
      consecutiveFailures = 0;
    } else if (progStatusFailed) {
      if (canPreserve) {
        nextProgStatusRecords = new Map(state.progStatusRecords);
        nextProgStatus = state.progStatus;
        stale = true;
        lastFreshAt = origin;
        consecutiveFailures = nextFailures;
      } else {
        nextProgStatusRecords = new Map();
        nextProgStatus = null;
        stale = false;
        lastFreshAt = 0;
        consecutiveFailures = nextFailures;
      }
    } else if (needProgStatus) {
      nextProgStatusRecords = extractProgramStatusRecordsMap(progStatusRes?.status === "ok" ? progStatusRes.value : null);
      nextProgStatus = parseProgramStatusPayload([...nextProgStatusRecords.values()]);
      stale = false;
      lastFreshAt = nowMs;
      consecutiveFailures = 0;
    } else {
      nextProgStatusRecords = new Map(state.progStatusRecords);
      nextProgStatus = state.progStatus;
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
      this.blocks.liveResumePidByBlock.delete(paneId);
    }
    let nextAgentSession = state.agentSession;
    if (!nextAgentKind) {
      nextAgentSession = null;
    } else if (needResume || nextAgentKind !== state.agentKind || (needProcess && nextFgPid !== prevFgPid)) {
      nextAgentSession = await this.resolveBlockSessionRef(block, nextAgentKind, nextProc, options, state, {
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
      stale,
      lastFreshAt,
      consecutiveFailures,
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

  /** Live, uncached foreground process group check performed immediately before guarded text writes. */
  async inspectLiveForegroundPid(
    block: Pick<RawRexBlock, "host" | "sessionId" | "id">,
    options: RequestOptions,
  ): Promise<number | null> {
    const paneId = toRexPaneId(block.id, block.host);
    const procRes = await this.blockCallJsonResult(block.host, block.sessionId, block.id, "process", options);
    if (procRes.status === "not_found") {
      throw new BackendError("pane_not_found", `Rex block not found: ${paneId}`);
    }
    if (procRes.status === "failed") {
      throw procRes.error;
    }
    const procRaw = procRes.status === "ok" ? procRes.value : null;
    const proc = parseProcessPayload(paneId, procRaw, null);
    return proc.foreground_process_group_id ?? null;
  }

  /** Live, uncached foreground process and OSC 7501 status check performed immediately before prompt writes. */
  async inspectLiveForeground(
    block: RawRexBlock,
    options: RequestOptions,
  ): Promise<{ proc: PaneProcessInfo; agentKind: string | null; status: AgentStatus }> {
    const paneId = toRexPaneId(block.id, block.host);
    const [procRes, progStatusRes] = await Promise.all([
      this.blockCallJsonResult(block.host, block.sessionId, block.id, "process", options),
      this.blockCallJsonResult(block.host, block.sessionId, block.id, "program_status", options),
    ]);
    if (procRes.status === "not_found" || progStatusRes.status === "not_found") {
      throw new BackendError("pane_not_found", `Rex block not found: ${paneId}`);
    }
    if (procRes.status === "failed") {
      throw procRes.error;
    }
    if (progStatusRes.status === "failed") {
      throw progStatusRes.error;
    }
    const procRaw = procRes.status === "ok" ? procRes.value : null;
    const progStatusRaw = progStatusRes.status === "ok" ? progStatusRes.value : null;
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
    prevState?: RexBlockInspectState,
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
        const resumeRes = await this.blockCallJsonResult(
          block.host,
          block.sessionId,
          block.id,
          "program_resume_records",
          options,
        );
        const hostKey = block.host ?? "";
        if (resumeRes.status === "unsupported") {
          this.blocks.hostResumeUnsupported.add(hostKey);
          return { kind: "absent" };
        }
        if (resumeRes.status === "failed") {
          const prevFgPid = prevState?.proc.foreground_processes[0]?.pid ?? null;
          const nextFgPid = fgProc?.pid ?? null;
          if (prevState?.agentSession && prevState.agentKind === agentKind && nextFgPid === prevFgPid) {
            return { kind: "ref", info: prevState.agentSession };
          }
          return { kind: "absent" };
        }
        if (resumeRes.status !== "ok") return { kind: "absent" };
        this.blocks.hostResumeUnsupported.delete(hostKey);
        const probes = this.config.getProbes();
        const matches: Array<{ chosen: boolean; info: AgentSessionInfo }> = [];
        for (const rec of extractResumeRecords(resumeRes.value)) {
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

  private async blockCallJsonResult(
    host: string | null,
    sessionId: string,
    blockId: string,
    method: string,
    options: RequestOptions,
  ): Promise<BlockCallResult<unknown>> {
    try {
      const { stdout } = await this.transport.runServerFor(host, ["block", "call", "-s", sessionId, "-b", blockId, method], {
        signal: options.signal,
      });
      return { status: "ok", value: parseJsonSafe(stdout) };
    } catch (error) {
      if (isAbortedOrRetiredError(error)) throw error;
      if (isRexMethodNotFoundError(error)) return { status: "unsupported" };
      if (isRexBlockNotFoundError(error)) return { status: "not_found", error };
      return { status: "failed", error };
    }
  }

  private async blockCallJson(
    host: string | null,
    sessionId: string,
    blockId: string,
    method: string,
    options: RequestOptions,
  ): Promise<unknown> {
    const res = await this.blockCallJsonResult(host, sessionId, blockId, method, options);
    return res.status === "ok" ? res.value : null;
  }

  private async blockCallPwdResult(
    host: string | null,
    sessionId: string,
    blockId: string,
    options: RequestOptions,
  ): Promise<BlockCallResult<string | null>> {
    try {
      const { stdout } = await this.transport.runServerFor(host, ["block", "call", "-s", sessionId, "-b", blockId, "pwd"], {
        signal: options.signal,
      });
      const trimmed = stdout.trim();
      if (!trimmed) return { status: "ok", value: null };
      const parsed = parseJsonSafe(trimmed);
      if (typeof parsed === "string") return { status: "ok", value: parseRexFileUrl(parsed) };
      const obj = asRecord(parsed);
      if (obj) return { status: "ok", value: parseRexFileUrl(asString(obj.pwd) ?? asString(obj.url) ?? asString(obj.path)) };
      return { status: "ok", value: parseRexFileUrl(trimmed) };
    } catch (error) {
      if (isAbortedOrRetiredError(error)) throw error;
      if (isRexMethodNotFoundError(error)) return { status: "unsupported" };
      if (isRexBlockNotFoundError(error)) return { status: "not_found", error };
      return { status: "failed", error };
    }
  }

  private async blockCallTitleResult(
    host: string | null,
    sessionId: string,
    blockId: string,
    options: RequestOptions,
  ): Promise<BlockCallResult<string | null>> {
    try {
      const { stdout } = await this.transport.runServerFor(host, ["block", "call", "-s", sessionId, "-b", blockId, "title"], {
        signal: options.signal,
      });
      const trimmed = stdout.trim();
      if (!trimmed) return { status: "ok", value: null };
      const parsed = parseJsonSafe(trimmed);
      if (typeof parsed === "string") return { status: "ok", value: parsed.trim() || null };
      const obj = asRecord(parsed);
      if (obj) return { status: "ok", value: asString(obj.title)?.trim() || null };
      return { status: "ok", value: trimmed };
    } catch (error) {
      if (isAbortedOrRetiredError(error)) throw error;
      if (isRexMethodNotFoundError(error)) return { status: "unsupported" };
      if (isRexBlockNotFoundError(error)) return { status: "not_found", error };
      return { status: "failed", error };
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
