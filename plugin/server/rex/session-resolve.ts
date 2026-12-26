import { classifyBareErrorScreen, isBareErrorReport } from "../backend/osc-status.js";
import { buildLocalProcessIdentity } from "../backend/process-identity.js";
import type {
  AgentStatus,
  PaneProcessIdentityResult,
  PaneProcessInfo,
  PaneProcessInfoResult,
} from "../backend/protocol.js";
import { isScreenBlockedCandidateKind } from "../backend/screen-blocked.js";
import { stripAnsi } from "../backend/shell-quote.js";
import { BackendError, type RequestOptions } from "../backend/types.js";
import { blockCallJson, blockCallJsonResult, blockCallPwdResult, enrichLocalProcess } from "./block-call.js";
import {
  detectRexAgentKind,
  inspectRexBlock,
  type InspectedRexBlock,
  type RexBlockInspectDeps,
} from "./block-inspect.js";
import { captureRexViaFormat } from "./capture.js";
import type { RexBlockRegistry, RexCoreConfig, RexTransport } from "./core.js";
import { parseRexPaneId, toRexPaneId } from "./ids.js";
import {
  parseRexInputModePayload,
  parseRexModesPayload,
  parseRexSizePayload,
  type RawRexBlock,
  type RexInputMode,
  type RexTerminalModes,
  type RexTerminalSize,
} from "./parse.js";
import { mapRexProgramStatus, parseProcessPayload, parseProgramStatusPayload } from "./parse-inspect.js";
import type { RexBlockInspectOptions, RexHostSnapshots } from "./snapshot.js";

