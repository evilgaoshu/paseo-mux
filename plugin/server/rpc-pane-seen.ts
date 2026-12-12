import type { PluginServerContext } from "@getpaseo/plugin/server";
import { muxPaneSeenRpc } from "../shared/rpc.js";
import { muxChats, type MuxChat } from "./rpc-chats.js";
import type { ManagementContext, PaseoApi } from "./rpc-context.js";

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
    return entry !== undefined && entry.expiresAt > currentNow;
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
  };

  return {
    isCached: isPaneSeenNegativelyCached,
    recordMiss: recordPaneSeenNegativeMiss,
    delete: (agentId) => {
      paneSeenNegativeCache.delete(agentId);
    },
  };
}

export function registerPaneSeenRpc(server: Pick<PluginServerContext, "handle">, ctx: ManagementContext): void {
  const { deps, finishedUnseen, agentIdToTerminalId, terminalIdToAgentId, paneSeenCache } = ctx;
  let paneSeenMuxChatsInFlight: Promise<MuxChat[]> | null = null;

  const loadPaneSeenMuxChats = async (paseo: PaseoApi): Promise<{ chats: MuxChat[]; joined: boolean }> => {
    if (paneSeenMuxChatsInFlight) {
      return { chats: await paneSeenMuxChatsInFlight, joined: true };
    }
    const request = muxChats(paseo, deps.harnesses).finally(() => {
      if (paneSeenMuxChatsInFlight === request) {
        paneSeenMuxChatsInFlight = null;
      }
    });
    paneSeenMuxChatsInFlight = request;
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
        } catch {
          // Best-effort lookup; viewer leases still attach to `agent:${agentId}` when `viewing` is set.
        }
      }
      // A chat keeps its old binding after its agent exits, so the lookup can name a pane that the last overview
      // reconciled to a different chat. Viewing this chat must not lease (or clear) that other chat's pane.
      const owner = resolvedTerminalId ? terminalIdToAgentId.get(resolvedTerminalId) : undefined;
      if (owner !== undefined && owner !== agentId) resolvedTerminalId = undefined;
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
}
