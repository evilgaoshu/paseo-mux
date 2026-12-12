import { connect, type Socket } from "node:net";
import { SharedObserverHub } from "../backend/observer-hub.js";
import type { DisposeScope } from "../backend/dispose-scope.js";
import {
  BackendError,
  type BackendSubscription,
  type SubscriptionDescriptor,
  type SubscriptionEventEnvelope,
} from "../backend/types.js";
import { hcMachineOfAddress, toHcPaneId, toHcWorkspaceId } from "./ids.js";
import { type JsonRpcResponse, mapHcRpcError } from "./transport.js";
import {
  buildProcessInfo,
  DEFAULT_SPACE_ID,
  detectHcAgentKind,
  type HcStatus,
  type HcTerminal,
  mapHcStatusState,
} from "./parse.js";
import type { HcAddressState, HerdrCoreConfig } from "./core.js";
import type { HerdrCoreSnapshots } from "./snapshot.js";

/** `events.subscribe` upstream subscription and notification translation of `HerdrCoreClient`. */
export class HerdrCoreObserver {
  private readonly config: HerdrCoreConfig;
  private readonly scope: DisposeScope;
  private readonly snapshots: HerdrCoreSnapshots;
  private readonly addresses: HcAddressState;
  private readonly observerHub = new SharedObserverHub();

  constructor(deps: { config: HerdrCoreConfig; scope: DisposeScope; snapshots: HerdrCoreSnapshots; addresses: HcAddressState }) {
    this.config = deps.config;
    this.scope = deps.scope;
    this.snapshots = deps.snapshots;
    this.addresses = deps.addresses;
  }

  /** Closes every shared upstream subscription (client dispose). */
  dispose(): void {
    this.observerHub.dispose();
  }

  /**
   * Open (or join) the shared ref-counted JSON-RPC 2.0 `events.subscribe` stream on the `herdr-core` socket.
   * Translates `created`/`status`/`turn`/`title`/`labels`/`finished`/`removed`/`missed` notifications
   * into `SubscriptionEventEnvelope`s matching `SocketBackendClient.subscribe`.
   */
  subscribe(
    subscriptions: SubscriptionDescriptor[],
    options: { signal?: AbortSignal } = {},
  ): BackendSubscription {
    if (this.scope.disposed) {
      const empty = (async function* (): AsyncGenerator<SubscriptionEventEnvelope> {})();
      return { [Symbol.asyncIterator]: () => empty, close: () => {} };
    }
    return this.observerHub.subscribe(
      "local",
      subscriptions,
      (upstreamSignal) => this.createUpstreamSubscription(upstreamSignal),
      { signal: this.scope.effectiveSignal(options.signal) },
    );
  }

