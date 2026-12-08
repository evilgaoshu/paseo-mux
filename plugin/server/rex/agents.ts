import { BackendError, type AgentPromptParams, type RequestOptions } from "../backend/types.js";
import type {
  AgentInfo,
  AgentInfoResult,
  AgentPromptedResult,
  PaneReadResult,
  TabCreatedResult,
  WorkspaceCreatedResult,
} from "../backend/protocol.js";
import { isShellForeground } from "../shell.js";
import { stripAnsi } from "../tmux/detect.js";
import { clearRexSessionHook, type RexHookStoreOptions } from "./hooks.js";
import {
  parseRexPaneTarget,
  parseRexTabTarget,
  parseRexWorkspaceId,
  parseRexWorkspaceTarget,
  toRexPaneId,
  toRexTabId,
  toRexWorkspaceId,
} from "./ids.js";
import {
  asRecord,
  asString,
  mapAgentExecutable,
  parseJsonSafe,
  type RexPendingLaunch,
} from "./parse.js";
import { inspectBlock, type RexBlockInspectContext } from "./session-resolve.js";
import type { RexSnapshotStore } from "./snapshot.js";
import {
  CAPTURE_MAX_BUFFER_BYTES,
  DEFAULT_CAPTURE_MAX_LINES,
  mapRexKeyName,
  posixQuote,
  sanitizeBracketedText,
  sleepMs,
  type RexRunServerForFn,
} from "./transport.js";

export interface RexActionsContext {
  readonly runServerFor: RexRunServerForFn;
  readonly snapshots: RexSnapshotStore;
  readonly inspectCtx: RexBlockInspectContext;
  readonly hookOpts: RexHookStoreOptions;
  readonly customNames: Map<string, string | null>;
  readonly pendingLaunches: Map<string, RexPendingLaunch>;
  readonly promptEnterDelayMs: number;
  readonly nextRevision: (paneKey: string) => number;
  readonly agentGet: (target: string, options?: RequestOptions) => Promise<AgentInfoResult>;
}

