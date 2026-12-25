import type { BackendCapabilities, BackendRequestFn } from "./backend/pane-backend.js";
import type { BlockingSubprocess, CliVersions, CompanionStatus, InputMode, PaseoUsageGuard } from "../shared/rpc.js";
import { remoteHostOf } from "../shared/remote.js";
import { probeCliVersions } from "./cli-versions.js";
import { isShellProcess } from "./shell.js";
import { terminalProgramOf } from "./terminal-programs.js";
import {
  isDefaultBlockingSubprocessReaderDisabled,
  readLocalBlockingSubprocess,
} from "./backend/blocking-subprocess.js";
import { extractAgentRootPid } from "./backend/blocking-subprocess-tree.js";
import { type AgentInfo, type AgentSessionRef, type PaneProcessInfo, PaneProcessInfoResultSchema } from "./backend/protocol.js";
import type { HarnessAdapter, HarnessHostContext } from "./harness/types.js";
import type { AdapterResolver } from "./harness/resolve.js";
import { type TranscriptSummaryCache, EMPTY_SUMMARY, laterIso, pickLastActivity, type TranscriptSummary } from "./activity.js";
import { checkPaseoUsageGuard } from "./paseo-usage-guard.js";
import { ownerAdapter, type ReconciledTerminal } from "./rpc-chats.js";
import type { ManagementDeps } from "./rpc-context.js";
import { withDeadline } from "./rpc-support.js";

/** Longest the overview waits for one agent's session-file facts; past it the row simply has none (the read carries on in the background). */
export const FACTS_DEADLINE_MS = 1500;

export interface AgentFacts {
  summary: TranscriptSummary;
  /** True only when a transcript read actually succeeded (distinguishes "read with no assistant replies" from timeout/error/disabled/remote). */
  transcriptRead: boolean;
  lastActivity: ReturnType<typeof pickLastActivity>;
}

export interface PaneProgram {
  name: string;
  processName: string;
  isShell: boolean;
}

/** Read-only probes of agents, panes, companions and CLIs that feed `mux.overview` and `mux.diagnostics`. */
export interface StatusProbes {
  /** Session-file facts for one agent; a missing or unreadable file is just "no facts". */
  readFacts(agent: AgentInfo, chatAt: string | null, adapter: HarnessAdapter | undefined): Promise<AgentFacts>;
  /** Read-only detection: does each harness process have its input endpoint or degraded fallback? (one process_info per agent) */
  readInputReady(
    req: BackendRequestFn,
    agents: readonly AgentInfo[],
    reconciled: Map<string, ReconciledTerminal>,
    enabled: (adapterId: string) => boolean,
    processCache?: Map<string, Promise<PaneProcessInfo | null>>,
    capabilities?: (paneId?: string) => BackendCapabilities,
  ): Promise<Map<string, InputMode | null>>;
  /**
   * The foreground program of each pane with no agent (one `pane.process_info` each, bounded): `name` for display and
   * `processName`, the kernel's name, which close verification compares with the live process. A pane the backend can't read, or one
   * that answers too slowly, has no entry: the row then says "Terminal" instead of a program name.
   */
  readPrograms(
    req: BackendRequestFn,
    plain: readonly AgentInfo[],
    processCache?: Map<string, Promise<PaneProcessInfo | null>>,
  ): Promise<Map<string, PaneProgram>>;
  /**
   * Display-only longest-running descendant subprocess for each local agent in `candidates`.
   * Reuses any `PaneProcessInfo` already fetched in the same RPC call and skips remote panes.
   */
  readBlockingSubprocesses(
    req: BackendRequestFn,
    candidates: readonly AgentInfo[],
    knownProcesses?: ReadonlyMap<string, PaneProcessInfo | null>,
    processCache?: Map<string, Promise<PaneProcessInfo | null>>,
  ): Promise<Map<string, BlockingSubprocess>>;
  /** Collect companion install status from every adapter that exposes one (failing checks become `unknown`). */
  readCompanions(): Promise<{ companion: CompanionStatus; companions: Record<string, CompanionStatus> }>;
  readUsageGuard(): Promise<PaseoUsageGuard>;
  readCliVersions(rexBin: string | undefined, enabled: (adapterId: string) => boolean): Promise<CliVersions | undefined>;
}

/** Fetch cached `pane.process_info` for one pane, deduplicated through `processCache` and bounded by `FACTS_DEADLINE_MS`. */
export function fetchCachedPaneProcess(
  req: BackendRequestFn,
  paneId: string,
  processCache?: Map<string, Promise<PaneProcessInfo | null>>,
): Promise<PaneProcessInfo | null> {
  const existing = processCache?.get(paneId);
  if (existing) return existing;
  const promise = withDeadline(
    req("pane.process_info", { pane_id: paneId, cached: true })
      .then((reply) => {
        const parsed = PaneProcessInfoResultSchema.parse(reply).process_info;
        return parsed.pane_id === paneId ? parsed : null;
      })
      .catch(() => null),
    FACTS_DEADLINE_MS,
  );
  processCache?.set(paneId, promise);
  return promise;
}

