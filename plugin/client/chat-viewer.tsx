import { useEffect, useRef } from "react";
import * as reactNative from "react-native";
import {
  useAgent,
  usePaseo,
  useRpc,
  type PluginComposerPillItemProps,
  type PluginSubscriptionHandle,
} from "@getpaseo/plugin/client";
import { boundTerminalIdOf, remoteHostOf, type RemoteAgentSnapshot } from "../shared/remote.js";
import { muxPaneSeenRpc } from "../shared/rpc.js";
import { publishCrossHostView, releaseCrossHostView, setLocalHostId } from "./cross-host-viewer.js";
import { useAppForeground } from "./ui/hooks.js";
import {
  useWindowAttention,
  WINDOW_ATTENTION_CHECK_MS,
  WINDOW_IDLE_MS,
} from "./ui/window-focus.js";
import { markAgentViewed } from "./viewed-agents.js";
import { safeCloseSubscriptionHandle, SUBSCRIPTION_RETRY_DELAYS_MS } from "./subscription-support.js";
import {
  isDocumentHidden,
  isViewerSubscriptionAvailable,
  noteViewerSubscriptionError,
  openPaneViewingSubscription,
  subscribeViewerHostRecovery,
  VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS,
} from "./viewer-subscription.js";

interface WebSentinelElement {
  getClientRects?(): { readonly length: number };
}

interface WebIntersectionEntry {
  readonly isIntersecting?: boolean;
}

interface WebIntersectionObserver {
  observe(target: WebSentinelElement): void;
  disconnect(): void;
}

type WebIntersectionObserverCtor = new (
  callback: (entries: readonly WebIntersectionEntry[]) => void,
  options?: { readonly threshold?: number },
) => WebIntersectionObserver;

function getPlatformOS(): string | undefined {
  try {
    const platform = (reactNative as { Platform?: { OS?: string } }).Platform;
    return typeof platform?.OS === "string" ? platform.OS : undefined;
  } catch {
    return undefined;
  }
}

function getViewComponent(): typeof reactNative.View | undefined {
  try {
    return "View" in reactNative ? reactNative.View : undefined;
  } catch {
    return undefined;
  }
}

function getIntersectionObserverCtor(): WebIntersectionObserverCtor | null {
  const ctor = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
  return typeof ctor === "function" ? (ctor as WebIntersectionObserverCtor) : null;
}

function isDomElementVisible(el: WebSentinelElement | null): boolean {
  if (!el) return false;
  if (typeof el.getClientRects === "function" && el.getClientRects().length === 0) {
    return false;
  }
  const getComputedStyleFn = (
    globalThis as { getComputedStyle?: (target: WebSentinelElement) => { readonly visibility?: string } | null }
  ).getComputedStyle;
  if (typeof getComputedStyleFn === "function") {
    try {
      const style = getComputedStyleFn(el);
      if (style?.visibility === "hidden" || style?.visibility === "collapse") return false;
    } catch {
      // Ignore non-DOM mock objects.
    }
  }
  return true;
}

const WEB_VISIBILITY_SENTINEL_STYLE = {
  position: "absolute" as const,
  width: 1,
  height: 1,
  opacity: 0,
  pointerEvents: "none" as const,
};

function querySentinelElement(testId: string): WebSentinelElement | null {
  const doc = (globalThis as { document?: { querySelector?(selector: string): WebSentinelElement | null } }).document;
  if (typeof doc?.querySelector !== "function") return null;
  try {
    return doc.querySelector(`[data-testid="${testId}"]`);
  } catch {
    return null;
  }
}

/** Renew active-viewer leases well before the server's 45 s TTL expires. */
export const CHAT_VIEWER_RENEW_MS = 20_000;
/** Bounded timeout (ms) waiting for `handle.ready` on `mux.pane.viewing` before falling back / retrying. */
export const CHAT_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS = VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS;
/** Exponential backoff delays (ms) when retrying to upgrade from unary RPC fallback back to `mux.pane.viewing`. */
export const CHAT_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS = SUBSCRIPTION_RETRY_DELAYS_MS;
/**
 * No keyboard, pointer, wheel or touch input in the focused desktop/web window for this long: the open chat stops
 * counting as viewed (a window left focused while the user stepped away). Any input counts as viewing again.
 */
