import { randomBytes } from "node:crypto";
import {
  DISALLOWED_CONTROL_CHAR_RE,
  mapAgentExecutable,
  posixQuote,
  sanitizeBracketedText,
  stripAnsi,
} from "../backend/shell-quote.js";
import type { DisposeScope } from "../backend/dispose-scope.js";
import {
  BackendError,
  isAbortError,
  rethrowAsPreWrite,
  toPreWriteBackendError,
  type AgentPromptParams,
  type RequestOptions,
} from "../backend/types.js";
import type {
  ClosePaneOptions,
  InterruptPaneOptions,
  SendKeysOptions,
  SendTextOptions,
  StartAgentParams,
} from "../backend/pane-backend.js";
import {
  PaneInterruptOutcomeSchema,
  type AgentInfo,
  type AgentInfoResult,
  type AgentListResult,
  type AgentPromptedResult,
  type PaneInterruptResult,
  type PaneReadResult,
  type TabCreatedResult,
  type WorkspaceCreatedResult,
} from "../backend/protocol.js";
import { assertAgentStillRunsUnderScript } from "../backend/launch-script.js";
import { isPlainShellForeground } from "../shell.js";
import {
  hcMachineOfAddress,
  isHerdrCoreId,
  parseHcPaneId,
  parseHcTabTarget,
  parseHcWorkspaceTarget,
  toHcPaneId,
  toHcTabId,
  toHcWorkspaceId,
} from "./ids.js";
import {
  DEFAULT_HC_INTERRUPT_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  HC_ABORT_MESSAGE,
  HC_SEND_TIMEOUT_MS,
} from "./transport.js";
import {
  buildProcessInfo,
  DEFAULT_SPACE_ID,
  DEFAULT_TAB_ID,
  detectHcAgentKind,
  effectiveHcStatus,
  type HcTerminal,
  mapHcStatusState,
  mapKeyNameForHc,
  pickHcTitle,
} from "./parse.js";
import type { HcAddressState, HerdrCoreConfig } from "./core.js";
import type { HerdrCoreRpc } from "./rpc.js";
import type { HerdrCoreSnapshots } from "./snapshot.js";

/** Workspace/tab/pane writes and agent interaction of `HerdrCoreClient`. */

/** Generate a unique Herdr tab ID matching `RAW_HC_HASH_RE` (`tb` + 32 hex chars). */
function generateHcTabId(): string {
  return `tb${randomBytes(16).toString("hex")}`;
}

function matchesAgentTarget(agent: AgentInfo, target: string, nsTarget: string): boolean {
  return agent.pane_id === nsTarget || agent.terminal_id === nsTarget || agent.name === target;
}

export class HerdrCoreAgents {
  private readonly config: HerdrCoreConfig;
  private readonly rpc: HerdrCoreRpc;
  private readonly snapshots: HerdrCoreSnapshots;
  private readonly addresses: HcAddressState;
  private readonly scope?: DisposeScope;

  constructor(deps: {
    config: HerdrCoreConfig;
    rpc: HerdrCoreRpc;
    snapshots: HerdrCoreSnapshots;
    addresses: HcAddressState;
    scope?: DisposeScope;
  }) {
    this.config = deps.config;
    this.rpc = deps.rpc;
    this.snapshots = deps.snapshots;
    this.addresses = deps.addresses;
    this.scope = deps.scope;
  }

  private abortError(signal?: AbortSignal): BackendError {
    if (this.scope) return this.scope.abortError(HC_ABORT_MESSAGE, signal);
    return signal?.reason instanceof BackendError ? signal.reason : new BackendError("aborted", HC_ABORT_MESSAGE);
  }

  async createWorkspace(
    params: { cwd?: string; label?: string },
    options: RequestOptions = {},
  ): Promise<WorkspaceCreatedResult> {
    const spaceId = (params.label ?? "paseo")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || `paseo-${Date.now().toString(36)}`;
    const tabId = generateHcTabId();
    const term = (await this.rpc.rpcCall(
      "terminal.run",
      {
        ...(params.cwd ? { cwd: params.cwd } : {}),
        keep: true,
        outlive_parent: true,
        labels: { "herdr.space": spaceId, "herdr.tab": tabId },
      },
      DEFAULT_REQUEST_TIMEOUT_MS,
      options.signal,
    )) as HcTerminal;

    const wsId = toHcWorkspaceId(spaceId);
    const fullTabId = toHcTabId(spaceId, tabId);
    const paneId = toHcPaneId(term.address);
    const cwd = term.cwd ?? params.cwd ?? null;
    this.snapshots.invalidate();
    return {
      type: "workspace_created",
      workspace: { workspace_id: wsId },
      tab: { tab_id: fullTabId },
      root_pane: {
        pane_id: paneId,
        terminal_id: paneId,
        workspace_id: wsId,
        tab_id: fullTabId,
        cwd,
        foreground_cwd: term.foreground?.cwd ?? cwd,
      },
    };
  }

