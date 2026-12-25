import { mapConcurrent } from "../backend/async.js";
import type { DisposeScope } from "../backend/dispose-scope.js";
import { BackendError, type RequestOptions } from "../backend/types.js";
import type { AgentInfo, PaneInfo, PaneProcessInfo } from "../backend/protocol.js";
import type { AgentProbeTable } from "../backend/agent-probes.js";
import { resolveLayeredSessionRef } from "../backend/session-ref.js";
import { SnapshotCache } from "../backend/snapshot-cache.js";
import { createLogger, extractErrorCode } from "../log.js";
import { isShellPs1Title } from "../../shared/labels.js";
import { isPlainShellForeground, isShellProcess } from "../shell.js";
import { terminalProgramOf } from "../terminal-programs.js";
import { detectTmuxAgentKind, type TmuxStateTracker } from "./detect.js";
import { readTmuxSessionHook, type TmuxHookStoreOptions } from "./hooks.js";
import type { TtyInputMode, TtyInputModeReader } from "./launch-settle.js";
import { parseTmuxPaneId, toTmuxPaneId, toTmuxTabId, toTmuxWorkspaceId } from "./ids.js";
import type { PollObserverSnapshot } from "../backend/poll-observer.js";
import type { TmuxPaneSeed } from "./process.js";
import { safeRawListPanes, TMUX_ABORT_MESSAGE, type RawTmuxPane, type TmuxExecFn } from "./exec.js";

/** Default TTL (ms) for caching full `TmuxClient.snapshotState()` results and serving `pane.process_info({ cached: true })`. */
export const DEFAULT_TMUX_SNAPSHOT_CACHE_TTL_MS = 1500;
const SNAPSHOT_PANE_CONCURRENCY = 8;
const log = createLogger("backend");

interface InspectedPane {
  raw: RawTmuxPane;
  nsPaneId: string;
  proc: PaneProcessInfo;
  detectedKind: ReturnType<typeof detectTmuxAgentKind>;
  /** True when `detectedKind` was preserved from previous tracker state because OS process inspection failed transiently. */
  preservedUnknown?: boolean;
}

interface EnrichedPane extends InspectedPane {
  screenText: string | null;
  /** Set only while the pane is launching an agent. */
  launchInputMode?: TtyInputMode;
  agentSession: AgentInfo["agent_session"];
  /** A source of `agentSession` could not be read. */
  sessionUnreadable?: boolean;
}

/** A pane title that doubles as an agent name (`select-pane -T <name>` on launch/rename). */
function paneTitleName(title: string): string | null {
  return title && /^[a-z][a-z0-9_-]{0,31}$/.test(title) ? title : null;
}

export interface TmuxPaneState {
  paneInMode: boolean;
  alternateOn: boolean;
  paneDead: boolean;
  width: number;
  height: number;
}

export interface TmuxCachedSnapshot extends PollObserverSnapshot {
  processByPaneId: Map<string, PaneProcessInfo>;
  paneStateByPaneId: Map<string, TmuxPaneState>;
  fetchedAt: number;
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
  readTtyInputMode: TtyInputModeReader;
  scope?: DisposeScope;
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
  private readonly readTtyInputMode: TtyInputModeReader;
  private readonly scope?: DisposeScope;
  readonly ttlMs: number;
  private readonly now: () => number;
  private readonly cache: SnapshotCache<TmuxCachedSnapshot>;
  private readonly activityListeners = new Set<() => void>();

  constructor(deps: TmuxSnapshotStoreDeps) {
    this.execTmux = deps.execTmux;
    this.tracker = deps.tracker;
    this.inspectProcess = deps.inspectProcess;
    this.hookStore = deps.hookStore;
    this.getProbes = deps.getProbes;
    this.readTtyInputMode = deps.readTtyInputMode;
    this.scope = deps.scope;
    this.ttlMs = deps.ttlMs;
    this.now = deps.now;
    this.cache = new SnapshotCache({
      ttlMs: deps.ttlMs,
      now: deps.now,
      abortMessage: TMUX_ABORT_MESSAGE,
      canStore: () => !this.scope?.disposed,
    });
  }

  private abortError(signal?: AbortSignal): BackendError {
    if (this.scope) return this.scope.abortError(TMUX_ABORT_MESSAGE, signal);
    return signal?.reason instanceof BackendError ? signal.reason : new BackendError("aborted", TMUX_ABORT_MESSAGE);
  }

  /** Whether a shared snapshot fetch is currently running. */
  hasInFlight(): boolean {
    return this.cache.hasInFlight();
  }