export async function rexCreateWorkspace(
  ctx: RexActionsContext,
  params: { cwd?: string; label?: string },
  options: RequestOptions = {},
): Promise<WorkspaceCreatedResult> {
  const args = ["new"];
  const label = params.label?.trim();
  if (label && !label.startsWith("-")) args.push(label);
  if (params.cwd) args.push("--cwd", params.cwd);
  args.push("--json");

  const { stdout } = await ctx.runServerFor(null, args, { signal: options.signal });
  ctx.snapshots.invalidateHostCache(null);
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
    const { windows, blocks } = await ctx.snapshots.rawListSessionLayoutFor(null, sessionId, options);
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

export async function rexCloseWorkspace(
  ctx: RexActionsContext,
  workspaceId: string,
  options: RequestOptions = {},
): Promise<{ type: "ok" }> {
  const target = parseRexWorkspaceTarget(workspaceId);
  if (!target) throw new BackendError("invalid_params", `Invalid Rex workspace_id: ${workspaceId}`);
  await ctx.runServerFor(target.host, ["kill", target.id], { signal: options.signal });
  ctx.snapshots.invalidateHostCache(target.host);
  return { type: "ok" };
}

export async function rexCreateTab(
  ctx: RexActionsContext,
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
    const sessions = await ctx.snapshots.rawListSessionsFor(null, options);
    if (sessions.length === 0) {
      const created = await rexCreateWorkspace(ctx, { cwd: params.cwd, label: params.label ?? "paseo" }, options);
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

  const { stdout } = await ctx.runServerFor(host, args, { signal: options.signal });
  ctx.snapshots.invalidateHostCache(host);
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

export async function rexCloseTab(
  ctx: RexActionsContext,
  tabId: string,
  options: RequestOptions = {},
): Promise<{ type: "ok" }> {
  const target = parseRexTabTarget(tabId);
  if (!target) throw new BackendError("invalid_params", `Invalid Rex tab_id: ${tabId}`);
  const windows = await ctx.snapshots.rawListWindowsFor(target.host, options);
  const match = windows.find((w) => w.id === target.id);
  if (!match) throw new BackendError("tab_not_found", `Rex window not found: ${tabId}`);
  await ctx.runServerFor(target.host, ["window", "close", "-s", match.sessionId, target.id], {
    signal: options.signal,
  });
  ctx.snapshots.invalidateHostCache(target.host);
  return { type: "ok" };
}

export async function rexClosePane(
  ctx: RexActionsContext,
  paneId: string,
  options: RequestOptions = {},
): Promise<{ type: "ok" }> {
  const block = await ctx.snapshots.resolveBlockTarget(paneId, options);
  await ctx.runServerFor(block.host, ["block", "close", "-s", block.sessionId, block.id], {
    signal: options.signal,
  });
  ctx.snapshots.invalidateHostCache(block.host);
  if (!block.host) {
    await clearRexSessionHook(block.id, ctx.hookOpts);
  }
  return { type: "ok" };
}

export async function rexReadPane(
  ctx: RexActionsContext,
  paneId: string,
  params: { source?: string; lines?: number; stripAnsi?: boolean } = {},
  options: RequestOptions = {},
): Promise<PaneReadResult> {
  const block = await ctx.snapshots.resolveBlockTarget(paneId, options);
  const format = params.stripAnsi === false ? "vt" : "text";
  const { stdout } = await ctx.runServerFor(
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

export async function rexPaneSendKeys(
  ctx: RexActionsContext,
  paneId: string,
  keys: readonly string[],
  options: RequestOptions = {},
): Promise<{ type: "ok" }> {
  const block = await ctx.snapshots.resolveBlockTarget(paneId, options);
  if (!keys.length) return { type: "ok" };
  const mapped = keys.map(mapRexKeyName).filter(Boolean);
  if (!mapped.length) return { type: "ok" };
  await ctx.runServerFor(block.host, ["send-key", "-s", block.sessionId, "-b", block.id, ...mapped], {
    signal: options.signal,
  });
  ctx.snapshots.invalidateHostCache(block.host);
  return { type: "ok" };
}

export async function rexSendText(
  ctx: RexActionsContext,
  paneId: string,
  text: string,
  options: RequestOptions = {},
  bracketed = false,
): Promise<{ type: "ok" }> {
  const block = await ctx.snapshots.resolveBlockTarget(paneId, options);
  if (!text) return { type: "ok" };
  const payload = bracketed ? sanitizeBracketedText(text) : text;
  if (!payload) return { type: "ok" };
  if (bracketed) {
    // `block.event` with `type: "paste"` delivers a genuine bracketed paste (without Enter) when the TUI enables mode 2004.
    const eventJson = JSON.stringify({
      block_id: block.id,
      event: { type: "paste", payload: { text: payload } },
    });
    await ctx.runServerFor(block.host, ["api", "call", "-s", block.sessionId, "block.event", eventJson], {
      signal: options.signal,
    });
    ctx.snapshots.invalidateHostCache(block.host);
    return { type: "ok" };
  }
  // `rex send` sends exact UTF-8 text from stdin without adding a newline.
  await ctx.runServerFor(block.host, ["send", "-s", block.sessionId, "-b", block.id], {
    stdin: payload,
    signal: options.signal,
  });
  ctx.snapshots.invalidateHostCache(block.host);
  return { type: "ok" };
}

export async function rexRenameAgent(
  ctx: RexActionsContext,
  target: string,
  name: string | null,
  options: RequestOptions = {},
): Promise<AgentInfoResult> {
  const { agent } = await ctx.agentGet(target, options);
  const parsed = parseRexPaneTarget(agent.pane_id);
  const trimmed = name?.trim() || null;
  ctx.customNames.set(agent.pane_id, trimmed);
  ctx.snapshots.invalidateHostCache(parsed?.host ?? null);
  return { type: "agent_info", agent: { ...agent, name: trimmed, revision: ctx.nextRevision(agent.pane_id) } };
}

export async function rexStartAgent(
  ctx: RexActionsContext,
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
  if (extraArgs.some((arg) => /[\x00-\x1f\x7f]/.test(arg))) {
    throw new BackendError("invalid_params", "Agent launch arguments must not contain control characters");
  }
  const argv = mapAgentExecutable(params.kind, extraArgs);

  // When `paneId` is provided (standard `launchAgent` contract), launch in-place inside that existing
  // shell block so the shell inherits login PATH and no duplicate orphan block is created.
  if (params.paneId) {
    const block = await ctx.snapshots.resolveBlockTarget(params.paneId, options);
    const { pane, proc } = await inspectBlock(ctx.inspectCtx, block, options);
    if (pane.agent !== null || !isShellForeground(proc)) {
      throw new BackendError("agent_pane_busy", `Rex block ${params.paneId} is not at an idle shell prompt`);
    }
    const paneId = toRexPaneId(block.id, block.host);
    const wsId = toRexWorkspaceId(block.sessionId, block.host);
    const tabId = toRexTabId(block.windowId, block.host);
    const agentName = params.name?.trim() || `${params.kind}-${block.id}`;
    ctx.customNames.set(paneId, agentName);
    const commandLine = argv.map(posixQuote).join(" ");
    await ctx.runServerFor(block.host, ["send", "-s", block.sessionId, "-b", block.id], {
      stdin: commandLine,
      signal: options.signal,
    });
    await ctx.runServerFor(block.host, ["send-key", "-s", block.sessionId, "-b", block.id, "enter"], {
      signal: options.signal,
    });
    ctx.pendingLaunches.set(paneId, { name: agentName, kind: params.kind, startedAt: Date.now() });
    ctx.snapshots.invalidateHostCache(block.host);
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
      state_change_seq: 0,
      completion_seq: null,
      cwd: pane.cwd ?? params.cwd ?? null,
      foreground_cwd: pane.foreground_cwd ?? pane.cwd ?? params.cwd ?? null,
      revision: ctx.nextRevision(paneId),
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
      const wins = await ctx.snapshots.rawListWindowsFor(host, options);
      sessionId = wins.find((w) => w.id === tabTarget.id)?.sessionId ?? null;
    }
  }
  if (!sessionId) {
    const sessions = await ctx.snapshots.rawListSessionsFor(null, options);
    if (sessions.length > 0) {
      sessionId = sessions[0]!.id;
    } else {
      const ws = await rexCreateWorkspace(ctx, { cwd: params.cwd, label: "paseo" }, options);
      sessionId = parseRexWorkspaceId(ws.workspace.workspace_id)!;
    }
  }

  const args = ["run", "-s", sessionId];
  if (params.cwd) args.push("--cwd", params.cwd);
  args.push("--keep-open", "--focus=false", "--json", "--", ...argv);

  const { stdout } = await ctx.runServerFor(host, args, { signal: options.signal });
  ctx.snapshots.invalidateHostCache(host);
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
    ctx.customNames.set(paneId, params.name.trim());
  }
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
    state_change_seq: 0,
    completion_seq: null,
    cwd: params.cwd ?? null,
    foreground_cwd: params.cwd ?? null,
    revision: ctx.nextRevision(paneId),
  };
  return { type: "agent_started", agent };
}

export async function rexAgentPrompt(
  ctx: RexActionsContext,
  params: AgentPromptParams & { allowWorking?: boolean },
  options: RequestOptions = {},
): Promise<AgentPromptedResult> {
  const allowWorking = params.allowWorking === true;
  if (!params.text) {
    throw new BackendError("empty_agent_prompt", "agent prompt must not be empty");
  }
  const { agent } = await ctx.agentGet(params.target, options);
  if (!agent.agent) {
    throw new BackendError("agent_not_found", `No active coding agent in Rex pane: ${params.target}`);
  }
  if (agent.agent_status === "blocked") {
    throw new BackendError("agent_blocked", `Rex agent ${params.target} is blocked and requires interactive approval`);
  }
  if (agent.agent_status === "working" && !allowWorking) {
    throw new BackendError("agent_not_ready", `Rex agent ${params.target} is currently working`);
  }
  const block = await ctx.snapshots.resolveBlockTarget(agent.pane_id, options);
  const eventJson = JSON.stringify({
    block_id: block.id,
    event: { type: "paste", payload: { text: sanitizeBracketedText(params.text) } },
  });
  await ctx.runServerFor(block.host, ["api", "call", "-s", block.sessionId, "block.event", eventJson], {
    signal: options.signal,
  });
  await sleepMs(ctx.promptEnterDelayMs, options.signal);
  await ctx.runServerFor(block.host, ["send-key", "-s", block.sessionId, "-b", block.id, "enter"], {
    signal: options.signal,
  });
  ctx.snapshots.invalidateHostCache(block.host);
  return {
    type: "agent_prompted",
    agent: {
      ...agent,
      agent_status: "working",
      state_change_seq: agent.state_change_seq + 1,
      revision: ctx.nextRevision(agent.pane_id),
    },
  };
}
