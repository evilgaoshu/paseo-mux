import { constants, lstatSync, realpathSync } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { confinedRegularSessionPath, lexicallyInside } from "../../activity.js";
import { StatWatch, watchDirectoryChanges } from "../../stat-watch.js";
import type {
  DiscoveredSubagent,
  SubagentDiscoveryContext,
  SubagentSupport,
  SubagentTurnState,
  SubagentWatchContext,
} from "../subagent-types.js";
import type { TranscriptLocator, TranscriptReader, TranscriptSnapshot } from "../types.js";
import {
  agyBrainRoot,
  agySessionRoots,
  extractAgyConversationIdFromPath,
  resolveAgyTranscriptPath,
  sanitizeAgySessionId,
  type AgyPathContext,
} from "./paths.js";
import type { AgyParentSubagentSpawn } from "./to-provider-items.js";
import { asNonEmptyString, asRecord } from "./transcript.js";

export const MAX_AGY_SUBAGENT_META_BYTES = 64 * 1024;
export const MAX_AGY_SUBAGENT_FILE_BYTES = 32 * 1024 * 1024;
const MAX_AGY_MESSAGES_CHECK = 256;
const SAFE_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export interface AgySubagentLocator extends TranscriptLocator {
  readonly agyRef: { readonly kind: "id"; readonly value: string };
  readonly agyHost?: AgyPathContext;
  readonly isSubagent: true;
  readonly ancestorIds: readonly string[];
}

interface AgySubagentRecord {
  readonly state?: string;
  readonly typeName?: string;
  readonly role?: string;
  readonly writtenAtMs: number;
}

/** When the child last produced a row (epoch ms), or NaN when its transcript carries no usable timestamp. */
function lastRowAtMs(snapshot: TranscriptSnapshot): number {
  return Date.parse(snapshot.timestamps[snapshot.items.at(-1)?.id ?? ""] ?? "");
}

async function resolveRealRoots(ctx: AgyPathContext | undefined): Promise<{ roots: string[]; realRoots: string[] }> {
  const roots = agySessionRoots(ctx);
  const realRoots = (await Promise.all(roots.map((r) => realpath(r).catch(() => null)))).filter(
    (r): r is string => r !== null,
  );
  return { roots, realRoots };
}

function isInsideAnyRealRoot(realPath: string, realRoots: readonly string[]): boolean {
  return realRoots.some((r) => realPath.startsWith(r.endsWith(sep) ? r : r + sep));
}