  /** Every tmux write goes through here, so it doubles as the activity signal that resets observer idle backoff. */
  invalidate(): void {
    this.cache.invalidate();
    for (const listener of this.activityListeners) listener();
  }

  onActivity = (listener: () => void): (() => void) => {
    this.activityListeners.add(listener);
    return () => { this.activityListeners.delete(listener); };
  };

  fresh(): TmuxCachedSnapshot | null {
    return this.cache.fresh();
  }

  /** Capture full pane + detected-agent state in one coherent pass (short TTL + single-flight cached unless `fresh`). */
  async snapshotState(options: RequestOptions = {}, fresh = false): Promise<PollObserverSnapshot> {
    const { panes, agents, paneOverlayTokens } = await this.get(options, fresh);
    return { panes, agents, ...(paneOverlayTokens ? { paneOverlayTokens } : {}) };
  }

  /** `force` bypasses the cache and the shared in-flight fetch (a live capture with the caller's own signal). */
  async get(options: RequestOptions, force: boolean): Promise<TmuxCachedSnapshot> {
    const effective = this.scope ? this.scope.effectiveSignal(options.signal) : options.signal;
    if (effective?.aborted) {
      throw this.abortError(effective);
    }
    // The shared fetch runs without a caller-specific signal so one caller aborting cannot cancel another.
    if (!force) return this.cache.get(() => this.captureSnapshot({}), effective);
    return this.cache.bypass(() => this.captureSnapshot(options), effective);
  }

  /**
   * The agent `target` names (see {@link resolveTmuxAgent}), captured live for that pane only: one `list-panes` plus the
   * matching pane's process inspection and `capture-pane`, instead of a full-server snapshot that inspects and captures
   * every agent pane. Leaves the snapshot cache and other panes' tracker state untouched.
   */
  async getAgent(target: string, options: RequestOptions = {}): Promise<AgentInfo | undefined> {
    if (this.scope?.disposed || options.signal?.aborted) {
      throw this.abortError(options.signal);
    }
    const rawPanes = await safeRawListPanes(this.execTmux, options);
    const rawTarget = parseTmuxPaneId(target);
    // Superset of the panes `resolveTmuxAgent` could pick (the tracker may still drop a stale name below); checked in
    // list order, so the first pane that resolves is the one a full snapshot would have returned.
    const candidates = rawPanes.filter((raw) => {
      if (raw.id === rawTarget) return true;
      const nsPaneId = toTmuxPaneId(raw.id);
      return this.tracker.get(nsPaneId)?.name === target || paneTitleName(raw.title) === target;
    });
    const probes = this.getProbes();
    for (const raw of candidates) {
      const entry = await this.enrichPane(await this.inspectPane(raw, probes, options, false), probes, options);
      const { agent } = this.buildPane(entry);
      if (agent && resolveTmuxAgent([agent], target)) return agent;
    }
    return undefined;
  }

  /**
   * Live single-pane agent inspection for `agent.list({ terminal_id, pane_only: true })`: inspects only
   * `rawPaneId` without running `capture-pane` on unrelated panes. Throws `unavailable` when live foreground
   * inspection fails for a non-dead pane, matching `TmuxClient.agentList`.
   */
  async getPaneAgent(rawPaneId: string, options: RequestOptions = {}): Promise<AgentInfo | null> {
    if (this.scope?.disposed || options.signal?.aborted) {
      throw this.abortError(options.signal);
    }
    const rawPanes = await safeRawListPanes(this.execTmux, options);
    const raw = rawPanes.find((p) => p.id === rawPaneId);
    if (!raw) return null;
    const probes = this.getProbes();
    const inspected = await this.inspectPane(raw, probes, options, false);
    if (inspected.proc.foreground_unknown && !raw.paneDead) {
      throw new BackendError("unavailable", `Could not inspect foreground process for tmux pane ${toTmuxPaneId(raw.id)}`);
    }
    const { agent } = this.buildPane(await this.enrichPane(inspected, probes, options));
    return agent;
  }

