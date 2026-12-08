import { BackendError, type RequestOptions } from "../backend/types.js";
import type { AgentInfo, AgentSessionInfo, PaneInfo, PaneProcessInfo } from "../backend/protocol.js";
import { readAgyPidSessionId } from "../harness/agy/paths.js";
import { readClaudePidSessionId } from "../harness/claude/paths.js";
import { extractSessionRefFromArgv } from "../herdr-core/session-resolve.js";
import { mapHcAppToAgentKind } from "../herdr-core/parse.js";
import { detectTmuxAgentKind, stripAnsi } from "../tmux/detect.js";
import { readRexSessionHook, type RexHookStoreOptions } from "./hooks.js";
import { toRexPaneId, toRexTabId, toRexWorkspaceId } from "./ids.js";
import {
  asRecord,
  asString,
  extractResumeArgvs,
  mapRexProgramStatus,
  parseJsonSafe,
  parseProcessPayload,
  parseProgramStatusPayload,
  parseRexFileUrl,
  type RawRexBlock,
  type RexPendingLaunch,
} from "./parse.js";
import type { RexRunServerForFn } from "./transport.js";

export interface RexBlockInspectContext {
  readonly runServerFor: RexRunServerForFn;
  readonly hookOpts: RexHookStoreOptions;
  readonly readProcArgv: (pid: number) => Promise<string[] | null>;
  readonly customNames: Map<string, string | null>;
  readonly revisionByBlock: Map<string, number>;
  readonly pendingLaunches: Map<string, RexPendingLaunch>;
}

export async function blockCallJson(
  runServerFor: RexRunServerForFn,
  host: string | null,
  sessionId: string,
  blockId: string,
  method: string,
  options: RequestOptions,
): Promise<unknown> {
  try {
    const { stdout } = await runServerFor(host, ["block", "call", "-s", sessionId, "-b", blockId, method], {
      signal: options.signal,
    });
    return parseJsonSafe(stdout);
  } catch (error) {
    if (error instanceof BackendError && error.code === "aborted") throw error;
    return null;
  }
}