  async closeWorkspace(workspaceId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const target = parseHcWorkspaceTarget(workspaceId);
    if (!target) throw new BackendError("invalid_params", `Invalid herdr-core workspace_id: ${workspaceId}`);
    const terminals = await this.snapshots.fetchLiveTerminals(options);
    const matching = terminals.filter(
      (t) =>
        hcMachineOfAddress(t.address) === target.machine &&
        (t.labels?.["herdr.space"]?.trim() || DEFAULT_SPACE_ID) === target.spaceId,
    );
    for (const term of matching) {
      await this.rpc.rpcCall("terminal.kill", { terminal: term.address }, DEFAULT_REQUEST_TIMEOUT_MS, options.signal).catch(
        () => undefined,
      );
      this.addresses.prune(term.address);
    }
    this.snapshots.invalidate();
    return { type: "ok" };
  }

  async createTab(
    params: { workspaceId?: string; cwd?: string; label?: string },
    options: RequestOptions = {},
  ): Promise<TabCreatedResult> {
    const target = params.workspaceId
      ? parseHcWorkspaceTarget(params.workspaceId)
      : { machine: null, spaceId: DEFAULT_SPACE_ID };
    if (!target) throw new BackendError("invalid_params", `Invalid herdr-core workspace_id: ${params.workspaceId}`);
    const { machine, spaceId } = target;
    const tabRawId = generateHcTabId();

    const term = (await this.rpc.rpcCall(
      "terminal.run",
      {
        ...(machine ? { on: machine } : {}),
        ...(params.cwd ? { cwd: params.cwd } : {}),
        keep: true,
        outlive_parent: true,
        labels: { "herdr.space": spaceId, "herdr.tab": tabRawId },
      },
      DEFAULT_REQUEST_TIMEOUT_MS,
      options.signal,
    )) as HcTerminal;

    const spawnedMachine = hcMachineOfAddress(term.address);
    if (machine !== null && spawnedMachine !== machine) {
      if (term?.address) {
        await this.rpc.rpcCall("terminal.kill", { terminal: term.address }, DEFAULT_REQUEST_TIMEOUT_MS, options.signal).catch(
          () => undefined,
        );
      }
      throw new BackendError(
        "hc_error",
        `herdr-core terminal.run on ${machine} returned unexpected address: ${term?.address ?? "<missing>"}`,
      );
    }

    const effectiveMachine = spawnedMachine ?? machine;
    const wsId = toHcWorkspaceId(spaceId, effectiveMachine);
    const fullTabId = toHcTabId(spaceId, tabRawId, effectiveMachine);
    const paneId = toHcPaneId(term.address);
    const cwd = term.cwd ?? params.cwd ?? null;
    this.snapshots.invalidate();
    return {
      type: "tab_created",
      tab: { tab_id: fullTabId, workspace_id: wsId },
      root_pane: {
        pane_id: paneId,
        terminal_id: paneId,
        workspace_id: wsId,
        tab_id: fullTabId,
        cwd,
        foreground_cwd: term.foreground?.cwd ?? cwd,
      },
    };
  }

  async closeTab(tabId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const parsed = parseHcTabTarget(tabId);
    if (!parsed) throw new BackendError("invalid_params", `Invalid herdr-core tab_id: ${tabId}`);
    const terminals = await this.snapshots.fetchLiveTerminals(options);
    const matching = terminals.filter(
      (t) =>
        hcMachineOfAddress(t.address) === parsed.machine &&
        (t.labels?.["herdr.space"]?.trim() || DEFAULT_SPACE_ID) === parsed.spaceId &&
        (t.labels?.["herdr.tab"]?.trim() || DEFAULT_TAB_ID) === parsed.tabId,
    );
    for (const term of matching) {
      await this.rpc.rpcCall("terminal.kill", { terminal: term.address }, DEFAULT_REQUEST_TIMEOUT_MS, options.signal).catch(
        () => undefined,
      );
      this.addresses.prune(term.address);
    }
    this.snapshots.invalidate();
    return { type: "ok" };
  }

