import { isAbortedOrRetiredError, type RequestOptions } from "../backend/types.js";
import { mapConcurrent } from "../backend/async.js";
import type { DisposeScope } from "../backend/dispose-scope.js";
import { isValidRexBlockId, isValidRexSessionId, isValidRexWindowId } from "./ids.js";
import { isEnoentBinaryError, isRexServerUnreachable, REX_ABORT_MESSAGE } from "./transport.js";
import {
  asNumber,
  asRecord,
  asString,
  parseJsonSafe,
  type RawRexBlock,
  type RawRexSession,
  type RawRexWindow,
} from "./parse.js";
import type { RexTransport } from "./core.js";

export interface RexListingDeps {
  readonly scope: DisposeScope;
  readonly transport: RexTransport;
}

export interface RexListingBehavior {
  throwOnRemoteError?: boolean;
  listingState?: { ok: boolean };
}

export async function rawListSessionsFor(
  deps: RexListingDeps,
  host: string | null,
  options: RequestOptions,
  behavior: RexListingBehavior = {},
): Promise<RawRexSession[]> {
  try {
    const { stdout } = await deps.transport.runServerFor(host, ["ls", "--json"], { signal: options.signal });
    const parsed = parseJsonSafe(stdout);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(asRecord(parsed)?.sessions)
        ? (asRecord(parsed)!.sessions as unknown[])
        : [];
    const out: RawRexSession[] = [];
    for (const item of list) {
      const rec = asRecord(item);
      if (!rec) continue;
      const rawId = asString(rec.session_id) ?? asString(rec.id);
      if (!rawId) continue;
      const id = rawId.startsWith("session:") ? rawId : `session:${rawId}`;
      if (!isValidRexSessionId(id)) continue;
      out.push({ host, id, label: asString(rec.label)?.trim() ?? asString(rec.name)?.trim() ?? "" });
    }
    return out;
  } catch (error) {
    if (isAbortedOrRetiredError(error)) throw error;
    if (behavior.listingState) behavior.listingState.ok = false;
    if (host !== null) {
      if (behavior.throwOnRemoteError) throw error;
      return [];
    }
    if (isRexServerUnreachable(error) || isEnoentBinaryError(error)) return [];
    throw error;
  }
}

export function parseWindowsAndEmbeddedBlocks(
  host: string | null,
  sessionId: string,
  stdout: string,
): { windows: RawRexWindow[]; blocks: RawRexBlock[]; hasEmbeddedLayers: boolean; focusedBlockIds: Set<string> } {
  const parsed = parseJsonSafe(stdout);
  const root = asRecord(parsed);
  const activeWindowId = asString(root?.active_window_id) ?? null;
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(root?.windows)
      ? (root.windows as unknown[])
      : [];
  const windows: RawRexWindow[] = [];
  const blocks: RawRexBlock[] = [];
  const seenBlockIds = new Set<string>();
  const focusedBlockIds = new Set<string>();
  let hasEmbeddedLayers = false;

  for (let i = 0; i < list.length; i++) {
    const rec = asRecord(list[i]);
    if (!rec) continue;
    const rawId = asString(rec.window_id) ?? asString(rec.id);
    if (!rawId) continue;
    const id = rawId.startsWith("window:") ? rawId : `window:${rawId}`;
    if (!isValidRexWindowId(id)) continue;
    const focusedBlock = asString(rec.focused_block_id);
    if (focusedBlock && (!activeWindowId || id === activeWindowId)) {
      focusedBlockIds.add(focusedBlock);
    }
    windows.push({
      host,
      id,
      sessionId,
      label: asString(rec.label)?.trim() ?? asString(rec.name)?.trim() ?? "",
      index: asNumber(rec.index) ?? i,
      active: activeWindowId ? id === activeWindowId : (rec.active === true || rec.focused === true),
    });

    if (Array.isArray(rec.layers)) {
      hasEmbeddedLayers = true;
      let blockIdx = 0;
      for (const layer of rec.layers) {
        const layerRec = asRecord(layer);
        const layerBlocks = Array.isArray(layerRec?.blocks) ? (layerRec.blocks as unknown[]) : [];
        for (const item of layerBlocks) {
          const bRec = asRecord(item);
          if (!bRec) continue;
          const creator = asString(bRec.creator_name) ?? asString(bRec.creator);
          if (creator && creator !== "com.superlogical.terminal") continue;
          const rawBlockId = asString(bRec.block_id) ?? asString(bRec.id);
          if (!rawBlockId) continue;
          const blockId = rawBlockId.startsWith("block:") ? rawBlockId : `block:${rawBlockId}`;
          if (!isValidRexBlockId(blockId) || seenBlockIds.has(blockId)) continue;
          seenBlockIds.add(blockId);
          blocks.push({
            host,
            id: blockId,
            sessionId,
            windowId: id,
            label: asString(bRec.label)?.trim() ?? asString(bRec.title)?.trim() ?? "",
            index: asNumber(bRec.index) ?? blockIdx++,
            focused: focusedBlockIds.size > 0 ? focusedBlockIds.has(blockId) : (bRec.focused === true || bRec.active === true),
          });
        }
      }
    }
  }
  return { windows, blocks, hasEmbeddedLayers, focusedBlockIds };
}

