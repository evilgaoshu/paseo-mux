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
import {
  parseHcPaneId,
  parseHcTabId,
  parseHcWorkspaceId,
  toHcPaneId,
  toHcTabId,
  toHcWorkspaceId,
} from "./ids.js";
import {
  buildProcessInfo,
  DEFAULT_SPACE_ID,
  DEFAULT_TAB_ID,
  detectHcAgentKind,
  mapAgentExecutable,
  mapKeyNameForHc,
  posixQuote,
  type HcTerminal,
} from "./parse.js";
import type { HerdrCoreSnapshotStore } from "./snapshot.js";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  PROMPT_REQUEST_TIMEOUT_MS,
  type HcRpcCallFn,
} from "./transport.js";

export interface HcActionsContext {
  readonly rpcCall: HcRpcCallFn;
  readonly sendFramedBracketedPaste: (
    addr: string,
    text: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly snapshots: HerdrCoreSnapshotStore;
  readonly agentGet: (target: string, options?: RequestOptions) => Promise<AgentInfoResult>;
}

export async function hcCreateWorkspace(
  ctx: HcActionsContext,
  params: { cwd?: string; label?: string },
  options: RequestOptions = {},
): Promise<WorkspaceCreatedResult> {
  const spaceId = (params.label ?? "paseo")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || `paseo-${Date.now().toString(36)}`;
  const tabId = DEFAULT_TAB_ID;
  const term = (await ctx.rpcCall(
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
  ctx.snapshots.invalidate();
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

export async function hcCloseWorkspace(
  ctx: HcActionsContext,
  workspaceId: string,
  options: RequestOptions = {},
): Promise<{ type: "ok" }> {
  const spaceId = parseHcWorkspaceId(workspaceId);
  if (!spaceId) throw new BackendError("invalid_params", `Invalid herdr-core workspace_id: ${workspaceId}`);
  const terminals = await ctx.snapshots.fetchLiveTerminals(options);
  const matching = terminals.filter((t) => (t.labels?.["herdr.space"] ?? DEFAULT_SPACE_ID) === spaceId);
  for (const term of matching) {
    await ctx.rpcCall("terminal.kill", { terminal: term.address }, DEFAULT_REQUEST_TIMEOUT_MS, options.signal).catch(
      () => undefined,
    );
  }
  ctx.snapshots.invalidate();
  return { type: "ok" };
}

export async function hcCreateTab(
  ctx: HcActionsContext,
  params: { workspaceId?: string; cwd?: string; label?: string },
  options: RequestOptions = {},
): Promise<TabCreatedResult> {
  const spaceId = params.workspaceId ? parseHcWorkspaceId(params.workspaceId) : DEFAULT_SPACE_ID;
  if (!spaceId) throw new BackendError("invalid_params", `Invalid herdr-core workspace_id: ${params.workspaceId}`);
  const tabRawId =
    (params.label ?? "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || `tab-${Date.now().toString(36)}`;

  const term = (await ctx.rpcCall(
    "terminal.run",
    {
      ...(params.cwd ? { cwd: params.cwd } : {}),
      keep: true,
      outlive_parent: true,
      labels: { "herdr.space": spaceId, "herdr.tab": tabRawId },
    },
    DEFAULT_REQUEST_TIMEOUT_MS,
    options.signal,
  )) as HcTerminal;

  const wsId = toHcWorkspaceId(spaceId);
  const fullTabId = toHcTabId(spaceId, tabRawId);
  const paneId = toHcPaneId(term.address);
  const cwd = term.cwd ?? params.cwd ?? null;
  ctx.snapshots.invalidate();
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

export async function hcCloseTab(
  ctx: HcActionsContext,
  tabId: string,
  options: RequestOptions = {},
): Promise<{ type: "ok" }> {
  const parsed = parseHcTabId(tabId);
  if (!parsed) throw new BackendError("invalid_params", `Invalid herdr-core tab_id: ${tabId}`);
  const terminals = await ctx.snapshots.fetchLiveTerminals(options);
  const matching = terminals.filter(
    (t) =>
      (t.labels?.["herdr.space"] ?? DEFAULT_SPACE_ID) === parsed.spaceId &&
      (t.labels?.["herdr.tab"] ?? DEFAULT_TAB_ID) === parsed.tabId,
  );
  for (const term of matching) {
    await ctx.rpcCall("terminal.kill", { terminal: term.address }, DEFAULT_REQUEST_TIMEOUT_MS, options.signal).catch(
      () => undefined,
    );
  }
  ctx.snapshots.invalidate();
  return { type: "ok" };
}

export async function hcReadPane(
  ctx: HcActionsContext,
  paneId: string,
  params: { source?: string; lines?: number; stripAnsi?: boolean } = {},
  options: RequestOptions = {},
): Promise<PaneReadResult> {
  const addr = parseHcPaneId(paneId);
  if (!addr) throw new BackendError("pane_not_found", `Invalid herdr-core pane_id: ${paneId}`);
  const lines = params.source === "visible" ? 0 : Math.max(0, Math.min(params.lines ?? 0, 2000));
  const reply = (await ctx.rpcCall(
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

export async function hcPaneSendKeys(
  ctx: HcActionsContext,
  paneId: string,
  keys: readonly string[],
  options: RequestOptions = {},
): Promise<{ type: "ok" }> {
  const addr = parseHcPaneId(paneId);
  if (!addr) throw new BackendError("pane_not_found", `Invalid herdr-core pane_id: ${paneId}`);
  if (!keys.length) return { type: "ok" };
  await ctx.rpcCall(
    "terminal.keys",
    { terminal: addr, keys: keys.map(mapKeyNameForHc) },
    DEFAULT_REQUEST_TIMEOUT_MS,
    options.signal,
  );
  ctx.snapshots.invalidate();
  return { type: "ok" };
}

export async function hcSendText(
  ctx: HcActionsContext,
  paneId: string,
  text: string,
  options: RequestOptions = {},
  bracketed = false,
): Promise<{ type: "ok" }> {
  const addr = parseHcPaneId(paneId);
  if (!addr) throw new BackendError("pane_not_found", `Invalid herdr-core pane_id: ${paneId}`);
  if (!text) return { type: "ok" };
  if (bracketed) {
    await ctx.sendFramedBracketedPaste(addr, text, DEFAULT_REQUEST_TIMEOUT_MS, options.signal);
    ctx.snapshots.invalidate();
    return { type: "ok" };
  }
  const keys = [...text].map((ch) => (ch === " " ? "space" : ch === "\n" ? "enter" : ch));
  await ctx.rpcCall("terminal.keys", { terminal: addr, keys }, DEFAULT_REQUEST_TIMEOUT_MS, options.signal);
  ctx.snapshots.invalidate();
  return { type: "ok" };
}

export async function hcRenameAgent(
  ctx: HcActionsContext,
  target: string,
  name: string | null,
  options: RequestOptions = {},
): Promise<AgentInfoResult> {
  const { agent } = await ctx.agentGet(target, options);
  const addr = parseHcPaneId(agent.pane_id)!;
  await ctx.rpcCall(
    "terminal.label",
    { terminal: addr, labels: { "paseo.name": name ?? "" } },
    DEFAULT_REQUEST_TIMEOUT_MS,
    options.signal,
  );
  ctx.snapshots.invalidate();
  return { type: "agent_info", agent: { ...agent, name, revision: agent.revision + 1 } };
}

export async function hcStartAgent(
  ctx: HcActionsContext,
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
  // shell terminal so the shell inherits the user's login PATH and no duplicate orphan terminal is created.
  if (params.paneId) {
    const addr = parseHcPaneId(params.paneId);
    if (!addr) throw new BackendError("pane_not_found", `Invalid herdr-core pane_id: ${params.paneId}`);
    const term = (await ctx.rpcCall(
      "terminal.get",
      { terminal: addr },
      DEFAULT_REQUEST_TIMEOUT_MS,
      options.signal,
    )) as HcTerminal | null;
    if (!term || !term.address || term.state === "finished") {
      throw new BackendError("pane_not_found", `herdr-core terminal not found: ${params.paneId}`);
    }
    const proc = buildProcessInfo(term, null);
    if (detectHcAgentKind(term, proc) !== null || !isShellForeground(proc)) {
      throw new BackendError("agent_pane_busy", `herdr-core terminal ${params.paneId} is not at an idle shell prompt`);
    }

    const agentName = params.name?.trim() || `${params.kind}-${addr}`;
    const spaceId =
      term.labels?.["herdr.space"]?.trim() ||
      (params.workspaceId ? parseHcWorkspaceId(params.workspaceId) : null) ||
      DEFAULT_SPACE_ID;
    const tabRawId =
      term.labels?.["herdr.tab"]?.trim() ||
      (params.tabId ? parseHcTabId(params.tabId)?.tabId : null) ||
      DEFAULT_TAB_ID;
    await ctx.rpcCall(
      "terminal.label",
      { terminal: addr, labels: { "paseo.name": agentName } },
      DEFAULT_REQUEST_TIMEOUT_MS,
      options.signal,
    ).catch(() => undefined);

    const commandLine = argv.map(posixQuote).join(" ");
    await ctx.rpcCall(
      "terminal.send",
      { terminal: addr, text: commandLine, force: false },
      PROMPT_REQUEST_TIMEOUT_MS,
      options.signal,
    );

    ctx.snapshots.pendingLaunches.set(addr, { name: agentName, kind: params.kind, startedAt: Date.now() });
    ctx.snapshots.invalidate();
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
      workspace_id: toHcWorkspaceId(spaceId),
      tab_id: toHcTabId(spaceId, tabRawId),
      pane_id: paneId,
      focused: false,
      launch_pending: true,
      interactive_ready: false,
      state_change_seq: term.turn ?? 0,
      completion_seq: null,
      cwd: term.cwd ?? params.cwd ?? null,
      foreground_cwd: term.foreground?.cwd ?? term.cwd ?? params.cwd ?? null,
      revision: ctx.snapshots.nextRevision(addr),
    };
    return { type: "agent_started", agent };
  }

  const parsedTab = params.tabId ? parseHcTabId(params.tabId) : null;
  const spaceId = parsedTab?.spaceId ?? (params.workspaceId ? parseHcWorkspaceId(params.workspaceId) : null) ?? DEFAULT_SPACE_ID;
  const tabRawId = parsedTab?.tabId ?? DEFAULT_TAB_ID;
  const labels: Record<string, string> = { "herdr.space": spaceId, "herdr.tab": tabRawId };
  if (params.name) labels["paseo.name"] = params.name;

  const term = (await ctx.rpcCall(
    "terminal.run",
    {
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

  const mapped = await ctx.snapshots.mapTerminal(term);
  if (!mapped.agent) {
    ctx.snapshots.pendingLaunches.set(term.address, {
      name: params.name ?? term.name ?? `${params.kind}-${term.address}`,
      kind: params.kind,
      startedAt: Date.now(),
    });
  }
  ctx.snapshots.invalidate();
  const agent: AgentInfo = mapped.agent ?? {
    terminal_id: toHcPaneId(term.address),
    name: params.name ?? term.name ?? null,
    agent: null,
    title: term.title ?? params.name ?? params.kind,
    terminal_title: term.title ?? null,
    terminal_title_stripped: term.title ?? null,
    display_agent: params.kind,
    agent_status: "unknown",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: null,
    workspace_id: toHcWorkspaceId(spaceId),
    tab_id: toHcTabId(spaceId, tabRawId),
    pane_id: toHcPaneId(term.address),
    focused: false,
    launch_pending: true,
    interactive_ready: false,
    state_change_seq: term.turn ?? 0,
    completion_seq: null,
    cwd: term.cwd ?? params.cwd ?? null,
    foreground_cwd: term.foreground?.cwd ?? term.cwd ?? params.cwd ?? null,
    revision: ctx.snapshots.nextRevision(term.address),
  };
  return { type: "agent_started", agent };
}

export async function hcAgentPrompt(
  ctx: HcActionsContext,
  params: AgentPromptParams & { allowWorking?: boolean },
  options: RequestOptions = {},
): Promise<AgentPromptedResult> {
  if (!params.text) {
    throw new BackendError("empty_agent_prompt", "agent prompt must not be empty");
  }
  const { agent } = await ctx.agentGet(params.target, options);
  const addr = parseHcPaneId(agent.pane_id)!;
  if (agent.agent_status === "blocked") {
    throw new BackendError("agent_blocked", `agent ${params.target} is blocked and requires interactive input`);
  }
  if ((agent.agent_status === "working" && !params.allowWorking) || agent.launch_pending || !agent.agent) {
    throw new BackendError("agent_not_ready", `agent ${params.target} is not ready for input`);
  }

  // Do NOT pass `if: "idle"` because idle `herdr-core` agents frequently sit in `"done"`.
  // Server-side `force: false` still refuses `"blocked"` atomically on the daemon side.
  const sendResult = (await ctx.rpcCall(
    "terminal.send",
    { terminal: addr, text: params.text, force: false },
    PROMPT_REQUEST_TIMEOUT_MS,
    options.signal,
  )) as { turn?: number; started?: boolean | null };
  ctx.snapshots.invalidate();

  const turn = typeof sendResult?.turn === "number" ? sendResult.turn : agent.state_change_seq + 1;
  return {
    type: "agent_prompted",
    agent: {
      ...agent,
      agent_status: "working",
      state_change_seq: Math.max(agent.state_change_seq + 1, turn),
      revision: ctx.snapshots.nextRevision(addr),
    },
  };
}