  async closePane(paneId: string, options: ClosePaneOptions = {}): Promise<{ type: "ok" }> {
    const addr = parseHcPaneId(paneId);
    if (!addr) throw new BackendError("pane_not_found", `Invalid herdr-core pane_id: ${paneId}`);
    if (options.expectedPid !== undefined) {
      if (!Number.isSafeInteger(options.expectedPid) || options.expectedPid <= 0) {
        throw new BackendError("invalid_params", `Invalid expected_pid: ${String(options.expectedPid)}`);
      }
      const liveTerm = await this.fetchLiveTerminal(addr, options);
      if (!liveTerm) {
        throw new BackendError("pane_not_found", `herdr-core terminal not found: ${paneId}`);
      }
      const liveProc = buildProcessInfo(liveTerm, null);
      if (liveProc.foreground_unknown) {
        throw new BackendError("unavailable", `Could not verify the foreground process for herdr-core terminal ${paneId}`);
      }
      if (liveProc.foreground_process_group_id !== options.expectedPid) {
        throw new BackendError("process_changed", "The foreground process in the terminal changed");
      }
    }
    await this.rpc.rpcCall("terminal.kill", { terminal: addr }, DEFAULT_REQUEST_TIMEOUT_MS, options.signal);
    this.addresses.prune(addr);
    this.snapshots.invalidate();
    return { type: "ok" };
  }

  async readPane(
    paneId: string,
    params: { source?: string; lines?: number; stripAnsi?: boolean } = {},
    options: RequestOptions = {},
  ): Promise<PaneReadResult> {
    const addr = parseHcPaneId(paneId);
    if (!addr) throw new BackendError("pane_not_found", `Invalid herdr-core pane_id: ${paneId}`);
    const lines = params.source === "visible" ? 0 : Math.max(0, Math.min(params.lines ?? 0, 2000));
    const reply = (await this.rpc.rpcCall(
      "terminal.read",
      { terminal: addr, lines },
      DEFAULT_REQUEST_TIMEOUT_MS,
      options.signal,
    )) as { text?: string };
    const rawText = typeof reply?.text === "string" ? reply.text : "";
    return {
      type: "pane_read",
      read: {
        pane_id: toHcPaneId(addr),
        text: params.stripAnsi === false ? rawText : stripAnsi(rawText),
      },
    };
  }

  async paneSendKeys(paneId: string, keys: readonly string[], options: SendKeysOptions = {}): Promise<{ type: "ok" }> {
    const addr = parseHcPaneId(paneId);
    if (!addr) throw new BackendError("pane_not_found", `Invalid herdr-core pane_id: ${paneId}`, { preWrite: true });
    if (options.checkWritable || options.expectedPid !== undefined || options.confirmBeforeWrite) {
      try {
        const liveTerm = await this.fetchLiveTerminal(addr, options);
        if (!liveTerm) {
          throw new BackendError("pane_not_found", `herdr-core terminal not found: ${paneId}`, { preWrite: true });
        }
        if (options.expectedPid !== undefined) {
          const liveProc = buildProcessInfo(liveTerm, null);
          if (liveProc.foreground_unknown) {
            throw new BackendError(
              "unavailable",
              `Could not verify the foreground process for herdr-core terminal ${paneId}`,
              { preWrite: true },
            );
          }
          if (liveProc.foreground_process_group_id !== options.expectedPid) {
            throw new BackendError("process_changed", "The foreground process in the terminal changed", {
              preWrite: true,
            });
          }
          await this.assertNotAtScript(addr, liveTerm);
        }
        await options.confirmBeforeWrite?.();
      } catch (error) {
        if (isAbortError(error)) throw error;
        throw toPreWriteBackendError(error, "Could not verify herdr-core terminal before sending keys");
      }
    }
    if (!keys.length) return { type: "ok" };
    await this.rpc.rpcCall(
      "terminal.keys",
      { terminal: addr, keys: keys.map(mapKeyNameForHc) },
      DEFAULT_REQUEST_TIMEOUT_MS,
      options.signal,
    );
    this.snapshots.invalidate();
    return { type: "ok" };
  }

