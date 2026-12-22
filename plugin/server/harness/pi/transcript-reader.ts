import { createHash } from "node:crypto";
import { lstat, type FileHandle } from "node:fs/promises";
import type { AgentSessionRef } from "../../backend/protocol.js";
import { createLogger, extractErrorCode, hashShort } from "../../log.js";
import { observability } from "../../observability.js";
import { StatWatch, type StatPollResult, type StatWatchOptions } from "../../stat-watch.js";
import type {
  TranscriptLocator,
  TranscriptReader,
  TranscriptSnapshot,
  TranscriptUnreadableReason,
} from "../types.js";
import {
  MAX_PI_HEADER_BYTES,
  MAX_PI_TRANSCRIPT_BYTES,
  normalizePiSessionPath,
  openSafePiFile,
  safePathState,
  type PiPathContext,
} from "./session-path.js";
import { createPiTimelineState, foldPiTimeline, type PiTimelineState } from "./to-provider-items.js";
import {
  activePiBranchFromMap,
  findTrailingUnansweredPiUser,
  isPiUnansweredTailRecovery,
  MAX_PI_ENTRIES,
  observePiBranch,
  parsePiEntryLine,
  parsePiHeader,
  piEntryTitleUpdate,
  type PiEntry,
  type PiSessionHeader,
  type PiUsageEstimate,
  type TrailingUnansweredPiUser,
} from "./transcript.js";

const log = createLogger("transcript");

export interface PiTranscriptLocator extends TranscriptLocator {
  /** The bound native ref, for the live-leaf handshake. */
  ref?: AgentSessionRef;
  expectedSessionId?: string;
  pathContext?: PiPathContext;
}

export interface PiTranscriptSnapshot extends TranscriptSnapshot {
  piUsage?: PiUsageEstimate;
}

export interface PiTranscriptReader extends TranscriptReader {
  snapshot(signal?: AbortSignal): Promise<PiTranscriptSnapshot>;
}

interface SnapshotRevision {
  identity: string;
  sessionId: string;
  entryDigests: readonly string[];
  trailingUnanswered: TrailingUnansweredPiUser | null;
  droppedDigests: ReadonlyMap<string, string>;
}
const revisions = new WeakMap<TranscriptSnapshot, SnapshotRevision>();

/**
 * File times come from a coarse kernel clock, so a same-length rewrite in the same tick as our read leaves size, mtime and
 * ctime unchanged and the revision would match a stale cache entry. Like git's "racily clean" check, a file modified this
 * close to the read (or apparently in the future) is never served from cache; it is re-read until its mtime is older.
 */
const RACY_REVISION_MS = 2000;
function isRacy(mtimeIso: string): boolean {
  const mtime = Date.parse(mtimeIso);
  return !Number.isFinite(mtime) || Date.now() - mtime < RACY_REVISION_MS;
}

function emptySnapshot(
  turnState: "idle" | "unknown",
  updatedAt?: string,
  unreadable?: TranscriptUnreadableReason,
): PiTranscriptSnapshot {
  return {
    items: [], timestamps: {}, chainHead: null, chainIds: [], turnState, updatedAt,
    ...(unreadable ? { unreadable } : {}),
    extendsPrevious: (previous) => previous.chainIds.length === 0,
  };
}

/** A chunk read that failed because the file is past the reader's caps (not a transient or corrupt read). */
function oversizedStatus(status: PiChunkReadResult["status"]): TranscriptUnreadableReason | undefined {
  return status === "too_many_lines" || status === "header_too_large" ? "oversized" : undefined;
}

/** Why an existing transcript could not be opened: unsafe path, past the byte cap, or (undefined) a transient failure. */
async function unopenableReason(path: string, state: "present" | "unsafe"): Promise<TranscriptUnreadableReason | undefined> {
  if (state === "unsafe") return "unsafe";
  const stat = await lstat(path).catch(() => undefined);
  return stat?.isFile() && stat.size > MAX_PI_TRANSCRIPT_BYTES ? "oversized" : undefined;
}

const EMPTY_IDLE_SNAPSHOT = emptySnapshot("idle");
const PI_READ_CHUNK_BYTES = 64 * 1024;
const PI_TAIL_VERIFY_BYTES = 64;
const NEWLINE_BUF = Buffer.from([10]);
/** Bounded retries when a concurrent truncation causes EOF before the size observed at `fstat`. */
const MAX_PI_SHORT_READ_RETRIES = 2;

