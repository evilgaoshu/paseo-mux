import { sleep } from "../backend/async.js";
import { BackendError, type AgentPromptParams, type RequestOptions } from "../backend/types.js";
import type {
  AgentInfo,
  AgentInfoResult,
  AgentListResult,
  AgentPromptedResult,
  PaneReadResult,
  TabCreatedResult,
  WorkspaceCreatedResult,
} from "../backend/protocol.js";
import {
  DISALLOWED_CONTROL_CHAR_RE,
  mapAgentExecutable,
  posixQuote,
  sanitizeBracketedText,
  stripAnsi,
} from "../backend/shell-quote.js";
import { isPlainShellForeground } from "../shell.js";
import { clearRexSessionHook } from "./hooks.js";
import {
  parseRexPaneTarget,
  parseRexTabTarget,
  parseRexWorkspaceId,
  parseRexWorkspaceTarget,
  toRexPaneId,
  toRexTabId,
  toRexWorkspaceId,
} from "./ids.js";
import { CAPTURE_MAX_BUFFER_BYTES, DEFAULT_CAPTURE_MAX_LINES } from "./transport.js";
import { asRecord, asString, mapRexKeyName, parseJsonSafe } from "./parse.js";
import type { RexBlockRegistry, RexCoreConfig, RexTransport } from "./core.js";
import type { RexHostSnapshots } from "./snapshot.js";
import type { RexInspector } from "./session-resolve.js";

/** Workspace/tab/pane writes and agent interaction of `RexClient`. */
export class RexAgents {
  private readonly config: RexCoreConfig;
  private readonly transport: RexTransport;
  private readonly snapshots: RexHostSnapshots;
  private readonly inspector: RexInspector;
  private readonly blocks: RexBlockRegistry;

  constructor(deps: {
    config: RexCoreConfig;
    transport: RexTransport;
    snapshots: RexHostSnapshots;
    inspector: RexInspector;
    blocks: RexBlockRegistry;
  }) {
    this.config = deps.config;
    this.transport = deps.transport;
    this.snapshots = deps.snapshots;
    this.inspector = deps.inspector;
    this.blocks = deps.blocks;
  }

  async createWorkspace(
    params: { cwd?: string; label?: string },
    options: RequestOptions = {},
  ): Promise<WorkspaceCreatedResult> {
    const args = ["new"];
    const label = params.label?.trim();
    if (label && !label.startsWith("-")) args.push(label);
    if (params.cwd) args.push("--cwd", params.cwd);
    args.push("--json");

    const { stdout } = await this.transport.runServerFor(null, args, { signal: options.signal });
    this.snapshots.invalidateHostCache(null, { structural: true });
    const created = asRecord(parseJsonSafe(stdout));
    const rawSessionId = asString(created?.session_id) ?? asString(created?.id);
    if (!rawSessionId) {
      throw new BackendError("rex_error", `Unexpected 'rex new --json' output: ${stdout.trim()}`);
    }
    const sessionId = rawSessionId.startsWith("session:") ? rawSessionId : `session:${rawSessionId}`;

    const initialWindows = Array.isArray(created?.initial_windows) ? created.initial_windows : [];
    const firstInitWin = asRecord(initialWindows[0]);
    let windowId = asString(created?.window_id) ?? asString(firstInitWin?.window_id);
    let blockId =
      asString(created?.block_id) ??
      (Array.isArray(created?.block_ids) ? asString(created.block_ids[0]) : undefined) ??
      (Array.isArray(firstInitWin?.block_ids) ? asString(firstInitWin.block_ids[0]) : undefined);

    if (!windowId || !blockId) {
      const { windows, blocks } = await this.snapshots.rawListSessionLayoutFor(null, sessionId, options);
      windowId = windowId ?? windows[0]?.id;
      blockId = blockId ?? blocks[0]?.id;
    }
    if (!windowId || !blockId) {
      throw new BackendError("rex_error", `Created Rex session ${sessionId} without initial window/block`);
    }

    const wsId = toRexWorkspaceId(sessionId);
    const tabId = toRexTabId(windowId);
    const paneId = toRexPaneId(blockId);
    return {
      type: "workspace_created",
      workspace: { workspace_id: wsId },
      tab: { tab_id: tabId },
      root_pane: {
        pane_id: paneId,
        terminal_id: paneId,
        workspace_id: wsId,
        tab_id: tabId,
        cwd: params.cwd ?? null,
        foreground_cwd: params.cwd ?? null,
      },
    };
  }