  /**
   * Native `herdr-core` `terminal.interrupt`: automatically selects `esc` for OSC 7501 status-reporting
   * programs or `ctrl+c` otherwise, watches up to `timeout` seconds, and reports the observed outcome.
   * When `expectedPid` is provided, re-verifies the live foreground process group PID immediately before
   * interrupting so an interrupt never lands on a replacement process.
   */
  async interruptPane(paneId: string, options: InterruptPaneOptions = {}): Promise<PaneInterruptResult> {
    const effective = this.scope ? this.scope.effectiveSignal(options.signal) : options.signal;
    if (effective?.aborted) {
      throw this.abortError(effective);
    }
    const addr = parseHcPaneId(paneId);
    if (!addr) throw new BackendError("pane_not_found", `Invalid herdr-core pane_id: ${paneId}`, { preWrite: true });

    if (options.expectedPid !== undefined) {
      try {
        const liveTerm = await this.fetchLiveTerminal(addr, options);
        if (!liveTerm) {
          throw new BackendError("agent_not_found", `herdr-core terminal not found: ${paneId}`, { preWrite: true });
        }
        const liveProc = buildProcessInfo(liveTerm, null);
        if (liveProc.foreground_unknown) {
          throw new BackendError(
            "unavailable",
            `Could not verify the foreground process for herdr-core terminal ${paneId}`,
            { preWrite: true },
          );
        }
        if (liveProc.foreground_process_group_id !== options.expectedPid) {
          throw new BackendError("process_changed", "The foreground process in the terminal changed", {
            preWrite: true,
          });
        }
        await this.assertNotAtScript(addr, liveTerm);
      } catch (error) {
        if (isAbortError(error)) throw error;
        throw toPreWriteBackendError(error, "Could not verify herdr-core terminal before interrupting");
      }
    }

    const watchTimeoutMs =
      options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_HC_INTERRUPT_TIMEOUT_MS;
    const watchTimeoutSec = watchTimeoutMs / 1000;
    const rpcTimeoutMs = Math.max(DEFAULT_REQUEST_TIMEOUT_MS, Math.ceil(watchTimeoutMs) + DEFAULT_REQUEST_TIMEOUT_MS);

    const raw = (await this.rpc.rpcCall(
      "terminal.interrupt",
      { terminal: addr, timeout: watchTimeoutSec },
      rpcTimeoutMs,
      options.signal,
    )) as { key?: unknown; outcome?: unknown } | null;
    this.snapshots.invalidate();

    const key = typeof raw?.key === "string" ? raw.key : "";
    const parsedOutcome = PaneInterruptOutcomeSchema.safeParse(raw?.outcome);
    return {
      type: "pane_interrupted",
      key,
      outcome: parsedOutcome.success ? parsedOutcome.data : "unknown",
    };
  }

  async sendText(
    paneId: string,
    text: string,
    options: SendTextOptions = {},
    bracketed = false,
  ): Promise<{ type: "ok" }> {
    const addr = parseHcPaneId(paneId);
    if (!addr) throw new BackendError("pane_not_found", `Invalid herdr-core pane_id: ${paneId}`);
    if (
      options.expectedPid !== undefined &&
      (!Number.isSafeInteger(options.expectedPid) || options.expectedPid <= 0)
    ) {
      throw new BackendError("invalid_params", `Invalid expected_pid: ${String(options.expectedPid)}`);
    }
    if (!text) return { type: "ok" };
    const notSent = rethrowAsPreWrite("Could not verify herdr-core terminal before sending text");
    if (bracketed) {
      const safeText = sanitizeBracketedText(text);
      if (!safeText) return { type: "ok" };
      if (DISALLOWED_CONTROL_CHAR_RE.test(safeText)) {
        throw new BackendError(
          "invalid_params",
          "Bracketed pane text must not contain control characters; use pane.send_keys for keys",
        );
      }
      let liveTerm: HcTerminal | undefined;
      if (options.expectedPid !== undefined) {
        const fetched = await this.fetchLiveTerminal(addr, options).catch(notSent);
        if (!fetched) {
          throw new BackendError("pane_not_found", `herdr-core terminal not found: ${paneId}`);
        }
        const liveProc = buildProcessInfo(fetched, null);
        if (liveProc.foreground_process_group_id !== options.expectedPid) {
          throw new BackendError("process_changed", "The foreground process in the terminal changed");
        }
        await this.assertNotAtScript(addr, fetched);
        liveTerm = fetched;
      }
      await this.rpc.sendFramedBracketedPaste(addr, safeText, DEFAULT_REQUEST_TIMEOUT_MS, options.signal, liveTerm);
    } else {
      if (DISALLOWED_CONTROL_CHAR_RE.test(text)) {
        throw new BackendError(
          "invalid_params",
          "Literal pane text must not contain control characters; use pane.send_keys for keys",
        );
      }
      if (/[\r\n]/.test(text)) {
        throw new BackendError(
          "invalid_params",
          "Literal pane text must not contain newlines; use bracketed paste or pane.send_keys",
        );
      }
      let liveTerm: HcTerminal | undefined;
      if (options.expectedPid !== undefined) {
        const fetched = await this.fetchLiveTerminal(addr, options).catch(notSent);
        if (!fetched) {
          throw new BackendError("pane_not_found", `herdr-core terminal not found: ${paneId}`);
        }
        const liveProc = buildProcessInfo(fetched, null);
        if (liveProc.foreground_process_group_id !== options.expectedPid) {
          throw new BackendError("process_changed", "The foreground process in the terminal changed");
        }
        await this.assertNotAtScript(addr, fetched);
        liveTerm = fetched;
      }
      // `terminal.keys` only accepts named/unshifted key names and rejects punctuation like `_` or `%`;
      // deliver literal UTF-8 bytes over the framed `terminal.attach` channel instead.
      await this.rpc.sendFramedInput(
        addr,
        Buffer.from(text, "utf8"),
        DEFAULT_REQUEST_TIMEOUT_MS,
        options.signal,
        liveTerm,
      );
    }
    this.snapshots.invalidate();
    return { type: "ok" };
  }

