import type { PluginServerContext } from "@getpaseo/plugin/server";
import { muxPaneSeenRpc, muxPaneViewingSub } from "../shared/rpc.js";
import { createLogger, extractErrorCode, hashShort } from "./log.js";
import { observability } from "./observability.js";
import { muxChats, type MuxChat } from "./rpc-chats.js";
import type { ManagementContext, PaseoApi } from "./rpc-context.js";

const log = createLogger("unseen");

/** Maximum concurrent `mux.pane.viewing` subscriptions across all clients. */
export const MAX_VIEWER_SUBSCRIPTIONS = 128;
/** Maximum concurrent `mux.pane.viewing` subscriptions per `clientId`. */
export const MAX_VIEWER_SUBSCRIPTIONS_PER_CLIENT = 32;

/**
 * TTL (ms) for negatively caching a missed `mux.pane.seen` agent ID during its first
 * {@link PANE_SEEN_NEGATIVE_CACHE_FAST_MISSES} consecutive misses. Kept below the 20s viewer renew cadence so a chat
 * that is merely new (not yet listed by `muxChats()`) is looked up again on every renew in that window.
 */
export const PANE_SEEN_NEGATIVE_CACHE_INITIAL_TTL_MS = 15_000;
/** Consecutive misses that keep the short {@link PANE_SEEN_NEGATIVE_CACHE_INITIAL_TTL_MS} before backoff starts doubling it. */
export const PANE_SEEN_NEGATIVE_CACHE_FAST_MISSES = 3;
/** Maximum (capped) TTL (ms) for negatively caching `mux.pane.seen` agent IDs after exponential backoff. */
export const PANE_SEEN_NEGATIVE_CACHE_TTL_MS = 90_000;
/**
 * How long after an entry expires a further miss still counts as consecutive (continues the backoff). A viewer renews
 * every 20s, so a longer gap means the earlier misses came from an unrelated, older view and the streak starts over.
 */
export const PANE_SEEN_NEGATIVE_CACHE_STREAK_GRACE_MS = 30_000;

/** Negative-cache TTL for the `misses`-th consecutive miss (1-based): short for the first few, then doubling up to the cap. */
export function paneSeenNegativeCacheTtlMs(misses: number): number {
  const doublings = misses - PANE_SEEN_NEGATIVE_CACHE_FAST_MISSES;
  if (doublings <= 0) return PANE_SEEN_NEGATIVE_CACHE_INITIAL_TTL_MS;
  return Math.min(PANE_SEEN_NEGATIVE_CACHE_TTL_MS, PANE_SEEN_NEGATIVE_CACHE_INITIAL_TTL_MS * 2 ** Math.min(doublings, 16));
}
/** Maximum number of negatively cached `mux.pane.seen` agent IDs retained in memory. */
export const PANE_SEEN_NEGATIVE_CACHE_MAX_ENTRIES = 256;

/** Agent ids `mux.pane.seen` recently failed to find in the chat list, with a backoff over consecutive misses. */
export interface PaneSeenNegativeCache {
  isCached(agentId: string): boolean;
  recordMiss(agentId: string): void;
  delete(agentId: string): void;
  readonly size: number;
  activeSize(): number;
}

