import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import type { Readable } from "node:stream";
import type { BackendSubscription, SubscriptionDescriptor, SubscriptionEventEnvelope } from "../backend/types.js";
import type { AgentInfo, PaneInfo } from "../backend/protocol.js";
import { matchesSubscription } from "../backend/observer-hub.js";
import {
  parseRexEvent,
  type ParsedRexEvent,
  type RexBlockRefreshRequest,
  type RexBlockRefreshScope,
} from "./parse-events.js";

export const DEFAULT_REX_DEBOUNCE_MS = 80;
/**
 * Default minimum spacing between the starts of two full host snapshot reconciles on a local Rex observer.
 * Incremental block events (`process_changed`, `program_status_changed`, `title_changed`, `pwd_changed`,
 * `child_exited`) patch state directly with zero subprocesses, and un-patchable block events use targeted
 * single-block refreshes; this floor ensures bursts of structural/unknown events cannot trigger a subprocess storm.
 */
export const DEFAULT_REX_MIN_RECONCILE_INTERVAL_MS = 1_500;
/**
 * Minimum spacing between the starts of two snapshot fetches of a remote host's observer. A remote fetch is a full
 * `rex -S <host>` scan over SSH (sessions, layouts and one inspect per block), so a burst of pushed events must not run
 * them back to back; the first event after a quiet spell still reconciles after `debounceMs`.
 */
export const DEFAULT_REX_REMOTE_RECONCILE_INTERVAL_MS = 5_000;
/**
 * Periodic full-reconcile safety-net interval so a silently dropped event can never leave in-memory state stale
 * indefinitely. Set `safetyReconcileIntervalMs: 0` to disable.
 */
export const DEFAULT_REX_SAFETY_RECONCILE_INTERVAL_MS = 60_000;
export const DEFAULT_REX_MAX_LINE_BYTES = 4 * 1024 * 1024;
const DEFAULT_RECONNECT_BASE_MS = 500;
const DEFAULT_RECONNECT_MAX_MS = 5000;
const MAX_PENDING_INCREMENTAL_EVENTS = 1024;

export interface RexChildProcess extends EventEmitter {
  readonly stdout: Readable | null;
  readonly stderr?: Readable | null;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type RexSpawnFn = (
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; signal?: AbortSignal },
) => RexChildProcess;

export interface RexObserverSnapshot {
  panes: PaneInfo[];
  agents: AgentInfo[];
}

export type RexIncrementalEventResult =
  | { kind: "patched"; snapshot: RexObserverSnapshot }
  | { kind: "noop" }
  | { kind: "refresh_block"; request: RexBlockRefreshRequest }
  | { kind: "full_reconcile" };

export interface RexObserverOptions {
  rexBin?: string;
  /** Optional lazy resolver for the `rex` executable path (e.g. macOS Rex.app bundle fallback). */
  resolveRexBin?: () => Promise<string>;
  /** Optional remote Rex host label (`rex -S <host>`). */
  server?: string | null;
  env?: Readonly<Record<string, string | undefined>>;
  spawnRex?: RexSpawnFn;
  snapshot: (signal?: AbortSignal) => Promise<RexObserverSnapshot>;
  /**
   * Optional incremental event handler: patches cached host state directly from a parsed Rex NDJSON event
   * (zero CLI subprocesses) and returns the updated snapshot, or requests a targeted block refresh or full reconcile.
   */
  applyEvent?: (
    event: ParsedRexEvent,
    signal?: AbortSignal,
  ) => Promise<RexIncrementalEventResult> | RexIncrementalEventResult;
  /**
   * Optional targeted block refresh handler: refreshes ONLY the requested block(s) instead of scanning every
   * session/window/block on the host. Returning `null` falls back to a full host reconcile.
   */
  refreshBlocks?: (
    requests: readonly RexBlockRefreshRequest[],
    signal?: AbortSignal,
  ) => Promise<RexObserverSnapshot | null>;
  subscriptions?: readonly SubscriptionDescriptor[];
  signal?: AbortSignal;
  debounceMs?: number;
  /**
   * Minimum ms between the starts of two full host snapshot fetches (default `DEFAULT_REX_MIN_RECONCILE_INTERVAL_MS`
   * for local, `DEFAULT_REX_REMOTE_RECONCILE_INTERVAL_MS` for remote). Events arriving sooner coalesce into one
   * trailing reconcile, which still fetches live once the interval has passed.
   */
  minReconcileIntervalMs?: number;
  /**
   * Minimum ms between the starts of two targeted single-block refresh batches
   * (default `minReconcileIntervalMs` for remote, `Math.min(250, minReconcileIntervalMs)` for local).
   */
  minBlockRefreshIntervalMs?: number;
  /**
   * Periodic full-reconcile safety-net interval in ms (default `DEFAULT_REX_SAFETY_RECONCILE_INTERVAL_MS`, 0 disables).
   */
  safetyReconcileIntervalMs?: number;
  /** Tests: clock for reconcile interval spacing (default `Date.now`). */
  now?: () => number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  /** Maximum UTF-8 byte length of a single NDJSON line before disconnecting and reconnecting (default 4 MiB). */
  maxLineBytes?: number;
}