export function createStatusProbes({
  deps,
  resolver,
  now,
  home,
  hostContext,
  transcripts,
}: {
  deps: ManagementDeps;
  resolver: AdapterResolver;
  now: () => number;
  home: () => string;
  hostContext: () => HarnessHostContext;
  transcripts: TranscriptSummaryCache;
}): StatusProbes {
  const sessionRootsFor = (adapter: HarnessAdapter): string[] =>
    deps.sessionRoots ? deps.sessionRoots(adapter.id) : (adapter.sessionRoots?.(hostContext()) ?? []);

  const readFacts = async (agent: AgentInfo, chatAt: string | null, adapter: HarnessAdapter | undefined): Promise<AgentFacts> => {
    const session = agent.agent_session;
    const isRemote = (remoteHostOf(agent.terminal_id) ?? remoteHostOf(agent.pane_id)) !== null;
    let read = null;
    if (adapter && session && !isRemote) {
      const ref: AgentSessionRef = { kind: session.kind, value: session.value };
      const ctx = hostContext();
      const cwd = agent.cwd ?? agent.foreground_cwd ?? "";
      if (adapter.summarizeTranscript) {
        read = await withDeadline(
          adapter.summarizeTranscript(ref, { ...ctx, cwd, deadlineMs: FACTS_DEADLINE_MS }).catch(() => null),
          FACTS_DEADLINE_MS + 500,
        );
      } else {
        const roots = sessionRootsFor(adapter);
        if (roots.length > 0) {
          const filePath = adapter.resolveSessionFile
            ? await withDeadline(Promise.resolve(adapter.resolveSessionFile(ref, { ...ctx, cwd })).catch(() => null), FACTS_DEADLINE_MS)
            : (ref.kind === "path" ? ref.value : null);
          // The path was reported by whatever runs in the pane: confine it to the owning harness's own session directory.
          if (filePath) {
            read = await withDeadline(
              transcripts.readWithin(filePath, roots, FACTS_DEADLINE_MS, adapter.foldTranscriptLines).catch(() => null),
              FACTS_DEADLINE_MS + 500,
            );
          }
        }
      }
    }
    const summary = read?.summary ?? EMPTY_SUMMARY;
    const transcriptAt = laterIso(summary.lastAssistantAt, summary.lastUserAt);
    return { summary, transcriptRead: read !== null, lastActivity: pickLastActivity({ transcriptAt, fileMtime: read?.mtime ?? null, chatAt }) };
  };

  const normalizeInputMode = (value: InputMode | boolean | null | undefined): InputMode | null => {
    if (value === true) return "companion";
    if (value === false) return "readonly";
    if (value === "companion" || value === "degraded" || value === "readonly") return value;
    return null;
  };

  const readInputReady = async (
    req: BackendRequestFn,
    agents: readonly AgentInfo[],
    reconciled: Map<string, ReconciledTerminal>,
    enabled: (adapterId: string) => boolean,
    processCache?: Map<string, Promise<PaneProcessInfo | null>>,
    capabilities?: (paneId?: string) => BackendCapabilities,
  ): Promise<Map<string, InputMode | null>> =>
    new Map(await Promise.all(agents.map(async (agent): Promise<[string, InputMode | null]> => {
      const adapter = ownerAdapter(reconciled, agent, resolver);
      if (!agent.agent || !adapter?.inputReachable || !enabled(adapter.id)) return [agent.terminal_id, null];
      if ((remoteHostOf(agent.terminal_id) ?? remoteHostOf(agent.pane_id)) !== null) return [agent.terminal_id, null];
      try {
        const process = await fetchCachedPaneProcess(req, agent.pane_id, processCache);
        if (!process) return [agent.terminal_id, null];
        const pid = process.foreground_process_group_id;
        const paneCaps = capabilities?.(agent.pane_id);
        return [
          agent.terminal_id,
          pid && adapter.isOccupant(process)
            ? normalizeInputMode(
                await adapter.inputReachable(pid, {
                  paneId: agent.pane_id,
                  terminalId: agent.terminal_id,
                  ...(paneCaps ? { capabilities: paneCaps } : {}),
                }),
              )
            : null,
        ];
      } catch {
        return [agent.terminal_id, null];
      }
    })));

  const readPrograms = async (
    req: BackendRequestFn,
    plain: readonly AgentInfo[],
    processCache?: Map<string, Promise<PaneProcessInfo | null>>,
  ): Promise<Map<string, PaneProgram>> => {
    const entries = await Promise.all(plain.map(async (agent): Promise<[string, PaneProgram] | null> => {
      const info = await fetchCachedPaneProcess(req, agent.pane_id, processCache);
      if (!info) return null;
      const leader = info.foreground_processes.find((candidate) => candidate.pid === info.foreground_process_group_id) ?? info.foreground_processes[0];
      const rawName = leader?.name ?? (info.foreground_unknown ? info.foreground_command_hint ?? undefined : undefined);
      const processName = rawName?.replace(/^-/, "").trim().slice(0, 80);
      if (!processName) return null;
      const name = (leader && terminalProgramOf(leader)) ?? processName;
      return [agent.terminal_id, { name, processName, isShell: isShellProcess({ name: rawName! }) }];
    }));
    return new Map(entries.filter((entry): entry is NonNullable<typeof entry> => entry !== null));
  };

  const readBlockingSubprocesses = async (
    req: BackendRequestFn,
    candidates: readonly AgentInfo[],
    knownProcesses?: ReadonlyMap<string, PaneProcessInfo | null>,
    processCache?: Map<string, Promise<PaneProcessInfo | null>>,
  ): Promise<Map<string, BlockingSubprocess>> => {
    if (!deps.readBlockingSubprocess && isDefaultBlockingSubprocessReaderDisabled()) {
      return new Map();
    }
    const reader = deps.readBlockingSubprocess ?? ((rootPid: number) => readLocalBlockingSubprocess(rootPid));
    const entries = await Promise.all(candidates.map(async (agent): Promise<[string, BlockingSubprocess] | null> => {
      if (!agent.agent) return null;
      // Never look up a remote pane's PID in the local process table.
      if ((remoteHostOf(agent.terminal_id) ?? remoteHostOf(agent.pane_id)) !== null) return null;
      let info = knownProcesses?.get(agent.terminal_id) ?? null;
      if (!info && !knownProcesses?.has(agent.terminal_id)) {
        info = await fetchCachedPaneProcess(req, agent.pane_id, processCache);
      }
      const rootPid = extractAgentRootPid(info);
      if (rootPid === null) return null;
      try {
        const found = await withDeadline(reader(rootPid).catch(() => null), FACTS_DEADLINE_MS);
        return found ? [agent.terminal_id, found] : null;
      } catch {
        return null;
      }
    }));
    return new Map(entries.filter((entry): entry is NonNullable<typeof entry> => entry !== null));
  };

  const readCompanions = async (): Promise<{ companion: CompanionStatus; companions: Record<string, CompanionStatus> }> => {
    const ctx = hostContext();
    const companions: Record<string, CompanionStatus> = {};
    const withCompanion = deps.harnesses.filter((adapter) => typeof adapter.companionStatus === "function");
    if (deps.companionStatus) {
      const legacy = await deps.companionStatus().then(
        (status): CompanionStatus => (status.path === undefined ? { state: status.state } : { state: status.state, path: status.path }),
        (): CompanionStatus => ({ state: "unknown" }),
      );
      if (withCompanion[0]) companions[withCompanion[0].id] = legacy;
      return { companion: legacy, companions };
    }
    await Promise.all(withCompanion.map(async (adapter) => {
      companions[adapter.id] = await adapter.companionStatus!(ctx).then(
        (status): CompanionStatus => (status.path === undefined ? { state: status.state } : { state: status.state, path: status.path }),
        (): CompanionStatus => ({ state: "unknown" }),
      );
    }));
    const primary = withCompanion[0] ? companions[withCompanion[0].id]! : { state: "current" as const };
    return { companion: primary, companions };
  };

  const readUsageGuard = (): Promise<PaseoUsageGuard> =>
    deps.paseoUsageGuard ? deps.paseoUsageGuard() : checkPaseoUsageGuard(hostContext());

  const readCliVersions = async (
    rexBin: string | undefined,
    enabled: (adapterId: string) => boolean,
  ): Promise<CliVersions | undefined> => {
    try {
      if (deps.cliVersions) return await deps.cliVersions();
      // Disabled adapters are left out entirely: turning one off in Settings means we never spawn its binary.
      const agents = deps.harnesses
        .filter((adapter): adapter is HarnessAdapter & { cliVersion: NonNullable<HarnessAdapter["cliVersion"]> } =>
          Boolean(adapter.cliVersion) && enabled(adapter.id))
        .map((adapter) => ({
          id: adapter.id,
          command: adapter.cliVersion.command,
          args: adapter.cliVersion.args,
          ...(adapter.cliVersion.fallbackArgs ? { fallbackArgs: adapter.cliVersion.fallbackArgs } : {}),
        }));
      return await probeCliVersions({
        env: deps.env,
        home: home(),
        rexBin,
        agents,
        now,
      });
    } catch {
      return undefined;
    }
  };

  return { readFacts, readInputReady, readPrograms, readBlockingSubprocesses, readCompanions, readUsageGuard, readCliVersions };
}
