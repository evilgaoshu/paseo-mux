import type { PluginSubscribeOptions, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import {
  configuredRemoteHostAlias,
  localTerminalIdOnRemote,
  normalizeRemoteHostAliases,
  remoteHostOf,
  remoteTerminalIdFor,
  type RemoteHostAliases,
} from "../shared/remote.js";
import type { BackendKind } from "../shared/rpc.js";
import {
  getClientSubscriptionId,
  isUnsupportedSubscriptionError,
  safeCloseSubscriptionHandle,
  SUBSCRIPTION_RETRY_DELAYS_MS,
} from "./subscription-support.js";
import { markTerminalViewed } from "./viewed-agents.js";

/**
 * Cross-host active-viewer bridge shared across separate per-host evaluations of this plugin's client bundle
 * in the same Paseo JS realm (`globalThis`).
 *
 * When a user reads a `mux-*` chat hosted on Host B (`MuxChatViewer` running in Host B's plugin instance),
 * Host B's `useRpc(muxPaneSeenRpc)` only renews the lease on Host B's daemon. Meanwhile Host A's daemon still
 * tracks that remote pane under its prefixed ID (`hc:<machine>/<addr>` or `rex:<host>/block:<uuid>`) with no
 * active viewer lease, so each completed turn sets `finishedUnseen` locally.
 *
 * This bridge lets Host B's `MuxChatViewer` publish its active viewing heartbeats/releases (already gated by
 * foreground, window focus, embedded-frame focus, and idle timeout) to a `Symbol.for`-keyed hub on `globalThis`,
 * and lets Host A's plugin instance forward `mux.pane.seen` leases for the matching remote terminal ID to Host A's
 * daemon (even while `MuxOverviewScreen` is unmounted) and mask `finishedUnseen` in Host A's overview at read time.
 *
 * Local chats are never echoed back to their own host/instance (zero extra RPCs for local chats), and zero extra
 * timers are created: renewals piggyback on the owning `MuxChatViewer`'s existing 20 s lease heartbeat.
 */
const CROSS_HOST_VIEWER_HUB_KEY = Symbol.for("paseo-mux.cross-host-viewer.v1");
const MAX_OPENED_MAPPINGS = 256;
const MAX_SEQ_ENTRIES = 512;
/** Fallback renewal interval when Host A is in RPC mode while Host B holds a timer-free subscription lease. */
export const CROSS_HOST_VIEWER_RENEW_MS = 20_000;
/** Exponential backoff delays (ms) when retrying to upgrade a degraded cross-host viewer entry back to `mux.pane.viewing`. */
export const CROSS_HOST_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS = SUBSCRIPTION_RETRY_DELAYS_MS;

export interface CrossHostPaneSeenInput {
  readonly terminalId: string;
  readonly viewing: boolean;
  readonly viewerId: string;
  readonly seq: number;
  readonly settled?: boolean;
}

export type CrossHostPaneSeenSender = (input: CrossHostPaneSeenInput) => Promise<unknown> | unknown;

export interface CrossHostPaneViewingSubInput {
  readonly terminalId: string;
  readonly settled?: boolean;
  readonly clientId?: string;
}

export type CrossHostPaneViewingSubscriber = (
  input: CrossHostPaneViewingSubInput,
  onEvent: (event: { cleared: boolean }) => void,
  options?: PluginSubscribeOptions,
) => PluginSubscriptionHandle;

export type CrossHostAliasesReader = () => Promise<RemoteHostAliases | null>;

export interface CrossHostActiveView {
  readonly key: string;
  readonly sourceInstanceId: string;
  readonly hostId: string;
  readonly hostLabel: string | null;
  readonly agentId: string;
  readonly localTerminalId: string | null;
  readonly viewerId: string;
  readonly settled: boolean;
  readonly subscriptionBacked?: boolean;
}

export interface PublishCrossHostViewInput {
  readonly hostId: string;
  readonly hostLabel?: string | null;
  readonly agentId: string;
  readonly localTerminalId?: string | null;
  readonly viewerId: string;
  readonly settled?: boolean;
  readonly subscriptionBacked?: boolean;
}

export interface RemoteHostMappingsInput {
  readonly currentServerId?: string | null;
  /** Online matched remote `serverId` -> set of `<machine>` names appearing in this host's overview. */
  readonly machinesByServerId: ReadonlyMap<string, ReadonlySet<string>>;
  /** Remote `<machine>` name -> backends seen for that machine in this host's overview. */
  readonly backendsByMachine: ReadonlyMap<string, ReadonlySet<BackendKind>>;
  /** `${remoteServerId}\0${remoteAgentId}` -> this host's exact remote `terminalId` (`hc:homelab/t3`, `rex:...`). */
  readonly agentToRemoteTerminalId: ReadonlyMap<string, string>;
  /** This host's remote `terminalId` -> currently reconciled owner `remoteAgentId` on that remote host, when known. */
  readonly remoteTerminalToOwnerAgentId?: ReadonlyMap<string, string>;
}

type HubEvent =
  | { readonly type: "heartbeat"; readonly view: CrossHostActiveView }
  | { readonly type: "update"; readonly view: CrossHostActiveView }
  | { readonly type: "release"; readonly key: string; readonly sourceInstanceId: string };

interface CrossHostViewerHub {
  readonly activeViews: Map<string, CrossHostActiveView>;
  readonly listeners: Set<(event: HubEvent) => void>;
}

function getSharedHub(): CrossHostViewerHub {
  const root = globalThis as Record<PropertyKey, unknown>;
  const existing = root[CROSS_HOST_VIEWER_HUB_KEY];
  if (
    existing &&
    typeof existing === "object" &&
    (existing as Partial<CrossHostViewerHub>).activeViews instanceof Map &&
    (existing as Partial<CrossHostViewerHub>).listeners instanceof Set
  ) {
    return existing as CrossHostViewerHub;
  }
  const created: CrossHostViewerHub = {
    activeViews: new Map(),
    listeners: new Set(),
  };
  root[CROSS_HOST_VIEWER_HUB_KEY] = created;
  return created;
}

let nextInstanceSeq = 0;

function createInstanceId(): string {
  nextInstanceSeq += 1;
  return `inst-${nextInstanceSeq}-${Math.random().toString(36).slice(2, 10)}`;
}

function forwardedViewerIdOf(viewerId: string): string {
  const trimmed = viewerId.trim();
  const raw = trimmed ? `xh-${trimmed}` : "xh-remote";
  return raw.length <= 64 ? raw : raw.slice(0, 64);
}

function backendKindOfLocalTerminalId(localTerminalId: string): BackendKind | null {
  if (localTerminalId.startsWith("hc:")) return "herdr-core";
  if (localTerminalId.startsWith("rex:")) return "rex";
  return null;
}

function agentMapKey(serverId: string, agentId: string): string {
  return `${serverId}\0${agentId}`;
}

export interface CrossHostViewerParticipant {
  readonly instanceId: string;
  registerRpc(sender: CrossHostPaneSeenSender): () => void;
  registerSubscribe(subscriber: CrossHostPaneViewingSubscriber): () => void;
  registerAliasesReader(reader: CrossHostAliasesReader): () => void;
  setLocalHostId(hostId: string | null | undefined): void;
  recordOpenedRemoteChat(serverId: string, remoteAgentId: string, remoteTerminalId: string): void;
  syncRemoteHostMappings(mappings: RemoteHostMappingsInput): void;
  syncRemoteHostAliases(aliases: RemoteHostAliases): void;
  publishView(kind: "heartbeat" | "update", input: PublishCrossHostViewInput): void;
  releaseView(agentId: string, viewerId: string): void;
  dispose(): void;
}

interface ForwardedTargetEntry {
  viewerId: string;
  releaseViewed: () => void;
  mode: "subscription" | "rpc";
  hasRpcLease: boolean;
  settled: boolean;
  subscriptionBacked: boolean;
  gen: number;
  subHandle: PluginSubscriptionHandle | null;
  pendingUpgradeHandle: PluginSubscriptionHandle | null;
  pendingUpgradeGen: number;
  fallbackTimer: ReturnType<typeof setInterval> | null;
  upgradeRetryTimer: ReturnType<typeof setTimeout> | null;
  upgradeRetryAttempt: number;
}

const safeCloseHandle = safeCloseSubscriptionHandle;

/**
 * Creates one host installation's participant on the shared cross-host viewer hub.
 * Production code uses the module-level default participant; unit tests can instantiate multiple
 * participants to simulate distinct per-host plugin bundles communicating through `globalThis`.
 */
export function createCrossHostViewerParticipant(options?: {
  readonly markViewed?: (terminalId: string) => () => void;
}): CrossHostViewerParticipant {
  const instanceId = createInstanceId();
  const markViewed = options?.markViewed ?? markTerminalViewed;

  let myHostId: string | null = null;
  let sender: CrossHostPaneSeenSender | null = null;
  let subscriber: CrossHostPaneViewingSubscriber | null = null;
  let aliasesReader: CrossHostAliasesReader | null = null;
  let subscribeUnsupported = false;
  let unsubscribeHub: (() => void) | null = null;

  let hasOverviewKnowledge = false;
  let hasAliasesKnowledge = false;
  let aliasesReadInFlight = false;
  let aliasesByMachine: Record<string, string> = {};
  let aliasesByServerId: ReadonlyMap<string, ReadonlySet<string>> = new Map();
  let machinesByServerId: ReadonlyMap<string, ReadonlySet<string>> = new Map();
  let backendsByMachine: ReadonlyMap<string, ReadonlySet<BackendKind>> = new Map();
  let overviewAgentMap: ReadonlyMap<string, string> = new Map();
  let overviewOwnerByTerminal: ReadonlyMap<string, string> = new Map();
  const openedAgentMap = new Map<string, string>();

  const applyAliases = (next: RemoteHostAliases): void => {
    const normalized = normalizeRemoteHostAliases(next);
    aliasesByMachine = normalized;
    const byServer = new Map<string, Set<string>>();
    for (const [machine, serverId] of Object.entries(normalized)) {
      let set = byServer.get(serverId);
      if (!set) {
        set = new Set();
        byServer.set(serverId, set);
      }
      set.add(machine);
    }
    aliasesByServerId = byServer;
    hasAliasesKnowledge = true;
  };

  /** `view.key` -> (`remoteTerminalId` -> active forwarded lease handle). */
  const forwardedByViewKey = new Map<string, Map<string, ForwardedTargetEntry>>();
  /** Per-forwarded-viewer monotonic `seq` counter (matches `FinishedUnseenStore.viewerSeqs` keyed by `viewerId`). */
  const seqByViewerId = new Map<string, number>();

  const hasActiveTransport = (): boolean => Boolean(sender || (subscriber && !subscribeUnsupported));

  const ensureHubSubscription = (): void => {
    if (unsubscribeHub) return;
    const hub = getSharedHub();
    hub.listeners.add(onHubEvent);
    unsubscribeHub = () => {
      hub.listeners.delete(onHubEvent);
      unsubscribeHub = null;
    };
  };

  const nextSeq = (viewerId: string): number => {
    const seq = (seqByViewerId.get(viewerId) ?? 0) + 1;
    seqByViewerId.delete(viewerId);
    seqByViewerId.set(viewerId, seq);
    while (seqByViewerId.size > MAX_SEQ_ENTRIES) {
      const oldest = seqByViewerId.keys().next().value;
      if (oldest === undefined) break;
      seqByViewerId.delete(oldest);
    }
    return seq;
  };

  const dispatchPaneSeen = (
    remoteTerminalId: string,
    viewing: boolean,
    viewerId: string,
    settled?: boolean,
  ): void => {
    const activeSender = sender;
    if (!activeSender) return;
    const seq = nextSeq(viewerId);
    const payload: CrossHostPaneSeenInput = {
      terminalId: remoteTerminalId,
      viewing,
      viewerId,
      seq,
      ...(viewing && settled ? { settled: true } : {}),
    };
    try {
      void Promise.resolve(activeSender(payload)).catch(() => undefined);
    } catch {
      // Older daemons without `mux.pane.seen` or disconnected host: ignore cleanly.
    }
  };

  const clearFallbackTimer = (entry: ForwardedTargetEntry): void => {
    if (entry.fallbackTimer !== null) {
      clearInterval(entry.fallbackTimer);
      entry.fallbackTimer = null;
    }
  };

  const clearUpgradeRetryTimer = (entry: ForwardedTargetEntry): void => {
    if (entry.upgradeRetryTimer !== null) {
      clearTimeout(entry.upgradeRetryTimer);
      entry.upgradeRetryTimer = null;
    }
  };

  const clearAllUpgradeRetryTimers = (): void => {
    for (const targets of forwardedByViewKey.values()) {
      for (const entry of targets.values()) {
        clearUpgradeRetryTimer(entry);
      }
    }
  };

  const syncFallbackTimer = (entry: ForwardedTargetEntry, remoteTerminalId: string): void => {
    clearFallbackTimer(entry);
    if (entry.mode !== "rpc" || !entry.subscriptionBacked || !sender) return;
    entry.fallbackTimer = setInterval(() => {
      if (entry.mode !== "rpc" || !entry.subscriptionBacked || !sender) {
        clearFallbackTimer(entry);
        return;
      }
      dispatchPaneSeen(remoteTerminalId, true, entry.viewerId, entry.settled);
    }, CROSS_HOST_VIEWER_RENEW_MS);
  };

  const handleEntryUpgradeFailure = (
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
    upgradeGen: number,
    error: unknown,
  ): void => {
    if (entry.mode !== "rpc" || active.get(remoteTerminalId) !== entry || entry.pendingUpgradeGen !== upgradeGen) {
      return;
    }
    entry.pendingUpgradeGen += 1;
    const prevUpgrade = entry.pendingUpgradeHandle;
    entry.pendingUpgradeHandle = null;
    safeCloseHandle(prevUpgrade);
    if (isUnsupportedSubscriptionError(error)) {
      subscribeUnsupported = true;
      clearAllUpgradeRetryTimers();
      return;
    }
    if (subscriber && !subscribeUnsupported) {
      scheduleEntryUpgradeRetry(entry, active, remoteTerminalId);
    }
  };

  const attemptEntryUpgradeToSubscription = (
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
  ): void => {
    const activeSubscriber = subscriber;
    if (
      entry.mode !== "rpc" ||
      active.get(remoteTerminalId) !== entry ||
      entry.pendingUpgradeHandle !== null ||
      !activeSubscriber ||
      subscribeUnsupported
    ) {
      return;
    }
    const upgradeGen = ++entry.pendingUpgradeGen;
    const openedSettled = entry.settled;
    let promoted = false;
    let promotedGen = 0;
    const input: CrossHostPaneViewingSubInput = {
      terminalId: remoteTerminalId,
      ...(openedSettled ? { settled: true } : {}),
      clientId: getClientSubscriptionId(),
    };
    try {
      const handle = activeSubscriber(
        input,
        () => {},
        {
          onClosed: (closed) => {
            if (promoted) {
              fallbackEntryToRpc(entry, active, remoteTerminalId, promotedGen, closed?.error);
            } else {
              handleEntryUpgradeFailure(entry, active, remoteTerminalId, upgradeGen, closed?.error);
            }
          },
        },
      );
      if (entry.mode !== "rpc" || active.get(remoteTerminalId) !== entry || entry.pendingUpgradeGen !== upgradeGen) {
        safeCloseHandle(handle);
        return;
      }
      entry.pendingUpgradeHandle = handle;
      void Promise.resolve(handle.ready).then(
        () => {
          if (
            entry.mode !== "rpc" ||
            active.get(remoteTerminalId) !== entry ||
            entry.pendingUpgradeGen !== upgradeGen ||
            entry.pendingUpgradeHandle !== handle
          ) {
            safeCloseHandle(handle);
            return;
          }
          // Subscription lease is active on the server: switch over and immediately release the RPC lease
          // so there is neither an unleased gap nor a double-held lease.
          promoted = true;
          promotedGen = ++entry.gen;
          entry.pendingUpgradeHandle = null;
          clearUpgradeRetryTimer(entry);
          entry.upgradeRetryAttempt = 0;
          clearFallbackTimer(entry);
          entry.mode = "subscription";
          entry.subHandle = handle;
          if (entry.hasRpcLease) {
            entry.hasRpcLease = false;
            dispatchPaneSeen(remoteTerminalId, false, entry.viewerId);
          }
          if (!openedSettled && entry.settled) {
            upgradeTargetSubscriptionSettled(entry, active, remoteTerminalId);
          }
        },
        (error) => {
          handleEntryUpgradeFailure(entry, active, remoteTerminalId, upgradeGen, error);
        },
      );
    } catch (error) {
      handleEntryUpgradeFailure(entry, active, remoteTerminalId, upgradeGen, error);
    }
  };

  const scheduleEntryUpgradeRetry = (
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
  ): void => {
    if (entry.mode !== "rpc" || active.get(remoteTerminalId) !== entry || !subscriber || subscribeUnsupported) return;
    clearUpgradeRetryTimer(entry);
    const delay =
      CROSS_HOST_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS[
        Math.min(entry.upgradeRetryAttempt, CROSS_HOST_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS.length - 1)
      ]!;
    entry.upgradeRetryAttempt += 1;
    entry.upgradeRetryTimer = setTimeout(() => {
      entry.upgradeRetryTimer = null;
      attemptEntryUpgradeToSubscription(entry, active, remoteTerminalId);
    }, delay);
  };

  const fallbackEntryToRpc = (
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
    gen: number,
    error: unknown,
  ): void => {
    if (entry.gen !== gen || active.get(remoteTerminalId) !== entry || entry.mode !== "subscription") return;
    const unsupported = isUnsupportedSubscriptionError(error);
    if (unsupported) {
      subscribeUnsupported = true;
      clearAllUpgradeRetryTimers();
    }
    entry.gen += 1;
    entry.pendingUpgradeGen += 1;
    const prevSub = entry.subHandle;
    const prevUpgrade = entry.pendingUpgradeHandle;
    entry.subHandle = null;
    entry.pendingUpgradeHandle = null;
    safeCloseHandle(prevUpgrade);
    safeCloseHandle(prevSub);
    entry.mode = "rpc";
    entry.hasRpcLease = Boolean(sender);
    dispatchPaneSeen(remoteTerminalId, true, entry.viewerId, entry.settled);
    syncFallbackTimer(entry, remoteTerminalId);
    if (!unsupported && subscriber && !subscribeUnsupported) {
      scheduleEntryUpgradeRetry(entry, active, remoteTerminalId);
    }
  };

  const openTargetSubscription = (
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
    settled: boolean,
  ): void => {
    const activeSubscriber = subscriber;
    if (!activeSubscriber || subscribeUnsupported) {
      entry.mode = "rpc";
      entry.hasRpcLease = Boolean(sender);
      dispatchPaneSeen(remoteTerminalId, true, entry.viewerId, settled);
      syncFallbackTimer(entry, remoteTerminalId);
      return;
    }
    entry.mode = "subscription";
    clearFallbackTimer(entry);
    const gen = ++entry.gen;
    const input: CrossHostPaneViewingSubInput = {
      terminalId: remoteTerminalId,
      ...(settled ? { settled: true } : {}),
      clientId: getClientSubscriptionId(),
    };
    try {
      const handle = activeSubscriber(
        input,
        () => {},
        {
          onClosed: (closed) => {
            fallbackEntryToRpc(entry, active, remoteTerminalId, gen, closed?.error);
          },
        },
      );
      if (entry.gen !== gen || active.get(remoteTerminalId) !== entry || entry.mode !== "subscription") {
        safeCloseHandle(handle);
        return;
      }
      entry.subHandle = handle;
      void Promise.resolve(handle.ready).then(
        () => {
          if (entry.gen !== gen || active.get(remoteTerminalId) !== entry || entry.mode !== "subscription") return;
          if (entry.hasRpcLease) {
            entry.hasRpcLease = false;
            dispatchPaneSeen(remoteTerminalId, false, entry.viewerId);
          }
        },
        (error) => {
          fallbackEntryToRpc(entry, active, remoteTerminalId, gen, error);
        },
      );
    } catch (error) {
      fallbackEntryToRpc(entry, active, remoteTerminalId, gen, error);
    }
  };

  const upgradeTargetSubscriptionSettled = (
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
  ): void => {
    const activeSubscriber = subscriber;
    if (!activeSubscriber || subscribeUnsupported) {
      fallbackEntryToRpc(entry, active, remoteTerminalId, entry.gen, undefined);
      return;
    }
    const oldHandle = entry.subHandle;
    const prevUpgrade = entry.pendingUpgradeHandle;
    entry.pendingUpgradeHandle = null;
    safeCloseHandle(prevUpgrade);

    const upgradeGen = ++entry.gen;
    const input: CrossHostPaneViewingSubInput = {
      terminalId: remoteTerminalId,
      settled: true,
      clientId: getClientSubscriptionId(),
    };
    try {
      const newHandle = activeSubscriber(
        input,
        () => {},
        {
          onClosed: (closed) => {
            fallbackEntryToRpc(entry, active, remoteTerminalId, upgradeGen, closed?.error);
          },
        },
      );
      if (entry.gen !== upgradeGen || active.get(remoteTerminalId) !== entry || entry.mode !== "subscription") {
        safeCloseHandle(newHandle);
        return;
      }
      entry.pendingUpgradeHandle = newHandle;
      void Promise.resolve(newHandle.ready).then(
        () => {
          if (entry.gen !== upgradeGen || active.get(remoteTerminalId) !== entry || entry.mode !== "subscription") {
            safeCloseHandle(newHandle);
            return;
          }
          entry.subHandle = newHandle;
          entry.pendingUpgradeHandle = null;
          safeCloseHandle(oldHandle);
        },
        (error) => {
          fallbackEntryToRpc(entry, active, remoteTerminalId, upgradeGen, error);
        },
      );
    } catch (error) {
      fallbackEntryToRpc(entry, active, remoteTerminalId, upgradeGen, error);
    }
  };

  const releaseEntry = (
    remoteTerminalId: string,
    entry: ForwardedTargetEntry,
    notifyServer: boolean,
  ): void => {
    entry.gen += 1;
    entry.pendingUpgradeGen += 1;
    clearFallbackTimer(entry);
    clearUpgradeRetryTimer(entry);
    entry.upgradeRetryAttempt = 0;
    const prevSub = entry.subHandle;
    const prevUpgrade = entry.pendingUpgradeHandle;
    entry.subHandle = null;
    entry.pendingUpgradeHandle = null;
    safeCloseHandle(prevUpgrade);
    safeCloseHandle(prevSub);
    entry.releaseViewed();
    if (notifyServer && (entry.mode === "rpc" || entry.hasRpcLease)) {
      entry.hasRpcLease = false;
      dispatchPaneSeen(remoteTerminalId, false, entry.viewerId);
    }
  };

  const resolveTargets = (view: CrossHostActiveView): Set<string> => {
    const targets = new Set<string>();
    if (!hasActiveTransport()) return targets;
    if (view.sourceInstanceId === instanceId) return targets;
    if (myHostId && view.hostId && view.hostId === myHostId) return targets;
    if (!view.hostId) return targets;

    const isOwnedByOtherChat = (remoteTerminalId: string): boolean => {
      const owner = overviewOwnerByTerminal.get(remoteTerminalId);
      return owner !== undefined && owner !== view.agentId;
    };

    const lookupKey = agentMapKey(view.hostId, view.agentId);
    const mapped = overviewAgentMap.get(lookupKey) ?? openedAgentMap.get(lookupKey);
    if (mapped && remoteHostOf(mapped) !== null && !isOwnedByOtherChat(mapped)) {
      const mappedLocal = localTerminalIdOnRemote(mapped);
      if (!view.localTerminalId || !mappedLocal || mappedLocal === view.localTerminalId) {
        targets.add(mapped);
      }
    }

    const localTid = view.localTerminalId;
    if (localTid && remoteHostOf(localTid) === null) {
      const localBackend = backendKindOfLocalTerminalId(localTid);
      if (localBackend) {
        if (hasOverviewKnowledge) {
          const machines = machinesByServerId.get(view.hostId);
          if (machines) {
            for (const machine of machines) {
              const machineBackends = backendsByMachine.get(machine);
              if (machineBackends && machineBackends.size > 0 && !machineBackends.has(localBackend)) continue;
              const candidate = remoteTerminalIdFor(machine, localTid);
              if (candidate && !isOwnedByOtherChat(candidate)) targets.add(candidate);
            }
          }
        } else if (targets.size === 0) {
          if (!hasAliasesKnowledge && !aliasesReadInFlight && aliasesReader) {
            const reader = aliasesReader;
            aliasesReadInFlight = true;
            void Promise.resolve()
              .then(() => reader())
              .then((loaded) => {
                if (aliasesReader !== reader) return;
                aliasesReadInFlight = false;
                if (loaded) {
                  applyAliases(loaded);
                  reconcileAllActive();
                }
              })
              .catch(() => {
                if (aliasesReader === reader) aliasesReadInFlight = false;
              });
          }
          const aliasedMachines = aliasesByServerId.get(view.hostId);
          if (aliasedMachines && aliasedMachines.size > 0) {
            for (const machine of aliasedMachines) {
              const candidate = remoteTerminalIdFor(machine, localTid);
              if (candidate && !isOwnedByOtherChat(candidate)) targets.add(candidate);
            }
          } else {
            const fallbackLabel =
              view.hostLabel && configuredRemoteHostAlias(view.hostLabel, aliasesByMachine) === null
                ? view.hostLabel
                : null;
            const fallbackId =
              configuredRemoteHostAlias(view.hostId, aliasesByMachine) === null ? view.hostId : null;
            const fallback =
              (fallbackLabel ? remoteTerminalIdFor(fallbackLabel, localTid) : null) ??
              (fallbackId ? remoteTerminalIdFor(fallbackId, localTid) : null);
            if (fallback && !isOwnedByOtherChat(fallback)) targets.add(fallback);
          }
        }
      }
    }

    return targets;
  };

  const releaseAllForKey = (viewKey: string, notifyServer: boolean): void => {
    const current = forwardedByViewKey.get(viewKey);
    if (!current) return;
    forwardedByViewKey.delete(viewKey);
    for (const [remoteTerminalId, entry] of current) {
      releaseEntry(remoteTerminalId, entry, notifyServer);
    }
  };

  const reconcileView = (view: CrossHostActiveView, renewExisting: boolean): void => {
    const nextTargets = resolveTargets(view);
    const prev = forwardedByViewKey.get(view.key);

    if (nextTargets.size === 0) {
      if (prev) releaseAllForKey(view.key, true);
      return;
    }

    const viewerId = forwardedViewerIdOf(view.viewerId);
    const active = prev ?? new Map<string, ForwardedTargetEntry>();
    if (!prev) forwardedByViewKey.set(view.key, active);

    // Release any target that no longer matches (e.g. fallback label replaced by exact serverId machine name).
    for (const [remoteTerminalId, entry] of [...active]) {
      if (!nextTargets.has(remoteTerminalId)) {
        active.delete(remoteTerminalId);
        releaseEntry(remoteTerminalId, entry, true);
      }
    }

    const nextSubscriptionBacked = Boolean(view.subscriptionBacked);

    // Acquire newly resolved targets and keep existing targets in sync.
    for (const remoteTerminalId of nextTargets) {
      const existing = active.get(remoteTerminalId);
      if (!existing) {
        const entry: ForwardedTargetEntry = {
          viewerId,
          releaseViewed: markViewed(remoteTerminalId),
          mode: subscriber && !subscribeUnsupported ? "subscription" : "rpc",
          hasRpcLease: false,
          settled: view.settled,
          subscriptionBacked: nextSubscriptionBacked,
          gen: 0,
          subHandle: null,
          pendingUpgradeHandle: null,
          pendingUpgradeGen: 0,
          fallbackTimer: null,
          upgradeRetryTimer: null,
          upgradeRetryAttempt: 0,
        };
        active.set(remoteTerminalId, entry);
        if (entry.mode === "subscription") {
          openTargetSubscription(entry, active, remoteTerminalId, view.settled);
        } else {
          entry.hasRpcLease = Boolean(sender);
          dispatchPaneSeen(remoteTerminalId, true, viewerId, view.settled);
          syncFallbackTimer(entry, remoteTerminalId);
        }
      } else {
        const prevSettled = existing.settled;
        const prevSubscriptionBacked = existing.subscriptionBacked;
        existing.settled = view.settled;
        existing.subscriptionBacked = nextSubscriptionBacked;
        if (existing.mode === "subscription") {
          if (!prevSettled && view.settled) {
            upgradeTargetSubscriptionSettled(existing, active, remoteTerminalId);
          }
        } else {
          if (renewExisting) {
            dispatchPaneSeen(remoteTerminalId, true, existing.viewerId, view.settled);
            syncFallbackTimer(existing, remoteTerminalId);
          } else if (prevSubscriptionBacked !== nextSubscriptionBacked) {
            syncFallbackTimer(existing, remoteTerminalId);
          }
        }
      }
    }

    if (active.size === 0) {
      forwardedByViewKey.delete(view.key);
    }
  };

  const reconcileAllActive = (): void => {
    if (!hasActiveTransport()) return;
    const hub = getSharedHub();
    for (const viewKey of [...forwardedByViewKey.keys()]) {
      if (!hub.activeViews.has(viewKey)) {
        releaseAllForKey(viewKey, true);
      }
    }
    for (const view of hub.activeViews.values()) {
      reconcileView(view, false);
    }
  };

  const onHubEvent = (event: HubEvent): void => {
    if (event.type === "release") {
      releaseAllForKey(event.key, true);
      return;
    }
    reconcileView(event.view, event.type === "heartbeat");
  };

  const releaseOwnPublishedViews = (): void => {
    const hub = getSharedHub();
    const ownKeys: string[] = [];
    for (const [key, view] of hub.activeViews) {
      if (view.sourceInstanceId === instanceId) ownKeys.push(key);
    }
    for (const key of ownKeys) {
      hub.activeViews.delete(key);
      for (const listener of [...hub.listeners]) {
        listener({ type: "release", key, sourceInstanceId: instanceId });
      }
    }
  };

  const viewKeyOf = (agentId: string, viewerId: string): string => `${instanceId}\0${viewerId}\0${agentId}`;

  return {
    instanceId,
    registerRpc(nextSender) {
      sender = nextSender;
      ensureHubSubscription();
      reconcileAllActive();
      return () => {
        if (sender !== nextSender) return;
        if (!subscriber) {
          releaseOwnPublishedViews();
          for (const viewKey of [...forwardedByViewKey.keys()]) {
            releaseAllForKey(viewKey, true);
          }
          sender = null;
          unsubscribeHub?.();
          return;
        }
        // Subscription transport is still registered: release only RPC-mode fallback leases (and any pre-upgrade RPC lease).
        for (const [viewKey, targets] of [...forwardedByViewKey]) {
          for (const [remoteTerminalId, entry] of [...targets]) {
            if (entry.mode === "rpc") {
              targets.delete(remoteTerminalId);
              releaseEntry(remoteTerminalId, entry, true);
            } else if (entry.hasRpcLease) {
              entry.hasRpcLease = false;
              dispatchPaneSeen(remoteTerminalId, false, entry.viewerId);
            }
          }
          if (targets.size === 0) forwardedByViewKey.delete(viewKey);
        }
        sender = null;
      };
    },
    registerSubscribe(nextSubscriber) {
      subscriber = nextSubscriber;
      subscribeUnsupported = false;
      ensureHubSubscription();
      for (const targets of forwardedByViewKey.values()) {
        for (const [remoteTerminalId, entry] of targets) {
          if (entry.mode === "rpc") {
            clearUpgradeRetryTimer(entry);
            entry.upgradeRetryAttempt = 0;
            attemptEntryUpgradeToSubscription(entry, targets, remoteTerminalId);
          }
        }
      }
      reconcileAllActive();
      return () => {
        if (subscriber !== nextSubscriber) return;
        subscriber = null;
        subscribeUnsupported = false;
        clearAllUpgradeRetryTimers();
        if (!sender) {
          releaseOwnPublishedViews();
          for (const viewKey of [...forwardedByViewKey.keys()]) {
            releaseAllForKey(viewKey, false);
          }
          unsubscribeHub?.();
          return;
        }
        // RPC sender is still registered: fall back any active subscription entries to RPC cleanly and cancel in-flight upgrades.
        for (const targets of forwardedByViewKey.values()) {
          for (const [remoteTerminalId, entry] of targets) {
            if (entry.mode === "subscription") {
              fallbackEntryToRpc(entry, targets, remoteTerminalId, entry.gen, undefined);
            } else if (entry.pendingUpgradeHandle) {
              entry.pendingUpgradeGen += 1;
              const prevUpgrade = entry.pendingUpgradeHandle;
              entry.pendingUpgradeHandle = null;
              safeCloseHandle(prevUpgrade);
            }
          }
        }
      };
    },
    registerAliasesReader(nextReader) {
      aliasesReader = nextReader;
      aliasesReadInFlight = false;
      reconcileAllActive();
      return () => {
        if (aliasesReader === nextReader) {
          aliasesReader = null;
          aliasesReadInFlight = false;
        }
      };
    },
    setLocalHostId(hostId) {
      const normalized = typeof hostId === "string" && hostId.trim() ? hostId.trim() : null;
      if (!normalized || normalized === myHostId) return;
      myHostId = normalized;
      reconcileAllActive();
    },
    recordOpenedRemoteChat(serverId, remoteAgentId, remoteTerminalId) {
      if (!serverId || !remoteAgentId || !remoteTerminalId || remoteHostOf(remoteTerminalId) === null) return;
      const key = agentMapKey(serverId, remoteAgentId);
      openedAgentMap.delete(key);
      openedAgentMap.set(key, remoteTerminalId);
      while (openedAgentMap.size > MAX_OPENED_MAPPINGS) {
        const oldest = openedAgentMap.keys().next().value;
        if (oldest === undefined) break;
        openedAgentMap.delete(oldest);
      }
      reconcileAllActive();
    },
    syncRemoteHostMappings(mappings) {
      if (mappings.currentServerId) {
        myHostId = mappings.currentServerId;
      }
      hasOverviewKnowledge = true;
      machinesByServerId = mappings.machinesByServerId;
      backendsByMachine = mappings.backendsByMachine;
      overviewAgentMap = mappings.agentToRemoteTerminalId;
      overviewOwnerByTerminal = mappings.remoteTerminalToOwnerAgentId ?? new Map();
      reconcileAllActive();
    },
    syncRemoteHostAliases(aliases) {
      applyAliases(aliases);
      reconcileAllActive();
    },
    publishView(kind, input) {
      const hostId = input.hostId.trim();
      if (!hostId || !input.agentId || !input.viewerId) return;
      const key = viewKeyOf(input.agentId, input.viewerId);
      const localTerminalId =
        typeof input.localTerminalId === "string" &&
        input.localTerminalId.trim().length > 0 &&
        remoteHostOf(input.localTerminalId.trim()) === null
          ? input.localTerminalId.trim()
          : null;
      const view: CrossHostActiveView = {
        key,
        sourceInstanceId: instanceId,
        hostId,
        hostLabel: typeof input.hostLabel === "string" && input.hostLabel.trim() ? input.hostLabel.trim() : null,
        agentId: input.agentId,
        localTerminalId,
        viewerId: input.viewerId,
        settled: Boolean(input.settled),
        subscriptionBacked: Boolean(input.subscriptionBacked),
      };
      const hub = getSharedHub();
      hub.activeViews.set(key, view);
      const event: HubEvent = { type: kind, view };
      for (const listener of [...hub.listeners]) {
        listener(event);
      }
    },
    releaseView(agentId, viewerId) {
      if (!agentId || !viewerId) return;
      const key = viewKeyOf(agentId, viewerId);
      const hub = getSharedHub();
      if (!hub.activeViews.delete(key)) return;
      const event: HubEvent = { type: "release", key, sourceInstanceId: instanceId };
      for (const listener of [...hub.listeners]) {
        listener(event);
      }
    },
    dispose() {
      releaseOwnPublishedViews();
      for (const viewKey of [...forwardedByViewKey.keys()]) {
        releaseAllForKey(viewKey, false);
      }
      sender = null;
      subscriber = null;
      aliasesReader = null;
      aliasesReadInFlight = false;
      subscribeUnsupported = false;
      unsubscribeHub?.();
    },
  };
}

const defaultParticipant = createCrossHostViewerParticipant();

/** Registers this host installation's `mux.pane.seen` RPC sender on the cross-host viewer bridge. */
export function registerCrossHostViewerRpc(sender: CrossHostPaneSeenSender): () => void {
  return defaultParticipant.registerRpc(sender);
}

/** Registers this host installation's `mux.pane.viewing` subscription opener on the cross-host viewer bridge. */
export function registerCrossHostViewerSubscribe(subscriber: CrossHostPaneViewingSubscriber): () => void {
  return defaultParticipant.registerSubscribe(subscriber);
}

/** Registers a lazy reader for this host's saved `remoteHostAliases` before `MuxOverviewScreen` mounts. */
export function registerCrossHostAliasesReader(reader: CrossHostAliasesReader): () => void {
  return defaultParticipant.registerAliasesReader(reader);
}

/** Records this plugin installation's own Paseo host `serverId` so local chats are never echoed back. */
export function setLocalHostId(hostId: string | null | undefined): void {
  defaultParticipant.setLocalHostId(hostId);
}

/** Records a just-opened or just-bound remote chat so its remote pane ID resolves immediately on mount. */
export function recordOpenedRemoteChat(serverId: string, remoteAgentId: string, remoteTerminalId: string): void {
  defaultParticipant.recordOpenedRemoteChat(serverId, remoteAgentId, remoteTerminalId);
}

/** Updates this host installation's known remote host/machine/chat mappings from `useRemoteHosts`. */
export function syncRemoteHostMappings(mappings: RemoteHostMappingsInput): void {
  defaultParticipant.syncRemoteHostMappings(mappings);
}

/** Updates this host installation's known `remoteHostAliases` map on the cross-host viewer bridge. */
export function syncRemoteHostAliases(aliases: RemoteHostAliases): void {
  defaultParticipant.syncRemoteHostAliases(aliases);
}

/** Publishes an active chat view heartbeat or metadata update from `MuxChatViewer` to peer host instances. */
export function publishCrossHostView(kind: "heartbeat" | "update", input: PublishCrossHostViewInput): void {
  defaultParticipant.publishView(kind, input);
}

/** Releases a previously published active chat view from `MuxChatViewer`. */
export function releaseCrossHostView(agentId: string, viewerId: string): void {
  defaultParticipant.releaseView(agentId, viewerId);
}
