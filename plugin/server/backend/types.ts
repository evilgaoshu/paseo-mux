/**
 * Transport-neutral types shared by every pane backend (`herdr-core`, Rex, tmux) and the code that drives them.
 */

export interface RequestOptions {
  /** Abort the in-flight request; rejects with `BackendError` code `aborted`. */
  signal?: AbortSignal;
  /**
   * `agent.prompt` only, for a backend that sends a prompt again after a refusal that typed nothing. Both can only
   * stop that second send: `confirmBeforeResend` repeats the caller's own look at the terminal (before the backend's
   * checks), `mayResend` is asked last, right before the write.
   */
  confirmBeforeResend?: () => Promise<boolean>;
  mayResend?: () => boolean;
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

/** Which of several failures with the same `code` this is, for the callers that treat it differently. */
export type BackendErrorReason = "still_starting";

/** A backend refused or failed a request; `code` is a stable machine-readable reason (`agent_blocked`, `aborted`, …). */
export class BackendError extends Error {
  readonly code: string;
  /** Structured health probe classification when thrown by a backend's `ping()` / status probe. */
  readonly healthReason?: BackendProbeFailureReason;
  /**
   * True ONLY when proven to have been thrown strictly before any byte was written to the target PTY.
   * Transport, timeout, abort, and write-command errors must leave this unset so callers fail closed to `uncertain`.
   */
  readonly preWrite?: boolean;
  /** Set by a backend that recognised this particular refusal; safe to log (never free text). */
  readonly reason?: BackendErrorReason;
  constructor(
    code: string,
    message: string,
    options?: { cause?: unknown; healthReason?: BackendProbeFailureReason; preWrite?: boolean; reason?: BackendErrorReason },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "BackendError";
    this.code = code;
    if (options?.healthReason !== undefined) {
      this.healthReason = options.healthReason;
    }
    if (options?.preWrite === true) {
      this.preWrite = true;
    }
    if (options?.reason !== undefined) {
      this.reason = options.reason;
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

/** True when `error` represents an abort (`AbortError` / `BackendError("aborted")`) or client retirement. */
export function isAbortError(error: unknown): boolean {
  return isAbortedOrRetiredError(error) || (error instanceof Error && error.name === "AbortError");
}

/** True when `error` is a `BackendError` explicitly proven to have occurred strictly before any terminal write. */
export function isPreWriteBackendError(error: unknown): error is BackendError & { readonly preWrite: true } {
  return error instanceof BackendError && error.preWrite === true;
}

/**
 * Mark an error caught strictly in a pre-write verification phase (before any write command is invoked)
 * with `preWrite: true`. Never call this for a write-command failure; a caller whose Stop path needs an
 * untagged abort rethrows it first.
 */
export function toPreWriteBackendError(error: unknown, fallbackMessage: string): BackendError {
  if (isPreWriteBackendError(error)) return error;
  if (error instanceof BackendError) {
    return new BackendError(error.code, error.message, {
      cause: error,
      ...(error.healthReason !== undefined ? { healthReason: error.healthReason } : {}),
      preWrite: true,
    });
  }
  const detail = error instanceof Error ? error.message : String(error);
  return new BackendError("unavailable", detail ? `${fallbackMessage}: ${detail}` : fallbackMessage, {
    cause: error,
    preWrite: true,
  });
}

/**
 * `.catch()` handler for a read-only step that runs before an operation's first terminal write: the failure is
 * rethrown tagged `preWrite`, an abort included (it keeps reading as an abort). Never attach it to a write
 * command, or to a step that can follow a write of the same operation.
 */
export function rethrowAsPreWrite(fallbackMessage: string): (error: unknown) => never {
  return (error) => {
    if (error instanceof Error && error.name === "AbortError") {
      throw new BackendError("aborted", error.message, { cause: error, preWrite: true });
    }
    throw toPreWriteBackendError(error, fallbackMessage);
  };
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
  /** Deliver the text as one bracketed paste. Backends that always paste prompts (herdr-core, Rex) ignore it. */
  bracketed?: boolean;
}