interface WatchedPaneState {
  pane: PaneInfo;
  agent: AgentInfo | null;
}

function wantsEvent(
  subscriptions: readonly SubscriptionDescriptor[] | undefined,
  eventType: string,
  paneId: string,
  workspaceId: string,
): boolean {
  if (!subscriptions || subscriptions.length === 0) return true;
  return matchesSubscription(
    { event: eventType, data: { pane_id: paneId, workspace_id: workspaceId } },
    subscriptions,
  );
}

function paneChanged(prev: PaneInfo, next: PaneInfo): boolean {
  return (
    prev.title !== next.title ||
    prev.terminal_title !== next.terminal_title ||
    prev.label !== next.label ||
    prev.cwd !== next.cwd ||
    prev.foreground_cwd !== next.foreground_cwd ||
    prev.agent !== next.agent ||
    prev.agent_status !== next.agent_status ||
    prev.focused !== next.focused ||
    prev.agent_session?.value !== next.agent_session?.value ||
    prev.agent_session?.kind !== next.agent_session?.kind
  );
}

/**
 * True when a Rex `events --all --json` NDJSON object represents a real state change worth processing.
 * Strictly ignores `client_joined`/`client_left`, `session_event` `client_connected`/`client_disconnected`/
 * `block_owner_changed`, non-terminal block events, and cosmetic terminal events so CLI probes never loop.
 */
export function isRelevantRexEvent(raw: unknown): boolean {
  return parseRexEvent(raw).kind !== "ignore";
}

function mergeRefreshRequest(
  map: Map<string, RexBlockRefreshRequest>,
  incoming: RexBlockRefreshRequest,
): void {
  const existing = map.get(incoming.blockId);
  if (!existing) {
    map.set(incoming.blockId, {
      blockId: incoming.blockId,
      sessionId: incoming.sessionId,
      scopes: new Set(incoming.scopes),
      created: incoming.created,
    });
    return;
  }
  if (!existing.sessionId && incoming.sessionId) {
    existing.sessionId = incoming.sessionId;
  }
  if (!existing.created && incoming.created) {
    existing.created = incoming.created;
  }
  if (incoming.scopes.has("all") || existing.scopes.has("all")) {
    existing.scopes = new Set<RexBlockRefreshScope>(["all"]);
  } else {
    for (const s of incoming.scopes) existing.scopes.add(s);
  }
}

function eventToRefreshRequest(event: ParsedRexEvent): RexBlockRefreshRequest | null {
  switch (event.kind) {
    case "block_refresh":
      return { blockId: event.blockId, sessionId: event.sessionId, scopes: new Set([event.scope]) };
    case "block_process_changed":
      return { blockId: event.blockId, sessionId: event.sessionId, scopes: new Set(["process"]) };
    case "block_program_status_changed":
      return { blockId: event.blockId, sessionId: event.sessionId, scopes: new Set(["program_status"]) };
    case "block_title_changed":
      return { blockId: event.blockId, sessionId: event.sessionId, scopes: new Set(["title"]) };
    case "block_pwd_changed":
      return { blockId: event.blockId, sessionId: event.sessionId, scopes: new Set(["pwd"]) };
    case "block_child_exited":
      return { blockId: event.blockId, sessionId: event.sessionId, scopes: new Set(["process", "program_status"]) };
    case "block_label_changed":
      return { blockId: event.blockId, sessionId: event.sessionId, scopes: new Set(["all"]) };
    case "block_created":
      if (event.windowId && event.sessionId) {
        return {
          blockId: event.blockId,
          sessionId: event.sessionId,
          scopes: new Set(["all"]),
          created: { windowId: event.windowId, label: event.label, focused: event.focused },
        };
      }
      return null;
    default:
      return null;
  }
}

