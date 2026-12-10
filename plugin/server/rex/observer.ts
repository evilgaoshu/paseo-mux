import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import type { Readable } from "node:stream";
import type { BackendSubscription, SubscriptionDescriptor, SubscriptionEventEnvelope } from "../backend/types.js";
import type { AgentInfo, PaneInfo } from "../backend/protocol.js";
import { matchesSubscription } from "../backend/observer-hub.js";

export const DEFAULT_REX_DEBOUNCE_MS = 80;
/**
 * Minimum spacing between the starts of two snapshot fetches of a remote host's observer. A remote fetch is a full
 * `rex -S <host>` scan over SSH (sessions, layouts and one inspect per block), so a burst of pushed events must not run
 * them back to back; the first event after a quiet spell still reconciles after `debounceMs`.
 */
export const DEFAULT_REX_REMOTE_RECONCILE_INTERVAL_MS = 5_000;
export const DEFAULT_REX_MAX_LINE_BYTES = 4 * 1024 * 1024;
const DEFAULT_RECONNECT_BASE_MS = 500;
const DEFAULT_RECONNECT_MAX_MS = 5000;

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

export interface RexObserverOptions {
  rexBin?: string;
  /** Optional lazy resolver for the `rex` executable path (e.g. macOS Rex.app bundle fallback). */
  resolveRexBin?: () => Promise<string>;
  /** Optional remote Rex host label (`rex -S <host>`). */
  server?: string | null;
  env?: Readonly<Record<string, string | undefined>>;
  spawnRex?: RexSpawnFn;
  snapshot: (signal?: AbortSignal) => Promise<RexObserverSnapshot>;
  subscriptions?: readonly SubscriptionDescriptor[];
  signal?: AbortSignal;
  debounceMs?: number;
  /**
   * Minimum ms between the starts of two snapshot fetches (default 0: back to back). Events arriving sooner coalesce
   * into one trailing reconcile, which still fetches live once the interval has passed.
   */
  minReconcileIntervalMs?: number;
  /** Tests: clock for `minReconcileIntervalMs` (default `Date.now`). */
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

const IGNORED_SESSION_INNER_EVENTS = new Set([
  "client_connected",
  "client_disconnected",
  "block_owner_changed",
]);

/**
 * True when a Rex `events --all --json` NDJSON object represents a real state change worth reconciling.
 * Strictly ignores `client_joined`/`client_left` and `session_event` `client_connected`/`client_disconnected`/
 * `block_owner_changed` so our own CLI probes never trigger an infinite reconcile loop.
 */
export function isRelevantRexEvent(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  const type = typeof rec.type === "string" ? rec.type : typeof rec.event === "string" ? rec.event : "";
  if (type === "client_joined" || type === "client_left") return false;
  if (type === "session_created" || type === "session_destroyed" || type === "block_event") {
    return true;
  }
  if (type === "session_event") {
    const payload = rec.payload && typeof rec.payload === "object" && !Array.isArray(rec.payload)
      ? (rec.payload as Record<string, unknown>)
      : null;
    const inner = payload?.event && typeof payload.event === "object" && !Array.isArray(payload.event)
      ? (payload.event as Record<string, unknown>)
      : null;
    const innerType = typeof inner?.type === "string" ? inner.type : "";
    if (innerType && IGNORED_SESSION_INNER_EVENTS.has(innerType)) return false;
    return true;
  }
  return false;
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
  const minReconcileIntervalMs = Math.max(0, options.minReconcileIntervalMs ?? 0);
  const now = options.now ?? (() => Date.now());
  /** Start of the latest snapshot fetch (priming or reconcile); spaces the next one by `minReconcileIntervalMs`. */
  let lastFetchStartedAt = Number.NEGATIVE_INFINITY;
  const reconnectBaseMs = Math.max(10, options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS);
  const reconnectMaxMs = Math.max(reconnectBaseMs, options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS);
  const maxLineBytes = Math.max(1, options.maxLineBytes ?? DEFAULT_REX_MAX_LINE_BYTES);
  const baseEnv: NodeJS.ProcessEnv = { ...(options.env ?? process.env), REX_AUTOSTART: "0" };

  let closed = false;
  let activeChild: RexChildProcess | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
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

  const close = () => {
    if (closed) return;
    closed = true;
    controller.abort();
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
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
        let dirty = false;
        let reconciling = false;
        let wakeQueue: (() => void) | null = null;

        const notifyQueue = () => {
          const fn = wakeQueue;
          wakeQueue = null;
          fn?.();
        };

        const runReconcile = async (emitEvents: boolean) => {
          if (closed || reconciling) return;
          reconciling = true;
          try {
            do {
              dirty = false;
              lastFetchStartedAt = now();
              const snap = await options.snapshot(controller.signal);
              if (closed) return;
              const events = diffAndBuildEvents(known, snap, emitEvents);
              for (const ev of events) outQueue.push(ev);
              if (events.length > 0) notifyQueue();
              // Spaced observers hand a burst that arrived meanwhile back to the scheduler instead of refetching now.
            } while (dirty && !closed && minReconcileIntervalMs === 0);
          } catch (err) {
            if (!closed) {
              streamError = err instanceof Error ? err.message : String(err);
              streamEnded = true;
              notifyQueue();
            }
          } finally {
            reconciling = false;
          }
          if (dirty && !closed && !streamEnded) scheduleReconcile();
        };

        const scheduleReconcile = () => {
          if (closed) return;
          dirty = true;
          if (reconciling) return;
          const wait = Math.max(debounceMs, lastFetchStartedAt + minReconcileIntervalMs - now());
          if (wait <= 0) {
            void runReconcile(true);
            return;
          }
          if (debounceTimer) return;
          debounceTimer = setTimeout(() => {
            debounceTimer = null;
            void runReconcile(true);
          }, wait);
          debounceTimer.unref?.();
        };

        // Prime initial snapshot before spawning the push stream.
        try {
          lastFetchStartedAt = now();
          const initialSnap = await options.snapshot(controller.signal);
          if (closed) return;
          diffAndBuildEvents(known, initialSnap, false);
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
              if (isRelevantRexEvent(parsed)) {
                scheduleReconcile();
              }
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

        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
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
