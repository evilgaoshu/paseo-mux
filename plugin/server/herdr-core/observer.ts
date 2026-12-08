import { connect, type Socket } from "node:net";
import {
  BackendError,
  type BackendSubscription,
  type SubscriptionDescriptor,
  type SubscriptionEventEnvelope,
} from "../backend/types.js";
import { toHcPaneId, toHcWorkspaceId } from "./ids.js";
import {
  DEFAULT_SPACE_ID,
  mapHcAppToAgentKind,
  mapHcStatusState,
  type HcStatus,
  type HcTerminal,
} from "./parse.js";
import type { HerdrCoreSnapshotStore } from "./snapshot.js";
import { mapHcRpcError, type JsonRpcResponse } from "./transport.js";

export interface HerdrCoreObserverOptions {
  readonly socketPath: string;
  readonly reconnectBaseDelayMs: number;
  readonly reconnectMaxDelayMs: number;
  readonly snapshots: HerdrCoreSnapshotStore;
  readonly activeSubscriptions: Set<() => void>;
  readonly isDisposed: () => boolean;
}

export function matchesSubscription(
  event: SubscriptionEventEnvelope,
  subscriptions: readonly SubscriptionDescriptor[],
): boolean {
  if (!subscriptions.length || event.event.startsWith("observer.")) return true;
  const data = (event.data && typeof event.data === "object" ? event.data : {}) as Record<string, unknown>;
  const paneObj = (data.pane && typeof data.pane === "object" ? data.pane : undefined) as
    | Record<string, unknown>
    | undefined;
  const eventPaneId =
    typeof data.pane_id === "string"
      ? data.pane_id
      : typeof paneObj?.pane_id === "string"
        ? paneObj.pane_id
        : undefined;
  const eventStatus = typeof data.agent_status === "string" ? data.agent_status : undefined;

  for (const sub of subscriptions) {
    if (sub.type !== event.event) continue;
    if (typeof sub.pane_id === "string" && eventPaneId && sub.pane_id !== eventPaneId) continue;
    if (typeof sub.agent_status === "string" && eventStatus && sub.agent_status !== eventStatus) continue;
    return true;
  }
  return false;
}

async function translateHcNotification(
  snapshots: HerdrCoreSnapshotStore,
  params: Record<string, unknown>,
  knownTerminals: Map<string, HcTerminal>,
): Promise<SubscriptionEventEnvelope[]> {
  const kind = typeof params.kind === "string" ? params.kind : typeof params.event === "string" ? params.event : "";
  const rawTerm = (params.terminal && typeof params.terminal === "object" ? params.terminal : null) as HcTerminal | null;
  const addr =
    rawTerm?.address ??
    (typeof params.terminal === "string" ? params.terminal : undefined) ??
    (typeof params.address === "string" ? params.address : undefined);

  if (!addr) return [];
  snapshots.invalidate();
  const prev = knownTerminals.get(addr);

  if (kind === "finished" || kind === "removed" || kind === "lost") {
    knownTerminals.delete(addr);
    const prevKind = prev ? mapHcAppToAgentKind(prev.status?.app) : null;
    const spaceId = prev?.labels?.["herdr.space"] ?? DEFAULT_SPACE_ID;
    return prevKind
      ? [
          {
            event: "pane.agent_detected",
            data: {
              type: "pane_agent_detected",
              pane_id: toHcPaneId(addr),
              workspace_id: toHcWorkspaceId(spaceId),
              agent: null,
              released: true,
              final_status: "unknown",
            },
          },
        ]
      : [];
  }

  let nextTerm: HcTerminal;
  if (rawTerm) {
    nextTerm = rawTerm;
  } else {
    nextTerm = {
      ...(prev ?? { address: addr }),
      ...(params.status !== undefined ? { status: params.status as HcStatus | null } : {}),
      ...(typeof params.turn === "number" ? { turn: params.turn } : {}),
      ...(typeof params.title === "string" ? { title: params.title } : {}),
      ...(params.labels && typeof params.labels === "object"
        ? { labels: params.labels as Record<string, string> }
        : {}),
    };
  }
  knownTerminals.set(addr, nextTerm);

  const mapped = await snapshots.mapTerminal(nextTerm);
  const prevKind = prev ? mapHcAppToAgentKind(prev.status?.app) : null;
  const prevStatus = mapHcStatusState(prev?.status);
  const nextKind = mapped.pane.agent ?? null;
  const nextStatus = mapped.pane.agent_status;
  const events: SubscriptionEventEnvelope[] = [];

  if (kind === "created" || prevKind !== nextKind) {
    if (nextKind || prevKind) {
      events.push({
        event: "pane.agent_detected",
        data: {
          type: "pane_agent_detected",
          pane_id: mapped.pane.pane_id,
          workspace_id: mapped.pane.workspace_id,
          agent: nextKind,
          released: nextKind === null,
          final_status: nextStatus,
        },
      });
    }
  }

  if (kind === "status" || kind === "turn" || prevStatus !== nextStatus) {
    events.push({
      event: "pane.agent_status_changed",
      data: {
        pane_id: mapped.pane.pane_id,
        workspace_id: mapped.pane.workspace_id,
        agent_status: nextStatus,
        agent: nextKind,
        title: mapped.pane.title,
        display_agent: mapped.pane.display_agent,
        state_labels: {},
      },
    });
  }

  if (kind === "title" || kind === "labels" || kind === "restarted" || kind === "status" || kind === "turn") {
    events.push({
      event: "pane.updated",
      data: { type: "pane_updated", pane: mapped.pane },
    });
  }

  return events;
}