function defaultSpawnRex(rexBin: string): RexSpawnFn {
  return (args, options) =>
    spawn(rexBin, [...args], {
      env: options.env,
      stdio: ["ignore", "pipe", "ignore"],
    });
}

/**
 * Push-based `BackendSubscription` backed by `rex --autostart=false events --all --json`.
 * Debounces bursty Rex NDJSON events, diffs coherent snapshots into the backend event envelopes,
 * and tears down the child process and timers cleanly on `close()` or `AbortSignal`.
 */
export function createRexObserver(options: RexObserverOptions): BackendSubscription {
  const rexBin = options.rexBin ?? "rex";
  const server = options.server ?? null;
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_REX_DEBOUNCE_MS);
  const minReconcileIntervalMs = Math.max(
    0,
    options.minReconcileIntervalMs ??
      (server ? DEFAULT_REX_REMOTE_RECONCILE_INTERVAL_MS : DEFAULT_REX_MIN_RECONCILE_INTERVAL_MS),
  );
  const minBlockRefreshIntervalMs = Math.max(
    0,
    options.minBlockRefreshIntervalMs ?? (server ? minReconcileIntervalMs : Math.min(250, minReconcileIntervalMs)),
  );
  const safetyReconcileIntervalMs = Math.max(
    0,
    options.safetyReconcileIntervalMs ?? DEFAULT_REX_SAFETY_RECONCILE_INTERVAL_MS,
  );
  const now = options.now ?? (() => Date.now());
  /** Start of the latest full snapshot fetch (priming or reconcile); spaces the next one by `minReconcileIntervalMs`. */
  let lastFetchStartedAt = Number.NEGATIVE_INFINITY;
  /** Start of the latest targeted block refresh; spaces bursts by `minBlockRefreshIntervalMs`. */
  let lastBlockRefreshStartedAt = Number.NEGATIVE_INFINITY;
  const reconnectBaseMs = Math.max(10, options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS);
  const reconnectMaxMs = Math.max(reconnectBaseMs, options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS);
  const maxLineBytes = Math.max(1, options.maxLineBytes ?? DEFAULT_REX_MAX_LINE_BYTES);
  const baseEnv: NodeJS.ProcessEnv = { ...(options.env ?? process.env), REX_AUTOSTART: "0" };

  let closed = false;
  let activeChild: RexChildProcess | null = null;
  let fullTimer: ReturnType<typeof setTimeout> | null = null;
  let blockTimer: ReturnType<typeof setTimeout> | null = null;
  let safetyTimer: ReturnType<typeof setTimeout> | null = null;
  let sleepTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeLoop: (() => void) | null = null;
  const controller = new AbortController();

  const onExternalAbort = () => close();
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });

  const wake = () => {
    const fn = wakeLoop;
    wakeLoop = null;
    fn?.();
  };

  const clearConnectionTimers = () => {
    if (fullTimer) {
      clearTimeout(fullTimer);
      fullTimer = null;
    }
    if (blockTimer) {
      clearTimeout(blockTimer);
      blockTimer = null;
    }
    if (safetyTimer) {
      clearTimeout(safetyTimer);
      safetyTimer = null;
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    controller.abort();
    clearConnectionTimers();
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
    }
    if (activeChild) {
      try {
        activeChild.kill("SIGTERM");
      } catch {
        // Ignore already-exited child process.
      }
      activeChild = null;
    }
    options.signal?.removeEventListener("abort", onExternalAbort);
    wake();
  };

  const waitMs = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (closed || ms <= 0) {
        resolve();
        return;
      }
      wakeLoop = resolve;
      sleepTimer = setTimeout(() => {
        sleepTimer = null;
        if (wakeLoop === resolve) wakeLoop = null;
        resolve();
      }, ms);
      sleepTimer.unref?.();
    });

  const diffAndBuildEvents = (
    known: Map<string, WatchedPaneState>,
    snap: RexObserverSnapshot,
    emitEvents: boolean,
  ): SubscriptionEventEnvelope[] => {
    const out: SubscriptionEventEnvelope[] = [];
    const agentsByPane = new Map(snap.agents.map((a) => [a.pane_id, a]));
    const nextIds = new Set<string>();

    for (const pane of snap.panes) {
      nextIds.add(pane.pane_id);
      const agent = agentsByPane.get(pane.pane_id) ?? null;
      const prev = known.get(pane.pane_id);
      known.set(pane.pane_id, { pane, agent });
      if (!emitEvents) continue;

      if (!prev) {
        if (wantsEvent(options.subscriptions, "pane.updated", pane.pane_id, pane.workspace_id)) {
          out.push({ event: "pane.updated", data: { type: "pane_updated", pane } });
        }
        if (pane.agent && wantsEvent(options.subscriptions, "pane.agent_detected", pane.pane_id, pane.workspace_id)) {
          out.push({
            event: "pane.agent_detected",
            data: {
              type: "pane_agent_detected",
              pane_id: pane.pane_id,
              workspace_id: pane.workspace_id,
              agent: pane.agent,
              previous_agent: null,
            },
          });
        }
        continue;
      }

      if (prev.pane.workspace_id !== pane.workspace_id || prev.pane.tab_id !== pane.tab_id) {
        if (wantsEvent(options.subscriptions, "pane.moved", pane.pane_id, pane.workspace_id)) {
          out.push({
            event: "pane.moved",
            data: {
              type: "pane_moved",
              pane_id: pane.pane_id,
              old_workspace_id: prev.pane.workspace_id,
              old_tab_id: prev.pane.tab_id,
              workspace_id: pane.workspace_id,
              tab_id: pane.tab_id,
            },
          });
        }
      }

      if (prev.pane.agent !== pane.agent) {
        if (wantsEvent(options.subscriptions, "pane.agent_detected", pane.pane_id, pane.workspace_id)) {
          out.push({
            event: "pane.agent_detected",
            data: {
              type: "pane_agent_detected",
              pane_id: pane.pane_id,
              workspace_id: pane.workspace_id,
              agent: pane.agent,
              previous_agent: prev.pane.agent,
            },
          });
        }
      }

      if (
        prev.pane.agent_status !== pane.agent_status ||
        prev.pane.agent !== pane.agent ||
        prev.agent?.state_change_seq !== agent?.state_change_seq ||
        prev.agent?.completion_seq !== agent?.completion_seq
      ) {
        if (wantsEvent(options.subscriptions, "pane.agent_status_changed", pane.pane_id, pane.workspace_id)) {
          out.push({
            event: "pane.agent_status_changed",
            data: {
              pane_id: pane.pane_id,
              workspace_id: pane.workspace_id,
              agent_status: pane.agent_status,
              agent: pane.agent,
              title: pane.title,
              display_agent: pane.display_agent,
              state_labels: pane.state_labels,
            },
          });
        }
      }

      if (paneChanged(prev.pane, pane)) {
        if (wantsEvent(options.subscriptions, "pane.updated", pane.pane_id, pane.workspace_id)) {
          out.push({ event: "pane.updated", data: { type: "pane_updated", pane } });
        }
      }
    }

    for (const [paneId, prev] of [...known.entries()]) {
      if (nextIds.has(paneId)) continue;
      known.delete(paneId);
      if (!emitEvents) continue;
      if (prev.pane.agent && wantsEvent(options.subscriptions, "pane.agent_detected", paneId, prev.pane.workspace_id)) {
        out.push({
          event: "pane.agent_detected",
          data: {
            type: "pane_agent_detected",
            pane_id: paneId,
            workspace_id: prev.pane.workspace_id,
            agent: null,
            previous_agent: prev.pane.agent,
          },
        });
      }
    }

    return out;
  };

  async function* iterate(): AsyncGenerator<SubscriptionEventEnvelope, void, void> {
    const known = new Map<string, WatchedPaneState>();
    let attempt = 0;
    let hadDisconnected = false;

    try {
      while (!closed) {
        const outQueue: SubscriptionEventEnvelope[] = [];
        let streamEnded = false;
        let streamError: string | null = null;
        let fullDirty = false;
        let resyncPending = false;
        let fullReconciling = false;
        let blockRefreshing = false;
        let drainingEvents = false;
        const pendingBlockRefreshes = new Map<string, RexBlockRefreshRequest>();
        const eventQueue: ParsedRexEvent[] = [];
        let wakeQueue: (() => void) | null = null;

        const notifyQueue = () => {
          const fn = wakeQueue;
          wakeQueue = null;
          fn?.();
        };

        const armSafetyTimer = () => {
          if (safetyTimer) {
            clearTimeout(safetyTimer);
            safetyTimer = null;
          }
          if (closed || streamEnded || safetyReconcileIntervalMs <= 0) return;
          safetyTimer = setTimeout(() => {
            safetyTimer = null;
            if (!closed && !streamEnded) {
              scheduleFullReconcile(false);
            }
          }, safetyReconcileIntervalMs);
          safetyTimer.unref?.();
        };

        const schedulePendingWork = () => {
          if (closed || streamEnded) return;
          if (fullDirty) {
            scheduleFullReconcile(false);
          }
          if (eventQueue.length > 0 && !fullReconciling && !blockRefreshing && !drainingEvents) {
            void drainEventQueue();
            return;
          }
          if (pendingBlockRefreshes.size > 0 && !fullDirty && !fullReconciling && !blockRefreshing && !drainingEvents) {
            scheduleBlockRefresh();
          }
        };

        const runFullReconcile = async (emitEvents: boolean) => {
          if (closed || streamEnded || fullReconciling || drainingEvents || blockRefreshing) return;
          fullReconciling = true;
          if (blockTimer) {
            clearTimeout(blockTimer);
            blockTimer = null;
          }
          try {
            do {
              const shouldEmitResync = resyncPending;
              fullDirty = false;
              resyncPending = false;
              eventQueue.length = 0;
              pendingBlockRefreshes.clear();
              lastFetchStartedAt = now();
              const snap = await options.snapshot(controller.signal);
              if (closed) return;
              const events = diffAndBuildEvents(known, snap, emitEvents);
              for (const ev of events) outQueue.push(ev);
              if (shouldEmitResync) {
                outQueue.push({ event: "observer.resync", data: undefined });
              }
              if (events.length > 0 || shouldEmitResync) notifyQueue();
              armSafetyTimer();
              // Spaced observers hand a burst that arrived meanwhile back to the scheduler instead of refetching now.
            } while (fullDirty && !closed && minReconcileIntervalMs === 0);
          } catch (err) {
            if (!closed) {
              streamError = err instanceof Error ? err.message : String(err);
              streamEnded = true;
              notifyQueue();
            }
          } finally {
            fullReconciling = false;
          }
          schedulePendingWork();
        };

        const scheduleFullReconcile = (emitResync = false) => {
          if (closed || streamEnded) return;
          fullDirty = true;
          if (emitResync) resyncPending = true;
          pendingBlockRefreshes.clear();
          if (blockTimer) {
            clearTimeout(blockTimer);
            blockTimer = null;
          }
          if (fullReconciling || drainingEvents || blockRefreshing) return;
          const wait = Math.max(debounceMs, lastFetchStartedAt + minReconcileIntervalMs - now());
          if (wait <= 0) {
            void runFullReconcile(true);
            return;
          }
          if (fullTimer) return;
          fullTimer = setTimeout(() => {
            fullTimer = null;
            void runFullReconcile(true);
          }, wait);
          fullTimer.unref?.();
        };

        const runBlockRefresh = async () => {
          if (closed || streamEnded || fullDirty || fullReconciling || blockRefreshing || drainingEvents) return;
          if (pendingBlockRefreshes.size === 0) return;
          if (!options.refreshBlocks) {
            scheduleFullReconcile(false);
            return;
          }
          blockRefreshing = true;
          try {
            do {
              const batch = [...pendingBlockRefreshes.values()];
              pendingBlockRefreshes.clear();
              lastBlockRefreshStartedAt = now();
              const snap = await options.refreshBlocks(batch, controller.signal);
              if (closed) return;
              if (!snap) {
                // Target block unknown, vanished, or host state invalidated -> fall back to full reconcile.
                fullDirty = true;
                break;
              }
              const events = diffAndBuildEvents(known, snap, true);
              for (const ev of events) outQueue.push(ev);
              if (events.length > 0) notifyQueue();
            } while (
              pendingBlockRefreshes.size > 0 &&
              !closed &&
              !streamEnded &&
              !fullDirty &&
              minBlockRefreshIntervalMs === 0
            );
          } catch (err) {
            if (!closed) {
              streamError = err instanceof Error ? err.message : String(err);
              streamEnded = true;
              notifyQueue();
            }
          } finally {
            blockRefreshing = false;
          }
          schedulePendingWork();
        };

        const scheduleBlockRefresh = () => {
          if (closed || streamEnded || fullDirty || fullReconciling || blockRefreshing || drainingEvents) return;
          if (pendingBlockRefreshes.size === 0) return;
          if (!options.refreshBlocks) {
            scheduleFullReconcile(false);
            return;
          }
          const wait = Math.max(debounceMs, lastBlockRefreshStartedAt + minBlockRefreshIntervalMs - now());
          if (wait <= 0) {
            void runBlockRefresh();
            return;
          }
          if (blockTimer) return;
          blockTimer = setTimeout(() => {
            blockTimer = null;
            void runBlockRefresh();
          }, wait);
          blockTimer.unref?.();
        };

        const enqueueBlockRefresh = (req: RexBlockRefreshRequest) => {
          if (closed || streamEnded) return;
          if (fullDirty && !fullReconciling) {
            // An unstarted full reconcile will fetch all blocks anyway.
            return;
          }
          mergeRefreshRequest(pendingBlockRefreshes, req);
          if (!fullReconciling) {
            scheduleBlockRefresh();
          }
        };

        const drainEventQueue = async () => {
          if (closed || streamEnded || drainingEvents || fullReconciling || blockRefreshing) return;
          if (!options.applyEvent) return;
          drainingEvents = true;
          try {
            while (eventQueue.length > 0 && !closed && !streamEnded && !fullReconciling && !blockRefreshing) {
              const ev = eventQueue.shift()!;
              const result = await options.applyEvent(ev, controller.signal);
              if (closed || streamEnded) return;
              if (result.kind === "patched") {
                const events = diffAndBuildEvents(known, result.snapshot, true);
                for (const outEv of events) outQueue.push(outEv);
                if (events.length > 0) notifyQueue();
              } else if (result.kind === "refresh_block") {
                enqueueBlockRefresh(result.request);
              } else if (result.kind === "full_reconcile") {
                fullDirty = true;
                pendingBlockRefreshes.clear();
                if (blockTimer) {
                  clearTimeout(blockTimer);
                  blockTimer = null;
                }
              }
            }
          } catch (err) {
            if (!closed) {
              streamError = err instanceof Error ? err.message : String(err);
              streamEnded = true;
              notifyQueue();
            }
          } finally {
            drainingEvents = false;
          }
          schedulePendingWork();
        };

        const handleParsedEvent = (parsed: ParsedRexEvent) => {
          if (parsed.kind === "ignore") return;
          if (parsed.kind === "resync") {
            eventQueue.length = 0;
            scheduleFullReconcile(true);
            return;
          }
          if (parsed.kind === "full_reconcile") {
            scheduleFullReconcile(false);
            return;
          }
          if (!options.applyEvent) {
            if (options.refreshBlocks) {
              const req = eventToRefreshRequest(parsed);
              if (req) {
                enqueueBlockRefresh(req);
                return;
              }
            }
            scheduleFullReconcile(false);
            return;
          }
          if (fullReconciling) {
            // An event landed while a full scan is actively in flight: queue a targeted refresh for that block
            // (or a trailing full reconcile for block_closed) so the in-flight scan cannot leave stale state behind.
            const req = eventToRefreshRequest(parsed);
            if (req && options.refreshBlocks) {
              enqueueBlockRefresh(req);
            } else {
              fullDirty = true;
            }
            return;
          }
          if (eventQueue.length >= MAX_PENDING_INCREMENTAL_EVENTS) {
            eventQueue.length = 0;
            scheduleFullReconcile(true);
            return;
          }
          eventQueue.push(parsed);
          void drainEventQueue();
        };

        // Prime initial snapshot before spawning the push stream.
        try {
          lastFetchStartedAt = now();
          const initialSnap = await options.snapshot(controller.signal);
          if (closed) return;
          diffAndBuildEvents(known, initialSnap, false);
          armSafetyTimer();
        } catch (err) {
          if (closed) return;
          const msg = err instanceof Error ? err.message : String(err);
          yield { event: "observer.disconnected", data: { reason: msg } };
          hadDisconnected = true;
          const delay = Math.min(reconnectBaseMs * 2 ** attempt, reconnectMaxMs);
          attempt = Math.min(attempt + 1, 6);
          await waitMs(delay);
          continue;
        }

        let child: RexChildProcess;
        try {
          const spawnRex = options.spawnRex ?? defaultSpawnRex(options.resolveRexBin ? await options.resolveRexBin() : rexBin);
          const eventArgs = server
            ? ["--autostart=false", "-S", server, "events", "--all", "--json"]
            : ["--autostart=false", "events", "--all", "--json"];
          child = spawnRex(eventArgs, {
            env: baseEnv,
            signal: controller.signal,
          });
          activeChild = child;
        } catch (err) {
          if (closed) return;
          const msg = err instanceof Error ? err.message : String(err);
          yield { event: "observer.disconnected", data: { reason: msg } };
          hadDisconnected = true;
          const delay = Math.min(reconnectBaseMs * 2 ** attempt, reconnectMaxMs);
          attempt = Math.min(attempt + 1, 6);
          await waitMs(delay);
          continue;
        }

        let buf = "";
        let bufBytes = 0;
        const failOversizedLine = () => {
          buf = "";
          bufBytes = 0;
          streamError = `rex events line exceeded ${maxLineBytes} bytes`;
          streamEnded = true;
          try {
            child.kill("SIGTERM");
          } catch {
            // Ignore.
          }
          notifyQueue();
        };
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          if (closed || streamEnded) return;
          let offset = 0;
          while (offset < chunk.length) {
            const nl = chunk.indexOf("\n", offset);
            if (nl === -1) {
              const tail = chunk.slice(offset);
              const tailBytes = Buffer.byteLength(tail, "utf8");
              if (bufBytes + tailBytes > maxLineBytes) {
                failOversizedLine();
                return;
              }
              buf += tail;
              bufBytes += tailBytes;
              return;
            }
            const part = chunk.slice(offset, nl);
            offset = nl + 1;
            const partBytes = Buffer.byteLength(part, "utf8");
            if (bufBytes + partBytes > maxLineBytes) {
              failOversizedLine();
              return;
            }
            const line = (buf + part).trim();
            buf = "";
            bufBytes = 0;
            if (!line) continue;
            try {
              const parsed = JSON.parse(line) as unknown;
              handleParsedEvent(parseRexEvent(parsed));
            } catch {
              // Ignore malformed lines.
            }
          }
        });

        child.on("error", (err: Error) => {
          streamError = err.message;
          streamEnded = true;
          notifyQueue();
        });
        child.on("exit", (code: number | null, sig: NodeJS.Signals | null) => {
          if (activeChild === child) activeChild = null;
          streamError = streamError ?? `rex events exited (code=${code ?? "null"}, signal=${sig ?? "null"})`;
          streamEnded = true;
          notifyQueue();
        });

        attempt = 0;
        yield { event: "observer.connected", data: undefined };
        if (hadDisconnected) {
          hadDisconnected = false;
          yield { event: "observer.resync", data: undefined };
        }

        while (!closed) {
          while (outQueue.length > 0) {
            yield outQueue.shift()!;
          }
          if (streamEnded) break;
          await new Promise<void>((resolve) => {
            wakeQueue = resolve;
            wakeLoop = resolve;
          });
        }

        clearConnectionTimers();
        eventQueue.length = 0;
        pendingBlockRefreshes.clear();
        if (activeChild === child) {
          try {
            child.kill("SIGTERM");
          } catch {
            // Ignore.
          }
          activeChild = null;
        }

        if (closed) return;
        hadDisconnected = true;
        yield { event: "observer.disconnected", data: { reason: streamError ?? "rex events stream ended" } };
        const delay = Math.min(reconnectBaseMs * 2 ** attempt, reconnectMaxMs);
        attempt = Math.min(attempt + 1, 6);
        await waitMs(delay);
      }
    } finally {
      close();
    }
  }

  return {
    [Symbol.asyncIterator]: iterate,
    close,
  };
}
