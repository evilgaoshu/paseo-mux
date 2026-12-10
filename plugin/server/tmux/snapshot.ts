import { BackendError, type RequestOptions } from "../backend/types.js";
import type { AgentInfo, PaneInfo, PaneProcessInfo } from "../backend/protocol.js";
import type { AgentProbeTable } from "../backend/agent-probes.js";
import { resolveLayeredSessionRef } from "../backend/session-ref.js";
import { detectTmuxAgentKind, type TmuxStateTracker } from "./detect.js";
import { readTmuxSessionHook, type TmuxHookStoreOptions } from "./hooks.js";
import { parseTmuxPaneId, toTmuxPaneId, toTmuxTabId, toTmuxWorkspaceId } from "./ids.js";
import type { TmuxObserverSnapshot } from "./observer.js";
import type { TmuxPaneSeed } from "./process.js";
import { raceAbort, safeRawListPanes, type TmuxExecFn } from "./exec.js";

/** Default TTL (ms) for caching full `TmuxClient.snapshotState()` results and serving `pane.process_info({ cached: true })`. */
export const DEFAULT_TMUX_SNAPSHOT_CACHE_TTL_MS = 1500;
const SNAPSHOT_PANE_CONCURRENCY = 8;

export interface TmuxCachedSnapshot extends TmuxObserverSnapshot {
  processByPaneId: Map<string, PaneProcessInfo>;
  fetchedAt: number;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** The agent a target names: its namespaced or raw pane id, its terminal id, or its name. */
export function resolveTmuxAgent(agents: readonly AgentInfo[], target: string): AgentInfo | undefined {
  const rawTarget = parseTmuxPaneId(target);
  const nsTarget = rawTarget ? toTmuxPaneId(rawTarget) : target;
  return agents.find(
    (agent) => agent.pane_id === nsTarget || agent.terminal_id === nsTarget || agent.name === target,
  );
}

export interface TmuxSnapshotStoreDeps {
  execTmux: TmuxExecFn;
  tracker: TmuxStateTracker;
  inspectProcess: (seed: TmuxPaneSeed) => Promise<PaneProcessInfo>;
  hookStore: TmuxHookStoreOptions;
  getProbes: () => AgentProbeTable;
  /** TTL in ms for cached snapshots (`0` disables caching). */
  ttlMs: number;
  now: () => number;
}

/**
 * Full pane + detected-agent captures with a short TTL cache and a single shared in-flight fetch. Every tmux write
 * invalidates it, which doubles as the activity signal that resets observer idle backoff.
 */
export class TmuxSnapshotStore {
  private readonly execTmux: TmuxExecFn;
  private readonly tracker: TmuxStateTracker;
  private readonly inspectProcess: (seed: TmuxPaneSeed) => Promise<PaneProcessInfo>;
  private readonly hookStore: TmuxHookStoreOptions;
  private readonly getProbes: () => AgentProbeTable;
  readonly ttlMs: number;
  private readonly now: () => number;
  private snapshotCache: TmuxCachedSnapshot | null = null;
  private snapshotInFlight: Promise<TmuxCachedSnapshot> | null = null;
  private snapshotGeneration = 0;
  private readonly activityListeners = new Set<() => void>();

  constructor(deps: TmuxSnapshotStoreDeps) {
    this.execTmux = deps.execTmux;
    this.tracker = deps.tracker;
    this.inspectProcess = deps.inspectProcess;
    this.hookStore = deps.hookStore;
    this.getProbes = deps.getProbes;
    this.ttlMs = deps.ttlMs;
    this.now = deps.now;
  }

  /** Whether a shared snapshot fetch is currently running. */
  hasInFlight(): boolean {
    return this.snapshotInFlight !== null;
  }

  /** Every tmux write goes through here, so it doubles as the activity signal that resets observer idle backoff. */
  invalidate(): void {
    this.snapshotGeneration++;
    this.snapshotCache = null;
    this.snapshotInFlight = null;
    for (const listener of this.activityListeners) listener();
  }

  onActivity = (listener: () => void): (() => void) => {
    this.activityListeners.add(listener);
    return () => { this.activityListeners.delete(listener); };
  };

  fresh(): TmuxCachedSnapshot | null {
    if (this.ttlMs <= 0 || !this.snapshotCache) return null;
    const age = this.now() - this.snapshotCache.fetchedAt;
    return age >= 0 && age < this.ttlMs ? this.snapshotCache : null;
  }

  /** Capture full pane + detected-agent state in one coherent pass (short TTL + single-flight cached). */
  async snapshotState(options: RequestOptions = {}): Promise<TmuxObserverSnapshot> {
    const { panes, agents } = await this.get(options, false);
    return { panes, agents };
  }

  /** `force` bypasses the cache and the shared in-flight fetch (a live capture with the caller's own signal). */
  async get(options: RequestOptions, force: boolean): Promise<TmuxCachedSnapshot> {
    if (options.signal?.aborted) {
      throw new BackendError("aborted", "tmux request aborted");
    }
    if (!force) {
      const fresh = this.fresh();
      if (fresh) return fresh;

      if (this.snapshotInFlight) {
        return raceAbort(this.snapshotInFlight, options.signal);
      }
      const generation = this.snapshotGeneration;
      // Run shared in-flight fetch without a caller-specific signal so one caller aborting cannot cancel another.
      const created = this.captureSnapshot({})
        .then((snap) => {
          if (this.ttlMs > 0 && this.snapshotGeneration === generation) {
            this.snapshotCache = snap;
          }
          return snap;
        })
        .finally(() => {
          if (this.snapshotInFlight === created) {
            this.snapshotInFlight = null;
          }
        });
      created.catch(() => undefined);
      this.snapshotInFlight = created;
      return raceAbort(created, options.signal);
    }

    const generation = this.snapshotGeneration;
    const snap = await this.captureSnapshot(options);
    if (this.ttlMs > 0 && !options.signal?.aborted && this.snapshotGeneration === generation) {
      this.snapshotCache = snap;
    }
    return snap;
  }