  async closeWorkspace(workspaceId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const target = parseRexWorkspaceTarget(workspaceId);
    if (!target) throw new BackendError("invalid_params", `Invalid Rex workspace_id: ${workspaceId}`);
    await this.transport.runServerFor(target.host, ["kill", target.id], { signal: options.signal });
    this.snapshots.invalidateHostCache(target.host, { structural: true });
    return { type: "ok" };
  }

  async createTab(
    params: { workspaceId?: string; cwd?: string; label?: string },
    options: RequestOptions = {},
  ): Promise<TabCreatedResult> {
    let host: string | null = null;
    let sessionId: string | null = null;
    if (params.workspaceId) {
      const target = parseRexWorkspaceTarget(params.workspaceId);
      if (!target) {
        throw new BackendError("invalid_params", `Invalid Rex workspace_id: ${params.workspaceId}`);
      }
      host = target.host;
      sessionId = target.id;
    }
    if (!sessionId) {
      const sessions = await this.snapshots.rawListSessionsFor(null, options);
      if (sessions.length === 0) {
        const created = await this.createWorkspace({ cwd: params.cwd, label: params.label ?? "paseo" }, options);
        return {
          type: "tab_created",
          tab: { tab_id: created.tab.tab_id, workspace_id: created.workspace.workspace_id },
          root_pane: created.root_pane,
        };
      }
      sessionId = sessions[0]!.id;
    }

    const args = ["window", "new", "-s", sessionId];
    const label = params.label?.trim();
    if (label && !label.startsWith("-")) args.push(label);
    if (params.cwd) args.push("--cwd", params.cwd);
    args.push("--focus=false", "--json");

    const { stdout } = await this.transport.runServerFor(host, args, { signal: options.signal });
    this.snapshots.invalidateHostCache(host, { structural: true });
    const created = asRecord(parseJsonSafe(stdout));
    const windowId = asString(created?.window_id) ?? asString(created?.id);
    const blockId =
      asString(created?.block_id) ?? (Array.isArray(created?.block_ids) ? asString(created.block_ids[0]) : undefined);
    if (!windowId || !blockId) {
      throw new BackendError("rex_error", `Unexpected 'rex window new --json' output: ${stdout.trim()}`);
    }
    const wsId = toRexWorkspaceId(sessionId, host);
    const tabId = toRexTabId(windowId, host);
    const paneId = toRexPaneId(blockId, host);
    return {
      type: "tab_created",
      tab: { tab_id: tabId, workspace_id: wsId },
      root_pane: {
        pane_id: paneId,
        terminal_id: paneId,
        workspace_id: wsId,
        tab_id: tabId,
        cwd: params.cwd ?? null,
        foreground_cwd: params.cwd ?? null,
      },
    };
  }

  async closeTab(tabId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const target = parseRexTabTarget(tabId);
    if (!target) throw new BackendError("invalid_params", `Invalid Rex tab_id: ${tabId}`);
    const windows = await this.snapshots.rawListWindowsFor(target.host, options);
    const match = windows.find((w) => w.id === target.id);
    if (!match) throw new BackendError("tab_not_found", `Rex window not found: ${tabId}`);
    await this.transport.runServerFor(target.host, ["window", "close", "-s", match.sessionId, target.id], {
      signal: options.signal,
    });
    this.snapshots.invalidateHostCache(target.host, { structural: true });
    return { type: "ok" };
  }

