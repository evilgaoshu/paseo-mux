import { connect, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import type {
  BackendCapabilities,
  BackendMethod,
  BackendParams,
  BackendResults,
  GuardedSendKeysOptions,
} from "../../server/backend/pane-backend.js";
import {
  AgentInfoResultSchema,
  AgentListResultSchema,
  AgentPromptedResultSchema,
  GuardedSendKeysResultSchema,
  IntegrationListResultSchema,
  PaneProcessIdentityResultSchema,
  PingResultSchema,
  subscriptionEventSchema,
  type AgentListResult,
  type AgentInfoResult,
  type AgentPromptedResult,
  type GuardedSendKeysResult,
  type IntegrationListResult,
  type PaneProcessIdentityResult,
  type PingResult,
} from "../../server/backend/protocol.js";
import {
  BackendError,
  type AgentPromptParams,
  type BackendSubscription,
  type ReconnectOptions,
  type RequestOptions,
  type SubscriptionDescriptor,
  type SubscriptionEventEnvelope,
} from "../../server/backend/types.js";

/**
 * TEST SUPPORT ONLY — not shipped. Socket client for the legacy the backend newline-delimited JSON API, used to
 * drive `test/fake-backend.ts` end-to-end. Production code talks to backends through `PaneBackendClient`.
 *
 * Client for the backend's newline-delimited JSON API over a Unix domain socket
 * (Windows: named pipe). Wire contract (herdr/src/api/schema.rs, response.rs):
 * one request per connection — the client writes a single JSON line and the
 * server replies with a single JSON line, then closes. `events.subscribe` keeps
 * the connection open and pushes newline-delimited events.
 */

export const DEFAULT_BASE_DELAY_MS = 500;
export const DEFAULT_MAX_DELAY_MS = 5000;
export const DEFAULT_MAX_RECONNECT_ATTEMPTS = 20;

/** Bounds on subscription backlog: a longer line, a deeper queue or too many queued characters is dropped and reported as `observer.resync`. */
const MAX_LINE_CHARS = 256 * 1024;
const MAX_QUEUED_LINES = 1024;
const MAX_QUEUED_CHARS = 16 * 1024 * 1024;

const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
const PROMPT_REQUEST_TIMEOUT_MS = 15000;

interface WireEnvelope {
  id: string;
  result?: unknown;
  error?: { code: string; message: string };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/** Minimum legacy the backend version this test client accepts. */
export const MIN_HERDR_VERSION: [number, number, number] = [0, 9, 3];

const DEFAULT_SOCKET_CAPABILITIES: BackendCapabilities = {
  closePane: false,
  processIdentity: { local: false, remote: false },
  guardedWrite: "none",
  terminalAttach: false,
  ansiScreenRead: false,
};

export class SocketBackendClient {
  private readonly capabilitiesFor: (paneId?: string) => BackendCapabilities;

  constructor(
    private readonly socketPath: string,
    options: { capabilities?: BackendCapabilities | ((paneId?: string) => BackendCapabilities) } = {},
  ) {
    const caps = options.capabilities;
    this.capabilitiesFor =
      typeof caps === "function"
        ? caps
        : () => caps ?? DEFAULT_SOCKET_CAPABILITIES;
  }

  capabilities(paneId?: string): BackendCapabilities {
    return this.capabilitiesFor(paneId);
  }

  /**
   * Send one request over a fresh connection and resolve with the `result`
   * field of the reply. Throws `BackendError` for a server `error` envelope and
   * `{code:"aborted"}` when `options.signal` fires.
   */
  request<M extends BackendMethod>(method: M, params?: BackendParams[M], options?: RequestOptions): Promise<BackendResults[M]>;
  request(method: string, params?: object, options?: RequestOptions): Promise<unknown>;
  request(method: string, params: object = {}, options: RequestOptions = {}): Promise<unknown> {
    const timeoutMs = method === "agent.prompt" ? PROMPT_REQUEST_TIMEOUT_MS : DEFAULT_REQUEST_TIMEOUT_MS;
    return this.roundTrip({ id: randomUUID(), method, params }, timeoutMs, options.signal);
  }

  /** Version/protocol probe (`ping`). */
  ping(options?: RequestOptions): Promise<PingResult> {
    return this.request("ping", {}, options).then((result) => PingResultSchema.parse(result));
  }

  /** List agents (`agent.list`). */
  agentList(options?: RequestOptions): Promise<AgentListResult> {
    return this.request("agent.list", {}, options).then((result) => AgentListResultSchema.parse(result));
  }

  /** Fetch a single agent by target (`agent.get`). */
  agentGet(target: string, options?: RequestOptions): Promise<AgentInfoResult> {
    return this.request("agent.get", { target }, options).then((result) => AgentInfoResultSchema.parse(result));
  }

  /** Send a prompt (`agent.prompt`), optionally waiting for acceptance. */
  agentPrompt(params: AgentPromptParams, options?: RequestOptions): Promise<AgentPromptedResult> {
    return this.request("agent.prompt", params, options).then((result) => AgentPromptedResultSchema.parse(result));
  }

  /** List integrations (`integration.list`). */
  integrationList(options?: RequestOptions): Promise<IntegrationListResult> {
    return this.request("integration.list", {}, options).then((result) => IntegrationListResultSchema.parse(result));
  }

  /** Fetch process info for a pane (`pane.process_info`). */
  paneProcessInfo(paneId: string, options?: RequestOptions): Promise<unknown> {
    return this.request("pane.process_info", { pane_id: paneId }, options);
  }

  /** Fetch process identity for a pane (`pane.process_identity`). */
  inspectProcessIdentity(paneId: string, options?: RequestOptions, cached = false): Promise<PaneProcessIdentityResult> {
    return this.request(
      "pane.process_identity",
      { pane_id: paneId, ...(cached ? { cached: true } : {}) },
      options,
    ).then((result) => PaneProcessIdentityResultSchema.parse(result));
  }

  /** Send keys to a pane (`pane.send_keys`; used for the interrupt key). */
  paneSendKeys(paneId: string, keys: readonly string[], options?: RequestOptions): Promise<unknown> {
    return this.request("pane.send_keys", { pane_id: paneId, keys: [...keys] }, options);
  }

  /** Send keys guarded by pre-write screen hash verification (`pane.guarded_send_keys`). */
  guardedSendKeys(
    paneId: string,
    expectedScreenHash: string,
    keys: readonly string[],
    options?: GuardedSendKeysOptions,
  ): Promise<GuardedSendKeysResult> {
    return this.request(
      "pane.guarded_send_keys",
      {
        pane_id: paneId,
        expected_screen_hash: expectedScreenHash,
        keys: [...keys],
        ...(options?.expectedPid !== undefined ? { expected_pid: options.expectedPid } : {}),
        ...(options?.screenHashMode !== undefined ? { screen_hash_mode: options.screenHashMode } : {}),
        ...(options?.screen
          ? {
              screen: {
                ...(options.screen.source !== undefined ? { source: options.screen.source } : {}),
                ...(options.screen.lines !== undefined ? { lines: options.screen.lines } : {}),
                strip_ansi: options.screen.stripAnsi,
              },
            }
          : {}),
      },
      options,
    ).then((result) => GuardedSendKeysResultSchema.parse(result));
  }

  /**
   * Open a long-lived `events.subscribe` stream and yield each pushed event.
   * The subscription connection stays open until the returned close function is
   * called or the abort signal fires. Reconnects with exponential backoff when
   * the socket drops; a server `events_lost` error invokes `onEventsLost` once
   * and re-subscribes (the caller is responsible for reconciling via
   * `session.snapshot`). Synthetic `observer.disconnected` marks transport/event
   * loss; `observer.connected` follows each `subscription_started` ack, including
   * the initial one. An ack does not imply reconciled state or input readiness.
   * Input requests are never replayed.
   */
  subscribe(
    subscriptions: SubscriptionDescriptor[],
    options: { signal?: AbortSignal; reconnect?: ReconnectOptions } = {},
  ): BackendSubscription {
    const signal = options.signal;
    const reconnect = {
      baseDelayMs: options.reconnect?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS,
      maxDelayMs: options.reconnect?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS,
      maxAttempts: options.reconnect?.maxAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS,
      onEventsLost: options.reconnect?.onEventsLost,
    };

    let closed = false;
    let currentSocket: Socket | undefined;
    let retryTimer: NodeJS.Timeout | undefined;
    let wake: (() => void) | undefined;

    const self = this;

    const destroyCurrent = () => {
      if (currentSocket) {
        currentSocket.destroy();
        currentSocket = undefined;
      }
    };
    const close = () => {
      closed = true;
      signal?.removeEventListener("abort", close);
      destroyCurrent();
      wake?.();
    };
    if (signal) {
      if (signal.aborted) close();
      else signal.addEventListener("abort", close, { once: true });
    }

    function waitToReconnect(delay: number): Promise<void> {
      return new Promise<void>((resolve) => {
        if (closed) {
          resolve();
          return;
        }
        const finish = () => {
          clearTimeout(retryTimer);
          retryTimer = undefined;
          wake = undefined;
          resolve();
        };
        wake = finish;
        retryTimer = setTimeout(finish, delay);
      });
    }

    /** Feed complete newline-delimited lines from a socket into the queue; oversized lines are dropped, not buffered. */
    function attachReader(sock: Socket, lines: AsyncQueue<string>): void {
      let buffer = "";
      let discarding = false; // inside the tail of a line already dropped for its size
      sock.setEncoding("utf8");
      sock.on("data", (chunk: string) => {
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (discarding) discarding = false;
          else if (line.length > MAX_LINE_CHARS) lines.noteDropped();
          else lines.push(line);
          newline = buffer.indexOf("\n");
        }
        if (buffer.length > MAX_LINE_CHARS) {
          buffer = "";
          if (!discarding) lines.noteDropped();
          discarding = true;
        }
      });
      sock.on("error", (error) => lines.pushError(error));
      sock.on("close", () => lines.pushError(new Error("herdr subscription socket closed")));
    }

    async function* run(): AsyncGenerator<SubscriptionEventEnvelope> {
      const params = { subscriptions };
      let attempt = 0;
      let disconnected = false;
      let lostSignaled = false;
      try {
        while (!closed) {
          const lines = new AsyncQueue<string>(MAX_QUEUED_LINES, MAX_QUEUED_CHARS, (line) => line.length);
          try {
            const sock = await connectSubscription(lines);
            if (closed) return;
            sock.write(JSON.stringify({ id: randomUUID(), method: "events.subscribe", params }) + "\n");
            const ack = await lines.next();
            if (closed) return;
            if (ack.error) throw ack.error;
            if (ack.dropped) throw new Error("herdr subscription ack was dropped");
            self.assertAck(ack.value);
            attempt = 0;
            disconnected = false;
            lostSignaled = false;
            yield { event: "observer.connected", data: undefined };

            while (!closed) {
              const item = await lines.next();
              if (closed) return;
              if (item.error) throw item.error;
              if (item.dropped) {
                // Notifications were dropped locally; the consumer resyncs from a fresh snapshot.
                yield { event: "observer.resync", data: undefined };
                continue;
              }
              const line = item.value;
              if (line === undefined) break;
              const envelope = self.parseEnvelope(line);
              if (envelope) {
                yield envelope;
              } else {
                // Server errors end this subscription, including events_lost.
                throw self.parseError(line) ?? new Error(`herdr subscription returned unexpected line: ${line.slice(0, 200)}`);
              }
            }
            return;
          } catch (error) {
            destroyCurrent();
            if (closed) return;
            if (isAbortError(error)) return;
            if (!disconnected) {
              disconnected = true;
              yield { event: "observer.disconnected", data: undefined };
            }
            if (closed) return;
            if (error instanceof BackendError && error.code === "events_lost") {
              if (!lostSignaled) {
                lostSignaled = true;
                reconnect.onEventsLost?.({ message: error.message });
              }
              yield { event: "events_lost", data: undefined, eventsLost: true };
            }
            if (closed) return;
            const reconnectable = !(error instanceof BackendError && error.code === "invalid_params");
            if (!reconnectable || attempt >= reconnect.maxAttempts) throw error;
            attempt++;
            const delay = Math.min(reconnect.baseDelayMs * 2 ** (attempt - 1), reconnect.maxDelayMs);
            await waitToReconnect(delay);
          }
        }
      } finally {
        close();
      }
    }

    async function connectSubscription(lines: AsyncQueue<string>): Promise<Socket> {
      return new Promise<Socket>((resolve, reject) => {
        const sock = connect({ path: self.socketPath });
        currentSocket = sock;
        attachReader(sock, lines);
        let settled = false;
        sock.once("close", () => {
          if (settled) return;
          settled = true;
          reject(new BackendError("aborted", "herdr subscription closed before connect"));
        });
        sock.once("error", (error) => {
          if (settled) return;
          settled = true;
          reject(error);
        });
        sock.once("connect", () => {
          if (settled) return;
          settled = true;
          resolve(sock);
        });
      });
    }

    const iterator = run();
    return { [Symbol.asyncIterator]: () => iterator, close };
  }

  private assertAck(line: string | undefined): void {
    if (line === undefined) throw new Error("herdr subscription closed before ack");
    let parsed: { result?: { type?: string }; error?: { code: string; message: string } };
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(`herdr subscription returned invalid ack: ${line.slice(0, 200)}`);
    }
    if (parsed.error) throw new BackendError(parsed.error.code, parsed.error.message);
    if (parsed.result?.type !== "subscription_started") {
      throw new Error("herdr subscription did not acknowledge with subscription_started");
    }
  }

  private parseEnvelope(line: string): SubscriptionEventEnvelope | null {
    const parsed = subscriptionEventSchema.safeParse(JSON.parse(line));
    if (parsed.success) {
      return { event: parsed.data.event, data: parsed.data.data };
    }
    return null;
  }

  private parseError(line: string): BackendError | null {
    let parsed: WireEnvelope;
    try {
      parsed = JSON.parse(line) as WireEnvelope;
    } catch {
      return null;
    }
    if (parsed.error) return new BackendError(parsed.error.code, parsed.error.message);
    return null;
  }

  private roundTrip(envelope: { id: string; method: string; params: object }, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(new BackendError("aborted", "herdr request aborted"));
    const payload = JSON.stringify(envelope) + "\n";
    return new Promise<unknown>((resolve, reject) => {
      const socket = connect({ path: this.socketPath });
      let buffer = "";
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.destroy();
        reject(err);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.destroy();
        reject(new BackendError("aborted", "herdr request aborted"));
      };
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.destroy();
        reject(new Error(`herdr request timed out after ${timeoutMs} ms (${envelope.method})`));
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      socket.setEncoding("utf8");
      socket.on("error", fail);
      socket.on("close", () => {
        if (!settled) fail(new Error("herdr socket closed without a response"));
      });
      socket.on("connect", () => socket.write(payload));
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        const newline = buffer.indexOf("\n");
        if (newline === -1) return;
        const line = buffer.slice(0, newline);
        if (settled) return;
        settled = true;
        cleanup();
        socket.end();
        try {
          resolve(this.parseResponse(line));
        } catch (err) {
          reject(err);
        }
      });
    });
  }

  private parseResponse(line: string): unknown {
    let envelope: WireEnvelope;
    try {
      envelope = JSON.parse(line) as WireEnvelope;
    } catch {
      throw new Error(`herdr returned invalid JSON: ${line.slice(0, 200)}`);
    }
    if (envelope.error) {
      throw new BackendError(envelope.error.code, envelope.error.message);
    }
    return envelope.result;
  }
}