export const CHAT_VIEWER_IDLE_MS = WINDOW_IDLE_MS;
/**
 * How often window focus and idleness are re-checked while visible. Needed for embedded frames in both directions:
 * leaving the app from inside an iframe sends no `blur`, and returning directly into a cross-origin/sandboxed iframe
 * sends no `focus` or outer DOM input.
 */
export const CHAT_VIEWER_ATTENTION_CHECK_MS = WINDOW_ATTENTION_CHECK_MS;

let nextViewerSeq = 0;

function createViewerId(): string {
  nextViewerSeq += 1;
  return `v-${nextViewerSeq}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * `PluginAgentSnapshot` in `@getpaseo/plugin@0.20` omits `archivedAt`, while Paseo hosts may
 * either omit archived agents from the client store (`useAgent` returns `null`) or carry
 * `archivedAt` on the snapshot at runtime. Accepting `archivedAt` optionally satisfies both
 * TypeScript and runtime gating, and returning a boolean primitive avoids allocating a new
 * object on every render.
 */
const selectIsLiveMuxAgent = (agent: { provider: string; archivedAt?: string | null }): boolean =>
  typeof agent.provider === "string" && agent.provider.startsWith("mux-") && !agent.archivedAt;

interface AgentRefSnapshot extends RemoteAgentSnapshot {
  readonly status?: string | null;
}

function localTerminalIdFromSnapshot(snapshot: AgentRefSnapshot | null | undefined): string | null {
  const tid = boundTerminalIdOf(snapshot);
  return tid && remoteHostOf(tid) === null ? tid : null;
}

/**
 * Inner viewer mounted only for unarchived `mux-*` chats. Keeps foreground/window-focus
 * listeners, viewed-agent marks, and `mux.pane.seen` RPCs off non-Mux and archived chats.
 *
 * On Web/Electron, Paseo keeps inactive workspace tabs and background routes mounted (hidden via
 * `display: none` and suspended via `react-freeze`), so React state updates and effect cleanups
 * inside a hidden tab are frozen until the tab becomes visible again. Observing a zero-impact
 * `position: "absolute"` sentinel with `IntersectionObserver` and acquiring/releasing the lease
 * imperatively in the observer callback ensures hidden tabs release `viewing: false` immediately
 * without waiting for a React re-render.
 */
function MuxChatViewerActive({
  agentId,
  host,
}: {
  agentId: string;
  host?: { readonly id: string; readonly label?: string };
}) {
  const foreground = useAppForeground();
  const attended = useWindowAttention(foreground);
  const markSeen = useRpc(muxPaneSeenRpc);
  const paseo = usePaseo();
  const viewerIdRef = useRef<string | null>(null);
  if (viewerIdRef.current === null) viewerIdRef.current = createViewerId();
  const sentinelRef = useRef<WebSentinelElement | null>(null);
  const sentinelTestId = `mux-chat-viewer-${viewerIdRef.current}`;
  const canObserveWebDom =
    getPlatformOS() === "web" && getIntersectionObserverCtor() !== null && getViewComponent() !== undefined;
  /** Numbers this viewer's messages so the daemon applies them in order (an acquire and a release can overtake). */
  const seqRef = useRef(0);
  const paseoRef = useRef(paseo);
  paseoRef.current = paseo;
  const hostLabelRef = useRef<string | null>(host?.label ?? null);
  hostLabelRef.current = host?.label ?? null;

  const hostId = host?.id ?? "";
  const active = foreground && attended;

  useEffect(() => {
    if (hostId) setLocalHostId(hostId);
    if (!active) return;

    const viewerId = viewerIdRef.current!;
    let holding = false;
    let leaseGen = 0;
    let usingRpcFallback = false;
    let hasRpcLease = false;
    let subscriptionBacked = false;
    let subHandle: PluginSubscriptionHandle | null = null;
    let subGen = 0;
    let subReadyTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingUpgradeHandle: PluginSubscriptionHandle | null = null;
    let pendingUpgradeGen = 0;
    let pendingUpgradeReadyTimer: ReturnType<typeof setTimeout> | null = null;
    let upgradeRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let upgradeRetryAttempt = 0;
    let timer: ReturnType<typeof setInterval> | null = null;
    let releaseViewed: (() => void) | null = null;
    let unsubscribeAgent: (() => void) | null = null;
    let currentObservedEl: WebSentinelElement | null = null;
    let localTerminalId: string | null = null;
    let settled = false;

    const safeCloseHandle = safeCloseSubscriptionHandle;

    const clearSubReadyTimer = () => {
      if (subReadyTimer !== null) {
        clearTimeout(subReadyTimer);
        subReadyTimer = null;
      }
    };

    const clearPendingUpgradeReadyTimer = () => {
      if (pendingUpgradeReadyTimer !== null) {
        clearTimeout(pendingUpgradeReadyTimer);
        pendingUpgradeReadyTimer = null;
      }
    };

    const clearUpgradeRetryTimer = () => {
      if (upgradeRetryTimer !== null) {
        clearTimeout(upgradeRetryTimer);
        upgradeRetryTimer = null;
      }
    };

    const cancelPendingUpgrade = () => {
      pendingUpgradeGen += 1;
      clearPendingUpgradeReadyTimer();
      const prevUpgrade = pendingUpgradeHandle;
      pendingUpgradeHandle = null;
      safeCloseHandle(prevUpgrade);
    };

    const send = (viewing: boolean) => {
      seqRef.current += 1;
      try {
        void Promise.resolve(markSeen({ agentId, viewing, viewerId, seq: seqRef.current })).catch(() => undefined);
      } catch {
        // Older daemons without `mux.pane.seen`: ignore cleanly.
      }
      if (viewing) {
        publishRemote("heartbeat");
      }
    };

    const publishRemote = (kind: "heartbeat" | "update") => {
      if (!hostId) return;
      publishCrossHostView(kind, {
        hostId,
        hostLabel: hostLabelRef.current,
        agentId,
        localTerminalId,
        viewerId,
        settled,
        subscriptionBacked,
      });
    };

    const applySnapshot = (snapshot: AgentRefSnapshot | null | undefined, notify: boolean) => {
      if (!snapshot) return;
      const nextTid = localTerminalIdFromSnapshot(snapshot);
      const nextSettled = snapshot.status === "idle";
      const tidChanged = nextTid !== null && nextTid !== localTerminalId;
      const settledChanged = nextSettled !== settled;
      const becameSettled = nextSettled && !settled;
      if (tidChanged) localTerminalId = nextTid;
      settled = nextSettled;
      if (!notify) return;
      if (becameSettled) publishRemote("heartbeat");
      else if (tidChanged || settledChanged) publishRemote("update");
    };

    const handlePendingFailure = (
      gen: number,
      upgradeGen: number,
      observedEl: WebSentinelElement | null,
      error: unknown,
    ) => {
      if (gen !== leaseGen || !holding || upgradeGen !== pendingUpgradeGen) return;
      pendingUpgradeGen += 1;
      clearPendingUpgradeReadyTimer();
      const prevUpgrade = pendingUpgradeHandle;
      pendingUpgradeHandle = null;
      const unsupported = noteViewerSubscriptionError(error);
      if (observedEl && !isDomElementVisible(observedEl)) {
        safeCloseHandle(prevUpgrade);
        releaseLease();
        return;
      }
      if (!usingRpcFallback) {
        // Recovery rebuild failed or timed out: do not assume the pre-recovery subscription is still alive
        // on the server — start the RPC lease before closing the prior handles so a still-healthy lease
        // never drops to zero during fallback.
        subGen += 1;
        clearSubReadyTimer();
        const prevSub = subHandle;
        subHandle = null;
        startRpcFallback(gen, observedEl, !unsupported && isViewerSubscriptionAvailable());
        safeCloseHandle(prevSub);
        safeCloseHandle(prevUpgrade);
        return;
      }
      safeCloseHandle(prevUpgrade);
      if (!unsupported && isViewerSubscriptionAvailable()) {
        scheduleUpgradeRetry(gen, observedEl);
      }
    };

    const openPendingSubscription = (gen: number, observedEl: WebSentinelElement | null) => {
      if (gen !== leaseGen || !holding || pendingUpgradeHandle || !isViewerSubscriptionAvailable()) {
        return;
      }
      if (observedEl && !isDomElementVisible(observedEl)) {
        releaseLease();
        return;
      }
      const upgradeGen = ++pendingUpgradeGen;
      let promoted = false;
      let promotedSubGen = 0;
      let readySettled = false;
      const handle = openPaneViewingSubscription(
        { agentId },
        () => {},
        {
          onClosed: (closed) => {
            if (promoted) {
              fallbackFromSubscription(gen, promotedSubGen, observedEl, closed?.error);
            } else {
              handlePendingFailure(gen, upgradeGen, observedEl, closed?.error);
            }
          },
        },
      );
      if (!handle) {
        handlePendingFailure(gen, upgradeGen, observedEl, undefined);
        return;
      }
      if (gen !== leaseGen || !holding || upgradeGen !== pendingUpgradeGen) {
        safeCloseHandle(handle);
        return;
      }
      pendingUpgradeHandle = handle;
      pendingUpgradeReadyTimer = setTimeout(() => {
        pendingUpgradeReadyTimer = null;
        if (
          gen !== leaseGen ||
          !holding ||
          upgradeGen !== pendingUpgradeGen ||
          pendingUpgradeHandle !== handle ||
          readySettled
        ) {
          return;
        }
        handlePendingFailure(gen, upgradeGen, observedEl, new Error("Viewer subscription ready timed out"));
      }, CHAT_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS);
      void Promise.resolve(handle.ready).then(
        () => {
          if (
            gen !== leaseGen ||
            !holding ||
            upgradeGen !== pendingUpgradeGen ||
            pendingUpgradeHandle !== handle
          ) {
            safeCloseHandle(handle);
            return;
          }
          readySettled = true;
          clearPendingUpgradeReadyTimer();
          if (observedEl && !isDomElementVisible(observedEl)) {
            releaseLease();
            return;
          }
          // Subscription lease is now held on the server: switch over and release the prior lease
          // (RPC lease or previous subscription handle) immediately so there is neither an unleased
          // gap nor a double-held lease.
          promoted = true;
          promotedSubGen = ++subGen;
          pendingUpgradeHandle = null;
          clearSubReadyTimer();
          clearUpgradeRetryTimer();
          upgradeRetryAttempt = 0;
          if (timer !== null) {
            clearInterval(timer);
            timer = null;
          }
          const prevSub = subHandle;
          usingRpcFallback = false;
          subHandle = handle;
          subscriptionBacked = true;
          safeCloseHandle(prevSub);
          if (hasRpcLease) {
            hasRpcLease = false;
            send(false);
          }
          publishRemote("update");
        },
        (error) => {
          handlePendingFailure(gen, upgradeGen, observedEl, error);
        },
      );
    };

    const attemptUpgradeToSubscription = (gen: number, observedEl: WebSentinelElement | null) => {
      if (!usingRpcFallback) return;
      openPendingSubscription(gen, observedEl);
    };

    const scheduleUpgradeRetry = (gen: number, observedEl: WebSentinelElement | null) => {
      if (gen !== leaseGen || !holding || !usingRpcFallback || !isViewerSubscriptionAvailable()) return;
      clearUpgradeRetryTimer();
      const delay =
        CHAT_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS[
          Math.min(upgradeRetryAttempt, CHAT_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS.length - 1)
        ]!;
      upgradeRetryAttempt += 1;
      upgradeRetryTimer = setTimeout(() => {
        upgradeRetryTimer = null;
        attemptUpgradeToSubscription(gen, observedEl);
      }, delay);
    };

    const startRpcFallback = (
      gen: number,
      observedEl: WebSentinelElement | null,
      scheduleUpgrade = false,
    ) => {
      if (gen !== leaseGen || !holding || usingRpcFallback) return;
      usingRpcFallback = true;
      hasRpcLease = true;
      subscriptionBacked = false;
      send(true);
      timer = setInterval(() => {
        if (observedEl && !isDomElementVisible(observedEl)) {
          releaseLease();
          return;
        }
        send(true);
      }, CHAT_VIEWER_RENEW_MS);
      if (scheduleUpgrade && isViewerSubscriptionAvailable()) {
        scheduleUpgradeRetry(gen, observedEl);
      }
    };

    const fallbackFromSubscription = (
      gen: number,
      sGen: number,
      observedEl: WebSentinelElement | null,
      error: unknown,
    ) => {
      if (gen !== leaseGen || !holding || usingRpcFallback || sGen !== subGen) return;
      subGen += 1;
      clearSubReadyTimer();
      const unsupported = noteViewerSubscriptionError(error);
      const prev = subHandle;
      subHandle = null;
      if (observedEl && !isDomElementVisible(observedEl)) {
        safeCloseHandle(prev);
        releaseLease();
        return;
      }
      if ((unsupported || !isViewerSubscriptionAvailable()) && pendingUpgradeHandle) {
        cancelPendingUpgrade();
      }
      const shouldScheduleRetry = !unsupported && isViewerSubscriptionAvailable() && pendingUpgradeHandle === null;
      startRpcFallback(gen, observedEl, shouldScheduleRetry);
      safeCloseHandle(prev);
    };

    const acquireLease = (observedEl: WebSentinelElement | null) => {
      if (holding) return;
      holding = true;
      currentObservedEl = observedEl;
      const gen = ++leaseGen;
      usingRpcFallback = false;
      hasRpcLease = false;
      subscriptionBacked = false;
      upgradeRetryAttempt = 0;
      clearUpgradeRetryTimer();
      localTerminalId = null;
      settled = false;
      // The overview masks `finishedUnseen` for viewed agents at read time, so no stale overview response
      // (one computed before the daemon handled `mux.pane.seen`) can bring the badge back while the chat is open.
      releaseViewed = markAgentViewed(agentId);

      try {
        const ref = (
          paseoRef.current as {
            agents?: {
              ref?: (id: string) => {
                current?: () => AgentRefSnapshot | null;
                subscribe?: (fn: (update: { kind?: string; agent?: AgentRefSnapshot }) => void) => () => void;
              };
            };
          } | null
        )?.agents?.ref?.(agentId);
        if (typeof ref?.current === "function") {
          applySnapshot(ref.current(), false);
        }
        if (typeof ref?.subscribe === "function") {
          unsubscribeAgent = ref.subscribe((update) => {
            if (update?.kind === "upsert" && update.agent) {
              applySnapshot(update.agent, true);
            }
          });
        }
      } catch {
        // Best-effort snapshot/subscription: cross-host mapping still works via remote-open / useRemoteHosts.
      }

      if (isViewerSubscriptionAvailable()) {
        const sGen = ++subGen;
        let readySettled = false;
        const handle = openPaneViewingSubscription(
          { agentId },
          () => {},
          {
            onClosed: (closed) => {
              fallbackFromSubscription(gen, sGen, observedEl, closed?.error);
            },
          },
        );
        if (handle) {
          if (gen !== leaseGen || !holding || usingRpcFallback || sGen !== subGen) {
            safeCloseHandle(handle);
            return;
          }
          subHandle = handle;
          subscriptionBacked = true;
          publishRemote("heartbeat");
          subReadyTimer = setTimeout(() => {
            subReadyTimer = null;
            if (gen !== leaseGen || !holding || usingRpcFallback || sGen !== subGen || subHandle !== handle || readySettled) {
              return;
            }
            fallbackFromSubscription(gen, sGen, observedEl, new Error("Viewer subscription ready timed out"));
          }, CHAT_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS);
          void Promise.resolve(handle.ready).then(
            () => {
              if (gen !== leaseGen || !holding || usingRpcFallback || sGen !== subGen || subHandle !== handle) {
                safeCloseHandle(handle);
                return;
              }
              readySettled = true;
              clearSubReadyTimer();
              if (observedEl && !isDomElementVisible(observedEl)) {
                releaseLease();
              }
            },
            (error) => {
              fallbackFromSubscription(gen, sGen, observedEl, error);
            },
          );
          return;
        }
        startRpcFallback(gen, observedEl, isViewerSubscriptionAvailable());
        return;
      }

      startRpcFallback(gen, observedEl, false);
    };

    const releaseLease = () => {
      if (!holding) return;
      holding = false;
      currentObservedEl = null;
      leaseGen += 1;
      subGen += 1;
      pendingUpgradeGen += 1;
      clearSubReadyTimer();
      clearPendingUpgradeReadyTimer();
      clearUpgradeRetryTimer();
      upgradeRetryAttempt = 0;
      const shouldReleaseRpc = hasRpcLease;
      usingRpcFallback = false;
      hasRpcLease = false;
      subscriptionBacked = false;
      const prevUpgrade = pendingUpgradeHandle;
      pendingUpgradeHandle = null;
      safeCloseHandle(prevUpgrade);
      const prevSub = subHandle;
      subHandle = null;
      safeCloseHandle(prevSub);
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      try {
        unsubscribeAgent?.();
      } catch {
        // Ignore teardown errors from host subscriptions.
      }
      unsubscribeAgent = null;
      releaseViewed?.();
      releaseViewed = null;
      if (hostId) releaseCrossHostView(agentId, viewerId);
      if (shouldReleaseRpc) {
        send(false);
      }
    };

    let observer: WebIntersectionObserver | null = null;
    if (canObserveWebDom) {
      const refEl = sentinelRef.current;
      const el =
        refEl && typeof refEl.getClientRects === "function" ? refEl : querySentinelElement(sentinelTestId);
      const Observer = getIntersectionObserverCtor();
      if (el && Observer) {
        if (isDomElementVisible(el)) {
          acquireLease(el);
        }
        observer = new Observer(
          (entries) => {
            const entry = entries[entries.length - 1];
            if (!entry) return;
            if (Boolean(entry.isIntersecting) && isDomElementVisible(el)) {
              acquireLease(el);
            } else {
              releaseLease();
            }
          },
          { threshold: 0 },
        );
        observer.observe(el);
      } else {
        acquireLease(null);
      }
    } else {
      acquireLease(null);
    }

    const unsubscribeHostRecovery = subscribeViewerHostRecovery((recoveredHostId) => {
      if (recoveredHostId && hostId && recoveredHostId !== hostId) return;
      if (!holding || isDocumentHidden()) return;
      if (currentObservedEl && !isDomElementVisible(currentObservedEl)) {
        releaseLease();
        return;
      }
      if (isViewerSubscriptionAvailable()) {
        clearUpgradeRetryTimer();
        upgradeRetryAttempt = 0;
        // Cancel any pre-recovery in-flight upgrade/rebuild so a hung handshake never blocks recovery.
        if (pendingUpgradeHandle) {
          cancelPendingUpgrade();
        }
        openPendingSubscription(leaseGen, currentObservedEl);
      } else if (usingRpcFallback) {
        send(true);
      } else {
        fallbackFromSubscription(leaseGen, subGen, currentObservedEl, undefined);
      }
    });

    return () => {
      unsubscribeHostRecovery();
      observer?.disconnect();
      releaseLease();
    };
  }, [active, agentId, markSeen, hostId, canObserveWebDom, sentinelTestId]);

  if (!canObserveWebDom) return null;
  const ViewComponent = getViewComponent();
  if (!ViewComponent) return null;
  return (
    <ViewComponent
      ref={sentinelRef as never}
      testID={sentinelTestId}
      style={WEB_VISIBILITY_SENTINEL_STYLE}
      accessibilityElementsHidden
      importantForAccessibility="no"
    />
  );
}

/**
 * Invisible composer pill item mounted on visible agent tabs (Paseo >= 0.20).
 * For unarchived `mux-*` chats while the app is in the foreground and the window is focused and not idle,
 * hides `finishedUnseen` for the chat in this client's overview (see `viewed-agents.ts`) and maintains a server-side
 * active-viewer lease so completions while the user is already viewing the chat are not marked
 * unseen. Releases the lease on unmount, tab/route hide, blur, idle, or when the app moves to the background.
 */
export function MuxChatViewer({ agentId, host }: PluginComposerPillItemProps) {
  const isLiveMuxAgent = useAgent(agentId, selectIsLiveMuxAgent);
  if (!agentId || !isLiveMuxAgent) return null;
  return <MuxChatViewerActive agentId={agentId} host={host} />;
}