  private async inspectPane(
    raw: RawTmuxPane,
    probes: AgentProbeTable,
    options: RequestOptions,
    preserveOnUnknown = true,
  ): Promise<InspectedPane> {
    if (this.scope?.disposed || options.signal?.aborted) throw this.abortError(options.signal);
    const nsPaneId = toTmuxPaneId(raw.id);
    const proc = await this.inspectProcess({
      paneId: nsPaneId,
      panePid: raw.pid,
      paneTty: raw.tty,
      paneCurrentCommand: raw.command,
      paneCurrentPath: raw.cwd,
      paneDead: raw.paneDead,
    });
    let detectedKind = detectTmuxAgentKind(proc, probes, { allowCommandHint: true });
    let preservedUnknown = false;
    if (
      preserveOnUnknown &&
      detectedKind === null &&
      proc.foreground_unknown &&
      !raw.paneDead &&
      !isShellProcess({ name: raw.command }) &&
      terminalProgramOf({ name: raw.command }) === null
    ) {
      const prevAgent = this.tracker.get(nsPaneId)?.agent ?? null;
      if (prevAgent !== null) {
        detectedKind = prevAgent;
        preservedUnknown = true;
        log.debug(
          "tmux_pane_stale_foreground_unknown",
          { paneId: nsPaneId, preservedAgent: prevAgent },
          { key: `tmux_pane_stale_foreground_unknown:${nsPaneId}` },
        );
      }
    }
    return { raw, nsPaneId, proc, detectedKind, ...(preservedUnknown ? { preservedUnknown: true } : {}) };
  }

  private async enrichPane(entry: InspectedPane, probes: AgentProbeTable, options: RequestOptions): Promise<EnrichedPane> {
    if (this.scope?.disposed || options.signal?.aborted) throw this.abortError(options.signal);
    const { raw, proc, detectedKind } = entry;
    if (detectedKind === null) {
      return { ...entry, screenText: null, agentSession: null };
    }
    const leaderProc =
      (proc.foreground_process_group_id != null
        ? proc.foreground_processes.find((p) => p.pid === proc.foreground_process_group_id)
        : undefined) ?? proc.foreground_processes[0];
    let sessionUnreadable = false;
    const [screenText, agentSession, launchInputMode] = await Promise.all([
      this.execTmux(["capture-pane", "-p", "-t", raw.id], { signal: options.signal })
        .then(({ stdout }) => stdout)
        .catch((err) => {
          if (!this.scope?.disposed && !options.signal?.aborted) {
            const backendErrorCode = extractErrorCode(err);
            log.debug(
              "tmux_capture_pane_failed",
              { paneId: entry.nsPaneId, backendErrorCode },
              { key: `tmux_capture_pane_failed:${entry.nsPaneId}:${backendErrorCode}` },
            );
          }
          return null;
        }),
      resolveLayeredSessionRef({
        paneId: entry.nsPaneId,
        agentKind: detectedKind,
        argvSourcePrefix: "tmux",
        isLocal: true,
        readHook: (livePids) => readTmuxSessionHook(raw.id, this.hookStore, livePids, detectedKind),
        foregroundArgv: leaderProc?.argv,
        proc,
        pidContext: { home: this.hookStore.home, env: this.hookStore.env },
        probes,
        onUnreadable: () => { sessionUnreadable = true; },
      }),
      this.tracker.get(entry.nsPaneId)?.launchPending
        ? this.readTtyInputMode(raw.tty, options.signal)
        : undefined,
    ]);
    return { ...entry, screenText, agentSession, sessionUnreadable, ...(launchInputMode ? { launchInputMode } : {}) };
  }