  async closePane(paneId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const block = await this.inspector.resolveBlockTarget(paneId, options);
    await this.transport.runServerFor(block.host, ["block", "close", "-s", block.sessionId, block.id], {
      signal: options.signal,
    });
    const closedPaneId = toRexPaneId(block.id, block.host);
    this.blocks.customNames.delete(closedPaneId);
    this.blocks.revisionByBlock.delete(closedPaneId);
    this.blocks.pendingLaunches.delete(closedPaneId);
    this.snapshots.invalidateHostCache(block.host, { structural: true });
    if (!block.host) {
      await clearRexSessionHook(block.id, this.config.hookOpts);
    }
    return { type: "ok" };
  }

  async readPane(
    paneId: string,
    params: { source?: string; lines?: number; stripAnsi?: boolean } = {},
    options: RequestOptions = {},
  ): Promise<PaneReadResult> {
    const block = await this.inspector.resolveBlockTarget(paneId, options);
    const format = params.stripAnsi === false ? "vt" : "text";
    const { stdout } = await this.transport.runServerFor(
      block.host,
      ["capture", "-s", block.sessionId, "-b", block.id, `--format=${format}`, "--trim"],
      { signal: options.signal, maxBuffer: CAPTURE_MAX_BUFFER_BYTES },
    );
    const cleaned = params.stripAnsi === false ? stdout : stripAnsi(stdout);
    const requestedLines = params.lines && params.lines > 0
      ? Math.min(params.lines, DEFAULT_CAPTURE_MAX_LINES)
      : DEFAULT_CAPTURE_MAX_LINES;
    const allLines = cleaned.split("\n");
    const sliced = allLines.length > requestedLines ? allLines.slice(-requestedLines).join("\n") : cleaned;
    return {
      type: "pane_read",
      read: {
        pane_id: toRexPaneId(block.id, block.host),
        text: sliced,
      },
    };
  }

  async paneSendKeys(paneId: string, keys: readonly string[], options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const block = await this.inspector.resolveBlockTarget(paneId, options);
    if (!keys.length) return { type: "ok" };
    const mapped = keys.map(mapRexKeyName).filter(Boolean);
    if (!mapped.length) return { type: "ok" };
    // `--` only when needed: a key starting with `-` must not be parsed as a CLI flag; plain key lists keep the original argv.
    const separator = mapped.some((key) => key.startsWith("-")) ? ["--"] : [];
    await this.transport.runServerFor(block.host, ["send-key", "-s", block.sessionId, "-b", block.id, ...separator, ...mapped], {
      signal: options.signal,
    });
    this.snapshots.invalidateHostCache(block.host);
    return { type: "ok" };
  }

  async sendText(
    paneId: string,
    text: string,
    options: RequestOptions = {},
    bracketed = false,
  ): Promise<{ type: "ok" }> {
    if (!parseRexPaneTarget(paneId)) {
      throw new BackendError("pane_not_found", `Invalid Rex pane_id: ${paneId}`);
    }
    if (!text) return { type: "ok" };
    if (bracketed) {
      const safeText = sanitizeBracketedText(text);
      if (!safeText) return { type: "ok" };
      // Paste markers and NUL are stripped above; refuse any remaining disallowed control characters so they cannot
      // reach the TUI raw if bracketed-paste mode is not active.
      if (DISALLOWED_CONTROL_CHAR_RE.test(safeText)) {
        throw new BackendError(
          "invalid_params",
          "Bracketed pane text must not contain control characters; use pane.send_keys for keys",
        );
      }
      const block = await this.inspector.resolveBlockTarget(paneId, options);
      // `block.event` with `type: "paste"` delivers a genuine bracketed paste (without Enter) when the TUI enables mode 2004.
      const eventJson = JSON.stringify({
        block_id: block.id,
        event: { type: "paste", payload: { text: safeText } },
      });
      await this.transport.callBlockEvent(block, eventJson, options.signal);
      this.snapshots.invalidateHostCache(block.host);
      return { type: "ok" };
    }
    if (DISALLOWED_CONTROL_CHAR_RE.test(text)) {
      throw new BackendError(
        "invalid_params",
        "Literal pane text must not contain control characters; use pane.send_keys for keys",
      );
    }
    const block = await this.inspector.resolveBlockTarget(paneId, options);
    // `rex send` sends exact UTF-8 text from stdin without adding a newline.
    await this.transport.runServerFor(block.host, ["send", "-s", block.sessionId, "-b", block.id], {
      stdin: text,
      signal: options.signal,
    });
    this.snapshots.invalidateHostCache(block.host);
    return { type: "ok" };
  }

