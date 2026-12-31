import type { AgentMetadataPatch, PaseoSessionApi } from "./host.js";
import { MUX_METADATA_KEY, type MuxAgentMetadata } from "../shared/contracts.js";

function toMetadataPatchValue(payload: MuxAgentMetadata): AgentMetadataPatch[string] {
  const out: Record<string, AgentMetadataPatch[string]> = {
    version: payload.version,
    backend: payload.backend,
    terminalId: payload.terminalId,
    paneId: payload.paneId,
    workspaceId: payload.workspaceId,
    harness: payload.harness,
    outcome: payload.outcome,
    sessionRef: payload.sessionRef,
  };
  if (payload.canConfigureModel !== undefined) {
    out.canConfigureModel = payload.canConfigureModel;
  }
  if (payload.canConfigureThinking !== undefined) {
    out.canConfigureThinking = payload.canConfigureThinking;
  }
  if (payload.terminalOverlay !== undefined) {
    out.terminalOverlay = payload.terminalOverlay;
  }
  if (payload.backgroundShellCount !== undefined) {
    out.backgroundShellCount = payload.backgroundShellCount;
  }
  if (payload.backgroundTaskCount !== undefined) {
    out.backgroundTaskCount = payload.backgroundTaskCount;
  }
  if (payload.goalStatus !== undefined) {
    out.goalStatus = payload.goalStatus;
  }
  return out;
}

export const METADATA_RETRY_BASE_MS = 1_000;
export const METADATA_RETRY_MAX_MS = 30_000;
/** Consecutive rejections of one payload before the mirror stops retrying it (a new payload starts over). */
export const METADATA_MAX_FAILURES = 6;
/** Default upper bound (ms) for `MetadataMirror.flush()` waiting on an in-flight metadata write. */
export const DEFAULT_METADATA_FLUSH_TIMEOUT_MS = 2_000;

const DAEMON_CLIENT_CLOSED_RE = /\bDaemon client closed\b/;

function isDaemonClientClosedError(detail: string): boolean {
  return DAEMON_CLIENT_CLOSED_RE.test(detail);
}

function waitForSettlement(
  promise: Promise<void>,
  signal: AbortSignal | undefined,
  timeoutMs: number | null,
): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  if (timeoutMs !== null && timeoutMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    signal?.addEventListener("abort", finish, { once: true });
    if (timeoutMs !== null) {
      timer = setTimeout(finish, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
    }
    void promise.then(finish, finish);
  });
}

export interface MetadataMirrorDeps {
  agentId: () => string | null;
  getPaseo?: () => PaseoSessionApi | null;
  /** True once the plugin itself is shutting down (so `Daemon client closed` on in-flight writes is expected). */
  isShuttingDown?: () => boolean;
  retryBaseMs?: number;
  retryMaxMs?: number;
  maxFailures?: number;
  warn?: (message: string) => void;
}

interface Pending { json: string; payload: MuxAgentMetadata }

/**
 * Best-effort, eventually-consistent mirror of one session's binding onto `agent.metadata.mux`.
 *
 * - Writes are serialized; the newest payload wins, so an earlier active write never lands after a readonly one.
 * - A payload is written once: an identical update while it is pending, in flight or written is a no-op.
 * - Without a Paseo handle yet (no hook or RPC has fired) the payload stays pending and is retried on a timer.
 * - A rejected write (e.g. a host without entity metadata) is retried with exponential backoff, up to
 *   {@link METADATA_MAX_FAILURES} times; it never re-sends on every reconcile.
 * - A host whose agent handle has no `setMetadata` disables the mirror.
 * - After `close()` a pending readonly payload still gets one final attempt, so a freeze right before the chat
 *   closes is not lost. Nothing else is written after close.
 */
export class MetadataMirror {
  private written: string | null = null;
  private pending: Pending | null = null;
  private inFlight: string | null = null;
  private inFlightPromise: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private waits = 0;
  private lastError: string | null = null;
  private unsupported = false;
  private closed = false;
  private finalAttempted = false;

  constructor(private readonly deps: MetadataMirrorDeps) {}