interface PiIncrementalReadState {
  identity: string;
  offset: number;
  headerBytes: Buffer;
  tailBytes: Buffer;
  partial: Buffer;
  lineCount: number;
  header: PiSessionHeader;
  entries: PiEntry[];
  byId: Map<string, PiEntry>;
  lineDigests: Map<number, string>;
  /** File-global session name from the latest `session_info` entry (matches Pi's `SessionManager.getSessionName()` and `piTitle()`). */
  title: string | undefined;
  invalid: boolean;
  /** Set with `invalid` when the file grew past the entry cap, so every later poll reports it as oversized. */
  invalidReason?: TranscriptUnreadableReason;
  branchCache?: {
    branchIds: string[];
    timeline: PiTimelineState;
  };
}

type PiChunkReadResult =
  | { status: "short_read" }
  | { status: "header_too_large" }
  | { status: "header_incomplete" }
  | { status: "too_many_lines" }
  | {
      status: "ok";
      offset: number;
      headerBytes?: Buffer;
      headerLine?: string;
      newLines: string[];
      startLineIndex: number;
      lineCount: number;
      partial: Buffer;
      tailBytes: Buffer;
    };

function appendTailWindow(previous: Buffer, chunk: Buffer): Buffer {
  if (chunk.length >= PI_TAIL_VERIFY_BYTES) {
    return Buffer.from(chunk.subarray(chunk.length - PI_TAIL_VERIFY_BYTES));
  }
  const combined = previous.length ? Buffer.concat([previous, chunk]) : chunk;
  return combined.length > PI_TAIL_VERIFY_BYTES
    ? Buffer.from(combined.subarray(combined.length - PI_TAIL_VERIFY_BYTES))
    : Buffer.from(combined);
}

async function readPiChunks(
  file: FileHandle,
  startOffset: number,
  endOffset: number,
  initialPartial: Buffer,
  initialLineCount: number,
  initialTailBytes: Buffer,
  signal?: AbortSignal,
): Promise<PiChunkReadResult> {
  const maxTotalLines = MAX_PI_ENTRIES + 1;
  let pos = startOffset;
  let partial = initialPartial;
  let lineCount = initialLineCount;
  let tailBytes = initialTailBytes;
  let headerBytes: Buffer | undefined;
  let headerLine: string | undefined;
  const startLineIndex = initialLineCount;
  const newLines: string[] = [];

  if (endOffset > startOffset) {
    const buffer = Buffer.alloc(Math.min(PI_READ_CHUNK_BYTES, endOffset - startOffset));
    while (pos < endOffset) {
      signal?.throwIfAborted();
      const toRead = Math.min(buffer.length, endOffset - pos);
      const { bytesRead } = await file.read(buffer, 0, toRead, pos);
      if (!bytesRead) return { status: "short_read" };
      pos += bytesRead;
      const chunk = buffer.subarray(0, bytesRead);
      tailBytes = appendTailWindow(tailBytes, chunk);

      let cursor = 0;
      while (cursor < chunk.length) {
        const nl = chunk.indexOf(10, cursor);
        if (nl === -1) {
          const piece = chunk.subarray(cursor);
          if (lineCount === 0 && partial.length + piece.length >= MAX_PI_HEADER_BYTES) {
            return { status: "header_too_large" };
          }
          partial = partial.length ? Buffer.concat([partial, piece]) : Buffer.from(piece);
          break;
        }
        const segment = chunk.subarray(cursor, nl);
        const lineBuf = partial.length ? Buffer.concat([partial, segment]) : segment;
        partial = Buffer.alloc(0);

        if (lineCount === 0) {
          if (lineBuf.length >= MAX_PI_HEADER_BYTES) return { status: "header_too_large" };
          headerBytes = Buffer.concat([lineBuf, NEWLINE_BUF]);
          headerLine = lineBuf.toString("utf8");
          lineCount = 1;
        } else {
          if (lineCount >= maxTotalLines) return { status: "too_many_lines" };
          newLines.push(lineBuf.toString("utf8"));
          lineCount++;
        }
        cursor = nl + 1;
      }
    }
  }

  if (pos !== endOffset) return { status: "short_read" };
  if (lineCount === 0) {
    if (endOffset >= MAX_PI_HEADER_BYTES) return { status: "header_too_large" };
    return { status: "header_incomplete" };
  }
  return {
    status: "ok",
    offset: pos,
    headerBytes,
    headerLine,
    newLines,
    startLineIndex,
    lineCount,
    partial,
    tailBytes,
  };
}

