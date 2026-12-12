/**
 * Shared client-side helpers for Paseo plugin subscriptions (`mux.overview.subscribe` and `mux.pane.viewing`):
 * - A stable per-client-instance `clientId` sent on subscription inputs so the server can enforce per-client caps.
 * - Permanent unsupported-host error detection so older Paseo hosts/daemons degrade cleanly without retry storms.
 */

const UNSUPPORTED_SUBSCRIPTION_ERROR_RE =
  /plugin subscriptions?|unknown plugin rpc|unknown plugin subscription|unknown method|method not found|not supported/i;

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

/**
 * True when a subscription error indicates the host/daemon permanently does not support plugin subscriptions
 * or this subscription method (e.g. Paseo 0.19/0.20 host or older plugin daemon without `mux.overview.subscribe`
 * / `mux.pane.viewing`). Transient errors (disconnects, plugin reload, server cap limits) return `false`.
 */
export function isUnsupportedSubscriptionError(error: unknown): boolean {
  if (error == null) return false;
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : typeof (error as { message?: unknown }).message === "string"
          ? String((error as { message: string }).message)
          : "";
  return message.length > 0 && UNSUPPORTED_SUBSCRIPTION_ERROR_RE.test(message);
}
