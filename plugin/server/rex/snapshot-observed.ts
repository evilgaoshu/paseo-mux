import type { RequestOptions } from "../backend/types.js";
import type { AgentInfo } from "../backend/protocol.js";
import { mapConcurrent } from "../backend/async.js";
import type { DisposeScope } from "../backend/dispose-scope.js";
import { toRexPaneId } from "./ids.js";
import type { RexIncrementalEventResult, RexObserverSnapshot } from "./observer.js";
import { REX_ABORT_MESSAGE } from "./transport.js";
import type { HostSnapshot, RawRexBlock } from "./parse.js";
import type {
  ParsedRexEvent,
  RexBlockRefreshRequest,
  RexBlockRefreshScope,
} from "./parse-events.js";
import type { RexBlockRegistry, RexCoreConfig } from "./core.js";
import type { InspectedRexBlock } from "./session-resolve.js";
import type {
  RexBlockApplyEventFn,
  RexBlockInspectFn,
  RexBlockRefreshInspectFn,
  RexBlockRefreshStateFn,
} from "./snapshot.js";

export interface RexObservedContext {
  readonly config: RexCoreConfig;
  readonly scope: DisposeScope;
  readonly blocks: RexBlockRegistry;
  readonly observedState: Map<string, HostSnapshot>;
  readonly inspectBlock: RexBlockInspectFn;
  readonly inspectBlockForRefresh?: RexBlockRefreshInspectFn;
  readonly applyBlockEvent?: RexBlockApplyEventFn;
  readonly refreshBlockState?: RexBlockRefreshStateFn;
  generationOf(hostKey: string): number;
  publishObservedSnapshot(host: string | null, snap: HostSnapshot, expectedGeneration: number): Promise<void>;
}

export function replacePaneInSnapshot(
  snap: HostSnapshot,
  inspected: InspectedRexBlock,
  now: () => number,
  createdBlock?: RawRexBlock,
): HostSnapshot {
  const paneId = inspected.pane.pane_id;
  const blockId = inspected.state.block.id;

  let blocks = snap.blocks;
  if (createdBlock) {
    const existingIdx = snap.blocks.findIndex((b) => b.id === blockId);
    blocks =
      existingIdx >= 0
        ? snap.blocks.map((b, i) => (i === existingIdx ? inspected.state.block : b))
        : [...snap.blocks, inspected.state.block];
  } else {
    const existingIdx = snap.blocks.findIndex((b) => b.id === blockId);
    if (existingIdx >= 0 && snap.blocks[existingIdx] !== inspected.state.block) {
      blocks = snap.blocks.map((b, i) => (i === existingIdx ? inspected.state.block : b));
    }
  }

  const paneIdx = snap.panes.findIndex((p) => p.pane_id === paneId);
  const panes =
    paneIdx >= 0
      ? snap.panes.map((p, i) => (i === paneIdx ? inspected.pane : p))
      : [...snap.panes, inspected.pane];

  const agentIdx = snap.agents.findIndex((a) => a.pane_id === paneId);
  const inspectedAgent = inspected.agent;
  let agents: AgentInfo[];
  if (inspectedAgent) {
    agents =
      agentIdx >= 0
        ? snap.agents.map((a, i) => (i === agentIdx ? inspectedAgent : a))
        : [...snap.agents, inspectedAgent];
  } else {
    agents = agentIdx >= 0 ? snap.agents.filter((_, i) => i !== agentIdx) : snap.agents;
  }

  const processByPaneId = new Map(snap.processByPaneId);
  processByPaneId.set(paneId, inspected.proc);
  const blockStateByPaneId = new Map(snap.blockStateByPaneId);
  blockStateByPaneId.set(paneId, inspected.state);

  return {
    ...snap,
    blocks,
    panes,
    agents,
    processByPaneId,
    blockStateByPaneId,
    fetchedAt: now(),
    lastFreshAt: now(),
    stale: false,
  };
}

export function removePaneFromSnapshot(
  snap: HostSnapshot,
  paneId: string,
  blockId: string,
  now: () => number,
): HostSnapshot {
  const processByPaneId = new Map(snap.processByPaneId);
  processByPaneId.delete(paneId);
  const blockStateByPaneId = new Map(snap.blockStateByPaneId);
  blockStateByPaneId.delete(paneId);
  return {
    ...snap,
    blocks: snap.blocks.filter((b) => b.id !== blockId),
    panes: snap.panes.filter((p) => p.pane_id !== paneId),
    agents: snap.agents.filter((a) => a.pane_id !== paneId),
    processByPaneId,
    blockStateByPaneId,
    fetchedAt: now(),
    lastFreshAt: now(),
    stale: false,
  };
}

/**
 * Apply a parsed Rex push event directly against the observed host snapshot (zero `rex` CLI subprocesses when
 * the event payload carries the state change), or return a targeted block refresh / full reconcile request.
 */