  /**
   * With `terminalId` (a session validating its bound pane) the list is read live from the pane's own host, bypassing
   * the overview cache. A remote host that cannot be reached throws instead of yielding an empty list: an outage must
   * surface as a disconnect, never as "agent unavailable".
   */
  async agentList(options: RequestOptions = {}, terminalId?: string): Promise<AgentListResult> {
    const target = terminalId ? parseRexPaneTarget(terminalId) : null;
    if (target) {
      return { type: "agent_list", agents: await this.liveAgentsFor(target, options) };
    }
    const { agents } = await this.snapshots.snapshotState(options);
    return { type: "agent_list", agents };
  }

  /**
   * Live agents for a validation or prompt check: the target block alone when it still holds an agent, otherwise the
   * whole host (so a moved or restarted agent can be recovered by its native ref). Never served from the cache.
   */
  private async liveAgentsFor(target: { id: string; host: string | null }, options: RequestOptions): Promise<AgentInfo[]> {
    const strict = { throwOnRemoteError: true };
    const blocks = await this.snapshots.rawListBlocksFor(target.host, options, strict);
    const block = blocks.find((b) => b.id === target.id);
    if (block) {
      const item = await this.inspector.inspectBlock(block, options);
      if (item.agent) return [item.agent];
    }
    return (await this.snapshots.fetchHostSnapshot(target.host, options, strict)).agents;
  }

  async agentGet(target: string, options: RequestOptions = {}): Promise<AgentInfoResult> {
    const parsed = parseRexPaneTarget(target);
    const nsTarget = parsed ? toRexPaneId(parsed.id, parsed.host) : target;
    // Prompt readiness checks (working/blocked) read live state, never the overview cache.
    const agents = parsed
      ? await this.liveAgentsFor(parsed, options)
      : (await this.snapshots.snapshotState(options)).agents;
    const found = agents.find(
      (a) => a.pane_id === nsTarget || a.terminal_id === nsTarget || a.name === target,
    );
    if (!found) throw new BackendError("agent_not_found", `Rex agent not found: ${target}`);
    return { type: "agent_info", agent: found };
  }

  async renameAgent(target: string, name: string | null, options: RequestOptions = {}): Promise<AgentInfoResult> {
    const { agent } = await this.agentGet(target, options);
    const parsed = parseRexPaneTarget(agent.pane_id);
    const trimmed = name?.trim() || null;
    this.blocks.customNames.set(agent.pane_id, trimmed);
    this.snapshots.invalidateHostCache(parsed?.host ?? null);
    return { type: "agent_info", agent: { ...agent, name: trimmed, revision: this.blocks.nextRevision(agent.pane_id) } };
  }

