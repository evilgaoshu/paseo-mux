import { createServer, type Server, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GuardedSendKeysResult } from "../server/backend/protocol.js";
import type { PaneProcessIdentityResult } from "../server/backend/protocol.js";
import type { BackendMethod, BackendRequestFn } from "../server/backend/pane-backend.js";
import type { RequestOptions } from "../server/backend/types.js";

/**
 * Wrap a test stub or Vitest spy as a typed {@link BackendRequestFn}.
 * Preserves exact call arguments so spy assertions stay unchanged.
 */
export function mockBackendRequest(
  fn: (method: BackendMethod, params?: Record<string, unknown>, options?: RequestOptions) => unknown,
): BackendRequestFn {
  return (async (...args: [BackendMethod, Record<string, unknown>?, RequestOptions?]) =>
    fn(...args)) as BackendRequestFn;
}

/**
 * In-process fake of the backend's newline-delimited JSON API over a real Unix
 * socket. One request per connection; `events.subscribe` keeps its socket open
 * so tests can push events and simulate `events_lost`/drops.
 */

export interface FakeRequest {
  id: string;
  method: string;
  params: Record<string, unknown>;
}

export type FakeReply =
  | { result: unknown }
  | { error: { code: string; message: string } };

export type FakeHandler = (request: FakeRequest, socket: Socket) => void;

export class FakeBackend {
  readonly socketPath: string;
  readonly requests: FakeRequest[] = [];
  readonly openSubscriptions: Socket[] = [];

  private server: Server;
  private directory: string;
  private handlers = new Map<string, FakeHandler>();
  private closed = false;

  private constructor(directory: string, socketPath: string, server: Server) {
    this.directory = directory;
    this.socketPath = socketPath;
    this.server = server;
  }

  static async create(): Promise<FakeBackend> {
    const directory = await mkdtemp(join(tmpdir(), "fake-backend-"));
    const socketPath = join(directory, "herdr.sock");
    let fake: FakeBackend;
    const server = createServer((stream) => {
      let buffer = "";
      stream.setEncoding("utf8");
      // A client that aborts or times out under load closes first; the reply write then fails with EPIPE/ECONNRESET.
      // Without a listener that is an uncaught exception that fails an unrelated test.
      stream.on("error", () => {});
      stream.on("data", (chunk: string) => {
        buffer += chunk;
        const newline = buffer.indexOf("\n");
        if (newline === -1) return;
        const raw = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let request: FakeRequest;
        try {
          request = JSON.parse(raw) as FakeRequest;
        } catch {
          stream.destroy();
          return;
        }
        fake.requests.push(request);
        if (request.method === "events.subscribe") {
          fake.openSubscriptions.push(stream);
          stream.write(JSON.stringify({ id: request.id, result: { type: "subscription_started" } }) + "\n");
          return;
        }
        const handler = fake.handlers.get(request.method);
        if (handler) handler(request, stream);
        else stream.end(JSON.stringify({ id: request.id, error: { code: "unknown_method", message: `unknown method: ${request.method}` } }) + "\n");
      });
    });
    fake = new FakeBackend(directory, socketPath, server);
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    return fake;
  }

  /** Register a handler that must reply (or keep the socket open) for a method. */
  handle(method: string, handler: FakeHandler): this {
    this.handlers.set(method, handler);
    return this;
  }

  /** Convenience: reply with a fixed result envelope. */
  reply(method: string, result: unknown): this {
    return this.handle(method, (request, stream) => {
      stream.end(JSON.stringify({ id: request.id, result }) + "\n");
    });
  }

  /** Convenience: reply to `pane.guarded_send_keys` with a typed guarded-write result (or callback). */
  replyGuardedSendKeys(
    result:
      | GuardedSendKeysResult
      | ((params: {
          paneId: string;
          expectedScreenHash: string;
          keys: string[];
          expectedPid?: number;
        }) => GuardedSendKeysResult),
  ): this {
    return this.handle("pane.guarded_send_keys", (request, stream) => {
      const payload =
        typeof result === "function"
          ? result({
              paneId: String(request.params.pane_id ?? ""),
              expectedScreenHash: String(request.params.expected_screen_hash ?? ""),
              keys: Array.isArray(request.params.keys) ? request.params.keys.map(String) : [],
              ...(typeof request.params.expected_pid === "number"
                ? { expectedPid: request.params.expected_pid }
                : {}),
            })
          : result;
      stream.end(JSON.stringify({ id: request.id, result: payload }) + "\n");
    });
  }

  /** Convenience: reply to `pane.process_identity` with a typed identity result (or per-pane callback). */
  replyProcessIdentity(
    result: PaneProcessIdentityResult | ((paneId: string, cached: boolean) => PaneProcessIdentityResult),
  ): this {
    return this.handle("pane.process_identity", (request, stream) => {
      const paneId = String(request.params.pane_id ?? "");
      const cached = request.params.cached === true;
      const payload = typeof result === "function" ? result(paneId, cached) : result;
      stream.end(JSON.stringify({ id: request.id, result: payload }) + "\n");
    });
  }

  /** Convenience: reply with a backend error envelope. */
  replyError(method: string, code: string, message = code): this {
    return this.handle(method, (request, stream) => {
      stream.end(JSON.stringify({ id: request.id, error: { code, message } }) + "\n");
    });
  }

  /** Requests recorded so far for one method, in arrival order. */
  requestsFor(method: string): FakeRequest[] {
    return this.requests.filter((request) => request.method === method);
  }

  /** Write a raw JSON line to every open `events.subscribe` socket. */
  pushEvent(value: unknown): void {
    for (const stream of [...this.openSubscriptions]) {
      stream.write(JSON.stringify(value) + "\n");
    }
  }

  /**
   * Resolve once every open subscription socket has handed all pushed data to the OS (real time; bounded by
   * `timeoutMs`). What is left is at most one kernel socket buffer on its way to the client.
   */
  async drained(timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.openSubscriptions.some((stream) => stream.writableLength > 0)) {
      if (Date.now() > deadline) throw new Error("subscription sockets did not drain");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** Send an `events_lost` error envelope and drop all subscription sockets. */
  eventsLost(message = "event subscription fell behind retained history; resubscribe and resync with session.snapshot"): void {
    for (const stream of [...this.openSubscriptions]) {
      stream.end(JSON.stringify({ error: { code: "events_lost", message } }) + "\n");
    }
    this.openSubscriptions.length = 0;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const stream of this.openSubscriptions) stream.destroy();
    this.openSubscriptions.length = 0;
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    await rm(this.directory, { recursive: true, force: true });
  }
}
