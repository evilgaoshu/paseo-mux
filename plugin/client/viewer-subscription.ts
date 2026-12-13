import type { PluginSubscribeOptions, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import { getClientSubscriptionId, isUnsupportedSubscriptionError } from "./subscription-support.js";

export interface PaneViewingSubInput {
  readonly terminalId?: string;
  readonly agentId?: string;
  readonly settled?: boolean;
  readonly clientId?: string;
}

export interface PaneViewingSubEvent {
  readonly cleared: boolean;
}

export type ViewerSubscribeFn = (
  input: PaneViewingSubInput,
  onEvent: (event: PaneViewingSubEvent) => void,
  options?: PluginSubscribeOptions,
) => PluginSubscriptionHandle;

let subscriber: ViewerSubscribeFn | null = null;
let permanentlyUnsupported = false;
type ViewerHostRecoveryListener = (hostId: string | null) => void;
const hostRecoveryListeners = new Set<ViewerHostRecoveryListener>();

/**
 * Registers the host's imperative `mux.pane.viewing` subscription function (wired from `index.client.tsx`
 * when `typeof client.subscribe === "function"`). Kept in its own module so `index.client.tsx` stays
 * decoupled from `chat-viewer.tsx`.
 */
export function registerViewerSubscriber(subscribeFn: ViewerSubscribeFn): () => void {
  subscriber = subscribeFn;
  permanentlyUnsupported = false;
  let unregistered = false;
  return () => {
    if (unregistered) return;
    unregistered = true;
    if (subscriber !== subscribeFn) return;
    subscriber = null;
    permanentlyUnsupported = false;
  };
}

/** True when a viewer subscription can be attempted on this host. */
export function isViewerSubscriptionAvailable(): boolean {
  return subscriber !== null && !permanentlyUnsupported;
}

/** Marks the host permanently unsupported for `mux.pane.viewing` when `error` matches unsupported-host errors. */
export function noteViewerSubscriptionError(error: unknown): boolean {
  if (!isUnsupportedSubscriptionError(error)) return false;
  permanentlyUnsupported = true;
  return true;
}

/**
 * Opens an imperative `mux.pane.viewing` subscription carrying this client's stable `clientId`.
 * Returns `null` if subscriptions are unavailable/unsupported or if opening throws synchronously.
 */
export function openPaneViewingSubscription(
  input: Omit<PaneViewingSubInput, "clientId">,
  onEvent: (event: PaneViewingSubEvent) => void,
  options?: PluginSubscribeOptions,
): PluginSubscriptionHandle | null {
  const active = subscriber;
  if (!active || permanentlyUnsupported) return null;
  try {
    return active({ ...input, clientId: getClientSubscriptionId() }, onEvent, options);
  } catch (error) {
    noteViewerSubscriptionError(error);
    return null;
  }
}

/** Subscribes to host-online recovery notifications so active chat viewers can retry subscription upgrades immediately. */
export function subscribeViewerHostRecovery(listener: ViewerHostRecoveryListener): () => void {
  hostRecoveryListeners.add(listener);
  return () => {
    hostRecoveryListeners.delete(listener);
  };
}

/** Notifies mounted chat viewers that `hostId` transitioned back to online. */
export function notifyViewerHostRecovery(hostId: string | null): void {
  for (const listener of [...hostRecoveryListeners]) {
    listener(hostId);
  }
}

/** Resets all module state (intended for unit tests). */
export function resetViewerSubscriptionState(): void {
  subscriber = null;
  permanentlyUnsupported = false;
  hostRecoveryListeners.clear();
}
