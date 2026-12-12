import type { AgentProbeTable } from "../backend/agent-probes.js";
import { buildLocalProcessIdentity, buildRemoteProcessIdentity } from "../backend/process-identity.js";
import { canonicalTtyDevicePath } from "../backend/ps-table-cache.js";
import { BackendError, type RequestOptions } from "../backend/types.js";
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
import { isShellProcess } from "../shell.js";
import { readRexSessionHook } from "./hooks.js";
import { parseRexPaneTarget, toRexPaneId, toRexTabId, toRexWorkspaceId } from "./ids.js";
import {
  asRecord,
  asString,
  extractResumeRecords,
  mapRexProgramStatus,
  parseJsonSafe,
  parseProcessPayload,
  parseProgramStatusPayload,
  parseRexFileUrl,
  type RawRexBlock,
} from "./parse.js";
import type { RexBlockRegistry, RexCoreConfig, RexTransport } from "./core.js";
import type { RexHostSnapshots } from "./snapshot.js";

const SHELL_COMMAND_FLAG_RE = /^-[A-Za-z]*c[A-Za-z]*$/;
const SHELL_COMMAND_LONG_FLAGS = new Set(["--command", "-command", "-file"]);
const SHELL_OPTION_WITH_ARG = new Set([
  "-o",
  "+o",
  "-O",
  "+O",
  "--rcfile",
  "--init-file",
  "--init-command",
  "-C",
  "--config",
  "--env-config",
]);

/**
 * True when the foreground process group is a plain interactive shell (not a shell wrapper running a command
 * or script such as `sh -c ...` or `bash wrapper.sh`, and with no non-shell sibling in the foreground group).
 */
export function isPlainShellForeground(
  proc: Pick<PaneProcessInfo, "foreground_process_group_id" | "foreground_processes">,
): boolean {
  const pgid = proc.foreground_process_group_id;
  if (!pgid) return false;
  const leader = proc.foreground_processes.find((p) => p.pid === pgid);
  if (!leader || !isShellProcess(leader)) return false;
  if (proc.foreground_processes.some((p) => p.pid !== leader.pid && !isShellProcess(p))) {
    return false;
  }
  const rawArgv =
    leader.argv && leader.argv.length > 0
      ? leader.argv
      : leader.cmdline?.trim()
        ? leader.cmdline.trim().split(/\s+/)
        : [];
  const args = rawArgv.slice(1);
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg) continue;
    if (afterDoubleDash) return false;
    if (arg === "--" || arg === "-") {
      afterDoubleDash = true;
      continue;
    }
    const lower = arg.toLowerCase();
    if (
      SHELL_COMMAND_FLAG_RE.test(arg) ||
      SHELL_COMMAND_LONG_FLAGS.has(lower) ||
      lower.startsWith("--command=") ||
      lower.startsWith("-command=") ||
      lower.startsWith("-file=")
    ) {
      return false;
    }
    if (SHELL_OPTION_WITH_ARG.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-") || arg.startsWith("+")) {
      continue;
    }
    return false;
  }
  return true;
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

  async inspectBlock(
    block: RawRexBlock,
    options: RequestOptions,
  ): Promise<{ pane: PaneInfo; agent: AgentInfo | null; proc: PaneProcessInfo }> {
    const paneId = toRexPaneId(block.id, block.host);
    const workspaceId = toRexWorkspaceId(block.sessionId, block.host);
    const tabId = toRexTabId(block.windowId, block.host);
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
    const progStatus = parseProgramStatusPayload(progStatusRaw);
    const probes = this.config.getProbes();
    const agentKind = detectRexAgentKind(proc, progStatus?.app, probes);
    const status: AgentStatus = agentKind !== null ? mapRexProgramStatus(progStatus) : "unknown";

    let agentSession: AgentSessionInfo | null = null;
    if (agentKind) {
      agentSession = await this.resolveBlockSessionRef(block, agentKind, proc, options);
    }

    const customName = this.blocks.customNames.get(paneId) ?? null;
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
    const pendingLaunch =
      rawPending && Date.now() - rawPending.startedAt < 60_000
        ? rawPending
        : (rawPending ? (this.blocks.pendingLaunches.delete(paneId), undefined) : undefined);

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

    return { pane, agent, proc };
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

  private async resolveBlockSessionRef(
    block: RawRexBlock,
    agentKind: string,
    proc: PaneProcessInfo,
    options: RequestOptions,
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
      readFallback: async () => {
        // Layer 4: Native OSC 7577 `program_resume_records`
        const resumeRaw = await this.blockCallJson(block.host, block.sessionId, block.id, "program_resume_records", options);
        const probes = this.config.getProbes();
        for (const rec of extractResumeRecords(resumeRaw)) {
          if (rec.program) {
            const recKind = probes.mapAppHint(rec.program);
            if (recKind && recKind !== agentKind && probes.entries.some((entry) => entry.kind === recKind)) {
              continue;
            }
          }
          const ref = extractSessionRefFromArgv(agentKind, rec.argv);
          if (ref) return { source: `rex:resume:${agentKind}`, agent: agentKind, ...ref };
        }
        return null;
      },
      fallbackLocalOnly: false,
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
  ): Promise<unknown> {
    try {
      const { stdout } = await this.transport.runServerFor(host, ["block", "call", "-s", sessionId, "-b", blockId, method], {
        signal: options.signal,
      });
      return parseJsonSafe(stdout);
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      return null;
    }
  }

  private async blockCallPwd(
    host: string | null,
    sessionId: string,
    blockId: string,
    options: RequestOptions,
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
      if (error instanceof BackendError && error.code === "aborted") throw error;
      return null;
    }
  }

  private async blockCallTitle(
    host: string | null,
    sessionId: string,
    blockId: string,
    options: RequestOptions,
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
      if (error instanceof BackendError && error.code === "aborted") throw error;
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