export async function blockCallPwd(
  runServerFor: RexRunServerForFn,
  host: string | null,
  sessionId: string,
  blockId: string,
  options: RequestOptions,
): Promise<string | null> {
  try {
    const { stdout } = await runServerFor(host, ["block", "call", "-s", sessionId, "-b", blockId, "pwd"], {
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
    if (error instanceof BackendError && error.code === "aborted") throw error;
    return null;
  }
}

export async function blockCallTitle(
  runServerFor: RexRunServerForFn,
  host: string | null,
  sessionId: string,
  blockId: string,
  options: RequestOptions,
): Promise<string | null> {
  try {
    const { stdout } = await runServerFor(host, ["block", "call", "-s", sessionId, "-b", blockId, "title"], {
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
    if (error instanceof BackendError && error.code === "aborted") throw error;
    return null;
  }
}

export async function enrichProcessArgv(
  readProcArgv: (pid: number) => Promise<string[] | null>,
  proc: PaneProcessInfo,
): Promise<void> {
  const fg = proc.foreground_processes[0];
  if (!fg || (fg.argv?.length ?? 0) > 1) return;
  const fullArgv = await readProcArgv(fg.pid);
  if (fullArgv && fullArgv.length > 0) {
    fg.argv = fullArgv;
    fg.argv0 = fullArgv[0] ?? fg.argv0;
    fg.cmdline = fullArgv.join(" ");
  }
}

export async function resolveBlockSessionRef(
  ctx: Pick<RexBlockInspectContext, "runServerFor" | "hookOpts">,
  block: RawRexBlock,
  agentKind: string,
  proc: PaneProcessInfo,
  options: RequestOptions,
): Promise<AgentSessionInfo | null> {
  // Layer 1 (local only): Lightweight `$REX_BLOCK` hook file
  if (!block.host) {
    const fromHook = await readRexSessionHook(block.id, agentKind, ctx.hookOpts);
    if (fromHook) return fromHook;
  }

  // Layer 2: Foreground process argv resume flags
  const fgProc = proc.foreground_processes[0];
  const fromArgv = extractSessionRefFromArgv(agentKind, fgProc?.argv);
  if (fromArgv) return { source: `rex:${agentKind}`, agent: agentKind, ...fromArgv };

  // Layer 3 (local only): Native PID session records (Claude `~/.claude/sessions/<fgPid>.json`, Antigravity `/proc/<fgPid>/fd/*` lock)
  if (!block.host) {
    if (agentKind === "claude") {
      const fgPid = proc.foreground_process_group_id ?? fgProc?.pid ?? null;
      if (fgPid !== null) {
        const pidSessionId = await readClaudePidSessionId(fgPid, {
          home: ctx.hookOpts.home,
          env: ctx.hookOpts.env,
        });
        if (pidSessionId) {
          return { source: "rex:claude-pid", agent: "claude", kind: "id", value: pidSessionId };
        }
      }
    }
    if (agentKind === "agy") {
      const fgPid = fgProc?.pid ?? proc.foreground_process_group_id ?? null;
      if (fgPid !== null) {
        const pidSessionId = await readAgyPidSessionId(fgPid, {
          home: ctx.hookOpts.home,
          env: ctx.hookOpts.env,
        });
        if (pidSessionId) {
          return { source: "rex:agy-pid", agent: "agy", kind: "id", value: pidSessionId };
        }
      }
    }
  }

  // Layer 4: Native OSC 7577 `program_resume_records`
  const resumeRaw = await blockCallJson(ctx.runServerFor, block.host, block.sessionId, block.id, "program_resume_records", options);
  for (const argv of extractResumeArgvs(resumeRaw)) {
    const ref = extractSessionRefFromArgv(agentKind, argv);
    if (ref) return { source: `rex:resume:${agentKind}`, agent: agentKind, ...ref };
  }
  return null;
}

export async function inspectBlock(
  ctx: RexBlockInspectContext,
  block: RawRexBlock,
  options: RequestOptions,
): Promise<{ pane: PaneInfo; agent: AgentInfo | null; proc: PaneProcessInfo }> {
  const paneId = toRexPaneId(block.id, block.host);
  const workspaceId = toRexWorkspaceId(block.sessionId, block.host);
  const tabId = toRexTabId(block.windowId, block.host);

  const [procRaw, pwd, titleRaw, progStatusRaw] = await Promise.all([
    blockCallJson(ctx.runServerFor, block.host, block.sessionId, block.id, "process", options),
    blockCallPwd(ctx.runServerFor, block.host, block.sessionId, block.id, options),
    blockCallTitle(ctx.runServerFor, block.host, block.sessionId, block.id, options),
    blockCallJson(ctx.runServerFor, block.host, block.sessionId, block.id, "program_status", options),
  ]);

  const proc = parseProcessPayload(paneId, procRaw, pwd);
  if (!block.host) {
    await enrichProcessArgv(ctx.readProcArgv, proc);
  }
  const progStatus = parseProgramStatusPayload(progStatusRaw);
  const agentFromStatus = mapHcAppToAgentKind(progStatus?.app);
  const agentKind = agentFromStatus ?? detectTmuxAgentKind(proc);
  const status = mapRexProgramStatus(progStatus);

  let agentSession: AgentSessionInfo | null = null;
  if (agentKind) {
    agentSession = await resolveBlockSessionRef(ctx, block, agentKind, proc, options);
  }

  const customName = ctx.customNames.get(paneId) ?? null;
  const rawTitle = progStatus?.title?.trim() || progStatus?.msg?.trim() || titleRaw || block.label || null;
  const cwd = pwd ?? proc.foreground_processes[0]?.cwd ?? null;
  const fgCwd = proc.foreground_processes[0]?.cwd ?? cwd;
  const revision = ctx.revisionByBlock.get(paneId) ?? 1;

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
    ctx.pendingLaunches.delete(paneId);
  }
  const rawPending = ctx.pendingLaunches.get(paneId);
  const pendingLaunch =
    rawPending && Date.now() - rawPending.startedAt < 60_000
      ? rawPending
      : (rawPending ? (ctx.pendingLaunches.delete(paneId), undefined) : undefined);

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
        state_change_seq: 0,
        completion_seq: null,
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
          state_change_seq: 0,
          completion_seq: null,
          cwd,
          foreground_cwd: fgCwd,
          revision,
        }
      : null;

  return { pane, agent, proc };
}