  /** A remote terminal's processes are on another host and are never looked up in the local process table. */
  private async assertNotAtScript(addr: string, term: HcTerminal): Promise<void> {
    if (hcMachineOfAddress(addr) !== null) return;
    await assertAgentStillRunsUnderScript(buildProcessInfo(term, null), this.config.getProbes(), this.config.launchScript);
  }

  private async fetchLiveTerminal(addr: string, options: RequestOptions): Promise<HcTerminal | null> {
    let term: HcTerminal | null;
    try {
      term = (await this.rpc.rpcCall(
        "terminal.get",
        { terminal: addr },
        DEFAULT_REQUEST_TIMEOUT_MS,
        options.signal,
      )) as HcTerminal | null;
    } catch (err) {
      if (err instanceof BackendError && err.code === "agent_not_found") return null;
      throw err;
    }
    if (!term || typeof term !== "object" || typeof term.address !== "string" || !term.address || term.state === "finished") {
      return null;
    }
    return term;
  }

  private async getTargetedAgent(addr: string, options: RequestOptions): Promise<AgentInfo | null> {
    const term = await this.fetchLiveTerminal(addr, options);
    if (!term) return null;
    const mapped = await this.snapshots.mapTerminal(term);
    return mapped.agent;
  }

  async agentList(options: RequestOptions = {}, terminalId?: string, paneOnly = false): Promise<AgentListResult> {
    const addr = terminalId ? parseHcPaneId(terminalId) : null;
    if (addr) {
      const liveTerm = await this.fetchLiveTerminal(addr, options);
      if (liveTerm) {
        if (!liveTerm.foreground) {
          throw new BackendError("unavailable", `Could not inspect foreground process for herdr-core terminal ${terminalId}`);
        }
        const mapped = await this.snapshots.mapTerminal(liveTerm);
        if (mapped.agent !== null) return { type: "agent_list", agents: [mapped.agent] };
      }
      if (paneOnly) return { type: "agent_list", agents: [] };
    }
    const { agents } = await this.snapshots.buildSnapshot(options, Boolean(terminalId));
    return { type: "agent_list", agents };
  }

  private isAgentTargetCandidate(term: HcTerminal, target: string, nsTarget: string): boolean {
    if (toHcPaneId(term.address) === nsTarget) return true;
    const termName = term.labels?.["paseo.name"]?.trim() || term.name?.trim() || null;
    if (termName === target) return true;
    const pending = this.addresses.pendingLaunches.get(term.address);
    return pending !== undefined && pending.name === target;
  }