/** Read one bounded JSON file safely via `O_NOFOLLOW`, regular-file, inode, and real-root confinement checks. */
async function readSafeAgyJson(
  filePath: string,
  realRoots: readonly string[],
  signal?: AbortSignal,
): Promise<{ data: Record<string, unknown>; mtimeMs: number } | null> {
  signal?.throwIfAborted();
  const pre = await lstat(filePath).catch(() => null);
  if (!pre?.isFile() || pre.size > MAX_AGY_SUBAGENT_META_BYTES) return null;
  const handle = await open(filePath, SAFE_OPEN_FLAGS).catch(() => null);
  if (!handle) return null;
  try {
    signal?.throwIfAborted();
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_AGY_SUBAGENT_META_BYTES || info.dev !== pre.dev || info.ino !== pre.ino) return null;
    const real = await realpath(filePath).catch(() => null);
    if (!real || !isInsideAnyRealRoot(real, realRoots)) return null;
    const buf = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(buf, 0, info.size, 0);
    const data = asRecord(JSON.parse(buf.subarray(0, bytesRead).toString("utf8")));
    return data ? { data, mtimeMs: info.mtimeMs } : null;
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readParentSubagentRecord(
  brainRoot: string,
  parentId: string,
  childId: string,
  realRoots: readonly string[],
  signal?: AbortSignal,
): Promise<AgySubagentRecord | null> {
  const filePath = join(brainRoot, parentId, ".system_generated", "subagents", `${childId}.json`);
  const parsed = await readSafeAgyJson(filePath, realRoots, signal);
  if (!parsed) return null;
  const obj = parsed.data;
  const desc = asRecord(obj.subagentDescriptor);
  return {
    state: asNonEmptyString(obj.state)?.trim(),
    typeName: asNonEmptyString(desc?.typeName)?.trim(),
    role: asNonEmptyString(desc?.role)?.trim(),
    writtenAtMs: parsed.mtimeMs,
  };
}

/**
 * Optional cross-check against `<brain>/<childId>/.system_generated/messages/*.json` (`sourceMetadata.tool.stepIndex`).
 * Returns `false` ONLY when message metadata exists with an explicit conflicting `stepIndex` for a different spawn step.
 */
async function verifyChildMessageStepIndex(
  brainRoot: string,
  childId: string,
  expectedStepIndex: number | undefined,
  realRoots: readonly string[],
  signal?: AbortSignal,
): Promise<boolean> {
  if (expectedStepIndex === undefined) return true;
  const msgDir = join(brainRoot, childId, ".system_generated", "messages");
  const dirStat = await lstat(msgDir).catch(() => null);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return true;
  const realMsgDir = await realpath(msgDir).catch(() => null);
  if (!realMsgDir || !isInsideAnyRealRoot(realMsgDir, realRoots)) return false;
  const entries = await readdir(realMsgDir, { withFileTypes: true }).catch(() => null);
  if (!entries) return true;

  let sawToolStepIndex = false;
  let scanExhausted = true;
  let checked = 0;
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith(".json") || entry.name === "read.json") continue;
    if (checked >= MAX_AGY_MESSAGES_CHECK) {
      scanExhausted = false;
      break;
    }
    checked++;
    const msg = await readSafeAgyJson(join(realMsgDir, entry.name), realRoots, signal);
    const step = asRecord(asRecord(msg?.data.sourceMetadata)?.tool)?.stepIndex;
    if (typeof step === "number" && Number.isSafeInteger(step)) {
      sawToolStepIndex = true;
      if (step === expectedStepIndex) return true;
    }
  }
  return !scanExhausted || !sawToolStepIndex;
}

function parentConversationIdOf(locator: TranscriptLocator): string | null {
  const fromPath = extractAgyConversationIdFromPath(locator.path);
  if (fromPath) return fromPath;
  const agyRef = (locator as { agyRef?: { kind: string; value: string } }).agyRef;
  if (agyRef?.kind === "id") return sanitizeAgySessionId(agyRef.value);
  return sanitizeAgySessionId(locator.nativeSessionKey);
}