export function createPaneSeenNegativeCache(now: () => number): PaneSeenNegativeCache {
  interface PaneSeenNegativeCacheEntry {
    recordedAt: number;
    expiresAt: number;
    /** Consecutive misses so far (drives {@link paneSeenNegativeCacheTtlMs}). */
    misses: number;
  }
  const paneSeenNegativeCache = new Map<string, PaneSeenNegativeCacheEntry>();

  const purgeStalePaneSeenNegativeCache = (currentNow: number): void => {
    for (const [id, entry] of paneSeenNegativeCache) {
      // Expired entries linger for the streak grace so a consecutive miss continues the backoff; past it (or after a
      // clock step backwards) they are dropped and the next miss starts a fresh streak.
      if (currentNow < entry.recordedAt || currentNow - entry.expiresAt > PANE_SEEN_NEGATIVE_CACHE_STREAK_GRACE_MS) {
        paneSeenNegativeCache.delete(id);
      }
    }
  };

  const isPaneSeenNegativelyCached = (agentId: string): boolean => {
    const currentNow = now();
    purgeStalePaneSeenNegativeCache(currentNow);
    const entry = paneSeenNegativeCache.get(agentId);
    const hit = entry !== undefined && entry.expiresAt > currentNow;
    if (hit) {
      observability.recordNegativeCacheHit();
      const keyHash = hashShort(agentId);
      log.debug("pane_seen_negative_cache_hit", { keyHash }, { key: `neg_hit:${keyHash}` });
    }
    return hit;
  };

  /** At capacity, evict an already-expired entry first (it blocks nothing); only then the oldest-inserted one. */
  const evictOnePaneSeenNegativeEntry = (currentNow: number): void => {
    for (const [id, entry] of paneSeenNegativeCache) {
      if (entry.expiresAt <= currentNow) {
        paneSeenNegativeCache.delete(id);
        return;
      }
    }
    const oldest = paneSeenNegativeCache.keys().next().value;
    if (oldest !== undefined) paneSeenNegativeCache.delete(oldest);
  };

  const recordPaneSeenNegativeMiss = (agentId: string): void => {
    const currentNow = now();
    purgeStalePaneSeenNegativeCache(currentNow);
    const misses = (paneSeenNegativeCache.get(agentId)?.misses ?? 0) + 1;
    const ttlMs = paneSeenNegativeCacheTtlMs(misses);
    paneSeenNegativeCache.delete(agentId);
    while (paneSeenNegativeCache.size >= PANE_SEEN_NEGATIVE_CACHE_MAX_ENTRIES) {
      const before = paneSeenNegativeCache.size;
      evictOnePaneSeenNegativeEntry(currentNow);
      if (paneSeenNegativeCache.size === before) break;
    }
    paneSeenNegativeCache.set(agentId, { recordedAt: currentNow, expiresAt: currentNow + ttlMs, misses });
    const keyHash = hashShort(agentId);
    log.debug("pane_seen_negative_cache_miss", { keyHash, misses, ttlMs }, { key: `neg_miss:${keyHash}` });
  };

  const activeSize = (): number => {
    const currentNow = now();
    purgeStalePaneSeenNegativeCache(currentNow);
    let active = 0;
    for (const entry of paneSeenNegativeCache.values()) {
      if (entry.expiresAt > currentNow) active += 1;
    }
    return active;
  };

  return {
    isCached: isPaneSeenNegativelyCached,
    recordMiss: recordPaneSeenNegativeMiss,
    delete: (agentId) => {
      paneSeenNegativeCache.delete(agentId);
    },
    get size() {
      return paneSeenNegativeCache.size;
    },
    activeSize,
  };
}