export async function applyObservedEvent(
  ctx: RexObservedContext,
  host: string | null,
  event: ParsedRexEvent,
  options: RequestOptions,
): Promise<RexIncrementalEventResult> {
  if (event.kind === "ignore") return { kind: "noop" };
  if (event.kind === "resync" || event.kind === "full_reconcile") {
    return { kind: "full_reconcile" };
  }
  const hostKey = host ?? "";
  const currentSnap = ctx.observedState.get(hostKey);
  if (!currentSnap) {
    return { kind: "full_reconcile" };
  }

  if (event.kind === "block_closed") {
    const paneId = toRexPaneId(event.blockId, host);
    if (!currentSnap.blockStateByPaneId.has(paneId)) {
      return { kind: "noop" };
    }
    const startGen = ctx.generationOf(hostKey);
    const nextSnap = removePaneFromSnapshot(currentSnap, paneId, event.blockId, () => ctx.config.now());
    ctx.blocks.evictBlock(paneId);
    await ctx.publishObservedSnapshot(host, nextSnap, startGen);
    return { kind: "patched", snapshot: { panes: nextSnap.panes, agents: nextSnap.agents } };
  }

  if (event.kind === "block_created") {
    if (
      event.sessionId &&
      event.windowId &&
      currentSnap.sessions.some((s) => s.id === event.sessionId) &&
      currentSnap.windows.some((w) => w.id === event.windowId && w.sessionId === event.sessionId)
    ) {
      return {
        kind: "refresh_block",
        request: {
          blockId: event.blockId,
          sessionId: event.sessionId,
          scopes: new Set<RexBlockRefreshScope>(["all"]),
          created: { windowId: event.windowId, label: event.label, focused: event.focused },
        },
      };
    }
    return { kind: "full_reconcile" };
  }

  if (event.kind === "block_refresh") {
    const paneId = toRexPaneId(event.blockId, host);
    if (!currentSnap.blockStateByPaneId.has(paneId)) {
      return { kind: "full_reconcile" };
    }
    return {
      kind: "refresh_block",
      request: {
        blockId: event.blockId,
        sessionId: event.sessionId,
        scopes: new Set<RexBlockRefreshScope>([event.scope]),
      },
    };
  }

  if (!ctx.applyBlockEvent) {
    return { kind: "full_reconcile" };
  }

  const paneId = toRexPaneId(event.blockId, host);
  const blockState = currentSnap.blockStateByPaneId.get(paneId);
  if (!blockState) {
    return { kind: "full_reconcile" };
  }

  const startGen = ctx.generationOf(hostKey);
  const patch = await ctx.applyBlockEvent(blockState, event, options);
  if (patch.kind === "noop") return { kind: "noop" };
  if (patch.kind === "refresh") {
    return {
      kind: "refresh_block",
      request: {
        blockId: event.blockId,
        sessionId: event.sessionId ?? blockState.block.sessionId,
        scopes: new Set<RexBlockRefreshScope>([patch.scope]),
      },
    };
  }

  const latestSnap = ctx.observedState.get(hostKey);
  if (!latestSnap) {
    return { kind: "full_reconcile" };
  }
  const nextSnap = replacePaneInSnapshot(latestSnap, patch.inspected, () => ctx.config.now());
  await ctx.publishObservedSnapshot(host, nextSnap, startGen);
  return { kind: "patched", snapshot: { panes: nextSnap.panes, agents: nextSnap.agents } };
}

/**
 * Targeted single-block (or small batch) refresh: inspects only the changed block(s) without scanning
 * sessions, windows, or unchanged blocks. Returns `null` when any block is unknown/missing or host state
 * was structurally invalidated so the observer falls back to a full reconcile.
 */
export async function refreshObservedBlocks(
  ctx: RexObservedContext,
  host: string | null,
  requests: readonly RexBlockRefreshRequest[],
  options: RequestOptions,
): Promise<RexObserverSnapshot | null> {
  const refreshBlockState = ctx.refreshBlockState;
  if (!refreshBlockState) return null;
  const hostKey = host ?? "";
  const currentSnap = ctx.observedState.get(hostKey);
  if (!currentSnap || requests.length === 0) return null;
  const startGen = ctx.generationOf(hostKey);

  const results = await mapConcurrent(requests, host ? 2 : 8, async (req) => {
    if (ctx.scope.disposed || options.signal?.aborted) throw ctx.scope.abortError(REX_ABORT_MESSAGE, options.signal);
    const paneId = toRexPaneId(req.blockId, host);
    const existing = currentSnap.blockStateByPaneId.get(paneId);
    if (existing) {
      const refreshed = await refreshBlockState(existing, req.scopes, options);
      return refreshed ? { inspected: refreshed, createdBlock: undefined } : null;
    }
    const created = req.created;
    if (created && req.sessionId) {
      const hasSession = currentSnap.sessions.some((s) => s.id === req.sessionId);
      const hasWindow = currentSnap.windows.some(
        (w) => w.id === created.windowId && w.sessionId === req.sessionId,
      );
      if (!hasSession || !hasWindow) return null;
      const winBlockCount = currentSnap.blocks.filter((b) => b.windowId === created.windowId).length;
      const newBlock: RawRexBlock = {
        host,
        id: req.blockId,
        sessionId: req.sessionId,
        windowId: created.windowId,
        label: created.label,
        index: winBlockCount,
        focused: created.focused,
      };
      const inspected = ctx.inspectBlockForRefresh
        ? await ctx.inspectBlockForRefresh(newBlock, options)
        : await ctx.inspectBlock(newBlock, options);
      return inspected ? { inspected, createdBlock: newBlock } : null;
    }
    return null;
  });

  if (results.some((r) => r === null)) {
    return null;
  }

  let nextSnap = ctx.observedState.get(hostKey);
  if (!nextSnap) return null;
  for (const item of results) {
    if (item) {
      nextSnap = replacePaneInSnapshot(nextSnap, item.inspected, () => ctx.config.now(), item.createdBlock);
    }
  }
  await ctx.publishObservedSnapshot(host, nextSnap, startGen);
  return { panes: nextSnap.panes, agents: nextSnap.agents };
}
