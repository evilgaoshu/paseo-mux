import { constants, realpathSync } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { confinedRegularSessionPath, lexicallyInside } from "../../activity.js";
import { StatWatch, watchDirectoryChanges } from "../../stat-watch.js";
import type { ChildAgentOutcome, DiscoveredSubagent, SubagentDiscoveryContext, SubagentSupport, SubagentTurnState, SubagentWatchContext } from "../subagent-types.js";
import type { HarnessHostContext, TranscriptLocator, TranscriptReader, TranscriptSnapshot } from "../types.js";
import { claudeSessionRoots } from "./paths.js";
import { bounded } from "./tool-detail.js";
import { record, string } from "./transcript.js";

export const CLAUDE_SUBAGENT_JSONL_RE = /^agent-([A-Za-z0-9_-]{1,128})\.jsonl$/;
export const CLAUDE_SUBAGENT_META_RE = /^agent-([A-Za-z0-9_-]{1,128})\.meta\.json$/;
export const MAX_CLAUDE_SUBAGENT_META_BYTES = 64 * 1024;
/** Agents inspected per discovery, for each of: linked by the parent transcript (newest first), and not linked yet. */
export const MAX_CLAUDE_SUBAGENT_CANDIDATES = 256;
export const MAX_CLAUDE_SUBAGENT_FILE_BYTES = 32 * 1024 * 1024;
const SAFE_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

interface ClaudeSubagentMeta {
  readonly agentType?: string;
  readonly name?: string;
  readonly description?: string;
  readonly toolUseId?: string;
  readonly parentAgentId?: string;
  readonly requestShape?: string;
  readonly finished?: boolean;
  readonly writtenAtMs: number;
}

/** When the child last produced a row (epoch ms), or NaN when its transcript carries no usable timestamp. */
function lastRowAtMs(snapshot: TranscriptSnapshot): number {
  return Date.parse(snapshot.timestamps[snapshot.items.at(-1)?.id ?? ""] ?? "");
}

async function modifiedAtMs(path: string): Promise<number> {
  return (await lstat(path).catch(() => null))?.mtimeMs ?? 0;
}

/** What is known about how an agent without a spawn ended: the parent's notification by agent id, else `meta.finished`. */
function unannouncedStatusHint(meta: ClaudeSubagentMeta, noted: ChildAgentOutcome | undefined) {
  // `finished` says only that the run is over, so it must not turn a kill or a failure into a success.
  if (noted && (noted.outcome !== "completed" || meta.finished !== true)) {
    return { statusHint: noted.outcome, ...(noted.at ? { statusHintAtMs: Date.parse(noted.at) } : {}) };
  }
  return meta.finished === true ? { statusHint: "completed" as const, statusHintAtMs: meta.writtenAtMs } : { statusHint: null };
}

/** Put agents without a spawn (oldest first) among the spawned ones, so the count cap keeps the most recent of both. */
function inLaunchOrder(
  snapshot: TranscriptSnapshot,
  matched: ReadonlyMap<string, DiscoveredSubagent>,
  unannounced: { atMs: number; child: DiscoveredSubagent }[],
): DiscoveredSubagent[] {
  const rest = unannounced.sort((a, b) => a.atMs - b.atMs);
  const ordered: DiscoveredSubagent[] = [];
  for (const spawn of snapshot.subagentSpawns ?? []) {
    const hit = matched.get(spawn.toolCallId);
    if (!hit) continue;
    const spawnedAt = Date.parse(snapshot.timestamps[spawn.timelineItemId] ?? "");
    while (rest[0] && rest[0].atMs < spawnedAt) ordered.push(rest.shift()!.child);
    ordered.push(hit);
  }
  return [...ordered, ...rest.map((entry) => entry.child)];
}

/** Resolve and confine `<sessionDir>/subagents` without following symlinks or escaping Claude's session roots. */
async function resolveConfinedSubagentsDir(parentPath: string, nested: boolean, host?: HarnessHostContext): Promise<string | null> {
  if (!parentPath.endsWith(".jsonl")) return null;
  const roots = claudeSessionRoots(host);
  const realRoots = (await Promise.all(roots.map((r) => realpath(r).catch(() => null)))).filter((r): r is string => r !== null);
  if (realRoots.length === 0) return null;
  const confinedParent = await confinedRegularSessionPath(parentPath, [...new Set([...roots, ...realRoots])]);
  if (!confinedParent) return null;

  let subagentsDir: string;
  if (nested) {
    subagentsDir = dirname(confinedParent);
  } else {
    const sessionDir = confinedParent.slice(0, -".jsonl".length);
    const sessionStat = await lstat(sessionDir).catch(() => null);
    if (!sessionStat || sessionStat.isSymbolicLink() || !sessionStat.isDirectory()) return null;
    subagentsDir = join(sessionDir, "subagents");
  }
  const dirStat = await lstat(subagentsDir).catch(() => null);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
  const realDir = await realpath(subagentsDir).catch(() => null);
  if (!realDir || !realRoots.some((r) => realDir.startsWith(r.endsWith(sep) ? r : r + sep))) return null;
  if (!nested) {
    const parentProj = await realpath(dirname(confinedParent)).catch(() => null);
    if (!parentProj || !realDir.startsWith(parentProj.endsWith(sep) ? parentProj : parentProj + sep)) return null;
  }
  return realDir;
}