/**
 * Bounded async queue used by the subscription stream. When it holds too many values, or too much by `sizeOf`, the
 * oldest values are dropped and the next `next()` reports it once as `dropped`, so a consumer learns that something
 * was lost without the queue ever growing.
 */
class AsyncQueue<T> {
  private items: Array<{ value: T; size: number } | { error: unknown }> = [];
  private waiting: Array<(item: { value?: T; error?: unknown; dropped?: true }) => void> = [];
  private dropped = false;
  private queuedSize = 0;

  constructor(private readonly limit: number, private readonly sizeLimit: number, private readonly sizeOf: (value: T) => number) {}

  push(value: T): void {
    const size = this.sizeOf(value);
    while (!this.waiting.length && (this.items.length >= this.limit || this.queuedSize + size > this.sizeLimit)) {
      const oldest = this.items.findIndex((item) => "value" in item);
      if (oldest === -1) break;
      const [removed] = this.items.splice(oldest, 1);
      if (removed && "size" in removed) this.queuedSize -= removed.size;
      this.dropped = true;
    }
    this.deliver({ value, size });
  }

  pushError(error: unknown): void {
    this.deliver({ error });
  }

  /** Record that data was discarded before reaching the queue (e.g. an oversized line). */
  noteDropped(): void {
    const waiter = this.waiting.shift();
    if (waiter) waiter({ dropped: true });
    else this.dropped = true;
  }

  next(): Promise<{ value?: T; error?: unknown; dropped?: true }> {
    if (this.dropped) {
      this.dropped = false;
      return Promise.resolve({ dropped: true });
    }
    const item = this.items.shift();
    if (item) {
      if ("value" in item) this.queuedSize -= item.size;
      return Promise.resolve("value" in item ? { value: item.value } : { error: item.error });
    }
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  private deliver(item: { value: T; size: number } | { error: unknown }): void {
    const waiter = this.waiting.shift();
    if (waiter) waiter("value" in item ? { value: item.value } : item);
    else {
      this.items.push(item);
      if ("value" in item) this.queuedSize += item.size;
    }
  }
}
