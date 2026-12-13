import { createHash, type Hash } from "node:crypto";
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_LINE_BYTES,
  FileTail,
  type FileTailReadResult,
} from "../file-tail.js";
import { createLogger, extractErrorCode } from "../log.js";
import { observability } from "../observability.js";
import type { TranscriptReader, TranscriptSnapshot, TranscriptUnreadableReason } from "./types.js";

const log = createLogger("transcript");

/** Maximum lines buffered from a single JSONL transcript in legacy `parseSnapshot` mode before treating it as unknown. */
export const DEFAULT_MAX_JSONL_LINES = 50_000;

export interface JsonlRecord {
  lineIndex: number;
  raw: string;
  value: Record<string, unknown>;
}

/**
 * Parse complete JSONL lines into plain object records. Blank lines, malformed/truncated JSON lines,
 * and non-object JSON values are silently skipped so live partial writes never break observation.
 */
export function parseJsonlRecords(lines: readonly string[], startLineIndex = 0): JsonlRecord[] {
  const out: JsonlRecord[] = [];
  let malformedCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw?.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        out.push({ lineIndex: startLineIndex + i, raw, value: parsed as Record<string, unknown> });
      }
    } catch {
      // Partial or malformed line: ignore until complete.
      malformedCount++;
    }
  }
  if (malformedCount > 0) {
    observability.recordTranscriptEvent("parse_error", malformedCount);
    log.warn("transcript_jsonl_parse_errors", { count: malformedCount }, { key: "jsonl_parse_errors" });
  }
  return out;
}

export type ParsedJsonlSnapshot = Omit<TranscriptSnapshot, "extendsPrevious"> & {
  extendsPrevious?: TranscriptSnapshot["extendsPrevious"];
};

export interface IncrementalJsonlParser<S = unknown> {
  createState(ctx: { path: string }): S;
  fold(
    state: S,
    newLines: readonly string[],
    startLineIndex: number,
    ctx: { updatedAt?: string; path: string },
  ): void;
  toSnapshot(state: S, ctx: { updatedAt?: string; path: string }): ParsedJsonlSnapshot;
  /**
   * Optional monotonic generation that stays constant whenever `chainIds` only appends to its
   * previous prefix, and increments when earlier elements of `chainIds` may have changed (such as
   * a tree branch switch). Enables O(1) prefix verification and O(delta) chain hashing.
   */
  chainGeneration?(state: S): number;
}

export interface OpenJsonlTranscriptOptions<S = unknown> {
  /** Static transcript path, when known up front. Mutually exclusive with `resolvePath`. */
  path?: string;
  /**
   * Lazy path resolver for adapters whose transcript filename is only known once created on disk
   * (e.g., timestamped rollout files). Called until a non-null path is found, then cached and tailed.
   */
  resolvePath?: (signal?: AbortSignal) => Promise<string | null> | string | null;
  /** Parse complete lines into a `TranscriptSnapshot`. Used when `incremental` is not provided. */
  parseSnapshot?: (lines: readonly string[], ctx: { updatedAt?: string; path: string }) => ParsedJsonlSnapshot;
  /** Incremental parser that folds newly appended lines in bounded streaming chunks without retaining raw lines. */
  incremental?: IncrementalJsonlParser<S>;
  /** Poll interval in ms for `FileTail` and lazy path discovery (default 2000). */
  pollMs?: number;
  /** Upper bound on lines before returning an `"unknown"` snapshot (default unlimited for `incremental`; 50,000 for legacy `parseSnapshot`). */
  maxLines?: number;
  /** Upper bound on total file size in bytes before returning an `"unknown"` snapshot (default unlimited for `incremental`; 64 MiB for legacy `parseSnapshot`). */
  maxBytes?: number;
  /** Upper bound on a single line in bytes before returning an `"unknown"` snapshot (default 4 MiB). */
  maxLineBytes?: number;
}