/** Read one `agent-<id>.meta.json` using `O_NOFOLLOW`, regular-file, inode, confinement, and 64 KiB cap checks. */
async function readSafeClaudeMeta(metaPath: string, realDir: string, signal?: AbortSignal): Promise<ClaudeSubagentMeta | null> {
  signal?.throwIfAborted();
  const pre = await lstat(metaPath).catch(() => null);
  if (!pre?.isFile() || pre.size > MAX_CLAUDE_SUBAGENT_META_BYTES) return null;
  const handle = await open(metaPath, SAFE_OPEN_FLAGS).catch(() => null);
  if (!handle) return null;
  try {
    signal?.throwIfAborted();
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_CLAUDE_SUBAGENT_META_BYTES || info.dev !== pre.dev || info.ino !== pre.ino) return null;
    const real = await realpath(metaPath).catch(() => null);
    if (!real?.startsWith(realDir.endsWith(sep) ? realDir : realDir + sep)) return null;
    const buf = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(buf, 0, info.size, 0);
    const obj = record(JSON.parse(buf.subarray(0, bytesRead).toString("utf8")));
    if (!obj) return null;
    return {
      agentType: string(obj.agentType)?.trim() || undefined,
      name: string(obj.name)?.trim() || undefined,
      description: string(obj.description)?.trim() || undefined,
      toolUseId: string(obj.toolUseId)?.trim() || undefined,
      parentAgentId: string(obj.parentAgentId)?.trim() || undefined,
      requestShape: string(obj.requestShape)?.trim() || undefined,
      finished: typeof obj.finished === "boolean" ? obj.finished : undefined,
      writtenAtMs: info.mtimeMs,
    };
  } catch { return null; } finally { await handle.close().catch(() => undefined); }
}

