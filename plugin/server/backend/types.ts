/**
 * Transport-neutral types shared by every pane backend (`herdr-core`, Rex, tmux) and the code that drives them.
 */

export interface RequestOptions {
  /** Abort the in-flight request; rejects with `BackendError` code `aborted`. */
  signal?: AbortSignal;
}

export interface SubscriptionDescriptor {
  type: string;
  [key: string]: unknown;
}

export interface SubscriptionEventEnvelope {
  /** Native event name, or synthetic observer.connected / observer.disconnected / observer.resync (local drop). */
  event: string;
  data: unknown;
  /** Set when events were dropped (see `ReconnectOptions.onEventsLost`). */
  eventsLost?: boolean;
}

export interface BackendSubscription {
  [Symbol.asyncIterator](): AsyncIterator<SubscriptionEventEnvelope>;
  close(): void;
}

export interface ReconnectOptions {
  /** Delay between attempts; defaults to `baseDelayMs * 2^attempt`, capped at `maxDelayMs`. */
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Bound on the number of reconnect attempts before the stream errors out. */
  maxAttempts?: number;
  /** Called once when the backend reports `events_lost` (history fell behind). */
  onEventsLost?: (info: { message: string }) => void;
}

/** Structured reason why a backend health/ping probe failed (never inferred by string-matching messages). */
export type BackendProbeFailureReason = "not_installed" | "not_running" | "failed";

/** A backend refused or failed a request; `code` is a stable machine-readable reason (`agent_blocked`, `aborted`, …). */
export class BackendError extends Error {
  readonly code: string;
  /** Structured health probe classification when thrown by a backend's `ping()` / status probe. */
  readonly healthReason?: BackendProbeFailureReason;
  constructor(code: string, message: string, options?: { cause?: unknown; healthReason?: BackendProbeFailureReason }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "BackendError";
    this.code = code;
    if (options?.healthReason !== undefined) {
      this.healthReason = options.healthReason;
    }
  }
}

/** A backend client was retired after a settings change; callers can distinguish this from normal aborts/outages. */
export class ClientRetiredError extends BackendError {
  declare readonly code: "client_retired";
  constructor(message = "Backend client retired after settings change") {
    super("client_retired", message);
    this.name = "ClientRetiredError";
  }
}

/** True when `error` is a `BackendError` representing either request/client abort or settings-driven client retirement. */
export function isAbortedOrRetiredError(error: unknown): boolean {
  return error instanceof BackendError && (error.code === "aborted" || error.code === "client_retired");
}

/**
 * `BackendError.code` values proven to be thrown strictly before any byte is written to the
 * target PTY across all backends (`herdr-core`, Rex, tmux).
 *
 * Transport, timeout, abort, retirement, and raw errors (`hc_timeout`, `hc_unavailable`,
 * `hc_closed`, `aborted`, `client_retired`, `payload_too_large`, etc.) are intentionally
 * excluded because they can occur after bytes have already reached the terminal.
 */
export const DEFINITE_PRE_WRITE_ERRORS: ReadonlySet<string> = new Set([
  "empty_agent_prompt",
  "agent_not_found",
  "agent_not_ready",
  "agent_blocked",
  "invalid_params",
  "ambiguous_agent_target",
  "pane_not_found",
  "process_changed",
  "hc_unsupported",
  "unknown_method",
]);

export type InputValidationFreezeReason =
  | "companion_unavailable"
  | "companion_incompatible"
  | "session_mismatch"
  | "process_replaced"
  | "remote_unsupported"
  | "non_interactive";

/** Definitive input/process validation failure that should freeze a chat read-only (as opposed to transient timeouts/blips). */
export class InputValidationFreezeError extends Error {
  readonly reason: InputValidationFreezeReason;
  readonly title: string;
  constructor(reason: InputValidationFreezeReason, title: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "InputValidationFreezeError";
    this.reason = reason;
    this.title = title;
  }
}

/** `agent.prompt` wait options. */
export interface AgentPromptWaitOptions {
  until?: Array<"idle" | "working" | "blocked" | "done" | "unknown">;
  timeout_ms?: number;
}

/** `agent.prompt` params. */
export interface AgentPromptParams {
  target: string;
  text: string;
  wait?: AgentPromptWaitOptions;
  /** Expected foreground process group PID of the target pane, re-verified live before writing (tmux and Rex). */
  expectedPid?: number;
}

/**
 * Parse a `x.y.z` version into `[major, minor, patch]` when it is a plain
 * dotted triple (an optional build suffix `-…`/`+…` is accepted and ignored).
 * Returns `null` for anything else, so callers never mis-classify.
 */
export function parseVersion(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:$|[-+])/.exec(version);
  if (!match) return null;
  const parts = match.slice(1).map((part) => Number(part));
  if (parts.some((part) => !Number.isSafeInteger(part))) return null;
  return [parts[0]!, parts[1]!, parts[2]!];
}

/** `a >= b` for dotted version triples. */
export function versionAtLeast(a: [number, number, number], b: [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) {
    if (a[i]! > b[i]!) return true;
    if (a[i]! < b[i]!) return false;
  }
  return true;
}