  async agentGet(target: string, options: RequestOptions = {}): Promise<AgentInfoResult> {
    const effective = this.scope ? this.scope.effectiveSignal(options.signal) : options.signal;
    if (effective?.aborted) {
      throw this.abortError(effective);
    }
    const hcAddr = isHerdrCoreId(target) ? parseHcPaneId(target) : null;
    if (hcAddr) {
      const agent = await this.getTargetedAgent(hcAddr, options);
      if (!agent) throw new BackendError("agent_not_found", `herdr-core agent not found: ${target}`);
      return { type: "agent_info", agent };
    }

    const addr = parseHcPaneId(target);
    const nsTarget = addr ? toHcPaneId(addr) : target;

    // If a recent snapshot already tells us which terminal address holds this target, probe that
    // single terminal live via `terminal.get` instead of listing and scanning the whole cluster.
    const cachedSnap = this.snapshots.fresh();
    if (cachedSnap) {
      const cached = cachedSnap.agents.find((a) => matchesAgentTarget(a, target, nsTarget));
      const cachedAddr = cached ? parseHcPaneId(cached.pane_id) : null;
      if (cachedAddr) {
        const live = await this.getTargetedAgent(cachedAddr, options);
        if (live && matchesAgentTarget(live, target, nsTarget)) {
          return { type: "agent_info", agent: live };
        }
      }
    }

    // Cold cache or stale address mapping: list live terminals once and only run `mapTerminal`
    // (session hook / PID resolution) on candidate terminals that can match `target`.
    const terminals = await this.snapshots.fetchLiveTerminals(options);
    for (const term of terminals) {
      if (!this.isAgentTargetCandidate(term, target, nsTarget)) continue;
      const { agent } = await this.snapshots.mapTerminal(term);
      if (agent && matchesAgentTarget(agent, target, nsTarget)) {
        return { type: "agent_info", agent };
      }
    }
    throw new BackendError("agent_not_found", `herdr-core agent not found: ${target}`);
  }

  async renameAgent(target: string, name: string | null, options: RequestOptions = {}): Promise<AgentInfoResult> {
    const { agent } = await this.agentGet(target, options);
    const addr = parseHcPaneId(agent.pane_id)!;
    await this.rpc.rpcCall(
      "terminal.label",
      { terminal: addr, labels: { "paseo.name": name ?? "" } },
      DEFAULT_REQUEST_TIMEOUT_MS,
      options.signal,
    );
    this.snapshots.invalidate();
    return { type: "agent_info", agent: { ...agent, name, revision: agent.revision + 1 } };
  }