export type { InspectedRexBlock } from "./block-inspect.js";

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
    this.inspectDeps = { config: deps.config, transport: deps.transport, blocks: deps.blocks };
  }

  /**
   * Live by default: identity checks (validation, restart, launch) must not see a pid that outlived an agent restart
   * by a cache TTL. Only overview reads (`cached`, e.g. cross-backend dedup probes) may use the snapshot cache.
   */
  async paneProcessInfo(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessInfoResult> {
    if (!parseRexPaneId(paneId)) throw new BackendError("pane_not_found", `Invalid Rex pane_id: ${paneId}`);
    const hit = cached ? this.snapshots.freshSnapshot()?.processByPaneId.get(paneId) : undefined;
    if (hit) return { type: "pane_process_info", process_info: hit };
    const block = await this.resolveBlockTarget(paneId, options, !cached);
    const [procRaw, pwdRes] = await Promise.all([
      this.readProcess(block, options),
      blockCallPwdResult(this.transport, block.sessionId, block.id, options),
    ]);
    if (pwdRes.status === "not_found") throw new BackendError("pane_not_found", `Rex block not found: ${paneId}`);
    const proc = parseProcessPayload(toRexPaneId(block.id), procRaw, pwdRes.status === "ok" ? pwdRes.value : null);
    await enrichLocalProcess(this.config, proc, procRaw);
    return { type: "pane_process_info", process_info: proc };
  }

  /** Live `block call process` payload; a missing block is `pane_not_found` and a failed read throws (never a fact). */
  private async readProcess(block: Pick<RawRexBlock, "sessionId" | "id">, options: RequestOptions): Promise<unknown> {
    const res = await blockCallJsonResult(this.transport, block.sessionId, block.id, "process", options);
    if (res.status === "not_found") throw new BackendError("pane_not_found", `Rex block not found: ${toRexPaneId(block.id)}`);
    if (res.status === "failed") throw res.error;
    return res.status === "ok" ? res.value : null;
  }

  async inspectProcessIdentity(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessIdentityResult> {
    if (!parseRexPaneId(paneId)) throw new BackendError("pane_not_found", `Invalid Rex pane_id: ${paneId}`);
    const hit = cached ? this.snapshots.freshSnapshot()?.processByPaneId.get(paneId) : undefined;
    if (hit) {
      return buildLocalProcessIdentity({
        pid: hit.foreground_process_group_id ?? hit.shell_pid ?? null,
        tty: hit.tty ?? null,
        cached: true,
        readProcessInstanceId: this.config.readProcessInstanceId,
      });
    }
    const block = await this.resolveBlockTarget(paneId, options, !cached);
    const procRaw = await this.readProcess(block, options);
    const proc = parseProcessPayload(toRexPaneId(block.id), procRaw, null);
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

  /**
   * Query `com.superlogical.terminal.input_mode` (`echo`, `canonical`, `signals`).
   * Returns `null` only when the server explicitly reports the method is unsupported (e.g. Windows / older Rex)
   * or returns a payload without `echo`. Throws `pane_not_found` when the block disappeared and `unavailable`
   * when the probe fails so callers fail closed instead of bypassing the password-echo guard.
   */
  async inspectInputMode(
    block: Pick<RawRexBlock, "sessionId" | "id">,
    options: RequestOptions,
  ): Promise<RexInputMode | null> {
    const res = await blockCallJsonResult(this.transport, block.sessionId, block.id, "input_mode", options);
    if (res.status === "ok") return parseRexInputModePayload(res.value);
    if (res.status === "unsupported") return null;
    if (res.status === "not_found") {
      throw new BackendError("pane_not_found", `Rex block not found: ${toRexPaneId(block.id)}`, { cause: res.error });
    }
    throw new BackendError("unavailable", `Could not read input mode for Rex block ${toRexPaneId(block.id)}`, {
      cause: res.error,
    });
  }

  /**
   * Query `com.superlogical.terminal.modes` (`screen: primary|alternate`, `bracketed_paste`).
   * Returns `null` only when unsupported or unrecognized; throws `pane_not_found` when the block disappeared
   * and `unavailable` when the probe fails so bracketed-paste guards fail closed.
   */
  async inspectTerminalModes(
    block: Pick<RawRexBlock, "sessionId" | "id">,
    options: RequestOptions,
  ): Promise<RexTerminalModes | null> {
    const res = await blockCallJsonResult(this.transport, block.sessionId, block.id, "modes", options);
    if (res.status === "ok") return parseRexModesPayload(res.value);
    if (res.status === "unsupported") return null;
    if (res.status === "not_found") {
      throw new BackendError("pane_not_found", `Rex block not found: ${toRexPaneId(block.id)}`, { cause: res.error });
    }
    throw new BackendError("unavailable", `Could not read terminal modes for Rex block ${toRexPaneId(block.id)}`, {
      cause: res.error,
    });
  }

  /**
   * `modes` for the alternate-screen guards. `null` means the server reports no modes (no `modes` method, or an
   * unrecognized payload); `"unknown"` means the read failed, which never proves the primary screen; a missing
   * block throws `pane_not_found`.
   */
  async inspectGuardModes(
    block: Pick<RawRexBlock, "sessionId" | "id">,
    options: RequestOptions,
  ): Promise<RexTerminalModes | null | "unknown"> {
    const res = await blockCallJsonResult(this.transport, block.sessionId, block.id, "modes", options);
    if (res.status === "ok") return parseRexModesPayload(res.value);
    if (res.status === "unsupported") return null;
    if (res.status === "not_found") {
      throw new BackendError("pane_not_found", `Rex block not found: ${toRexPaneId(block.id)}`, { cause: res.error });
    }
    return "unknown";
  }

  /** Query `input_mode` and `modes` in parallel right before automated writes. */
  async inspectWriteState(
    block: Pick<RawRexBlock, "sessionId" | "id">,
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
    block: Pick<RawRexBlock, "sessionId" | "id">,
    options: RequestOptions,
  ): Promise<RexTerminalSize | null> {
    return parseRexSizePayload(await blockCallJson(this.transport, block.sessionId, block.id, "size", options));
  }

  /** Live, uncached foreground process payload check (`block call process` only, with optional `ps` argv enrichment). */
  async inspectLiveForegroundProcess(
    block: Pick<RawRexBlock, "sessionId" | "id">,
    options: RequestOptions,
    extra: { enrichArgv?: boolean } = {},
  ): Promise<PaneProcessInfo> {
    const procRaw = await this.readProcess(block, options);
    const proc = parseProcessPayload(toRexPaneId(block.id), procRaw, null);
    if (extra.enrichArgv) {
      await enrichLocalProcess(this.config, proc, procRaw, { skipTty: true });
    }
    return proc;
  }

  /** Live, uncached foreground process and OSC 7501 status check performed immediately before prompt writes. */
  async inspectLiveForeground(
    block: RawRexBlock,
    options: RequestOptions,
  ): Promise<{ proc: PaneProcessInfo; agentKind: string | null; status: AgentStatus }> {
    const paneId = toRexPaneId(block.id);
    const [procRaw, progStatusRes] = await Promise.all([
      this.readProcess(block, options),
      blockCallJsonResult(this.transport, block.sessionId, block.id, "program_status", options),
    ]);
    if (progStatusRes.status === "not_found") throw new BackendError("pane_not_found", `Rex block not found: ${paneId}`);
    if (progStatusRes.status === "failed") throw progStatusRes.error;
    const progStatusRaw = progStatusRes.status === "ok" ? progStatusRes.value : null;
    const proc = parseProcessPayload(paneId, procRaw, null);
    await enrichLocalProcess(this.config, proc, procRaw, { skipTty: true });
    const progStatus = parseProgramStatusPayload(progStatusRaw);
    const probes = this.config.getProbes();
    const agentKind = detectRexAgentKind(proc, progStatus?.app, probes);
    let status: AgentStatus = agentKind !== null ? mapRexProgramStatus(progStatus) : "unknown";
    if (
      agentKind !== null &&
      !proc.foreground_unknown &&
      isScreenBlockedCandidateKind(agentKind) &&
      isBareErrorReport(progStatus)
    ) {
      const content = await captureRexViaFormat(this.transport, block, { format: "text", unwrap: false }, options);
      status = content === null ? "unknown" : classifyBareErrorScreen(agentKind, stripAnsi(content));
    }
    return { proc, agentKind, status };
  }

  /** The block behind `paneId`: from the fresh overview snapshot unless `fresh`, otherwise listed live. */
  async resolveBlockTarget(paneId: string, options: RequestOptions, fresh = false): Promise<RawRexBlock> {
    const blockId = parseRexPaneId(paneId);
    if (!blockId) throw new BackendError("pane_not_found", `Invalid Rex pane_id: ${paneId}`);
    const cached = fresh ? undefined : this.snapshots.freshSnapshot()?.blocks.find((b) => b.id === blockId);
    if (cached) return cached;
    const match = (await this.snapshots.rawListBlocks(options, fresh)).find((b) => b.id === blockId);
    if (!match) throw new BackendError("pane_not_found", `Rex block not found: ${paneId}`);
    return match;
  }
}
