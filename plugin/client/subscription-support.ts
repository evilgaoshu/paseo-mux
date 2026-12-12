import type { PluginSubscriptionHandle } from "@getpaseo/plugin/client";

/**
 * Shared client-side helpers for Paseo plugin subscriptions (`mux.overview.subscribe` and `mux.pane.viewing`):
 * - A stable per-client-instance `clientId` sent on subscription inputs so the server can enforce per-client caps.
 * - Permanent unsupported-host error detection so older Paseo hosts/daemons degrade cleanly without retry storms.
 * - Safe handle teardown that suppresses unhandled rejections on discarded `handle.ready` promises.
 */

/** Exponential reconnect/upgrade delays (ms) after transient subscription failures/closes. */
export const SUBSCRIPTION_RETRY_DELAYS_MS = [5_000, 15_000, 30_000] as const;

const TRANSIENT_SUBSCRIPTION_ERROR_CODES = new Set([
  "DAEMON_CONNECTION_LOST",
  "DAEMON_REQUEST_TIMEOUT",
  "access_denied",
  "invalid_message",
  "invalid_response",
]);

/** Server-emitted transient close errors whose detail text may quote an underlying backend error message. */
const TRANSIENT_SUBSCRIPTION_ERROR_RE = /\boverview snapshot failed\b/i;

/**
 * Matches only explicit permanent-unsupported host/method messages (never generic `"Plugin subscription ..."`
 * strings such as `"Plugin subscription closed"` or `"Plugin subscription ... sent an invalid event"`).
 */
const UNSUPPORTED_SUBSCRIPTION_ERROR_RE =
  /update the host to use plugin subscriptions|plugin subscriptions? (?:are |is )?(?:not supported|unsupported)|does not support plugin subscriptions?|does not contribute subscription\b|\bunknown (?:plugin )?(?:subscription|rpc|method)\b|\bmethod not found\b|\bunknown request\b.*\bupgrad(?:e|ing) the daemon\b|\bcode=unknown_schema\b/i;

function createClientSubscriptionId(): string {
  const partA = Math.random().toString(36).slice(2, 10);
  const partB = Math.random().toString(36).slice(2, 10);
  return `mux-c-${partA}${partB}`;
}

const CLIENT_SUBSCRIPTION_ID = createClientSubscriptionId();

/** Stable per-client instance identifier for subscription cap enforcement on the daemon. */
export function getClientSubscriptionId(): string {
  return CLIENT_SUBSCRIPTION_ID;
}

/** Closes a plugin subscription handle safely and suppresses any unhandled rejection on `handle.ready`. */
export function safeCloseSubscriptionHandle(handle: PluginSubscriptionHandle | null): void {
  if (!handle) return;
  void Promise.resolve(handle.ready).catch(() => undefined);
  try {
    handle();
  } catch {
    // Ignore teardown errors from host subscriptions.
  }
}

/**
 * True when a subscription error indicates the host/daemon permanently does not support plugin subscriptions
 * or this subscription method (e.g. Paseo 0.19/0.20 host or older plugin daemon without `mux.overview.subscribe`
 * / `mux.pane.viewing`). Transient errors (disconnects, plugin reload, server cap limits, invalid/closed events,
 * or sustained server overview-build failure closes) return `false`.
 */
export function isUnsupportedSubscriptionError(error: unknown): boolean {
  if (error == null) return false;
  let userMessage = "";
  if (typeof error === "object") {
    const rec = error as { code?: unknown; requestType?: unknown; userMessage?: unknown; message?: unknown };
    const code = typeof rec.code === "string" ? rec.code : undefined;
    const requestType = typeof rec.requestType === "string" ? rec.requestType : undefined;
    if (code === "unknown_schema" && (!requestType || requestType === "plugin.rpc.subscribe.request")) {
      return true;
    }
    if (code !== undefined && TRANSIENT_SUBSCRIPTION_ERROR_CODES.has(code)) {
      return false;
    }
    if (typeof rec.userMessage === "string") {
      userMessage = rec.userMessage;
    }
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : typeof (error as { message?: unknown }).message === "string"
          ? String((error as { message: string }).message)
          : "";
  if (
    (userMessage.length > 0 && TRANSIENT_SUBSCRIPTION_ERROR_RE.test(userMessage)) ||
    (message.length > 0 && TRANSIENT_SUBSCRIPTION_ERROR_RE.test(message))
  ) {
    return false;
  }
  if (userMessage.length > 0 && UNSUPPORTED_SUBSCRIPTION_ERROR_RE.test(userMessage)) {
    return true;
  }
  return message.length > 0 && UNSUPPORTED_SUBSCRIPTION_ERROR_RE.test(message);
}