export async function rawListSessionLayoutFor(
  deps: RexListingDeps,
  host: string | null,
  sessionId: string,
  options: RequestOptions,
  behavior: RexListingBehavior = {},
): Promise<{ windows: RawRexWindow[]; blocks: RawRexBlock[] }> {
  if (deps.scope.disposed || options.signal?.aborted) throw deps.scope.abortError(REX_ABORT_MESSAGE, options.signal);
  try {
    const winRes = await deps.transport.runServerFor(host, ["window", "ls", "-s", sessionId, "--json"], {
      signal: options.signal,
    }).catch((error) => {
      if (isAbortedOrRetiredError(error)) throw error;
      if (behavior.listingState) behavior.listingState.ok = false;
      if (host !== null && behavior.throwOnRemoteError) throw error;
      return { stdout: "", stderr: "" };
    });
    const { windows, blocks, hasEmbeddedLayers, focusedBlockIds } = parseWindowsAndEmbeddedBlocks(
      host,
      sessionId,
      winRes.stdout,
    );
    if (hasEmbeddedLayers) {
      return { windows, blocks };
    }

    const blkRes = await deps.transport.runServerFor(host, ["block", "ls", "-s", sessionId, "--json"], {
      signal: options.signal,
    });
    const parsed = parseJsonSafe(blkRes.stdout);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(asRecord(parsed)?.blocks)
        ? (asRecord(parsed)!.blocks as unknown[])
        : [];
    const fallbackBlocks: RawRexBlock[] = [];
    for (let i = 0; i < list.length; i++) {
      const rec = asRecord(list[i]);
      if (!rec) continue;
      const creator = asString(rec.creator_name) ?? asString(rec.creator);
      if (creator && creator !== "com.superlogical.terminal") continue;
      const rawId = asString(rec.block_id) ?? asString(rec.id);
      const rawWid = asString(rec.window_id) ?? asString(rec.windowId);
      if (!rawId || !rawWid) continue;
      const id = rawId.startsWith("block:") ? rawId : `block:${rawId}`;
      const windowId = rawWid.startsWith("window:") ? rawWid : `window:${rawWid}`;
      if (!isValidRexBlockId(id) || !isValidRexWindowId(windowId)) continue;
      fallbackBlocks.push({
        host,
        id,
        sessionId,
        windowId,
        label: asString(rec.label)?.trim() ?? asString(rec.title)?.trim() ?? "",
        index: asNumber(rec.index) ?? i,
        focused: focusedBlockIds.size > 0 ? focusedBlockIds.has(id) : (rec.focused === true || rec.active === true),
      });
    }
    return { windows, blocks: fallbackBlocks };
  } catch (error) {
    if (isAbortedOrRetiredError(error)) throw error;
    if (behavior.listingState) behavior.listingState.ok = false;
    if (host !== null && behavior.throwOnRemoteError) throw error;
    if (host !== null || isRexServerUnreachable(error) || isEnoentBinaryError(error)) {
      return { windows: [], blocks: [] };
    }
    return { windows: [], blocks: [] };
  }
}

export async function rawListWindowsFor(
  deps: RexListingDeps,
  host: string | null,
  options: RequestOptions,
): Promise<RawRexWindow[]> {
  const sessions = await rawListSessionsFor(deps, host, options);
  const out: RawRexWindow[] = [];
  for (const session of sessions) {
    if (deps.scope.disposed || options.signal?.aborted) throw deps.scope.abortError(REX_ABORT_MESSAGE, options.signal);
    try {
      const { stdout } = await deps.transport.runServerFor(host, ["window", "ls", "-s", session.id, "--json"], {
        signal: options.signal,
      });
      out.push(...parseWindowsAndEmbeddedBlocks(host, session.id, stdout).windows);
    } catch (error) {
      if (isAbortedOrRetiredError(error)) throw error;
      if (host !== null || isRexServerUnreachable(error) || isEnoentBinaryError(error)) return [];
    }
  }
  return out;
}

export async function rawListBlocksFor(
  deps: RexListingDeps,
  host: string | null,
  options: RequestOptions,
  behavior: { throwOnRemoteError?: boolean } = {},
): Promise<RawRexBlock[]> {
  const sessions = await rawListSessionsFor(deps, host, options, behavior);
  const layouts = await mapConcurrent(sessions, host ? 2 : 6, (session) =>
    rawListSessionLayoutFor(deps, host, session.id, options, behavior),
  );
  return layouts.flatMap((layout) => layout.blocks);
}
