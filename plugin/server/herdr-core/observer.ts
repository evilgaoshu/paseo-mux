import { connect, type Socket } from "node:net";
import { SharedObserverHub } from "../backend/observer-hub.js";
import type { DisposeScope } from "../backend/dispose-scope.js";
import type { AgentStatus } from "../backend/protocol.js";
import {
  BackendError,
  type BackendSubscription,
  type SubscriptionDescriptor,
  type SubscriptionEventEnvelope,
} from "../backend/types.js";
import { createLogger } from "../log.js";
import { isOnlyReviewBlocked } from "../backend/review-screen.js";
import { isAuthBlockedReport } from "../backend/screen-blocked.js";
import { HcAuthRechecks } from "./auth-screen.js";
import { hcMachineOfAddress, toHcPaneId, toHcWorkspaceId } from "./ids.js";
import { type JsonRpcResponse, mapHcRpcError } from "./transport.js";
import {
  buildProcessInfo,
  classifyHcStatusState,
  DEFAULT_SPACE_ID,
  detectHcAgentKind,
  effectiveHcStatus,
  hcReports,
  type HcStatus,
  type HcTerminal,
  mapHcStatusState,
} from "./parse.js";
import type { HcAddressState, HerdrCoreConfig } from "./core.js";
import type { HerdrCoreSnapshots } from "./snapshot.js";

const statusLog = createLogger("status");

const MUX_APP_DOC_NAME = "mux-app";
/** Bounded wait for the initial local UDS `events.subscribe({ docs: ["mux-app"] })` handshake before falling through to `doc.get`. */
const DOC_SUB_HANDSHAKE_WAIT_MS = 250;
/** Stop background reconnect backoff after this many consecutive failed attempts when unconnected; next `fetchSpaces()` restarts it. */
const MAX_IDLE_DOC_SUB_RECONNECT_ATTEMPTS = 3;

class DocSubscribeRpcError extends Error {
  readonly backendError: BackendError;
  constructor(backendError: BackendError) {
    super(backendError.message);
    this.name = "DocSubscribeRpcError";
    this.backendError = backendError;
  }
}

/** `events.subscribe` upstream subscription and notification translation of `HerdrCoreClient`. */
export class HerdrCoreObserver {
  private readonly config: HerdrCoreConfig;
  private readonly scope: DisposeScope;
  private readonly snapshots: HerdrCoreSnapshots;
  private readonly addresses: HcAddressState;
  private readonly observerHub = new SharedObserverHub();
  private docSubState: "idle" | "connecting" | "connected" | "unsupported" | "disposed" = "idle";
  private docSubSocket: Socket | null = null;
  private docSubRetryTimer: NodeJS.Timeout | undefined;
  private docSubWakeRetry: (() => void) | undefined;
  private docSubReadyPromise: Promise<void> | null = null;
  private docSubReadyResolve: (() => void) | null = null;
  private docSubGeneration = 0;

  constructor(deps: { config: HerdrCoreConfig; scope: DisposeScope; snapshots: HerdrCoreSnapshots; addresses: HcAddressState }) {
    this.config = deps.config;
    this.scope = deps.scope;
    this.snapshots = deps.snapshots;
    this.addresses = deps.addresses;
  }

  /** Closes every shared upstream subscription and the dedicated `mux-app` document subscription (client dispose). */
  dispose(): void {
    this.observerHub.dispose();
    this.disposeMuxAppDocSubscription();
  }

