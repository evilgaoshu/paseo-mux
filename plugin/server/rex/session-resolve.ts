import { buildLocalProcessIdentity, buildRemoteProcessIdentity } from "../backend/process-identity.js";
import type {
  AgentStatus,
  PaneProcessIdentityResult,
  PaneProcessInfo,
  PaneProcessInfoResult,
} from "../backend/protocol.js";
import { BackendError, type RequestOptions } from "../backend/types.js";
import {
  blockCallJson,
  blockCallJsonResult,
  blockCallPwdResult,
  enrichLocalProcess,
} from "./block-call.js";
import {
  applyRexBlockEvent,
  refreshRexBlockState,
  type RexBlockEventPatchResult,
} from "./block-events.js";
import {
  detectRexAgentKind,
  inspectRexBlock,
  inspectRexBlockForRefresh,
  type InspectedRexBlock,
  type RexBlockInspectDeps,
} from "./block-inspect.js";
import type { RexBlockRegistry, RexCoreConfig, RexTransport } from "./core.js";
import { parseRexPaneTarget, toRexPaneId } from "./ids.js";
import {
  parseRexInputModePayload,
  parseRexModesPayload,
  parseRexSizePayload,
  type RawRexBlock,
  type RexBlockInspectState,
  type RexInputMode,
  type RexTerminalModes,
  type RexTerminalSize,
} from "./parse.js";
import {
  mapRexProgramStatus,
  parseProcessPayload,
  parseProgramStatusPayload,
} from "./parse-inspect.js";
import type { ParsedRexEvent, RexBlockRefreshScope } from "./parse-events.js";
import type { RexBlockInspectOptions, RexHostSnapshots } from "./snapshot.js";

export type { InspectedRexBlock } from "./block-inspect.js";
export type { RexBlockEventPatchResult } from "./block-events.js";

/** Block inspection, process identity and native session resolution of `RexClient`. */
export class RexInspector {
  private readonly config: RexCoreConfig;
  private readonly transport: RexTransport;
  private readonly snapshots: RexHostSnapshots;
  private readonly inspectDeps: RexBlockInspectDeps;

  constructor(deps: {
    config: RexCoreConfig;
    transport: RexTransport;
    snapshots: RexHostSnapshots;
    blocks: RexBlockRegistry;
  }) {
    this.config = deps.config;
    this.transport = deps.transport;
    this.snapshots = deps.snapshots;
    this.inspectDeps = {
      config: deps.config,
      transport: deps.transport,
      blocks: deps.blocks,
    };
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
      blockCallJsonResult(this.transport, block.host, block.sessionId, block.id, "process", options),
      blockCallPwdResult(this.transport, block.host, block.sessionId, block.id, options),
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
      await enrichLocalProcess(this.config, proc, procRaw);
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
      const procRes = await blockCallJsonResult(this.transport, block.host, block.sessionId, block.id, "process", options);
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
    if (cached) {
      const snap = this.snapshots.cachedHostSnapshotForOverview(null);
      if (snap) {
        const hit = snap.processByPaneId.get(paneId);
        if (hit) {
          const pid = hit.foreground_process_group_id ?? hit.shell_pid ?? null;
          return buildLocalProcessIdentity({
            pid,
            tty: hit.tty ?? null,
            cached: true,
            readProcessInstanceId: this.config.readProcessInstanceId,
          });
        }
      }
    }
    const block = await this.resolveBlockTarget(paneId, options, !cached);
    const procRes = await blockCallJsonResult(this.transport, block.host, block.sessionId, block.id, "process", options);
    if (procRes.status === "not_found") {
      throw new BackendError("pane_not_found", `Rex block not found: ${paneId}`);
    }
    if (procRes.status === "failed") {
      throw procRes.error;
    }
    const procRaw = procRes.status === "ok" ? procRes.value : null;
    const proc = parseProcessPayload(toRexPaneId(block.id, block.host), procRaw, null);
    if (!cached && proc.foreground_unknown) {
      throw new BackendError("unavailable", `Could not verify foreground process identity for Rex pane ${paneId}`);
    }
    await enrichLocalProcess(this.config, proc, procRaw, { skipArgv: true });
    const pid = proc.foreground_process_group_id ?? (cached ? proc.shell_pid : null) ?? null;
    return buildLocalProcessIdentity({
      pid,
      tty: proc.tty ?? null,
      cached,
      readProcessInstanceId: this.config.readProcessInstanceId,
    });
  }

  inspectBlock(
    block: RawRexBlock,
    options: RequestOptions,
    inspectOptions: RexBlockInspectOptions = {},
  ): Promise<InspectedRexBlock | null> {
    return inspectRexBlock(this.inspectDeps, block, options, inspectOptions);
  }