  async startAgent(
    params: {
      name?: string;
      kind: string;
      paneId?: string;
      workspaceId?: string;
      tabId?: string;
      cwd?: string;
      args?: readonly string[];
    },
    options: RequestOptions = {},
  ): Promise<{ type: "agent_started"; agent: AgentInfo }> {
    const extraArgs = params.args ?? [];
    if (extraArgs.some((arg) => /[\x00-\x1f\x7f]/.test(arg) || DISALLOWED_CONTROL_CHAR_RE.test(arg))) {
      throw new BackendError("invalid_params", "Agent launch arguments must not contain control characters");
    }
    const argv = mapAgentExecutable(params.kind, extraArgs, {
      backendLabel: "Rex",
      allowAliases: true,
    });

    // When `paneId` is provided (standard `launchAgent` contract), launch in-place inside that existing
    // shell block so the shell inherits login PATH and no duplicate orphan block is created.
    if (params.paneId) {
      const block = await this.inspector.resolveBlockTarget(params.paneId, options);
      const { pane, proc } = await this.inspector.inspectBlock(block, options);
      if (pane.agent !== null || !isPlainShellForeground(proc)) {
        throw new BackendError("agent_pane_busy", `Rex block ${params.paneId} is not at an idle shell prompt`);
      }
      const paneId = toRexPaneId(block.id, block.host);
      const wsId = toRexWorkspaceId(block.sessionId, block.host);
      const tabId = toRexTabId(block.windowId, block.host);
      const agentName = params.name?.trim() || `${params.kind}-${block.id}`;
      this.blocks.customNames.set(paneId, agentName);
      const commandLine = argv.map(posixQuote).join(" ");
      await this.transport.runServerFor(block.host, ["send", "-s", block.sessionId, "-b", block.id], {
        stdin: commandLine,
        signal: options.signal,
      });
      await this.transport.runServerFor(block.host, ["send-key", "-s", block.sessionId, "-b", block.id, "enter"], {
        signal: options.signal,
      });
      this.blocks.pendingLaunches.set(paneId, { name: agentName, kind: params.kind, startedAt: Date.now() });
      this.snapshots.invalidateHostCache(block.host);
      const seqState = this.blocks.blockStates.recordLaunch(paneId);
      const agent: AgentInfo = {
        terminal_id: paneId,
        name: agentName,
        agent: null,
        title: agentName,
        terminal_title: pane.terminal_title ?? null,
        terminal_title_stripped: pane.terminal_title_stripped ?? null,
        display_agent: params.kind,
        agent_status: "unknown",
        screen_detection_skipped: false,
        state_labels: {},
        tokens: {},
        agent_session: null,
        workspace_id: wsId,
        tab_id: tabId,
        pane_id: paneId,
        focused: block.focused,
        launch_pending: true,
        interactive_ready: false,
        state_change_seq: seqState.stateChangeSeq,
        completion_seq: seqState.completionSeq,
        cwd: pane.cwd ?? params.cwd ?? null,
        foreground_cwd: pane.foreground_cwd ?? pane.cwd ?? params.cwd ?? null,
        revision: this.blocks.nextRevision(paneId),
      };
      return { type: "agent_started", agent };
    }

    let host: string | null = null;
    let sessionId: string | null = null;
    if (params.workspaceId) {
      const wsTarget = parseRexWorkspaceTarget(params.workspaceId);
      if (wsTarget) {
        host = wsTarget.host;
        sessionId = wsTarget.id;
      }
    }
    if (!sessionId && params.tabId) {
      const tabTarget = parseRexTabTarget(params.tabId);
      if (tabTarget) {
        host = tabTarget.host;
        const wins = await this.snapshots.rawListWindowsFor(host, options);
        sessionId = wins.find((w) => w.id === tabTarget.id)?.sessionId ?? null;
      }
    }
    if (!sessionId) {
      const sessions = await this.snapshots.rawListSessionsFor(null, options);
      if (sessions.length > 0) {
        sessionId = sessions[0]!.id;
      } else {
        const ws = await this.createWorkspace({ cwd: params.cwd, label: "paseo" }, options);
        sessionId = parseRexWorkspaceId(ws.workspace.workspace_id)!;
      }
    }

    const args = ["run", "-s", sessionId];
    if (params.cwd) args.push("--cwd", params.cwd);
    args.push("--keep-open", "--focus=false", "--json", "--", ...argv);

    const { stdout } = await this.transport.runServerFor(host, args, { signal: options.signal });
    this.snapshots.invalidateHostCache(host, { structural: true });
    const created = asRecord(parseJsonSafe(stdout));
    const windowId = asString(created?.window_id);
    const blockId =
      asString(created?.block_id) ?? (Array.isArray(created?.block_ids) ? asString(created.block_ids[0]) : undefined);
    if (!windowId || !blockId) {
      throw new BackendError("rex_error", `Unexpected 'rex run --json' output: ${stdout.trim()}`);
    }

    const wsId = toRexWorkspaceId(sessionId, host);
    const tabId = toRexTabId(windowId, host);
    const paneId = toRexPaneId(blockId, host);
    if (params.name?.trim()) {
      this.blocks.customNames.set(paneId, params.name.trim());
    }
    const seqState = this.blocks.blockStates.recordLaunch(paneId);
    const agent: AgentInfo = {
      terminal_id: paneId,
      name: params.name?.trim() || null,
      agent: null,
      title: params.name?.trim() || params.kind,
      terminal_title: null,
      terminal_title_stripped: null,
      display_agent: params.kind,
      agent_status: "unknown",
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: null,
      workspace_id: wsId,
      tab_id: tabId,
      pane_id: paneId,
      focused: false,
      launch_pending: true,
      interactive_ready: false,
      state_change_seq: seqState.stateChangeSeq,
      completion_seq: seqState.completionSeq,
      cwd: params.cwd ?? null,
      foreground_cwd: params.cwd ?? null,
      revision: this.blocks.nextRevision(paneId),
    };
    return { type: "agent_started", agent };
  }