  async startAgent(
    params: StartAgentParams,
    options: RequestOptions = {},
  ): Promise<{ type: "agent_started"; agent: AgentInfo }> {
    if (
      params.expectedPid !== undefined &&
      (!Number.isSafeInteger(params.expectedPid) || params.expectedPid <= 0)
    ) {
      throw new BackendError("invalid_params", `Invalid expected_pid: ${String(params.expectedPid)}`);
    }
    const extraArgs = params.args ?? [];
    if (extraArgs.some((arg) => /[\x00-\x1f\x7f\u0080-\u009f]/.test(arg))) {
      throw new BackendError("invalid_params", "Agent launch arguments must not contain control characters");
    }
    const argv = mapAgentExecutable(params.kind, extraArgs, {
      backendLabel: "herdr-core",
      codexNoDaemon: true,
    });

    // When `paneId` is provided (standard `launchAgent` contract), launch in-place inside that existing
    // shell terminal so the shell inherits the user's login PATH and no duplicate orphan terminal is created.
    if (params.paneId) {
      const addr = parseHcPaneId(params.paneId);
      if (!addr) throw new BackendError("pane_not_found", `Invalid herdr-core pane_id: ${params.paneId}`);
      const term = (await this.rpc
        .rpcCall("terminal.get", { terminal: addr }, DEFAULT_REQUEST_TIMEOUT_MS, options.signal)
        .catch(rethrowAsPreWrite("Could not verify herdr-core terminal before starting the agent"))) as HcTerminal | null;
      if (!term?.address || term.state === "finished") {
        throw new BackendError("pane_not_found", `herdr-core terminal not found: ${params.paneId}`);
      }
      const proc = buildProcessInfo(term, null);
      if (params.expectedPid !== undefined) {
        if (proc.foreground_unknown || proc.foreground_process_group_id !== params.expectedPid) {
          throw new BackendError("process_changed", "The foreground process in the terminal changed");
        }
      }
      if (detectHcAgentKind(term, proc, this.config.getProbes()) !== null || !isPlainShellForeground(proc)) {
        throw new BackendError("agent_pane_busy", `herdr-core terminal ${params.paneId} is not at an idle shell prompt`);
      }

      const agentName = params.name?.trim() || `${params.kind}-${addr}`;
      const machine = hcMachineOfAddress(addr);
      const parsedWorkspace = params.workspaceId ? parseHcWorkspaceTarget(params.workspaceId) : null;
      const parsedTab = params.tabId ? parseHcTabTarget(params.tabId) : null;
      const spaceId =
        term.labels?.["herdr.space"]?.trim() ||
        (parsedWorkspace && parsedWorkspace.machine === machine ? parsedWorkspace.spaceId : null) ||
        (parsedTab && parsedTab.machine === machine ? parsedTab.spaceId : null) ||
        DEFAULT_SPACE_ID;
      const tabRawId =
        term.labels?.["herdr.tab"]?.trim() ||
        (parsedTab && parsedTab.machine === machine ? parsedTab.tabId : null) ||
        DEFAULT_TAB_ID;
      await this.rpc.rpcCall(
        "terminal.label",
        { terminal: addr, labels: { "paseo.name": agentName } },
        DEFAULT_REQUEST_TIMEOUT_MS,
        options.signal,
      ).catch(() => undefined);

      // Deliver raw Ctrl+E Ctrl+U + command + CR over framed `terminal.attach` (`AUTOMATIC_INPUT`) so
      // leftover DECSET 2004 bracketed paste or Kitty keyboard modes from a SIGTERM'd agent cannot wrap
      // the shell command in `\x1b[200~...\x1b[201~` or CSI-u escape sequences.
      const commandLine = argv.map(posixQuote).join(" ");
      await this.rpc.sendFramedInput(
        addr,
        Buffer.from(`\x05\x15${commandLine}\r`, "utf8"),
        DEFAULT_REQUEST_TIMEOUT_MS,
        options.signal,
        term,
      );

      this.addresses.pendingLaunches.set(addr, { name: agentName, kind: params.kind, startedAt: this.config.now() });
      this.snapshots.invalidate();
      const paneId = toHcPaneId(addr);
      const agent: AgentInfo = {
        terminal_id: paneId,
        name: agentName,
        agent: null,
        title: agentName,
        terminal_title: term.title ?? null,
        terminal_title_stripped: term.title ?? null,
        display_agent: params.kind,
        agent_status: "unknown",
        screen_detection_skipped: false,
        state_labels: {},
        tokens: {},
        agent_session: null,
        workspace_id: toHcWorkspaceId(spaceId, machine),
        tab_id: toHcTabId(spaceId, tabRawId, machine),
        pane_id: paneId,
        focused: false,
        launch_pending: true,
        interactive_ready: false,
        state_change_seq: term.turn ?? 0,
        completion_seq: null,
        cwd: term.cwd ?? params.cwd ?? null,
        foreground_cwd: term.foreground?.cwd ?? term.cwd ?? params.cwd ?? null,
        revision: this.addresses.nextRevision(addr),
      };
      return { type: "agent_started", agent };
    }

    const parsedTab = params.tabId ? parseHcTabTarget(params.tabId) : null;
    if (params.tabId && !parsedTab) {
      throw new BackendError("invalid_params", `Invalid herdr-core tab_id: ${params.tabId}`);
    }
    const parsedWorkspace = params.workspaceId ? parseHcWorkspaceTarget(params.workspaceId) : null;
    if (params.workspaceId && !parsedWorkspace) {
      throw new BackendError("invalid_params", `Invalid herdr-core workspace_id: ${params.workspaceId}`);
    }
    if (parsedTab && parsedWorkspace && parsedTab.machine !== parsedWorkspace.machine) {
      throw new BackendError(
        "invalid_params",
        `Mismatched herdr-core target machines between workspace_id (${params.workspaceId}) and tab_id (${params.tabId})`,
      );
    }
    const machine = parsedTab?.machine ?? parsedWorkspace?.machine ?? null;
    const spaceId = parsedTab?.spaceId ?? parsedWorkspace?.spaceId ?? DEFAULT_SPACE_ID;
    const tabRawId = parsedTab?.tabId ?? DEFAULT_TAB_ID;
    const labels: Record<string, string> = { "herdr.space": spaceId, "herdr.tab": tabRawId };
    if (params.name) labels["paseo.name"] = params.name;

    const term = (await this.rpc.rpcCall(
      "terminal.run",
      {
        ...(machine ? { on: machine } : {}),
        argv,
        ...(params.cwd ? { cwd: params.cwd } : {}),
        ...(params.name ? { name: params.name } : {}),
        labels,
        keep: true,
        outlive_parent: true,
        wait: false,
      },
      DEFAULT_REQUEST_TIMEOUT_MS,
      options.signal,
    )) as HcTerminal;

    const spawnedMachine = hcMachineOfAddress(term.address);
    if (machine !== null && spawnedMachine !== machine) {
      if (term?.address) {
        await this.rpc.rpcCall("terminal.kill", { terminal: term.address }, DEFAULT_REQUEST_TIMEOUT_MS, options.signal).catch(
          () => undefined,
        );
      }
      throw new BackendError(
        "hc_error",
        `herdr-core terminal.run on ${machine} returned unexpected address: ${term?.address ?? "<missing>"}`,
      );
    }

    const mapped = await this.snapshots.mapTerminal(term);
    if (!mapped.agent) {
      this.addresses.pendingLaunches.set(term.address, {
        name: params.name ?? term.name ?? `${params.kind}-${term.address}`,
        kind: params.kind,
        startedAt: this.config.now(),
      });
    }
    this.snapshots.invalidate();
    const effectiveMachine = spawnedMachine ?? machine;
    const agent: AgentInfo = mapped.agent ?? {
      terminal_id: toHcPaneId(term.address),
      name: params.name ?? term.name ?? null,
      agent: null,
      title: pickHcTitle(term, params.name ?? term.name ?? null) ?? params.kind,
      terminal_title: term.title ?? null,
      terminal_title_stripped: term.title ?? null,
      display_agent: params.kind,
      agent_status: "unknown",
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: null,
      workspace_id: toHcWorkspaceId(spaceId, effectiveMachine),
      tab_id: toHcTabId(spaceId, tabRawId, effectiveMachine),
      pane_id: toHcPaneId(term.address),
      focused: false,
      launch_pending: true,
      interactive_ready: false,
      state_change_seq: term.turn ?? 0,
      completion_seq: null,
      cwd: term.cwd ?? params.cwd ?? null,
      foreground_cwd: term.foreground?.cwd ?? term.cwd ?? params.cwd ?? null,
      revision: this.addresses.nextRevision(term.address),
    };
    return { type: "agent_started", agent };
  }