export function registerPaneSeenRpc(
  server: Pick<PluginServerContext, "handle">,
  ctx: ManagementContext,
  options: { isStopped?: () => boolean } = {},
): () => void {
  const { deps, finishedUnseen, agentIdToTerminalId, terminalIdToAgentId, paneSeenCache } = ctx;
  const isStopped = options.isStopped ?? (() => false);
  // Shared only by callers with the same handle. Paseo 0.23.0 gives each call its own, with that caller's rights and
  // closed with that call; earlier Paseo gives every call the same one.
  const paneSeenMuxChatsInFlight = new WeakMap<PaseoApi, Promise<MuxChat[]>>();
  let nextLeaseSeq = 0;
  const activeViewerSubscriptions = new Set<() => void>();
  const viewerCountsByClient = new Map<string, number>();

  const loadPaneSeenMuxChats = async (paseo: PaseoApi): Promise<{ chats: MuxChat[]; joined: boolean }> => {
    const inFlight = paneSeenMuxChatsInFlight.get(paseo);
    if (inFlight) {
      return { chats: await inFlight, joined: true };
    }
    const request = muxChats(paseo, deps.harnesses).finally(() => {
      if (paneSeenMuxChatsInFlight.get(paseo) === request) {
        paneSeenMuxChatsInFlight.delete(paseo);
      }
    });
    paneSeenMuxChatsInFlight.set(paseo, request);
    return { chats: await request, joined: false };
  };

  server.handle(muxPaneSeenRpc, async ({ terminalId, agentId, viewing, viewerId, seq, settled }, { paseo }) => {
    await finishedUnseen.load();
    let resolvedTerminalId = terminalId;
    if (!resolvedTerminalId && agentId) {
      const open = deps.openSessions?.byAgentId(agentId).find((session) => session.state.binding.terminalId);
      if (open) {
        resolvedTerminalId = open.state.binding.terminalId;
      }
      if (!resolvedTerminalId) {
        resolvedTerminalId = agentIdToTerminalId.get(agentId);
      }
      if (resolvedTerminalId) {
        paneSeenCache.delete(agentId);
      } else if (!paneSeenCache.isCached(agentId)) {
        try {
          const { chats, joined } = await loadPaneSeenMuxChats(paseo);
          for (const chat of chats) {
            agentIdToTerminalId.set(chat.agentId, chat.terminalId);
            paneSeenCache.delete(chat.agentId);
          }
          resolvedTerminalId = chats.find((chat) => chat.agentId === agentId)?.terminalId;
          if (!resolvedTerminalId && !joined) {
            paneSeenCache.recordMiss(agentId);
          }
        } catch (err) {
          // Best-effort lookup; viewer leases still attach to `agent:${agentId}` when `viewing` is set.
          const errorCode = extractErrorCode(err);
          log.warn("pane_seen_chats_failed", { errorCode }, { key: `chats_failed:${errorCode}` });
        }
      }
      // A chat keeps its old binding after its agent exits, so the lookup can name a pane that the last overview
      // reconciled to a different chat. Viewing this chat must not lease (or clear) that other chat's pane.
      const owner = resolvedTerminalId ? terminalIdToAgentId.get(resolvedTerminalId) : undefined;
      if (owner !== undefined && owner !== agentId) {
        log.debug(
          "pane_seen_owner_mismatch",
          { terminalId: resolvedTerminalId },
          { key: `owner_mismatch:${resolvedTerminalId}` },
        );
        resolvedTerminalId = undefined;
      }
    } else if (resolvedTerminalId && agentId) {
      paneSeenCache.delete(agentId);
    }
    if (viewing !== undefined) {
      const cleared = finishedUnseen.setViewing({
        ...(resolvedTerminalId ? { terminalId: resolvedTerminalId } : {}),
        ...(agentId ? { agentId } : {}),
        ...(viewerId ? { viewerId } : {}),
        // Applied in `seq` order, not arrival order: the lookups above can let a later message overtake an earlier one.
        ...(seq !== undefined ? { seq } : {}),
        ...(settled !== undefined ? { settled } : {}),
        viewing,
      });
      return { cleared };
    }
    const cleared = resolvedTerminalId ? finishedUnseen.clearTerminal(resolvedTerminalId) : false;
    return { cleared };
  });

  // Synchronous handler returning `void` so Paseo keeps the subscription open until `context.signal` aborts.
  server.handle(muxPaneViewingSub, (input, context) => {
    const { terminalId, agentId, settled, clientId } = input;
    if (!terminalId && !agentId) {
      throw new Error("mux.pane.viewing requires terminalId or agentId");
    }
    if (isStopped() || context.signal.aborted) return;

    const maxGlobal = Math.max(1, deps.maxViewerSubscriptions ?? MAX_VIEWER_SUBSCRIPTIONS);
    const maxPerClient = Math.max(1, deps.maxViewerSubscriptionsPerClient ?? MAX_VIEWER_SUBSCRIPTIONS_PER_CLIENT);
    const clientKey = clientId ?? "__anonymous__";
    if (activeViewerSubscriptions.size >= maxGlobal) {
      log.warn(
        "pane_viewing_limit_reached",
        { scope: "global", active: activeViewerSubscriptions.size, limit: maxGlobal },
        { key: "viewing_limit:global" },
      );
      throw new Error(`Too many viewer subscriptions (limit ${maxGlobal})`);
    }
    if ((viewerCountsByClient.get(clientKey) ?? 0) >= maxPerClient) {
      log.warn(
        "pane_viewing_limit_reached",
        { scope: "client", active: viewerCountsByClient.get(clientKey) ?? 0, limit: maxPerClient },
        { key: `viewing_limit:client:${hashShort(clientKey)}` },
      );
      throw new Error(`Too many viewer subscriptions for this client (limit ${maxPerClient})`);
    }

    let resolvedTerminalId = terminalId;
    let needsAsyncLookup = false;
    if (!resolvedTerminalId && agentId) {
      const open = deps.openSessions?.byAgentId(agentId).find((session) => session.state.binding.terminalId);
      if (open) {
        resolvedTerminalId = open.state.binding.terminalId;
      }
      if (!resolvedTerminalId) {
        resolvedTerminalId = agentIdToTerminalId.get(agentId);
      }
      if (resolvedTerminalId) {
        paneSeenCache.delete(agentId);
        // A chat keeps its old binding after its agent exits; do not lease/clear a pane owned by another chat.
        const owner = terminalIdToAgentId.get(resolvedTerminalId);
        if (owner !== undefined && owner !== agentId) {
          log.debug(
            "pane_seen_owner_mismatch",
            { terminalId: resolvedTerminalId },
            { key: `owner_mismatch:${resolvedTerminalId}` },
          );
          resolvedTerminalId = undefined;
        }
      } else if (!paneSeenCache.isCached(agentId)) {
        needsAsyncLookup = true;
      }
    } else if (resolvedTerminalId && agentId) {
      paneSeenCache.delete(agentId);
    }

    const leaseId = `viewer-sub-${++nextLeaseSeq}`;
    const lease = finishedUnseen.acquireViewingLease({
      ...(resolvedTerminalId ? { terminalId: resolvedTerminalId } : {}),
      ...(agentId ? { agentId } : {}),
      ...(settled !== undefined ? { settled } : {}),
      leaseId,
    });

    let closed = false;
    const release = () => {
      if (closed) return;
      closed = true;
      activeViewerSubscriptions.delete(release);
      const remaining = (viewerCountsByClient.get(clientKey) ?? 1) - 1;
      if (remaining <= 0) viewerCountsByClient.delete(clientKey);
      else viewerCountsByClient.set(clientKey, remaining);
      lease.release();
    };
    activeViewerSubscriptions.add(release);
    viewerCountsByClient.set(clientKey, (viewerCountsByClient.get(clientKey) ?? 0) + 1);
    context.signal.addEventListener("abort", release, { once: true });

    const pushCleared = (cleared: boolean) => {
      if (closed || isStopped() || context.signal.aborted) return;
      Promise.resolve()
        .then(() => {
          if (closed || isStopped() || context.signal.aborted) return;
          return context.push({ cleared });
        })
        .catch((err) => {
          const errorCode = extractErrorCode(err);
          log.warn("pane_viewing_push_failed", { errorCode }, { key: `push_failed:${errorCode}` });
        });
    };

    if (!needsAsyncLookup) {
      queueMicrotask(() => pushCleared(lease.cleared));
      return;
    }

    void (async () => {
      let cleared = lease.cleared;
      try {
        await finishedUnseen.load();
        if (closed || isStopped() || context.signal.aborted) return;
        const { chats, joined } = await loadPaneSeenMuxChats(context.paseo);
        if (!isStopped()) {
          for (const chat of chats) {
            agentIdToTerminalId.set(chat.agentId, chat.terminalId);
            paneSeenCache.delete(chat.agentId);
          }
        }
        let lookedUp = chats.find((chat) => chat.agentId === agentId)?.terminalId;
        if (!lookedUp && !joined && !isStopped()) {
          paneSeenCache.recordMiss(agentId!);
        }
        if (closed || isStopped() || context.signal.aborted) return;
        if (lookedUp) {
          const owner = terminalIdToAgentId.get(lookedUp);
          if (owner !== undefined && owner !== agentId) {
            log.debug(
              "pane_seen_owner_mismatch",
              { terminalId: lookedUp },
              { key: `owner_mismatch:${lookedUp}` },
            );
            lookedUp = undefined;
          }
        }
        if (lookedUp && !closed && !isStopped() && !context.signal.aborted) {
          if (lease.attachTerminal(lookedUp, { ...(settled !== undefined ? { settled } : {}) })) {
            cleared = true;
          }
        }
      } catch (err) {
        // Best-effort lookup; `agent:${agentId}` lease is already held.
        const errorCode = extractErrorCode(err);
        log.warn("pane_viewing_chats_failed", { errorCode }, { key: `viewing_chats_failed:${errorCode}` });
      }
      pushCleared(cleared);
    })();
  });

  return () => {
    for (const release of [...activeViewerSubscriptions]) release();
    activeViewerSubscriptions.clear();
    viewerCountsByClient.clear();
  };
}