  update(payload: MuxAgentMetadata): void {
    if (this.closed || this.unsupported) return;
    const json = JSON.stringify(payload);
    if (json === (this.pending?.json ?? this.inFlight ?? this.written)) return;
    this.clearTimer();
    this.failures = 0;
    this.waits = 0;
    // Back to what is already written (and nothing newer in flight): drop the pending change.
    this.pending = json === this.written && this.inFlight === null ? null : { json, payload };
    this.drain();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimer();
    this.drain();
  }

  /**
   * Best-effort wait for any in-flight (and immediately chained) metadata write to settle.
   * Never throws and never waits on retry or deferred-handle timers.
   */
  async flush(options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<void> {
    const signal = options?.signal;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_METADATA_FLUSH_TIMEOUT_MS;
    if (signal?.aborted || this.inFlightPromise === null) return;
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : null;
    while (this.inFlightPromise !== null && !signal?.aborted) {
      const current = this.inFlightPromise;
      const remaining = deadline !== null ? deadline - Date.now() : null;
      if (remaining !== null && remaining <= 0) return;
      await waitForSettlement(current, signal, remaining);
    }
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private isPluginShuttingDown(): boolean {
    if (this.deps.isShuttingDown?.()) return true;
    // `drain()` only dispatches a write after `getPaseo()` returns a handle; if the host
    // subsequently clears it to `null` (`PaseoHost.dispose()` on plugin shutdown), we are stopping.
    return this.deps.getPaseo !== undefined && this.deps.getPaseo() === null;
  }

  private schedule(attempt: number): void {
    if (this.closed || this.timer) return;
    const base = this.deps.retryBaseMs ?? METADATA_RETRY_BASE_MS;
    const max = this.deps.retryMaxMs ?? METADATA_RETRY_MAX_MS;
    const delay = Math.min(max, base * 2 ** Math.max(0, attempt - 1));
    this.timer = setTimeout(() => { this.timer = null; this.drain(); }, delay);
    (this.timer as { unref?: () => void }).unref?.();
  }

  private drain(): void {
    if (this.inFlight !== null || this.timer || this.unsupported) return;
    const next = this.pending;
    if (!next) return;
    if (this.closed) {
      if (this.finalAttempted || next.payload.outcome !== "readonly") return;
      this.finalAttempted = true;
    }
    const agentId = this.deps.agentId();
    const paseo = this.deps.getPaseo?.() ?? null;
    if (!agentId || !paseo) {
      this.schedule(++this.waits);
      return;
    }
    let write: Promise<void>;
    try {
      const ref = paseo.agents.ref(agentId);
      if (typeof ref.setMetadata !== "function") {
        this.unsupported = true;
        this.pending = null;
        return;
      }
      write = ref.setMetadata({ [MUX_METADATA_KEY]: toMetadataPatchValue(next.payload) });
    } catch (error) {
      write = Promise.reject(error);
    }
    this.pending = null;
    this.inFlight = next.json;
    const attempt = write
      .then(
        () => {
          this.written = next.json;
          this.failures = 0;
          this.lastError = null;
        },
        (error: unknown) => {
          const detail = error instanceof Error ? error.message : String(error);
          if (this.isPluginShuttingDown() && isDaemonClientClosedError(detail)) {
            this.pending = null;
            this.clearTimer();
            return;
          }
          if (detail !== this.lastError) {
            this.lastError = detail;
            (this.deps.warn ?? console.warn)(`[paseo-mux] failed to mirror agent metadata for ${agentId}: ${detail}`);
          }
          // A newer payload queued meanwhile supersedes this one; otherwise retry this one.
          if (this.pending) return;
          this.pending = next;
          if (++this.failures < (this.deps.maxFailures ?? METADATA_MAX_FAILURES)) this.schedule(this.failures);
          // Out of retries: `pending` stays set so an identical update stays a no-op; a new payload resets.
        },
      )
      .then(() => {
        this.inFlight = null;
        this.inFlightPromise = null;
        if (this.pending && this.failures === 0) this.drain();
      });
    this.inFlightPromise = attempt;
  }
}