interface DefaultRevision {
  path: string;
  chainIds: readonly string[];
  prefixDigest: string;
  readerToken?: object;
  chainEpoch?: number;
}

interface ChainDigestState {
  path: string;
  hash: Hash;
  length: number;
  digest: string;
  epoch: number;
}

const revisions = new WeakMap<TranscriptSnapshot, DefaultRevision>();

function emptySnapshot(
  turnState: "idle" | "unknown",
  updatedAt?: string,
  unreadable?: TranscriptUnreadableReason,
): TranscriptSnapshot {
  return {
    items: [],
    timestamps: {},
    chainHead: null,
    chainIds: [],
    turnState,
    ...(updatedAt ? { updatedAt } : {}),
    ...(unreadable ? { unreadable } : {}),
    extendsPrevious: (previous) => previous.chainIds.length === 0,
  };
}

const EMPTY_IDLE_SNAPSHOT = emptySnapshot("idle");

function isPrefixOf(prefix: readonly string[], full: readonly string[]): boolean {
  if (full.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (full[i] !== prefix[i]) return false;
  }
  return true;
}

/**
 * Adapter-neutral JSONL `TranscriptReader` built on streaming `FileTail`.
 * - Tolerates missing files before turn 1 (returns an empty `"idle"` snapshot instead of failing).
 * - Supports lazy path discovery (`resolvePath`) for timestamped or lazily created transcripts.
 * - Preserves cached `TranscriptSnapshot` object identity while the underlying file is unchanged.
 * - In `incremental` mode, streams 64 KiB chunks directly into `fold(state, batch)` with zero raw-line
 *   retention and no total-file-size or total-line-count cap (only `maxLineBytes` is enforced by default).
 * - In legacy `parseSnapshot` mode, buffers lines locally under `DEFAULT_MAX_FILE_BYTES` / `DEFAULT_MAX_JSONL_LINES`.
 */