async function matchesFileRange(file: FileHandle, expected: Buffer, position: number, signal?: AbortSignal): Promise<boolean> {
  if (!expected.length) return true;
  signal?.throwIfAborted();
  const actual = Buffer.alloc(expected.length);
  let readTotal = 0;
  while (readTotal < expected.length) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(actual, readTotal, expected.length - readTotal, position + readTotal);
    if (!bytesRead) return false;
    readTotal += bytesRead;
  }
  return actual.equals(expected);
}

/**
 * `liveLeaf` supplies the identity-verified in-memory leaf (null = an empty live branch). It is asked after the file
 * size is sampled; a leaf the file does not hold yet falls back to the last persisted entry.
 */
export function openPiTranscript(locator: PiTranscriptLocator, options: {
  liveLeaf?: () => string | null | undefined | Promise<string | null | undefined>;
  /** Tests: watcher-health tuning and seams for the fallback stat poll (see {@link StatWatch}). */
  watch?: Pick<StatWatchOptions, "fastMs" | "idleMs" | "hotMs" | "warmupMs" | "deps">;
} = {}): PiTranscriptReader {
  const path = normalizePiSessionPath(locator.path);
  const fileHash = path ? hashShort(path) : "unknown";
  const listeners = new Set<() => void>();
  let closed = false;
  let observedStatKey: string | null = null;
  let polling = false;
  let lastUnusable: TranscriptUnreadableReason | null = null;
  let cached: { fileRevision: string; leaf: string | null | undefined; snapshot: PiTranscriptSnapshot; racy: boolean } | undefined;
  let readState: PiIncrementalReadState | undefined;

  function recordUnusable(
    reason: TranscriptUnreadableReason,
    cause: "unsafe_path" | "max_bytes" | "header_too_large" | "too_many_lines",
  ): void {
    if (lastUnusable === reason) return;
    lastUnusable = reason;
    observability.recordTranscriptEvent(reason);
    log.warn(
      "transcript_unusable",
      { adapter: "pi", reason, cause, fileHash },
      { key: `pi:unusable:${fileHash}:${reason}:${cause}` },
    );
  }

  function notify() {
    for (const listener of listeners) listener();
  }

  async function pollStatAndNotify(): Promise<StatPollResult | undefined> {
    if (closed || !listeners.size || polling || !path) return undefined;
    polling = true;
    try {
      const st = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        log.debug(
          "transcript_stat_failed",
          { adapter: "pi", errno: extractErrorCode(error), fileHash },
          { key: `pi:stat:${fileHash}` },
        );
        return undefined;
      });
      if (closed || !listeners.size || st === undefined) return undefined;
      const key = st?.isFile()
        ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
        : "missing";
      const missing = key === "missing";
      if (observedStatKey === null) {
        observedStatKey = key;
        if (!missing) notify();
        return { changed: false, missing };
      }
      if (key !== observedStatKey) {
        observedStatKey = key;
        notify();
        return { changed: true, missing };
      }
      return { changed: false, missing };
    } finally {
      polling = false;
    }
  }

  // Watches the parent directory; the fallback poll also observes first creation and directory replacement.
  const statWatch = path
    ? new StatWatch({ ...options.watch, path, notify, poll: pollStatAndNotify })
    : undefined;

  // `readState` is mutated across awaits, so overlapping snapshots must run one at a time: two concurrent appends
  // from the same offset would otherwise stage the same entries twice and poison the state as duplicate ids.
  let reads: Promise<unknown> = Promise.resolve();
  function snapshot(signal?: AbortSignal): Promise<PiTranscriptSnapshot> {
    const read = reads.then(() => readSnapshot(signal));
    reads = read.catch(() => {});
    return read;
  }

  async function readSnapshot(signal?: AbortSignal): Promise<PiTranscriptSnapshot> {
    for (let attempt = 0; ; attempt++) {
      const outcome = await readSnapshotOnce(signal);
      if (outcome !== "short_read") return outcome;
      if (attempt >= MAX_PI_SHORT_READ_RETRIES) {
        throw Object.assign(new Error("Pi transcript was truncated concurrently while reading"), { code: "EAGAIN" });
      }
    }
  }

  async function readSnapshotOnce(signal?: AbortSignal): Promise<PiTranscriptSnapshot | "short_read"> {
    signal?.throwIfAborted();
    if (closed) throw new Error("Pi transcript reader is closed");
    if (!path) return emptySnapshot("unknown");
    const opened = await openSafePiFile(path, MAX_PI_TRANSCRIPT_BYTES).catch(() => undefined);
    if (!opened) {
      cached = undefined;
      readState = undefined;
      const state = await safePathState(path, "file");
      // An unusable file that still exists (oversized, symlinked ancestor) keeps the poll's own stat key; marking it
      // "missing" would make every poll tick look like a change and re-notify forever.
      if (state === "missing") {
        observedStatKey = "missing";
        lastUnusable = null;
        return EMPTY_IDLE_SNAPSHOT;
      }
      const reason = await unopenableReason(path, state);
      signal?.throwIfAborted();
      if (reason) {
        recordUnusable(reason, reason === "unsafe" ? "unsafe_path" : "max_bytes");
      }
      return emptySnapshot("unknown", undefined, reason);
    }
    const { file, size, identity, updatedAt, revision: fileRevision } = opened;
    observedStatKey = fileRevision;
    try {
      signal?.throwIfAborted();
      if (closed) throw new Error("Pi transcript reader is closed");
      const leaf = await options.liveLeaf?.();
      if (cached?.fileRevision === fileRevision && cached.leaf === leaf && !cached.racy) return cached.snapshot;

      const fileUnchangedForLeafSwitch =
        cached !== undefined &&
        cached.fileRevision === fileRevision &&
        !cached.racy &&
        readState !== undefined &&
        readState.identity === identity &&
        !readState.invalid;

      if (!fileUnchangedForLeafSwitch) {
        let didIncrementalAppend = false;

        if (
          readState !== undefined &&
          readState.identity === identity &&
          size > readState.offset &&
          readState.headerBytes.length > 0
        ) {
          const headerMatches = await matchesFileRange(file, readState.headerBytes, 0, signal);
          const tailMatches =
            headerMatches &&
            (await matchesFileRange(
              file,
              readState.tailBytes,
              readState.offset - readState.tailBytes.length,
              signal,
            ));
          signal?.throwIfAborted();
          if (closed) throw new Error("Pi transcript reader is closed");
          if (headerMatches && tailMatches) {
            if (readState.invalid) {
              return emptySnapshot("unknown", updatedAt, readState.invalidReason);
            }
            const appended = await readPiChunks(
              file,
              readState.offset,
              size,
              readState.partial,
              readState.lineCount,
              readState.tailBytes,
              signal,
            );
            signal?.throwIfAborted();
            if (closed) throw new Error("Pi transcript reader is closed");
            if (appended.status === "short_read") {
              readState = undefined;
              observedStatKey = null;
              return "short_read";
            }
            if (appended.status === "too_many_lines") {
              readState.invalid = true;
              readState.invalidReason = "oversized";
              recordUnusable("oversized", "too_many_lines");
              return emptySnapshot("unknown", updatedAt, "oversized");
            }
            if (appended.status !== "ok") {
              readState = undefined;
              return emptySnapshot("unknown", updatedAt);
            }

            // Stage newly appended entries and compute SHA-256 ONLY for newly appended entries.
            const stagedEntries: PiEntry[] = [];
            const stagedDigests: string[] = [];
            const stagedIds = new Set<string>();
            for (let i = 0; i < appended.newLines.length; i++) {
              const line = appended.newLines[i]!;
              const lineIndex = appended.startLineIndex + i;
              const entry = parsePiEntryLine(line, lineIndex);
              if (!entry) continue;
              if (readState.byId.has(entry.id) || stagedIds.has(entry.id)) {
                readState.invalid = true;
                return emptySnapshot("unknown", updatedAt);
              }
              stagedIds.add(entry.id);
              stagedEntries.push(entry);
              stagedDigests.push(createHash("sha256").update(line).digest("base64"));
            }

            readState.offset = appended.offset;
            readState.partial = appended.partial;
            readState.tailBytes = appended.tailBytes;
            readState.lineCount = appended.lineCount;
            for (let i = 0; i < stagedEntries.length; i++) {
              const entry = stagedEntries[i]!;
              readState.entries.push(entry);
              readState.byId.set(entry.id, entry);
              readState.lineDigests.set(entry.lineIndex, stagedDigests[i]!);
              // Pi's `session_info` name is file-global (`SessionManager.getSessionName()` scans `fileEntries`, not `getBranch()`),
              // so updating `readState.title` in file order preserves parity with Pi and `piTitle()` across `/tree` leaf switches.
              const titleUpdate = piEntryTitleUpdate(entry);
              if (titleUpdate.hasUpdate) readState.title = titleUpdate.title;
            }
            didIncrementalAppend = true;
          }
        }

        if (!didIncrementalAppend) {
          // Full bounded chunked re-read (initial load, truncation, rotation, inode/header mismatch, or racy same-size check).
          const full = await readPiChunks(file, 0, size, Buffer.alloc(0), 0, Buffer.alloc(0), signal);
          signal?.throwIfAborted();
          if (closed) throw new Error("Pi transcript reader is closed");
          if (full.status === "short_read") {
            readState = undefined;
            observedStatKey = null;
            return "short_read";
          }
          if (full.status === "header_incomplete") {
            readState = undefined;
            return emptySnapshot("idle", updatedAt);
          }
          if (full.status !== "ok" || !full.headerBytes || full.headerLine === undefined) {
            readState = undefined;
            const reason = oversizedStatus(full.status);
            if (reason) {
              recordUnusable(reason, full.status === "header_too_large" ? "header_too_large" : "too_many_lines");
            }
            return emptySnapshot("unknown", updatedAt, reason);
          }
          const header = parsePiHeader(full.headerLine);
          if (!header || (locator.expectedSessionId && header.id !== locator.expectedSessionId)) {
            readState = undefined;
            return emptySnapshot("unknown", updatedAt);
          }

          const entries: PiEntry[] = [];
          const byId = new Map<string, PiEntry>();
          const lineDigests = new Map<number, string>();
          let title: string | undefined;

          for (let i = 0; i < full.newLines.length; i++) {
            const line = full.newLines[i]!;
            const lineIndex = i + 1;
            const entry = parsePiEntryLine(line, lineIndex);
            if (!entry) continue;
            if (byId.has(entry.id)) {
              readState = undefined;
              return emptySnapshot("unknown", updatedAt);
            }
            entries.push(entry);
            byId.set(entry.id, entry);
            lineDigests.set(entry.lineIndex, createHash("sha256").update(line).digest("base64"));
            const titleUpdate = piEntryTitleUpdate(entry);
            if (titleUpdate.hasUpdate) title = titleUpdate.title;
          }

          readState = {
            identity,
            offset: full.offset,
            headerBytes: full.headerBytes,
            tailBytes: full.tailBytes,
            partial: full.partial,
            lineCount: full.lineCount,
            header,
            entries,
            byId,
            lineDigests,
            title,
            invalid: false,
          };
        }
      }

      lastUnusable = null;
      const activeState = readState!;
      const persisted = typeof leaf === "string" && !activeState.byId.has(leaf) ? undefined : leaf;
      const effectiveLeaf = persisted === undefined ? (activeState.entries.at(-1)?.id ?? null) : persisted;
      const branch = activePiBranchFromMap(activeState.byId, activeState.entries.length, effectiveLeaf);
      if (!branch) return emptySnapshot("unknown", updatedAt);

      const namespace = `pi:${locator.nativeSessionKey}`;
      const prevBranchCache = activeState.branchCache;
      let canExtendBranch =
        prevBranchCache !== undefined &&
        branch.length >= prevBranchCache.branchIds.length;
      if (canExtendBranch) {
        for (let i = 0; i < prevBranchCache!.branchIds.length; i++) {
          if (branch[i]!.id !== prevBranchCache!.branchIds[i]) {
            canExtendBranch = false;
            break;
          }
        }
      }
      let timelineState: PiTimelineState;
      if (canExtendBranch) {
        timelineState = prevBranchCache!.timeline;
        const delta = branch.slice(prevBranchCache!.branchIds.length);
        if (delta.length > 0) {
          foldPiTimeline(timelineState, delta);
          for (const entry of delta) prevBranchCache!.branchIds.push(entry.id);
        }
      } else {
        timelineState = createPiTimelineState(namespace);
        foldPiTimeline(timelineState, branch);
        activeState.branchCache = {
          branchIds: branch.map((entry) => entry.id),
          timeline: timelineState,
        };
      }
      const items = [...timelineState.items];
      const timestamps = { ...timelineState.timestamps };
      const chainIds = branch.map((entry) => entry.id);
      const entryDigests = branch.map((entry) => activeState.lineDigests.get(entry.lineIndex)!);
      const title = activeState.title;
      const earlier = cached && cached.fileRevision === fileRevision && cached.leaf === leaf
        ? revisions.get(cached.snapshot)
        : undefined;
      if (
        earlier &&
        earlier.identity === identity &&
        earlier.sessionId === activeState.header.id &&
        cached!.snapshot.title === title &&
        earlier.entryDigests.length === entryDigests.length &&
        earlier.entryDigests.every((digest, index) => entryDigests[index] === digest)
      ) {
        cached = { fileRevision, leaf, snapshot: cached!.snapshot, racy: isRacy(updatedAt) };
        return cached.snapshot;
      }
      const observed = observePiBranch(branch);
      const trailingUnanswered = findTrailingUnansweredPiUser(branch, observed.turnState);
      const droppedDigests = new Map<string, string>();
      if (trailingUnanswered) {
        for (const droppedId of trailingUnanswered.droppedIds) {
          const entry = activeState.byId.get(droppedId);
          const digest = entry ? activeState.lineDigests.get(entry.lineIndex) : undefined;
          if (digest !== undefined) droppedDigests.set(droppedId, digest);
        }
      }
      const revision: SnapshotRevision = {
        identity,
        sessionId: activeState.header.id,
        entryDigests,
        trailingUnanswered,
        droppedDigests,
      };
      const entriesSnapshot = activeState.entries;
      const entriesLength = entriesSnapshot.length;
      const byIdSnapshot = activeState.byId;
      const lineDigestsSnapshot = activeState.lineDigests;
      const result: PiTranscriptSnapshot = {
        items,
        timestamps,
        title,
        updatedAt,
        chainHead: chainIds.at(-1) ?? null,
        chainIds,
        model: observed.model,
        thinkingLevel: observed.thinkingLevel,
        turnState: observed.turnState,
        lastTurnEnd: observed.lastTurnEnd,
        lastTurnEndId: observed.lastTurnEndId,
        ...(observed.transcriptUsage ? { usage: observed.transcriptUsage } : {}),
        piUsage: observed.usage,
        extendsPrevious(previous) {
          if (previous.chainIds.length === 0) return true;
          const prev = revisions.get(previous);
          if (!prev || prev.identity !== revision.identity || prev.sessionId !== revision.sessionId) {
            return false;
          }
          if (prev.entryDigests.every((digest, index) => revision.entryDigests[index] === digest)) {
            return true;
          }
          return isPiUnansweredTailRecovery(prev, {
            entryDigests: revision.entryDigests,
            branch,
            entries: entriesSnapshot,
            entriesLength,
            byId: byIdSnapshot,
            lineDigests: lineDigestsSnapshot,
          });
        },
      };
      revisions.set(result, revision);
      cached = { fileRevision, leaf, snapshot: result, racy: isRacy(updatedAt) };
      return result;
    } finally {
      await file.close();
    }
  }

  return {
    snapshot,
    subscribe(listener) {
      if (closed) throw new Error("Pi transcript reader is closed");
      listeners.add(listener);
      statWatch?.start();
      return () => {
        listeners.delete(listener);
        if (!listeners.size) statWatch?.stop();
      };
    },
    close() {
      closed = true;
      cached = undefined;
      readState = undefined;
      observedStatKey = null;
      lastUnusable = null;
      listeners.clear();
      statWatch?.stop();
    },
  };
}