  private createUpstreamSubscription(signal?: AbortSignal): BackendSubscription {
    const self = this;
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
              const s = connect({ path: self.config.socketPath });
              activeSocket = s;
              let settled = false;
              let streamFailed = false;
              let buf = "";
              let bufBytes = 0;
              const failStream = (err: Error) => {
                if (streamFailed) return;
                streamFailed = true;
                buf = "";
                bufBytes = 0;
                queue.length = 0;
                s.destroy();
                if (!settled) {
                  settled = true;
                  reject(err);
                } else {
                  pushItem({ error: err });
                }
              };
              s.setEncoding("utf8");
              s.on("data", (chunk: string) => {
                if (streamFailed) return;
                let offset = 0;
                while (offset < chunk.length) {
                  const nl = chunk.indexOf("\n", offset);
                  if (nl === -1) {
                    const tail = chunk.slice(offset);
                    const tailBytes = Buffer.byteLength(tail, "utf8");
                    if (bufBytes + tailBytes > self.config.maxBufferBytes) {
                      failStream(
                        new BackendError(
                          "hc_buffer_overflow",
                          `herdr-core subscription line exceeded ${self.config.maxBufferBytes} bytes`,
                        ),
                      );
                      return;
                    }
                    buf += tail;
                    bufBytes += tailBytes;
                    return;
                  }
                  const part = chunk.slice(offset, nl);
                  offset = nl + 1;
                  const partBytes = Buffer.byteLength(part, "utf8");
                  if (bufBytes + partBytes > self.config.maxBufferBytes) {
                    failStream(
                      new BackendError(
                        "hc_buffer_overflow",
                        `herdr-core subscription line exceeded ${self.config.maxBufferBytes} bytes`,
                      ),
                    );
                    return;
                  }
                  const line = buf + part;
                  buf = "";
                  bufBytes = 0;
                  if (line.trim()) {
                    if (queue.length >= self.config.maxEventQueue) {
                      failStream(
                        new BackendError(
                          "hc_queue_overflow",
                          `herdr-core subscription queue exceeded ${self.config.maxEventQueue} items`,
                        ),
                      );
                      return;
                    }
                    pushItem({ line });
                  }
                }
              });
              s.on("error", (err) => {
                if (streamFailed) return;
                if (!settled) {
                  settled = true;
                  reject(err);
                } else {
                  pushItem({ error: err });
                }
              });
              s.on("close", () => {
                if (streamFailed) return;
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
                self.snapshots.invalidate();
                const snapTerms = (msg.params?.terminals as HcTerminal[] | undefined) ?? [];
                knownTerminals.clear();
                for (const t of snapTerms) {
                  if (t?.address) knownTerminals.set(t.address, t);
                }
                yield { event: "observer.resync", data: undefined };
                continue;
              }
              if (msg.method !== "event" || !msg.params) continue;

              const translated = await self.translateNotification(msg.params, knownTerminals);
              for (const ev of translated) {
                if (closed) return;
                yield ev;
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
            const delay = Math.min(self.config.reconnectBaseDelayMs * 2 ** (attempt - 1), self.config.reconnectMaxDelayMs);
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

  private async translateNotification(
    params: Record<string, unknown>,
    knownTerminals: Map<string, HcTerminal>,
  ): Promise<SubscriptionEventEnvelope[]> {
    // Real herdr-core 0.1.x sends `{ seq, terminal: string, type, data: {...} }`; keep `kind`/`event` and
    // top-level field fallbacks for older/synthetic callers.
    const kind =
      typeof params.type === "string"
        ? params.type
        : typeof params.kind === "string"
          ? params.kind
          : typeof params.event === "string"
            ? params.event
            : "";
    const dataObj =
      params.data && typeof params.data === "object" && !Array.isArray(params.data)
        ? (params.data as Record<string, unknown>)
        : null;
    const rawTerm = (
      params.terminal && typeof params.terminal === "object"
        ? params.terminal
        : dataObj && typeof dataObj.address === "string"
          ? dataObj
          : null
    ) as HcTerminal | null;
    const addr =
      rawTerm?.address ??
      (typeof params.terminal === "string" ? params.terminal : undefined) ??
      (typeof params.address === "string" ? params.address : undefined);

    if (!addr) return [];
    this.snapshots.invalidate();
    const prev = knownTerminals.get(addr);

    if (kind === "finished" || kind === "removed" || kind === "lost") {
      knownTerminals.delete(addr);
      this.addresses.prune(addr);
      const prevKind = prev ? detectHcAgentKind(prev, buildProcessInfo(prev, null), this.config.getProbes()) : null;
      const spaceId = prev?.labels?.["herdr.space"]?.trim() || DEFAULT_SPACE_ID;
      return prevKind
        ? [
            {
              event: "pane.agent_detected",
              data: {
                type: "pane_agent_detected",
                pane_id: toHcPaneId(addr),
                workspace_id: toHcWorkspaceId(spaceId, hcMachineOfAddress(addr)),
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
      const statusField = dataObj && "status" in dataObj ? dataObj.status : params.status;
      const turnField = typeof dataObj?.turn === "number" ? dataObj.turn : params.turn;
      const titleField = typeof dataObj?.title === "string" ? dataObj.title : params.title;
      const labelsField =
        dataObj?.labels && typeof dataObj.labels === "object"
          ? dataObj.labels
          : params.labels && typeof params.labels === "object"
            ? params.labels
            : undefined;
      const reportedField = typeof dataObj?.reported === "boolean" ? dataObj.reported : params.reported;
      const foregroundField =
        kind === "foreground"
          ? params.data === null
            ? null
            : dataObj && typeof dataObj.pid === "number" && typeof dataObj.name === "string"
              ? {
                  pid: dataObj.pid,
                  name: dataObj.name,
                  argv: Array.isArray(dataObj.argv) ? dataObj.argv.map(String) : [],
                  cwd: typeof dataObj.cwd === "string" ? dataObj.cwd : "",
                }
              : undefined
          : undefined;
      nextTerm = {
        ...(prev ?? { address: addr }),
        ...(statusField !== undefined ? { status: statusField as HcStatus | null } : {}),
        ...(typeof reportedField === "boolean" ? { reported: reportedField } : {}),
        ...(typeof turnField === "number" ? { turn: turnField } : {}),
        ...(typeof titleField === "string" ? { title: titleField } : {}),
        ...(labelsField ? { labels: labelsField as Record<string, string> } : {}),
        ...(foregroundField !== undefined ? { foreground: foregroundField } : {}),
      };
    }
    knownTerminals.set(addr, nextTerm);

    const mapped = await this.snapshots.mapTerminal(nextTerm);
    const prevKind = prev ? detectHcAgentKind(prev, buildProcessInfo(prev, null), this.config.getProbes()) : null;
    const prevStatus = prevKind !== null ? mapHcStatusState(prev?.status) : "unknown";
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

    if (
      kind === "title" ||
      kind === "labels" ||
      kind === "restarted" ||
      kind === "status" ||
      kind === "turn" ||
      kind === "foreground"
    ) {
      events.push({
        event: "pane.updated",
        data: { type: "pane_updated", pane: mapped.pane },
      });
    }

    return events;
  }
}