/**
 * Open a long-lived JSON-RPC 2.0 `events.subscribe` stream on the `herdr-core` socket.
 * Translates `created`/`status`/`turn`/`title`/`labels`/`finished`/`removed`/`missed` notifications
 * into `SubscriptionEventEnvelope`s matching `SocketBackendClient.subscribe`.
 */
export function createHerdrCoreSubscription(
  opts: HerdrCoreObserverOptions,
  subscriptions: SubscriptionDescriptor[],
  options: { signal?: AbortSignal } = {},
): BackendSubscription {
  if (opts.isDisposed()) {
    const empty = (async function* (): AsyncGenerator<SubscriptionEventEnvelope> {})();
    return { [Symbol.asyncIterator]: () => empty, close: () => {} };
  }
  const signal = options.signal;
  let closed = false;
  let activeSocket: Socket | null = null;
  let retryTimer: NodeJS.Timeout | undefined;
  let wakeRetry: (() => void) | undefined;
  let wakeQueue: (() => void) | null = null;

  const destroySocket = () => {
    if (activeSocket) {
      activeSocket.destroy();
      activeSocket = null;
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    opts.activeSubscriptions.delete(close);
    signal?.removeEventListener("abort", close);
    destroySocket();
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    wakeRetry?.();
    wakeRetry = undefined;
    wakeQueue?.();
    wakeQueue = null;
  };

  opts.activeSubscriptions.add(close);
  if (signal) {
    if (signal.aborted) close();
    else signal.addEventListener("abort", close, { once: true });
  }

  function waitBackoff(ms: number): Promise<void> {
    if (closed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(retryTimer);
        retryTimer = undefined;
        wakeRetry = undefined;
        resolve();
      };
      wakeRetry = done;
      retryTimer = setTimeout(done, ms);
      retryTimer.unref?.();
    });
  }

  async function* run(): AsyncGenerator<SubscriptionEventEnvelope> {
    let attempt = 0;
    let disconnected = false;

    try {
      while (!closed) {
        const queue: Array<{ line?: string; error?: Error }> = [];
        wakeQueue = null;
        const pushItem = (item: { line?: string; error?: Error }) => {
          queue.push(item);
          wakeQueue?.();
          wakeQueue = null;
        };
        const nextItem = async (): Promise<{ line?: string; error?: Error } | null> => {
          while (queue.length === 0) {
            if (closed) return null;
            await new Promise<void>((resolve) => {
              wakeQueue = resolve;
            });
          }
          return queue.shift() ?? null;
        };

        try {
          const sock = await new Promise<Socket>((resolve, reject) => {
            const s = connect({ path: opts.socketPath });
            activeSocket = s;
            let settled = false;
            let buf = "";
            s.setEncoding("utf8");
            s.on("data", (chunk: string) => {
              buf += chunk;
              let nl = buf.indexOf("\n");
              while (nl !== -1) {
                const line = buf.slice(0, nl);
                buf = buf.slice(nl + 1);
                if (line.trim()) pushItem({ line });
                nl = buf.indexOf("\n");
              }
            });
            s.on("error", (err) => {
              if (!settled) {
                settled = true;
                reject(err);
              } else {
                pushItem({ error: err });
              }
            });
            s.on("close", () => {
              if (!settled) {
                settled = true;
                reject(new BackendError("aborted", "herdr-core socket closed before connect"));
              } else {
                pushItem({ error: new Error("herdr-core subscription socket closed") });
              }
            });
            s.once("connect", () => {
              if (!settled) {
                settled = true;
                resolve(s);
              }
            });
          });

          if (closed) return;
          sock.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params: { generation: 1 } }) + "\n");
          sock.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "events.subscribe",
              // Passing `docs` alone narrows `herdr-core` away from terminal events; `{}` receives all terminal events.
              params: {},
            }) + "\n",
          );

          // Wait for hello (id 1) and subscribe (id 2) acknowledgements.
          const knownTerminals = new Map<string, HcTerminal>();
          let subscribed = false;
          while (!closed && !subscribed) {
            const item = await nextItem();
            if (!item || closed) return;
            if (item.error) throw item.error;
            const msg = JSON.parse(item.line!) as JsonRpcResponse;
            if (msg.id === 1 && msg.error) throw mapHcRpcError(msg.error);
            if (msg.id === 2) {
              if (msg.error) throw mapHcRpcError(msg.error);
              const snapTerms = (msg.result as { terminals?: HcTerminal[] } | undefined)?.terminals ?? [];
              for (const t of snapTerms) {
                if (t?.address) knownTerminals.set(t.address, t);
              }
              subscribed = true;
            }
          }

          attempt = 0;
          disconnected = false;
          yield { event: "observer.connected", data: undefined };

          while (!closed) {
            const item = await nextItem();
            if (!item || closed) return;
            if (item.error) throw item.error;
            let msg: JsonRpcResponse;
            try {
              msg = JSON.parse(item.line!) as JsonRpcResponse;
            } catch {
              continue;
            }
            if (msg.method === "heartbeat") continue;
            if (msg.method === "missed") {
              opts.snapshots.invalidate();
              const snapTerms = (msg.params?.terminals as HcTerminal[] | undefined) ?? [];
              knownTerminals.clear();
              for (const t of snapTerms) {
                if (t?.address) knownTerminals.set(t.address, t);
              }
              yield { event: "observer.resync", data: undefined };
              continue;
            }
            if (msg.method !== "event" || !msg.params) continue;

            const translated = await translateHcNotification(opts.snapshots, msg.params, knownTerminals);
            for (const ev of translated) {
              if (closed) return;
              if (matchesSubscription(ev, subscriptions)) yield ev;
            }
          }
        } catch (error) {
          destroySocket();
          if (closed) return;
          if (!disconnected) {
            disconnected = true;
            const reason = error instanceof Error ? error.message : String(error);
            yield { event: "observer.disconnected", data: reason ? { reason } : undefined };
          }
          attempt++;
          const delay = Math.min(opts.reconnectBaseDelayMs * 2 ** (attempt - 1), opts.reconnectMaxDelayMs);
          await waitBackoff(delay);
        }
      }
    } finally {
      close();
    }
  }

  const iterator = run();
  return { [Symbol.asyncIterator]: () => iterator, close };
}