  private async captureSnapshot(options: RequestOptions): Promise<TmuxCachedSnapshot> {
    const rawPanes = await safeRawListPanes(this.execTmux, options);
    const liveIds = new Set(rawPanes.map((p) => toTmuxPaneId(p.id)));
    this.tracker.prune(liveIds);

    const probes = this.getProbes();

    // Inspect every pane's foreground processes first with bounded concurrency so all panes share
    // a single `/proc` or `ps` table scan before any `capture-pane` latency can age out the table TTL.
    const inspected = await mapWithConcurrency(rawPanes, SNAPSHOT_PANE_CONCURRENCY, async (raw) => {
      if (options.signal?.aborted) throw new BackendError("aborted", "tmux request aborted");
      const nsPaneId = toTmuxPaneId(raw.id);
      const proc = await this.inspectProcess({
        paneId: nsPaneId,
        panePid: raw.pid,
        paneTty: raw.tty,
        paneCurrentCommand: raw.command,
        paneCurrentPath: raw.cwd,
      });
      const detectedKind = detectTmuxAgentKind(proc, probes);
      return { raw, nsPaneId, proc, detectedKind };
    });

    const enriched = await mapWithConcurrency(inspected, SNAPSHOT_PANE_CONCURRENCY, async (entry) => {
      if (options.signal?.aborted) throw new BackendError("aborted", "tmux request aborted");
      const { raw, proc, detectedKind } = entry;
      if (detectedKind === null) {
        return { ...entry, screenText: null as string | null, agentSession: null };
      }
      const leaderProc =
        (proc.foreground_process_group_id != null
          ? proc.foreground_processes.find((p) => p.pid === proc.foreground_process_group_id)
          : undefined) ?? proc.foreground_processes[0];
      const [screenText, agentSession] = await Promise.all([
        this.execTmux(["capture-pane", "-p", "-t", raw.id], { signal: options.signal })
          .then(({ stdout }) => stdout)
          .catch(() => null),
        resolveLayeredSessionRef({
          agentKind: detectedKind,
          argvSourcePrefix: "tmux",
          isLocal: true,
          readHook: async () => {
            const hookSession = await readTmuxSessionHook(raw.id, this.hookStore);
            return hookSession && hookSession.agent === detectedKind ? hookSession : null;
          },
          foregroundArgv: leaderProc?.argv,
          proc,
          pidContext: { home: this.hookStore.home, env: this.hookStore.env },
          probes,
        }),
      ]);
      return { ...entry, screenText, agentSession };
    });

    const panes: PaneInfo[] = [];
    const agents: AgentInfo[] = [];
    const processByPaneId = new Map<string, PaneProcessInfo>();

    for (const { raw, nsPaneId, proc, detectedKind, screenText, agentSession } of enriched) {
      const nsWorkspaceId = toTmuxWorkspaceId(raw.sessionId);
      const nsTabId = toTmuxTabId(raw.windowId);
      processByPaneId.set(nsPaneId, proc);

      const { state } = this.tracker.observe(nsPaneId, detectedKind, screenText);
      const fgCwd = proc.foreground_processes[0]?.cwd ?? raw.cwd ?? null;
      const title = raw.title || raw.windowName || null;

      const paneInfo: PaneInfo = {
        pane_id: nsPaneId,
        terminal_id: nsPaneId,
        workspace_id: nsWorkspaceId,
        tab_id: nsTabId,
        focused: raw.active,
        number: raw.index + 1,
        cwd: raw.cwd || null,
        foreground_cwd: fgCwd,
        restore_error: null,
        label: raw.title || raw.windowName || null,
        agent: detectedKind,
        title,
        terminal_title: title,
        terminal_title_stripped: title,
        display_agent: detectedKind,
        agent_status: state.status,
        state_labels: {},
        tokens: {},
        agent_session: agentSession,
        scroll: null,
        revision: state.revision,
      };
      panes.push(paneInfo);

      if (detectedKind !== null || state.launchPending) {
        agents.push({
          terminal_id: nsPaneId,
          name: state.name ?? (raw.title && /^[a-z][a-z0-9_-]{0,31}$/.test(raw.title) ? raw.title : null),
          agent: detectedKind,
          title,
          terminal_title: title,
          terminal_title_stripped: title,
          display_agent: detectedKind ?? state.launchKind,
          agent_status: state.status,
          screen_detection_skipped: false,
          state_labels: {},
          tokens: {},
          agent_session: agentSession,
          workspace_id: nsWorkspaceId,
          tab_id: nsTabId,
          pane_id: nsPaneId,
          focused: raw.active,
          launch_pending: state.launchPending,
          interactive_ready: !state.launchPending && (state.status === "idle" || state.status === "done"),
          state_change_seq: state.stateChangeSeq,
          completion_seq: state.completionSeq,
          cwd: raw.cwd || null,
          foreground_cwd: fgCwd,
          revision: state.revision,
        });
      }
    }

    return { panes, agents, processByPaneId, fetchedAt: this.now() };
  }
}