  async agentPrompt(
    params: AgentPromptParams & { allowWorking?: boolean },
    options: RequestOptions = {},
  ): Promise<AgentPromptedResult> {
    if (!params.text) {
      throw new BackendError("empty_agent_prompt", "agent prompt must not be empty");
    }
    if (DISALLOWED_CONTROL_CHAR_RE.test(params.text)) {
      throw new BackendError("invalid_params", "agent prompt must not contain control characters");
    }

    const probes = this.config.getProbes();
    const hcAddr = isHerdrCoreId(params.target) ? parseHcPaneId(params.target) : null;
    let agent: AgentInfo;
    let addr: string;
    let liveTerm: HcTerminal | null;
    const notSent = rethrowAsPreWrite(`Could not verify agent ${params.target}; the prompt was not sent`);

    if (hcAddr) {
      liveTerm = await this.fetchLiveTerminal(hcAddr, options).catch(notSent);
      if (!liveTerm) {
        throw new BackendError("agent_not_found", `herdr-core agent not found: ${params.target}`);
      }
      const proc = buildProcessInfo(liveTerm, null);
      if (isPlainShellForeground(proc)) {
        throw new BackendError("agent_not_ready", `agent ${params.target} is no longer the pane foreground process`);
      }
      const mapped = await this.snapshots.mapTerminal(liveTerm).catch(notSent);
      if (!mapped.agent) {
        throw new BackendError("agent_not_found", `herdr-core agent not found: ${params.target}`);
      }
      agent = mapped.agent;
      addr = hcAddr;
    } else {
      const resolved = await this.agentGet(params.target, options).catch(notSent);
      agent = resolved.agent;
      addr = parseHcPaneId(agent.pane_id)!;
      liveTerm = await this.fetchLiveTerminal(addr, options).catch(notSent);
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
    const liveKind = detectHcAgentKind(liveTerm, liveProc, probes);
    if (isPlainShellForeground(liveProc) || !liveKind || liveKind !== agent.agent) {
      throw new BackendError("agent_not_ready", `agent ${params.target} is no longer the pane foreground process`);
    }
    if (params.expectedPid !== undefined && liveProc.foreground_process_group_id !== params.expectedPid) {
      throw new BackendError("process_changed", "The foreground process in the terminal changed");
    }

    await this.assertNotAtScript(addr, liveTerm);

    // Do NOT pass `if: "idle"` because idle `herdr-core` agents frequently sit in `"done"`.
    // Server-side `force: false` still refuses `"blocked"` atomically on the daemon side.
    const sendResult = (await this.rpc.rpcCall(
      "terminal.send",
      { terminal: addr, text: params.text, force: false },
      HC_SEND_TIMEOUT_MS,
      options.signal,
    )) as { turn?: number; started?: boolean | null };
    this.snapshots.invalidate();

    const turn = typeof sendResult?.turn === "number" ? sendResult.turn : agent.state_change_seq + 1;
    return {
      type: "agent_prompted",
      agent: {
        ...agent,
        agent_status: "working",
        status_changed_ms: this.config.now(),
        state_change_seq: Math.max(agent.state_change_seq + 1, turn),
        revision: this.addresses.nextRevision(addr),
      },
    };
  }
}