export function createAgySubagentSupport(
  openSubagentTranscript: (locator: TranscriptLocator, options?: { pollMs?: number }) => TranscriptReader,
): SubagentSupport {
  return {
    supportsNesting: true,
    openSubagentTranscript,

    async discover(ctx: SubagentDiscoveryContext): Promise<readonly DiscoveredSubagent[]> {
      ctx.signal?.throwIfAborted();
      const spawns = ctx.parentSnapshot.subagentSpawns;
      if (!spawns?.length) return [];

      const hostCtx: AgyPathContext | undefined = ctx.host ?? (ctx.parentLocator as { agyHost?: AgyPathContext }).agyHost;
      const { roots, realRoots } = await resolveRealRoots(hostCtx);
      if (realRoots.length === 0) return [];
      const checkRoots = [...new Set([...roots, ...realRoots])];

      const parentId = parentConversationIdOf(ctx.parentLocator);
      if (!parentId) return [];
      const prevAncestors = (ctx.parentLocator as { ancestorIds?: readonly string[] }).ancestorIds ?? [];
      const ancestorSet = new Set<string>([...prevAncestors, parentId]);
      const brainRoot = agyBrainRoot(hostCtx);

      const discovered: DiscoveredSubagent[] = [];
      for (const rawSpawn of spawns) {
        ctx.signal?.throwIfAborted();
        const spawn = rawSpawn as AgyParentSubagentSpawn;
        const rawChildId = spawn.linkedChildId;
        const childId = rawChildId ? sanitizeAgySessionId(rawChildId) : null;
        // Cycle & safety guard: never link self or any ancestor, never trust external paths.
        if (!childId || ancestorSet.has(childId)) continue;

        const resolved = await resolveAgyTranscriptPath(
          { kind: "id", value: childId },
          hostCtx,
          { requireExists: true, signal: ctx.signal },
        ).catch(() => null);
        if (!resolved) continue;
        const confined = await confinedRegularSessionPath(resolved, checkRoots);
        if (!confined) continue;

        const stepOk = await verifyChildMessageStepIndex(brainRoot, childId, spawn.genericStepIndex, realRoots, ctx.signal);
        if (!stepOk) continue;

        const record = await readParentSubagentRecord(brainRoot, parentId, childId, realRoots, ctx.signal);
        const recordKilled = record?.state === "SUBAGENT_STATE_KILLED";
        const locator: AgySubagentLocator = {
          path: confined,
          nativeSessionKey: childId,
          agyRef: { kind: "id", value: childId },
          ...(hostCtx ? { agyHost: hostCtx } : {}),
          isSubagent: true,
          ancestorIds: [...ancestorSet],
        };

        discovered.push({
          canonicalId: childId,
          parentCanonicalId: ctx.parentCanonicalId,
          toolCallId: spawn.toolCallId,
          parentTimelineItemId: spawn.timelineItemId,
          locator,
          title: spawn.title ?? record?.typeName,
          description: spawn.description ?? record?.role,
          cwd: ctx.cwd,
          cancelledWithParentTurn: spawn.cancelledWithParentTurn ?? false,
          ...(recordKilled && record
            ? { statusHint: "canceled" as const, statusHintAtMs: record.writtenAtMs }
            : { statusHint: null }),
          childAgentId: childId,
        });
      }
      return discovered;
    },

    childTurnState({ discovered, childSnapshot, parentSpawn }): SubagentTurnState {
      if (childSnapshot.unreadable) return null;
      if (childSnapshot.lastTurnEnd === "aborted") return "canceled";
      if (childSnapshot.lastTurnEnd === "error") return "failed";
      // A child that already completed its latest turn cleanly must stay "completed" even if the parent
      // subsequently ran `manage_subagents` `kill` / `kill_all` cleanup (writing `SUBAGENT_STATE_KILLED`).
      if (childSnapshot.turnState === "idle" && childSnapshot.lastTurnEnd === "completed") return "completed";
      const lastRowAt = lastRowAtMs(childSnapshot);
      const isStale = (recordedAt: number) => recordedAt < lastRowAt;
      const parentOutcome = isStale(Date.parse(parentSpawn?.parentOutcomeAt ?? "")) ? null : (parentSpawn?.parentOutcome ?? null);
      const statusHint = isStale(discovered.statusHintAtMs ?? Number.NaN) ? null : (discovered.statusHint ?? null);
      if (parentOutcome === "canceled" || statusHint === "canceled") return "canceled";
      if (parentOutcome === "failed") return "failed";
      if (childSnapshot.turnState === "working") return "running";
      if (childSnapshot.turnState === "unknown") return null;
      return "running";
    },

    watchForNewSubagents(ctx: SubagentWatchContext): (() => void) | null {
      const hostCtx: AgyPathContext | undefined = ctx.host ?? (ctx.parentLocator as { agyHost?: AgyPathContext }).agyHost;
      const roots = agySessionRoots(hostCtx);
      const allRoots = [...new Set([...roots, ...roots.flatMap((r) => { try { return [realpathSync(r)]; } catch { return []; } })])];
      if (!lexicallyInside(ctx.parentLocator.path, allRoots)) return null;
      const parentId = parentConversationIdOf(ctx.parentLocator);
      if (!parentId) return null;

      const brainRoot = agyBrainRoot(hostCtx);
      const subagentsDir = join(brainRoot, parentId, ".system_generated", "subagents");
      let stopped = false;
      let watchedSubDir: string | null = null;
      let subDirStop: (() => void) | null = null;
      let brainWatchStop: (() => void) | null = null;
      let lastKey: string | null = null;
      let sawMissing = false;

      const detachSubDir = () => {
        subDirStop?.();
        subDirStop = null;
        watchedSubDir = null;
      };

      const syncWatch = async (): Promise<{ changed: boolean; missing: boolean }> => {
        if (stopped) return { changed: false, missing: true };
        const { realRoots } = await resolveRealRoots(hostCtx);
        if (stopped || realRoots.length === 0) return { changed: false, missing: true };

        if (!brainWatchStop) {
          const realBrain = await realpath(brainRoot).catch(() => null);
          if (realBrain && realRoots.includes(realBrain)) {
            brainWatchStop = watchDirectoryChanges(realBrain, () => {
              if (!stopped) ctx.onChange();
            });
          }
        }

        const dirStat = await lstat(subagentsDir).catch(() => null);
        if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
          detachSubDir();
          const changed = lastKey !== null;
          lastKey = null;
          sawMissing = true;
          return { changed, missing: true };
        }
        const realSubDir = await realpath(subagentsDir).catch(() => null);
        if (!realSubDir || !isInsideAnyRealRoot(realSubDir, realRoots)) {
          detachSubDir();
          sawMissing = true;
          return { changed: false, missing: true };
        }
        if (watchedSubDir !== realSubDir || !subDirStop) {
          detachSubDir();
          watchedSubDir = realSubDir;
          subDirStop = watchDirectoryChanges(realSubDir, () => {
            if (!stopped) ctx.onChange();
          });
          ctx.onChange();
        }
        const key = `${dirStat.dev}:${dirStat.ino}:${dirStat.mtimeMs}:${dirStat.nlink}`;
        const becameAvailable = sawMissing;
        sawMissing = false;
        const changed = becameAvailable || (lastKey !== null && lastKey !== key);
        lastKey = key;
        return { changed, missing: false };
      };

      const realRootsSync = roots.flatMap((r) => {
        try { return [realpathSync(r)]; } catch { return []; }
      });
      const attachSyncIfConfined = () => {
        if (stopped || realRootsSync.length === 0) return;
        try {
          const realBrain = realpathSync(brainRoot);
          if (realRootsSync.includes(realBrain)) {
            brainWatchStop = watchDirectoryChanges(realBrain, () => {
              if (!stopped) ctx.onChange();
            });
          }
        } catch {
          // brainRoot may not exist yet; StatWatch will attach once it appears.
        }
        try {
          const st = lstatSync(subagentsDir);
          if (!st.isSymbolicLink() && st.isDirectory()) {
            const realSub = realpathSync(subagentsDir);
            if (isInsideAnyRealRoot(realSub, realRootsSync)) {
              watchedSubDir = realSub;
              subDirStop = watchDirectoryChanges(realSub, () => {
                if (!stopped) ctx.onChange();
              });
              lastKey = `${st.dev}:${st.ino}:${st.mtimeMs}:${st.nlink}`;
            }
          }
        } catch {
          sawMissing = true;
        }
      };
      attachSyncIfConfined();

      const statWatch = new StatWatch({
        path: subagentsDir,
        fastMs: 2000,
        idleMs: 10_000,
        notify: () => {
          if (stopped) return;
          void syncWatch();
          ctx.onChange();
        },
        poll: async () => {
          const res = await syncWatch();
          // Child transcripts live under sibling `brain/<childId>/...` dirs (outside `subagentsDir`),
          // so notify on active poll ticks to catch resumed children and macOS FSEvents warmup writes.
          if (!stopped) ctx.onChange();
          return res;
        },
      });
      statWatch.start();
      void syncWatch();

      return () => {
        stopped = true;
        statWatch.stop();
        detachSubDir();
        brainWatchStop?.();
        brainWatchStop = null;
      };
    },
  };
}