export function createClaudeSubagentSupport(
  openSubagentTranscript: (locator: TranscriptLocator, options?: { pollMs?: number }) => TranscriptReader,
): SubagentSupport {
  return {
    supportsNesting: true,
    discoversUnannounced: true,
    openSubagentTranscript,

    async discover(ctx: SubagentDiscoveryContext): Promise<readonly DiscoveredSubagent[]> {
      ctx.signal?.throwIfAborted();
      const spawns = ctx.parentSnapshot.subagentSpawns ?? [];
      const nested = ctx.parentCanonicalId !== null;
      const pathCtx = ctx.host ?? (ctx.parentLocator as { pathContext?: HarnessHostContext }).pathContext;
      const realDir = await resolveConfinedSubagentsDir(ctx.parentLocator.path, nested, pathCtx);
      if (!realDir) return [];
      ctx.signal?.throwIfAborted();
      const entries = await readdir(realDir, { withFileTypes: true }).catch(() => null);
      if (!entries) return [];

      const jsonlByAgent = new Map<string, string>();
      const metaByAgent = new Map<string, string>();
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        const jMatch = CLAUDE_SUBAGENT_JSONL_RE.exec(entry.name);
        if (jMatch?.[1]) { jsonlByAgent.set(jMatch[1], join(realDir, entry.name)); continue; }
        const mMatch = CLAUDE_SUBAGENT_META_RE.exec(entry.name);
        if (mMatch?.[1]) metaByAgent.set(mMatch[1], join(realDir, entry.name));
      }
      if (jsonlByAgent.size === 0) return [];

      const spawnByToolId = new Map(spawns.map((s) => [s.toolCallId, s]));
      const spawnByAgentId = new Map<string, (typeof spawns)[number]>();
      for (const s of spawns) if (s.linkedChildId && !spawnByAgentId.has(s.linkedChildId)) spawnByAgentId.set(s.linkedChildId, s);

      // Directory order is arbitrary, so cap by spawn recency: a plain entry cap would drop recent agents at random.
      const linked = [...spawnByAgentId.keys()].reverse().filter((id) => jsonlByAgent.has(id));
      const unlinked = [...jsonlByAgent.keys()].filter((id) => !spawnByAgentId.has(id));
      if (unlinked.length > MAX_CLAUDE_SUBAGENT_CANDIDATES) {
        const times = new Map(await Promise.all(unlinked.map(async (id) => [id, await modifiedAtMs(jsonlByAgent.get(id)!)] as const)));
        unlinked.sort((a, b) => times.get(b)! - times.get(a)!);
      }
      const candidates = [...linked.slice(0, MAX_CLAUDE_SUBAGENT_CANDIDATES), ...unlinked.slice(0, MAX_CLAUDE_SUBAGENT_CANDIDATES)];

      const matched = new Map<string, DiscoveredSubagent>();
      const unannounced: { atMs: number; child: DiscoveredSubagent }[] = [];
      const parentsOfUnannounced = new Set<string>();
      const locatorFor = (agentId: string, path: string) => ({
        path,
        nativeSessionKey: `${ctx.parentLocator.nativeSessionKey}:sub:${agentId}`,
        ...(pathCtx ? { pathContext: pathCtx } : {}),
      }) as TranscriptLocator;
      for (const agentId of candidates) {
        const rawJsonlPath = jsonlByAgent.get(agentId)!;
        ctx.signal?.throwIfAborted();
        if (nested && agentId === ctx.parentAgentId) continue;
        const metaPath = metaByAgent.get(agentId);
        const meta = metaPath ? await readSafeClaudeMeta(metaPath, realDir, ctx.signal) : null;
        if (meta && !meta.toolUseId && meta.parentAgentId) parentsOfUnannounced.add(meta.parentAgentId);
        if (nested) {
          if (meta?.parentAgentId !== undefined && meta.parentAgentId !== ctx.parentAgentId) continue;
          if (!meta?.parentAgentId && !spawnByAgentId.has(agentId)) continue;
        } else if (meta?.parentAgentId) continue;

        const fromMeta = meta?.toolUseId ? spawnByToolId.get(meta.toolUseId) : undefined;
        const fromResult = spawnByAgentId.get(agentId);
        if (fromMeta && fromResult && fromMeta.toolCallId !== fromResult.toolCallId) continue;
        const spawn = fromMeta ?? fromResult;
        // With no spawn, only a meta that names none shows the agent (a skill that runs forked has no `Agent` call).
        // A `toolUseId` missing from this branch belongs to a rewound or not yet written call.
        if (spawn ? matched.has(spawn.toolCallId) : !meta || meta.toolUseId) continue;
        const confinedJsonl = await confinedRegularSessionPath(rawJsonlPath, [realDir]);
        if (!confinedJsonl) continue;
        if (!spawn) {
          unannounced.push({
            atMs: await modifiedAtMs(confinedJsonl),
            child: {
              canonicalId: agentId, parentCanonicalId: ctx.parentCanonicalId, locator: locatorFor(agentId, confinedJsonl),
              title: bounded(meta!.name ?? meta!.agentType, 256), description: bounded(meta!.description, 2048), cwd: ctx.cwd,
              // It runs on its own: a parent Stop says nothing about it.
              cancelledWithParentTurn: false,
              ...unannouncedStatusHint(meta!, ctx.parentSnapshot.childAgentOutcomes?.get(agentId)),
              childAgentId: agentId,
            },
          });
          continue;
        }

        matched.set(spawn.toolCallId, {
          canonicalId: spawn.toolCallId, parentCanonicalId: ctx.parentCanonicalId, toolCallId: spawn.toolCallId,
          parentTimelineItemId: spawn.timelineItemId,
          locator: locatorFor(agentId, confinedJsonl),
          title: spawn.title ?? bounded(meta?.agentType, 256), description: spawn.description ?? bounded(meta?.description, 2048),
          cwd: ctx.cwd,
          // `requestShape` records the request, not what happened: a foreground agent moved to the background stays "foreground".
          cancelledWithParentTurn: meta?.requestShape === "background" ? false : spawn.cancelledWithParentTurn,
          ...(meta?.finished === true ? { statusHint: "completed" as const, statusHintAtMs: meta.writtenAtMs } : { statusHint: null }),
          childAgentId: agentId,
        });
      }
      return inLaunchOrder(ctx.parentSnapshot, matched, unannounced).map((child) =>
        parentsOfUnannounced.has(child.childAgentId!) ? { ...child, hasUnannouncedChildren: true } : child);
    },

    childTurnState({ discovered, childSnapshot, parentSpawn }): SubagentTurnState {
      if (childSnapshot.unreadable) return null;
      // Claude records an outcome only after the run's last line, so a newer row means the agent was resumed since. The
      // resume prompt itself is a hidden `isMeta` line and cannot mark the start. Without timestamps (NaN) evidence is kept.
      const lastRowAt = lastRowAtMs(childSnapshot);
      const isStale = (recordedAt: number) => recordedAt < lastRowAt;
      const parentOutcome = isStale(Date.parse(parentSpawn?.parentOutcomeAt ?? "")) ? null : (parentSpawn?.parentOutcome ?? null);
      const statusHint = isStale(discovered.statusHintAtMs ?? Number.NaN) ? null : (discovered.statusHint ?? null);
      if (parentOutcome === "failed" || parentOutcome === "canceled") return parentOutcome;
      if (statusHint === "failed" || statusHint === "canceled") return statusHint;
      if (childSnapshot.lastTurnEnd === "aborted") return "canceled";
      if (childSnapshot.lastTurnEnd === "error") return "failed";
      const hasPendingGrandchild = Boolean(childSnapshot.subagentSpawns?.some((s) => s.parentOutcome === null));
      const lastItem = childSnapshot.items.at(-1);
      // A subagent that finishes via `SubagentHandback` (tool_use + tool_result with no trailing `end_turn` line)
      // leaves `turnState === "working"` with its final `assistant_message` at the tail. Honor explicit completion
      // evidence (`parentOutcome` or `meta.finished`) while still treating resumed/in-progress turns (trailing user
      // prompt or tool call) as `"running"`.
      const completedViaHandback =
        lastItem?.type === "assistant_message" &&
        !hasPendingGrandchild &&
        (statusHint === "completed" || parentOutcome === "completed");
      if (completedViaHandback) return "completed";
      if (childSnapshot.turnState === "working") return "running";
      if (parentOutcome === "completed") return "completed";
      if (childSnapshot.turnState === "idle" && childSnapshot.lastTurnEnd === "completed" && !hasPendingGrandchild) {
        return "completed";
      }
      if (statusHint === "completed" && !hasPendingGrandchild && lastItem?.type !== "user_message") {
        return "completed";
      }
      return "running";
    },

    watchForNewSubagents(ctx: SubagentWatchContext): (() => void) | null {
      const pathCtx = ctx.host ?? (ctx.parentLocator as { pathContext?: HarnessHostContext }).pathContext;
      const roots = claudeSessionRoots(pathCtx);
      const allRoots = [...new Set([...roots, ...roots.flatMap((r) => { try { return [realpathSync(r)]; } catch { return []; } })])];
      const normalParent = lexicallyInside(ctx.parentLocator.path, allRoots);
      if (!normalParent) return null;
      const subagentsDir = join(normalParent.slice(0, -".jsonl".length), "subagents");

      let stopped = false;
      let watchedRealDir: string | null = null;
      let dirWatchStop: (() => void) | null = null;
      let lastKey: string | null = null;
      let sawMissing = false;

      const detachDirWatch = () => {
        dirWatchStop?.();
        dirWatchStop = null;
        watchedRealDir = null;
      };

      const syncDirWatch = async (): Promise<{ changed: boolean; missing: boolean }> => {
        if (stopped) return { changed: false, missing: true };
        // Most sessions have no sub-agents and are polled all the same: one `lstat` answers for those.
        const present = await lstat(subagentsDir).catch(() => null);
        const realDir = present ? await resolveConfinedSubagentsDir(ctx.parentLocator.path, false, pathCtx) : null;
        if (stopped) return { changed: false, missing: true };
        if (!realDir) {
          detachDirWatch();
          const changed = lastKey !== null;
          lastKey = null;
          sawMissing = true;
          return { changed, missing: true };
        }
        if (watchedRealDir !== realDir || !dirWatchStop) {
          detachDirWatch();
          watchedRealDir = realDir;
          dirWatchStop = watchDirectoryChanges(realDir, () => {
            if (!stopped) ctx.onChange();
          });
          // Appends do not touch the directory's mtime: report once for writes from before the watch was attached,
          // and on every poll while `fs.watch` is unavailable.
          ctx.onChange();
        }
        const st = await lstat(realDir).catch(() => null);
        if (!st || st.isSymbolicLink() || !st.isDirectory()) {
          detachDirWatch();
          sawMissing = true;
          return { changed: false, missing: true };
        }
        const key = `${st.dev}:${st.ino}:${st.mtimeMs}:${st.nlink}`;
        const becameAvailable = sawMissing;
        sawMissing = false;
        const changed = becameAvailable || (lastKey !== null && lastKey !== key);
        lastKey = key;
        return { changed, missing: false };
      };

      const statWatch = new StatWatch({
        path: subagentsDir,
        fastMs: 2000,
        idleMs: 10_000,
        notify: () => {
          if (stopped) return;
          void syncDirWatch();
          ctx.onChange();
        },
        poll: async () => {
          const res = await syncDirWatch();
          if (res.changed && !stopped) ctx.onChange();
          return res;
        },
      });
      statWatch.start();
      void syncDirWatch();

      return () => {
        stopped = true;
        statWatch.stop();
        detachDirWatch();
      };
    },
  };
}