export function openJsonlTranscript<S = unknown>(options: OpenJsonlTranscriptOptions<S>): TranscriptReader {
  if (!options.path && !options.resolvePath) {
    throw new Error("openJsonlTranscript requires either path or resolvePath");
  }
  if (!options.incremental && !options.parseSnapshot) {
    throw new Error("openJsonlTranscript requires either incremental or parseSnapshot");
  }

  const pollMs = options.pollMs ?? 2000;
  const isIncremental = Boolean(options.incremental);
  const maxLines = isIncremental ? options.maxLines : (options.maxLines ?? DEFAULT_MAX_JSONL_LINES);
  const maxBytes = isIncremental ? options.maxBytes : (options.maxBytes ?? DEFAULT_MAX_FILE_BYTES);
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  const tailOptions = {
    pollMs,
    maxLineBytes,
    ...(maxLines !== undefined ? { maxLines } : {}),
    ...(maxBytes !== undefined ? { maxBytes } : {}),
  };

  const readerToken = {};
  let nextChainEpoch = 0;
  let closed = false;
  let resolvedPath: string | null = options.path ?? null;
  let tail: FileTail | null = resolvedPath ? new FileTail(resolvedPath, tailOptions) : null;
  let tailUnsubscribe: (() => void) | null = null;
  let discoverTimer: NodeJS.Timeout | undefined;
  let discovering = false;
  const listeners = new Set<() => void>();
  let cached:
    | {
        path: string;
        generation: number;
        unusable: TranscriptUnreadableReason | undefined;
        snapshot: TranscriptSnapshot;
      }
    | undefined;
  let incrementalState:
    | {
        path: string;
        generation: number;
        chainGen: number | undefined;
        state: S;
      }
    | undefined;
  let digestState: ChainDigestState | undefined;
  /**
   * Retained only for legacy non-incremental `parseSnapshot` callers that require the full line array.
   * Bounded by `maxBytes` (default 64 MiB) and `maxLines` (default 50,000), and cleared on reset,
   * missing, unusable, and `close()`. Never populated in `incremental` mode.
   */
  let bufferedLines: string[] = [];
  // Serialize overlapping `snapshot()` calls so `incrementalState`, `digestState`, `bufferedLines`,
  // and `cached` are never mutated concurrently across awaits.
  let reads: Promise<unknown> = Promise.resolve();

  const resetIncremental = () => {
    incrementalState = undefined;
    digestState = undefined;
  };

  const computeChainDigest = (
    path: string,
    chainIds: readonly string[],
    prefixPreserved: boolean,
  ): { digest: string; epoch: number } => {
    if (digestState && digestState.path === path && prefixPreserved && chainIds.length >= digestState.length) {
      if (chainIds.length === digestState.length) {
        return { digest: digestState.digest, epoch: digestState.epoch };
      }
      for (let i = digestState.length; i < chainIds.length; i++) {
        digestState.hash.update(chainIds[i]!);
        digestState.hash.update("\0");
      }
      digestState.length = chainIds.length;
      digestState.digest = digestState.hash.copy().digest("base64");
      return { digest: digestState.digest, epoch: digestState.epoch };
    }
    const hash = createHash("sha256");
    for (const id of chainIds) {
      hash.update(id);
      hash.update("\0");
    }
    const digest = hash.copy().digest("base64");
    const epoch = ++nextChainEpoch;
    digestState = { path, hash, length: chainIds.length, digest, epoch };
    return { digest, epoch };
  };

  const finalizeSnapshot = (
    path: string,
    generation: number,
    parsed: ParsedJsonlSnapshot,
    prefixPreserved: boolean,
  ): TranscriptSnapshot => {
    const { digest, epoch } = computeChainDigest(path, parsed.chainIds, prefixPreserved);
    const rev: DefaultRevision = {
      path,
      chainIds: parsed.chainIds,
      prefixDigest: digest,
      readerToken,
      chainEpoch: epoch,
    };
    const result: TranscriptSnapshot = {
      ...parsed,
      extendsPrevious:
        parsed.extendsPrevious ??
        ((previous) => {
          if (previous.chainIds.length === 0) return true;
          const earlier = revisions.get(previous);
          if (!earlier) return previous.chainIds.every((id, index) => parsed.chainIds[index] === id);
          if (earlier.path !== rev.path || parsed.chainIds.length < earlier.chainIds.length) return false;
          if (parsed.chainIds.length === earlier.chainIds.length) return earlier.prefixDigest === rev.prefixDigest;
          if (
            earlier.readerToken !== undefined &&
            earlier.readerToken === rev.readerToken &&
            earlier.chainEpoch !== undefined &&
            earlier.chainEpoch === rev.chainEpoch
          ) {
            return true;
          }
          return earlier.chainIds.every((id, index) => parsed.chainIds[index] === id);
        }),
    };
    revisions.set(result, rev);
    cached = { path, generation, unusable: undefined, snapshot: result };
    return result;
  };

  const notify = () => {
    if (!closed) for (const listener of listeners) listener();
  };

  const attachTail = (path: string) => {
    if (closed || tail) return;
    resolvedPath = path;
    tail = new FileTail(path, tailOptions);
    if (listeners.size > 0) {
      clearInterval(discoverTimer);
      discoverTimer = undefined;
      tailUnsubscribe = tail.subscribe(notify);
    }
  };

  const stopWatching = () => {
    tailUnsubscribe?.();
    tailUnsubscribe = null;
    clearInterval(discoverTimer);
    discoverTimer = undefined;
  };

  async function ensureTail(signal?: AbortSignal): Promise<FileTail | null> {
    signal?.throwIfAborted();
    if (tail) return tail;
    if (!options.resolvePath) return null;
    const found = await options.resolvePath(signal);
    signal?.throwIfAborted();
    if (closed) throw new Error("JSONL transcript reader is closed");
    if (found) attachTail(found);
    return tail;
  }

  async function readSnapshot(signal?: AbortSignal): Promise<TranscriptSnapshot> {
    signal?.throwIfAborted();
    if (closed) throw new Error("JSONL transcript reader is closed");
    const activeTail = await ensureTail(signal);
    if (!activeTail || !resolvedPath) return EMPTY_IDLE_SNAPSHOT;
    const currentPath = resolvedPath;

    if (options.incremental) {
      const inc = options.incremental;
      let sawReset = false;
      let consumerMutated = false;
      const prevChainGen = incrementalState?.path === currentPath ? incrementalState.chainGen : undefined;
      const prevCached = cached;
      let read: FileTailReadResult;
      try {
        read = await activeTail.read(
          {
            onReset(event) {
              consumerMutated = true;
              sawReset = true;
              cached = undefined;
              resetIncremental();
              if (event.exists && !event.unusable) {
                const state = inc.createState({ path: currentPath });
                incrementalState = {
                  path: currentPath,
                  generation: event.generation,
                  chainGen: undefined,
                  state,
                };
              }
            },
            onLines(batch, startLineIndex, { generation, updatedAt }) {
              consumerMutated = true;
              cached = undefined;
              if (!incrementalState || incrementalState.path !== currentPath || incrementalState.generation !== generation) {
                const state = inc.createState({ path: currentPath });
                incrementalState = {
                  path: currentPath,
                  generation,
                  chainGen: undefined,
                  state,
                };
                sawReset = true;
              }
              inc.fold(incrementalState.state, batch, startLineIndex, { updatedAt, path: currentPath });
            },
          },
          signal,
        );
      } catch (error) {
        if (consumerMutated) {
          resetIncremental();
          cached = undefined;
        }
        throw error;
      }
      if (!read.unchanged) cached = undefined;
      signal?.throwIfAborted();
      if (closed) throw new Error("JSONL transcript reader is closed");
      if (!read.exists) {
        cached = undefined;
        resetIncremental();
        return EMPTY_IDLE_SNAPSHOT;
      }
      const unusableReason: TranscriptUnreadableReason | undefined =
        read.unusable ?? (maxLines !== undefined && read.lineCount > maxLines ? "oversized" : undefined);
      if (unusableReason) {
        if (
          read.unchanged &&
          cached &&
          cached.path === currentPath &&
          cached.generation === read.generation &&
          cached.unusable === unusableReason
        ) {
          return cached.snapshot;
        }
        resetIncremental();
        // Too large (bytes, line length or line count) or unsafe to follow: say so, so the session never reads the empty
        // snapshot as a branched conversation.
        const unknown = emptySnapshot("unknown", read.updatedAt, unusableReason);
        cached = { path: currentPath, generation: read.generation, unusable: unusableReason, snapshot: unknown };
        return unknown;
      }
      if (
        read.unchanged &&
        cached &&
        cached.path === currentPath &&
        cached.generation === read.generation &&
        cached.unusable === undefined
      ) {
        return cached.snapshot;
      }
      const ctx = { updatedAt: read.updatedAt, path: currentPath };
      if (!incrementalState || incrementalState.path !== currentPath) {
        const state = inc.createState({ path: currentPath });
        incrementalState = {
          path: currentPath,
          generation: read.generation,
          chainGen: undefined,
          state,
        };
        sawReset = true;
      }
      const nextChainGen = inc.chainGeneration?.(incrementalState.state);
      incrementalState.chainGen = nextChainGen;
      const parsed = inc.toSnapshot(incrementalState.state, ctx);
      const prefixPreserved =
        !sawReset &&
        (nextChainGen !== undefined
          ? nextChainGen === prevChainGen
          : Boolean(
              prevCached &&
                prevCached.path === currentPath &&
                prevCached.unusable === undefined &&
                isPrefixOf(prevCached.snapshot.chainIds, parsed.chainIds),
            ));
      return finalizeSnapshot(currentPath, read.generation, parsed, prefixPreserved);
    }

    // Legacy `parseSnapshot` mode: accumulate bounded lines locally for callers without an incremental parser.
    let consumerMutated = false;
    const prevCached = cached;
    let read: FileTailReadResult;
    try {
      read = await activeTail.read(
        {
          onReset() {
            consumerMutated = true;
            cached = undefined;
            bufferedLines = [];
            digestState = undefined;
          },
          onLines(batch) {
            consumerMutated = true;
            cached = undefined;
            for (const line of batch) bufferedLines.push(line);
          },
        },
        signal,
      );
    } catch (error) {
      if (consumerMutated) {
        bufferedLines = [];
        digestState = undefined;
        cached = undefined;
      }
      throw error;
    }
    if (!read.unchanged) cached = undefined;
    signal?.throwIfAborted();
    if (closed) throw new Error("JSONL transcript reader is closed");
    if (!read.exists) {
      cached = undefined;
      bufferedLines = [];
      digestState = undefined;
      return EMPTY_IDLE_SNAPSHOT;
    }
    const unusableReason: TranscriptUnreadableReason | undefined =
      read.unusable ?? (maxLines !== undefined && read.lineCount > maxLines ? "oversized" : undefined);
    if (unusableReason) {
      if (
        read.unchanged &&
        cached &&
        cached.path === currentPath &&
        cached.generation === read.generation &&
        cached.unusable === unusableReason
      ) {
        return cached.snapshot;
      }
      bufferedLines = [];
      digestState = undefined;
      // Too large (bytes, line length or line count) or unsafe to follow: say so, so the session never reads the empty
      // snapshot as a branched conversation.
      const unknown = emptySnapshot("unknown", read.updatedAt, unusableReason);
      cached = { path: currentPath, generation: read.generation, unusable: unusableReason, snapshot: unknown };
      return unknown;
    }
    if (
      read.unchanged &&
      cached &&
      cached.path === currentPath &&
      cached.generation === read.generation &&
      cached.unusable === undefined
    ) {
      return cached.snapshot;
    }
    const ctx = { updatedAt: read.updatedAt, path: currentPath };
    const parsed = options.parseSnapshot!(bufferedLines, ctx);
    const prefixPreserved = Boolean(
      !read.reset &&
        prevCached &&
        prevCached.path === currentPath &&
        prevCached.generation === read.generation &&
        prevCached.unusable === undefined &&
        isPrefixOf(prevCached.snapshot.chainIds, parsed.chainIds),
    );
    return finalizeSnapshot(currentPath, read.generation, parsed, prefixPreserved);
  }

  async function snapshot(signal?: AbortSignal): Promise<TranscriptSnapshot> {
    signal?.throwIfAborted();
    const run = reads.then(() => readSnapshot(signal));
    reads = run.catch(() => {});
    return run;
  }

  return {
    snapshot,
    subscribe(listener) {
      if (closed) throw new Error("JSONL transcript reader is closed");
      listeners.add(listener);
      if (tail) {
        if (!tailUnsubscribe) tailUnsubscribe = tail.subscribe(notify);
      } else if (!discoverTimer) {
        discoverTimer = setInterval(() => {
          if (closed || !listeners.size || tail || discovering) return;
          discovering = true;
          void ensureTail()
            .then((found) => {
              if (found && !closed && listeners.size) notify();
            })
            .catch((err: unknown) => {
              if (closed) return;
              const errno = extractErrorCode(err);
              if (errno === "ENOENT") return;
              log.warn("transcript_discover_failed", { errno }, { key: `discover:${errno}` });
            })
            .finally(() => {
              discovering = false;
            });
        }, pollMs);
        discoverTimer.unref();
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) stopWatching();
      };
    },
    close() {
      closed = true;
      cached = undefined;
      bufferedLines = [];
      resetIncremental();
      listeners.clear();
      stopWatching();
      tail?.close();
      tail = null;
    },
  };
}