  /** Feeds the pane's screen to the state tracker and builds its `PaneInfo` (and `AgentInfo` when it hosts an agent). */
  private buildPane(
    { raw, nsPaneId, proc, detectedKind, preservedUnknown, screenText, agentSession, sessionUnreadable, launchInputMode }: EnrichedPane,
  ): { pane: PaneInfo; agent: AgentInfo | null; overlayToken: string | null } {
    const nsWorkspaceId = toTmuxWorkspaceId(raw.sessionId);
    const nsTabId = toTmuxTabId(raw.windowId);
    const { state } = this.tracker.observe(nsPaneId, detectedKind, screenText, {
      nowMs: this.now(),
      probes: this.getProbes(),
      launch: {
        inputMode: launchInputMode ?? "unknown",
        foregroundPid: proc.foreground_unknown ? null : (proc.foreground_process_group_id ?? null),
        atShell: !proc.foreground_unknown && isPlainShellForeground(proc),
      },
    });
    const fgCwd = proc.foreground_processes[0]?.cwd ?? raw.cwd ?? null;
    const rawTitle = raw.title || null;
    const cleanPaneTitle = rawTitle && !isShellPs1Title(rawTitle) ? rawTitle : null;
    const cleanWindowName = raw.windowName && !isShellPs1Title(raw.windowName) ? raw.windowName : null;
    // When the pane carries a stale shell PS1 title, leave `title`/`label` null rather than falling back to
    // `windowName` (e.g. "zsh"), so downstream consumers fall through to a bound Paseo chat title or agent name.
    const title = cleanPaneTitle ?? (rawTitle ? null : cleanWindowName);
    const terminalTitle = rawTitle ?? cleanWindowName;

    const pane: PaneInfo = {
      pane_id: nsPaneId,
      terminal_id: nsPaneId,
      workspace_id: nsWorkspaceId,
      tab_id: nsTabId,
      focused: raw.active,
      number: raw.index + 1,
      cwd: raw.cwd || null,
      foreground_cwd: fgCwd,
      restore_error: null,
      label: title,
      agent: detectedKind,
      title,
      terminal_title: terminalTitle,
      terminal_title_stripped: terminalTitle,
      display_agent: detectedKind,
      agent_status: state.status,
      state_labels: {},
      tokens: {},
      agent_session: agentSession,
      scroll: null,
      revision: state.revision,
      ...(preservedUnknown ? { stale: true } : {}),
    };

    if (detectedKind === null && !state.launchPending) {
      return { pane, agent: null, overlayToken: null };
    }
    // Only from the dialog that is on screen now: an unreadable screen keeps `blocked` but does not say what it waits for.
    const blockedOn =
      detectedKind !== null && state.status === "blocked" && screenText !== null
        ? (this.getProbes().classifyBlockedScreen?.(detectedKind, screenText) ?? null)
        : null;
    const agent: AgentInfo = {
      terminal_id: nsPaneId,
      name: state.name ?? paneTitleName(raw.title),
      agent: detectedKind,
      title,
      terminal_title: terminalTitle,
      terminal_title_stripped: terminalTitle,
      display_agent: detectedKind ?? state.launchKind,
      agent_status: state.status,
      ...(blockedOn ? { blocked_on: blockedOn } : {}),
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: agentSession,
      ...(sessionUnreadable ? { agent_session_unreadable: true } : {}),
      workspace_id: nsWorkspaceId,
      tab_id: nsTabId,
      pane_id: nsPaneId,
      focused: raw.active,
      launch_pending: state.launchPending,
      interactive_ready:
        !state.launchPending && !raw.paneInMode && !raw.paneDead && (state.status === "idle" || state.status === "done"),
      state_change_seq: state.stateChangeSeq,
      completion_seq: state.completionSeq,
      cwd: raw.cwd || null,
      foreground_cwd: fgCwd,
      revision: state.revision,
      ...(preservedUnknown ? { stale: true } : {}),
    };
    const overlayToken = `${state.panelOpen ? "1" : "0"}:${state.panelChangeSeq}`;
    return { pane, agent, overlayToken };
  }

  private async captureSnapshot(options: RequestOptions): Promise<TmuxCachedSnapshot> {
    const rawPanes = await safeRawListPanes(this.execTmux, options);
    const liveIds = new Set(rawPanes.map((p) => toTmuxPaneId(p.id)));
    this.tracker.prune(liveIds);

    const probes = this.getProbes();

    // Inspect every pane's foreground processes first with bounded concurrency so all panes share
    // a single `/proc` or `ps` table scan before any `capture-pane` latency can age out the table TTL.
    const inspected = await mapConcurrent(rawPanes, SNAPSHOT_PANE_CONCURRENCY, (raw) => this.inspectPane(raw, probes, options));
    const enriched = await mapConcurrent(inspected, SNAPSHOT_PANE_CONCURRENCY, (entry) =>
      this.enrichPane(entry, probes, options),
    );

    const panes: PaneInfo[] = [];
    const agents: AgentInfo[] = [];
    const paneOverlayTokens = new Map<string, string>();
    const processByPaneId = new Map<string, PaneProcessInfo>();
    const paneStateByPaneId = new Map<string, TmuxPaneState>();
    for (const entry of enriched) {
      processByPaneId.set(entry.nsPaneId, entry.proc);
      paneStateByPaneId.set(entry.nsPaneId, {
        paneInMode: entry.raw.paneInMode,
        alternateOn: entry.raw.alternateOn,
        paneDead: entry.raw.paneDead,
        width: entry.raw.width,
        height: entry.raw.height,
      });
      const { pane, agent, overlayToken } = this.buildPane(entry);
      panes.push(pane);
      if (overlayToken !== null) {
        paneOverlayTokens.set(entry.nsPaneId, overlayToken);
      }
      if (agent) {
        agents.push(agent);
      }
    }

    const fetchedAt = this.now();
    return { panes, agents, paneOverlayTokens, processByPaneId, paneStateByPaneId, fetchedAt };
  }
}