  /** Targeted single-block full inspect that returns `null` when the block no longer exists. */
  inspectBlockForRefresh(
    block: RawRexBlock,
    options: RequestOptions,
    prevState?: RexBlockInspectState,
  ): Promise<InspectedRexBlock | null> {
    return inspectRexBlockForRefresh(this.inspectDeps, block, options, prevState);
  }

  /**
   * Incrementally patch a single block's cached inspection state directly from a Rex push event payload
   * (zero `rex` CLI subprocesses; preserves local `/proc`/ps-table enrichment and Layers 1-3 session resolution).
   */
  applyBlockEvent(
    state: RexBlockInspectState,
    event: ParsedRexEvent,
    options: RequestOptions,
  ): Promise<RexBlockEventPatchResult> {
    return applyRexBlockEvent(this.inspectDeps, state, event, options);
  }

  /**
   * Narrow targeted single-block refresh: fetches only the requested `rex block call` fields instead of
   * scanning every session/window/block on the host (or all 4-5 methods when only one field changed).
   * Returns `null` if the block was not found so the caller falls back to a full host reconcile.
   */
  refreshBlockState(
    state: RexBlockInspectState,
    scopes: ReadonlySet<RexBlockRefreshScope>,
    options: RequestOptions,
  ): Promise<InspectedRexBlock | null> {
    return refreshRexBlockState(this.inspectDeps, state, scopes, options);
  }

  /** Query `com.superlogical.terminal.input_mode` (`echo`, `canonical`, `signals`); `null` when unsupported (e.g. Windows). */
  async inspectInputMode(
    block: Pick<RawRexBlock, "host" | "sessionId" | "id">,
    options: RequestOptions,
  ): Promise<RexInputMode | null> {
    const raw = await blockCallJson(this.transport, block.host, block.sessionId, block.id, "input_mode", options);
    return parseRexInputModePayload(raw);
  }

  /** Query `com.superlogical.terminal.modes` (`screen: primary|alternate`, `bracketed_paste`); `null` when unsupported. */
  async inspectTerminalModes(
    block: Pick<RawRexBlock, "host" | "sessionId" | "id">,
    options: RequestOptions,
  ): Promise<RexTerminalModes | null> {
    const raw = await blockCallJson(this.transport, block.host, block.sessionId, block.id, "modes", options);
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
    const raw = await blockCallJson(this.transport, block.host, block.sessionId, block.id, "size", options);
    return parseRexSizePayload(raw);
  }

  /** Live, uncached foreground process payload check (`block call process` only, without `program_status` or `ps` argv scan). */
  async inspectLiveForegroundProcess(
    block: Pick<RawRexBlock, "host" | "sessionId" | "id">,
    options: RequestOptions,
  ): Promise<PaneProcessInfo> {
    const paneId = toRexPaneId(block.id, block.host);
    const procRes = await blockCallJsonResult(this.transport, block.host, block.sessionId, block.id, "process", options);
    if (procRes.status === "not_found") {
      throw new BackendError("pane_not_found", `Rex block not found: ${paneId}`);
    }
    if (procRes.status === "failed") {
      throw procRes.error;
    }
    return parseProcessPayload(paneId, procRes.status === "ok" ? procRes.value : null, null);
  }

  /** Live, uncached foreground process group check performed immediately before guarded text writes. */
  async inspectLiveForegroundPid(
    block: Pick<RawRexBlock, "host" | "sessionId" | "id">,
    options: RequestOptions,
  ): Promise<number | null> {
    const proc = await this.inspectLiveForegroundProcess(block, options);
    return proc.foreground_process_group_id ?? null;
  }

  /** Live, uncached foreground process and OSC 7501 status check performed immediately before prompt writes. */
  async inspectLiveForeground(
    block: RawRexBlock,
    options: RequestOptions,
  ): Promise<{ proc: PaneProcessInfo; agentKind: string | null; status: AgentStatus }> {
    const paneId = toRexPaneId(block.id, block.host);
    const [procRes, progStatusRes] = await Promise.all([
      blockCallJsonResult(this.transport, block.host, block.sessionId, block.id, "process", options),
      blockCallJsonResult(this.transport, block.host, block.sessionId, block.id, "program_status", options),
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
      await enrichLocalProcess(this.config, proc, procRaw, { skipTty: true });
    }
    const progStatus = parseProgramStatusPayload(progStatusRaw);
    const probes = this.config.getProbes();
    const agentKind = detectRexAgentKind(proc, progStatus?.app, probes);
    const status: AgentStatus = agentKind !== null ? mapRexProgramStatus(progStatus) : "unknown";
    return { proc, agentKind, status };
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
      const known = this.snapshots.knownBlockTarget(toRexPaneId(target.id, target.host), target.host);
      if (known) return known;
    }
    const blocks = await this.snapshots.rawListBlocksFor(target.host, options, { throwOnRemoteError: fresh });
    const match = blocks.find((b) => b.id === target.id);
    if (!match) throw new BackendError("pane_not_found", `Rex block not found: ${paneId}`);
    return match;
  }
}