  async agentPrompt(
    params: AgentPromptParams & { allowWorking?: boolean },
    options: RequestOptions = {},
  ): Promise<AgentPromptedResult> {
    const allowWorking = params.allowWorking === true;
    if (!params.text) {
      throw new BackendError("empty_agent_prompt", "agent prompt must not be empty");
    }
    if (DISALLOWED_CONTROL_CHAR_RE.test(params.text)) {
      throw new BackendError("invalid_params", "agent prompt must not contain control characters");
    }
    const { agent } = await this.agentGet(params.target, options);
    if (!agent.agent) {
      throw new BackendError("agent_not_found", `No active coding agent in Rex pane: ${params.target}`);
    }
    if (agent.agent_status === "blocked") {
      throw new BackendError("agent_blocked", `Rex agent ${params.target} is blocked and requires interactive approval`);
    }
    if (agent.agent_status === "working" && !allowWorking) {
      throw new BackendError("agent_not_ready", `Rex agent ${params.target} is currently working`);
    }
    // Always re-verify the live foreground process and status right before writing (bypassing snapshot cache)
    // so a stale snapshot, forged/stale OSC 7501 status, exited agent, or PID change never types into a shell.
    const block = await this.inspector.resolveBlockTarget(agent.pane_id, options, true);
    const live = await this.inspector.inspectLiveForeground(block, options);
    if (isPlainShellForeground(live.proc) || !live.agentKind || live.agentKind !== agent.agent) {
      throw new BackendError("agent_not_ready", `agent ${params.target} is no longer the pane foreground process`);
    }
    if (params.expectedPid !== undefined && live.proc.foreground_process_group_id !== params.expectedPid) {
      throw new BackendError("process_changed", "The foreground process in the terminal changed");
    }
    if (live.status === "blocked") {
      throw new BackendError("agent_blocked", `Rex agent ${params.target} is blocked and requires interactive approval`);
    }
    if (live.status === "working" && !allowWorking) {
      throw new BackendError("agent_not_ready", `Rex agent ${params.target} is currently working`);
    }
    const eventJson = JSON.stringify({
      block_id: block.id,
      event: { type: "paste", payload: { text: sanitizeBracketedText(params.text) } },
    });
    await this.transport.callBlockEvent(block, eventJson, options.signal);
    await sleep(this.config.promptEnterDelayMs, options.signal);
    await this.transport.runServerFor(block.host, ["send-key", "-s", block.sessionId, "-b", block.id, "enter"], {
      signal: options.signal,
    });
    this.snapshots.invalidateHostCache(block.host);
    const seqState = this.blocks.blockStates.recordPromptSubmitted(agent.pane_id, agent.state_change_seq);
    return {
      type: "agent_prompted",
      agent: {
        ...agent,
        agent_status: "working",
        state_change_seq: seqState.stateChangeSeq,
        completion_seq: seqState.completionSeq,
        revision: this.blocks.nextRevision(agent.pane_id),
      },
    };
  }
}