  /**
   * Lazily establish a dedicated `events.subscribe({ docs: ["mux-app"] })` subscription on its own UDS socket.
   *
   * CRITICAL: `herdr-core` narrows a subscription when `docs` is specified, so this MUST remain completely
   * separate from the terminal `events.subscribe({})` stream managed by `observerHub`.
   */
  ensureMuxAppDocSubscription(): Promise<void> {
    if (
      this.scope.disposed ||
      this.docSubState === "disposed" ||
      this.docSubState === "unsupported" ||
      this.docSubState === "connected"
    ) {
      return Promise.resolve();
    }
    if (this.docSubState === "idle") {
      this.startMuxAppDocSubscription();
    }
    const pending = this.docSubReadyPromise;
    if (!pending) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, DOC_SUB_HANDSHAKE_WAIT_MS);
      timer.unref?.();
      pending.then(done, done);
    });
  }

  /** Close the dedicated `mux-app` document subscription (overview-only) without disrupting active pane subscriptions. */
  disposeMuxAppDocSubscription(): void {
    if (this.docSubState === "disposed") return;
    this.docSubState = "disposed";
    this.docSubGeneration++;
    if (this.docSubSocket) {
      this.docSubSocket.destroy();
      this.docSubSocket = null;
    }
    if (this.docSubRetryTimer) {
      clearTimeout(this.docSubRetryTimer);
      this.docSubRetryTimer = undefined;
    }
    this.docSubWakeRetry?.();
    this.docSubWakeRetry = undefined;
    const resolveReady = this.docSubReadyResolve;
    this.docSubReadyResolve = null;
    this.docSubReadyPromise = null;
    resolveReady?.();
    this.snapshots.setMuxAppDocSubscriptionActive(false);
  }

  private startMuxAppDocSubscription(): void {
    const gen = ++this.docSubGeneration;
    this.docSubState = "connecting";
    this.docSubReadyPromise = new Promise<void>((resolve) => {
      this.docSubReadyResolve = resolve;
    });
    void this.runMuxAppDocSubscription(gen);
  }

  private async runMuxAppDocSubscription(gen: number): Promise<void> {
    const isCurrent = (): boolean =>
      !this.scope.disposed && this.docSubState !== "disposed" && this.docSubGeneration === gen;
    const resolveReady = (): void => {
      const fn = this.docSubReadyResolve;
      this.docSubReadyResolve = null;
      this.docSubReadyPromise = null;
      fn?.();
    };
    const waitDocBackoff = (ms: number): Promise<void> => {
      if (!isCurrent()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(this.docSubRetryTimer);
          this.docSubRetryTimer = undefined;
          this.docSubWakeRetry = undefined;
          resolve();
        };
        this.docSubWakeRetry = done;
        this.docSubRetryTimer = setTimeout(done, ms);
        this.docSubRetryTimer.unref?.();
      });
    };

    let attempt = 0;
    try {
      while (isCurrent()) {
        let wasConnected = false;
        try {
          await new Promise<void>((resolve, reject) => {
            if (!isCurrent()) {
              resolve();
              return;
            }
            const s = connect({ path: this.config.socketPath });
            this.docSubSocket = s;
            let finished = false;
            let subscribed = false;
            let buf = "";
            let bufBytes = 0;

            const finish = (err?: unknown) => {
              if (finished) return;
              finished = true;
              buf = "";
              bufBytes = 0;
              if (this.docSubSocket === s) this.docSubSocket = null;
              s.destroy();
              if (err) reject(err);
              else resolve();
            };

            const handleLine = (line: string) => {
              let msg: JsonRpcResponse;
              try {
                msg = JSON.parse(line) as JsonRpcResponse;
              } catch {
                return;
              }
              if (!subscribed) {
                if (msg.id === 1 && msg.error) {
                  finish(new DocSubscribeRpcError(mapHcRpcError(msg.error)));
                  return;
                }
                if (msg.id === 2) {
                  if (msg.error) {
                    finish(new DocSubscribeRpcError(mapHcRpcError(msg.error)));
                    return;
                  }
                  subscribed = true;
                  wasConnected = true;
                  attempt = 0;
                  if (isCurrent()) {
                    this.docSubState = "connected";
                    s.unref();
                    this.snapshots.setMuxAppDocSubscriptionActive(true);
                  }
                  resolveReady();
                }
                return;
              }
              if (!isCurrent()) {
                finish();
                return;
              }
              if (msg.method === "heartbeat") return;
              if (msg.method === "missed") {
                this.snapshots.invalidateSpaces();
                return;
              }
              if (msg.method === "event" && msg.params) {
                this.handleDocNotification(msg.params);
              }
            };

            s.setEncoding("utf8");
            s.on("data", (chunk: string) => {
              if (finished) return;
              let offset = 0;
              while (offset < chunk.length) {
                const nl = chunk.indexOf("\n", offset);
                if (nl === -1) {
                  const tail = chunk.slice(offset);
                  const tailBytes = Buffer.byteLength(tail, "utf8");
                  if (bufBytes + tailBytes > this.config.maxBufferBytes) {
                    finish(
                      new BackendError(
                        "hc_buffer_overflow",
                        `herdr-core doc subscription line exceeded ${this.config.maxBufferBytes} bytes`,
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
                if (bufBytes + partBytes > this.config.maxBufferBytes) {
                  finish(
                    new BackendError(
                      "hc_buffer_overflow",
                      `herdr-core doc subscription line exceeded ${this.config.maxBufferBytes} bytes`,
                    ),
                  );
                  return;
                }
                const line = buf + part;
                buf = "";
                bufBytes = 0;
                if (line.trim()) {
                  handleLine(line);
                  if (finished) return;
                }
              }
            });
            s.on("error", (err) => finish(err));
            s.on("close", () => finish(new Error("herdr-core doc subscription socket closed")));
            s.once("connect", () => {
              if (finished || !isCurrent()) {
                finish();
                return;
              }
              s.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params: { generation: 1 } }) + "\n");
              s.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 2,
                  method: "events.subscribe",
                  params: { docs: [MUX_APP_DOC_NAME] },
                }) + "\n",
              );
            });
          });
        } catch (error) {
          if (!isCurrent()) {
            resolveReady();
            return;
          }
          if (error instanceof DocSubscribeRpcError && error.backendError.code !== "unavailable") {
            // Server rejected `events.subscribe({ docs: ["mux-app"] })`; stop retrying and fall back to TTL `doc.get`.
            this.docSubState = "unsupported";
            this.snapshots.setMuxAppDocSubscriptionActive(false);
            resolveReady();
            return;
          }
          this.snapshots.setMuxAppDocSubscriptionActive(false);
          resolveReady();
          attempt++;
          if (!wasConnected && attempt >= MAX_IDLE_DOC_SUB_RECONNECT_ATTEMPTS) {
            this.docSubState = "idle";
            return;
          }
          this.docSubState = "connecting";
          const delay = Math.min(this.config.reconnectBaseDelayMs * 2 ** (attempt - 1), this.config.reconnectMaxDelayMs);
          await waitDocBackoff(delay);
        }
      }
    } finally {
      resolveReady();
    }
  }

  private handleDocNotification(params: Record<string, unknown>): void {
    const type =
      typeof params.type === "string"
        ? params.type
        : typeof params.kind === "string"
          ? params.kind
          : typeof params.event === "string"
            ? params.event
            : "";
    if (type !== "doc") return;
    const dataObj =
      params.data && typeof params.data === "object" && !Array.isArray(params.data)
        ? (params.data as Record<string, unknown>)
        : null;
    const docName =
      typeof dataObj?.name === "string"
        ? dataObj.name
        : typeof params.name === "string"
          ? params.name
          : null;
    if (docName && docName !== MUX_APP_DOC_NAME) return;
    const versionRaw =
      typeof dataObj?.version === "number"
        ? dataObj.version
        : typeof params.version === "number"
          ? params.version
          : null;
    const version = versionRaw !== null && Number.isSafeInteger(versionRaw) && versionRaw >= 0 ? versionRaw : null;
    this.snapshots.onMuxAppDocChanged(version);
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
    let deliverRecheck: ((addr: string) => void) | null = null;
    const rechecks = new HcAuthRechecks((addr) => deliverRecheck?.(addr));
    /** A terminal already reporting a block that its screen may overrule when listed: probe it once to learn whether it does. */
    const checkListed = (t: HcTerminal) => {
      const overrulable = isAuthBlockedReport(effectiveHcStatus(t)) || isOnlyReviewBlocked(hcReports(t));
      if (overrulable && t.state !== "finished") rechecks.arm(t.address, t.foreground?.pid ?? null, 0);
    };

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
      rechecks.dispose();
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
          type Item = { line?: string; error?: Error; recheck?: string };
          const queue: Item[] = [];
          wakeQueue = null;
          const pushItem = (item: Item) => {
            queue.push(item);
            wakeQueue?.();
            wakeQueue = null;
          };
          deliverRecheck = (recheck) => pushItem({ recheck });
          const nextItem = async (): Promise<Item | null> => {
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
            const lastStatusByAddr = new Map<string, AgentStatus>();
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
                  if (!t?.address) continue;
                  knownTerminals.set(t.address, t);
                  checkListed(t);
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
                msg = item.recheck
                  ? { method: "event", params: { type: "recheck", terminal: item.recheck } }
                  : (JSON.parse(item.line!) as JsonRpcResponse);
              } catch {
                continue;
              }
              if (msg.method === "heartbeat") continue;
              if (msg.method === "missed") {
                self.snapshots.invalidate();
                const snapTerms = (msg.params?.terminals as HcTerminal[] | undefined) ?? [];
                knownTerminals.clear();
                lastStatusByAddr.clear();
                rechecks.clear();
                for (const t of snapTerms) {
                  if (!t?.address) continue;
                  knownTerminals.set(t.address, t);
                  checkListed(t);
                }
                yield { event: "observer.resync", data: undefined };
                continue;
              }
              if (msg.method !== "event" || !msg.params) continue;

              const translated = await self.translateNotification(msg.params, knownTerminals, lastStatusByAddr, rechecks);
              for (const ev of translated) {
                if (closed) return;
                yield ev;
              }
            }
          } catch (error) {
            destroySocket();
            rechecks.clear();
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
    lastStatusByAddr: Map<string, AgentStatus>,
    rechecks: HcAuthRechecks,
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
    // A re-probe is the plugin's own timer, not news from the daemon: it matters only if the result changed.
    const recheck = kind === "recheck";
    const prev = knownTerminals.get(addr);
    if (recheck && !prev) return [];
    if (!recheck) this.snapshots.invalidate();

    if (kind === "finished" || kind === "removed" || kind === "lost") {
      knownTerminals.delete(addr);
      lastStatusByAddr.delete(addr);
      rechecks.cancel(addr);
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
      const recordsField =
        dataObj && "records" in dataObj
          ? dataObj.records
          : "records" in params
            ? params.records
            : kind === "status"
              ? null
              : undefined;
      const statusMsField =
        typeof dataObj?.status_ms === "number" || dataObj?.status_ms === null
          ? dataObj.status_ms
          : typeof params.status_ms === "number" || params.status_ms === null
            ? params.status_ms
            : undefined;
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
        ...(recordsField !== undefined ? { records: recordsField as HcTerminal["records"] } : {}),
        ...(statusMsField !== undefined ? { status_ms: statusMsField } : {}),
        ...(typeof reportedField === "boolean" ? { reported: reportedField } : {}),
        ...(typeof turnField === "number" ? { turn: turnField } : {}),
        ...(typeof titleField === "string" ? { title: titleField } : {}),
        ...(labelsField ? { labels: labelsField as Record<string, string> } : {}),
        ...(foregroundField !== undefined ? { foreground: foregroundField } : {}),
      };
    }
    knownTerminals.set(addr, nextTerm);

    const mapped = await this.snapshots.mapTerminal(nextTerm);
    // Keep probing while a sign-in is shown as `working`, or a review as `blocked` (or while that cannot be told); any
    // other result stops the timer.
    const reviewUnproven = mapped.reviewScreen === "unproven" || mapped.reviewScreen === null;
    if (mapped.authScreen === "in_progress" || (mapped.authScreen === null && rechecks.has(addr)) || reviewUnproven) {
      rechecks.arm(addr, nextTerm.foreground?.pid ?? null);
    } else {
      rechecks.cancel(addr);
    }
    if (recheck && (mapped.authScreen === null || mapped.reviewScreen === null)) return [];
    const prevKind = prev ? detectHcAgentKind(prev, buildProcessInfo(prev, null), this.config.getProbes()) : null;
    // The emitted status can differ from the raw report (screen-read dialogs), so compare with the last emitted one.
    const prevStatus: AgentStatus =
      lastStatusByAddr.get(addr) ?? (prevKind !== null ? mapHcStatusState(effectiveHcStatus(prev)) : "unknown");
    const nextKind = mapped.pane.agent ?? null;
    const nextStatus = mapped.pane.agent_status;
    lastStatusByAddr.set(addr, nextStatus);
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

    if (prevStatus !== nextStatus) {
      const classified = nextKind !== null ? classifyHcStatusState(effectiveHcStatus(nextTerm)) : null;
      const rule = !classified
        ? "no_agent"
        : nextStatus !== classified.status
          ? nextStatus === "blocked" && nextTerm.reported !== true
            ? "screen_blocked"
            : mapped.reviewScreen === "idle"
              ? "osc_review_pending"
              : "osc_auth_in_progress"
          : classified.rule;
      statusLog.debug(
        "hc_status_classified",
        { paneId: mapped.pane.pane_id, prevStatus, status: nextStatus, rule },
        { key: `hc:${mapped.pane.pane_id}` },
      );
    }

    if (recheck && prevStatus !== nextStatus) this.snapshots.invalidate();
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
