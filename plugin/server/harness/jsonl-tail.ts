import { createHash, type Hash } from "node:crypto";
import { FileTail, type FileTailSnapshot } from "../file-tail.js";
import type { TranscriptReader, TranscriptSnapshot, TranscriptUnreadableReason } from "./types.js";

/** Maximum lines read from a single JSONL transcript before treating it as unknown. */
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
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw || !raw.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        out.push({ lineIndex: startLineIndex + i, raw, value: parsed as Record<string, unknown> });
      }
    } catch {
      // Partial or malformed line: ignore until complete.
    }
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
  /** Incremental parser that folds only newly appended lines while `FileTail` generation is unchanged. */
  incremental?: IncrementalJsonlParser<S>;
  /** Poll interval in ms for `FileTail` and lazy path discovery (default 2000). */
  pollMs?: number;
  /** Upper bound on lines retained before returning an `"unknown"` snapshot (default 50,000). */
  maxLines?: number;
  /** Upper bound on total file size in bytes before returning `"unknown"` (default 64 MiB). */
  maxBytes?: number;
  /** Upper bound on a single line in bytes before returning `"unknown"` (default 4 MiB). */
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
 * Adapter-neutral JSONL `TranscriptReader` built on `FileTail`.
 * - Tolerates missing files before turn 1 (returns an empty `"idle"` snapshot instead of failing).
 * - Supports lazy path discovery (`resolvePath`) for timestamped or lazily created transcripts.
 * - Caches parsed snapshots while `(path, FileTailSnapshot)` is unchanged.
 * - Supports incremental `fold(state, newLines)` and incremental SHA-256 chain digests across pure appends.
 */
export function openJsonlTranscript<S = unknown>(options: OpenJsonlTranscriptOptions<S>): TranscriptReader {
  const pollMs = options.pollMs ?? 2000;
  const maxLines = options.maxLines ?? DEFAULT_MAX_JSONL_LINES;
  const tailOptions = {
    pollMs,
    maxLines,
    ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    ...(options.maxLineBytes !== undefined ? { maxLineBytes: options.maxLineBytes } : {}),
  };
  if (!options.path && !options.resolvePath) {
    throw new Error("openJsonlTranscript requires either path or resolvePath");
  }
  if (!options.incremental && !options.parseSnapshot) {
    throw new Error("openJsonlTranscript requires either incremental or parseSnapshot");
  }

  const readerToken = {};
  let nextChainEpoch = 0;
  let closed = false;
  let resolvedPath: string | null = options.path ?? null;
  let tail: FileTail | null = resolvedPath ? new FileTail(resolvedPath, tailOptions) : null;
  let tailUnsubscribe: (() => void) | null = null;
  let discoverTimer: NodeJS.Timeout | undefined;
  let discovering = false;
  const listeners = new Set<() => void>();
  let cached: { path: string; read: FileTailSnapshot; snapshot: TranscriptSnapshot } | undefined;
  let incrementalState:
    | {
        path: string;
        generation: number;
        lineCount: number;
        chainGen: number | undefined;
        state: S;
      }
    | undefined;
  let digestState: ChainDigestState | undefined;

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

  async function snapshot(signal?: AbortSignal): Promise<TranscriptSnapshot> {
    signal?.throwIfAborted();
    if (closed) throw new Error("JSONL transcript reader is closed");
    const activeTail = await ensureTail(signal);
    if (!activeTail || !resolvedPath) return EMPTY_IDLE_SNAPSHOT;
    const read = await activeTail.snapshot();
    signal?.throwIfAborted();
    if (closed) throw new Error("JSONL transcript reader is closed");
    if (!read.exists) {
      cached = undefined;
      resetIncremental();
      return EMPTY_IDLE_SNAPSHOT;
    }
    if (read.unusable || read.lines.length > maxLines) {
      if (cached && cached.path === resolvedPath && cached.read === read) {
        return cached.snapshot;
      }
      resetIncremental();
      // Too large (bytes, line length or line count) or unsafe to follow: say so, so the session never reads the empty
      // snapshot as a branched conversation.
      const unknown = emptySnapshot("unknown", read.updatedAt, read.unusable ?? "oversized");
      cached = { path: resolvedPath, read, snapshot: unknown };
      return unknown;
    }
    if (cached && cached.path === resolvedPath && cached.read === read) {
      return cached.snapshot;
    }
    const ctx = { updatedAt: read.updatedAt, path: resolvedPath };
    let parsed: ParsedJsonlSnapshot;
    let prefixPreserved = false;
    if (options.incremental) {
      const inc = options.incremental;
      const isAppend =
        incrementalState !== undefined &&
        incrementalState.path === resolvedPath &&
        incrementalState.generation === read.generation &&
        read.lines.length >= incrementalState.lineCount;
      try {
        if (isAppend) {
          const prev = incrementalState!;
          const startLineIndex = prev.lineCount;
          if (read.lines.length > startLineIndex) {
            const newLines = read.lines.slice(startLineIndex);
            inc.fold(prev.state, newLines, startLineIndex, ctx);
            prev.lineCount = read.lines.length;
          }
          const prevChainGen = prev.chainGen;
          const nextChainGen = inc.chainGeneration?.(prev.state);
          prev.chainGen = nextChainGen;
          parsed = inc.toSnapshot(prev.state, ctx);
          prefixPreserved =
            nextChainGen !== undefined
              ? nextChainGen === prevChainGen
              : Boolean(cached && cached.path === resolvedPath && isPrefixOf(cached.snapshot.chainIds, parsed.chainIds));
        } else {
          const state = inc.createState({ path: resolvedPath });
          if (read.lines.length > 0) {
            inc.fold(state, read.lines, 0, ctx);
          }
          const nextChainGen = inc.chainGeneration?.(state);
          incrementalState = {
            path: resolvedPath,
            generation: read.generation,
            lineCount: read.lines.length,
            chainGen: nextChainGen,
            state,
          };
          parsed = inc.toSnapshot(state, ctx);
          prefixPreserved = false;
        }
      } catch (error) {
        resetIncremental();
        throw error;
      }
    } else {
      parsed = options.parseSnapshot!(read.lines, ctx);
      prefixPreserved = Boolean(
        cached &&
          cached.path === resolvedPath &&
          cached.read.generation === read.generation &&
          isPrefixOf(cached.snapshot.chainIds, parsed.chainIds),
      );
    }
    const { digest, epoch } = computeChainDigest(resolvedPath, parsed.chainIds, prefixPreserved);
    const rev: DefaultRevision = {
      path: resolvedPath,
      chainIds: parsed.chainIds,
      prefixDigest: digest,
      readerToken,
      chainEpoch: epoch,
    };
    const result: TranscriptSnapshot = {
      ...parsed,
      extendsPrevious: parsed.extendsPrevious ?? ((previous) => {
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
    cached = { path: resolvedPath, read, snapshot: result };
    return result;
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
            .catch(() => {})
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
      resetIncremental();
      listeners.clear();
      stopWatching();
      tail?.close();
      tail = null;
    },
  };
}
