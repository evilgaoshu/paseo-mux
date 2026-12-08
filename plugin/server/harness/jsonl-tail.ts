import { createHash } from "node:crypto";
import { FileTail, type FileTailSnapshot } from "../file-tail.js";
import type { TranscriptReader, TranscriptSnapshot } from "./types.js";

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
export function parseJsonlRecords(lines: readonly string[]): JsonlRecord[] {
  const out: JsonlRecord[] = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const raw = lines[lineIndex];
    if (!raw || !raw.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        out.push({ lineIndex, raw, value: parsed as Record<string, unknown> });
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

export interface OpenJsonlTranscriptOptions {
  /** Static transcript path, when known up front. Mutually exclusive with `resolvePath`. */
  path?: string;
  /**
   * Lazy path resolver for adapters whose transcript filename is only known once created on disk
   * (e.g., timestamped rollout files). Called until a non-null path is found, then cached and tailed.
   */
  resolvePath?: (signal?: AbortSignal) => Promise<string | null> | string | null;
  /** Parse complete lines into a `TranscriptSnapshot`. */
  parseSnapshot(lines: readonly string[], ctx: { updatedAt?: string; path: string }): ParsedJsonlSnapshot;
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
}

const revisions = new WeakMap<TranscriptSnapshot, DefaultRevision>();

function emptySnapshot(turnState: "idle" | "unknown", updatedAt?: string): TranscriptSnapshot {
  return {
    items: [],
    timestamps: {},
    chainHead: null,
    chainIds: [],
    turnState,
    ...(updatedAt ? { updatedAt } : {}),
    extendsPrevious: (previous) => previous.chainIds.length === 0,
  };
}

const EMPTY_IDLE_SNAPSHOT = emptySnapshot("idle");

function digestChain(chainIds: readonly string[]): string {
  const hash = createHash("sha256");
  for (const id of chainIds) {
    hash.update(id);
    hash.update("\0");
  }
  return hash.digest("base64");
}

/**
 * Adapter-neutral JSONL `TranscriptReader` built on `FileTail`.
 * - Tolerates missing files before turn 1 (returns an empty `"idle"` snapshot instead of failing).
 * - Supports lazy path discovery (`resolvePath`) for timestamped or lazily created transcripts.
 * - Caches parsed snapshots while `(path, lineCount, updatedAt)` is unchanged.
 */
export function openJsonlTranscript(options: OpenJsonlTranscriptOptions): TranscriptReader {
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

  let closed = false;
  let resolvedPath: string | null = options.path ?? null;
  let tail: FileTail | null = resolvedPath ? new FileTail(resolvedPath, tailOptions) : null;
  let tailUnsubscribe: (() => void) | null = null;
  let discoverTimer: NodeJS.Timeout | undefined;
  let discovering = false;
  const listeners = new Set<() => void>();
  let cached: { path: string; read: FileTailSnapshot; snapshot: TranscriptSnapshot } | undefined;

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
      return EMPTY_IDLE_SNAPSHOT;
    }
    if (read.unusable || read.lines.length > maxLines) {
      if (cached && cached.path === resolvedPath && cached.read === read) {
        return cached.snapshot;
      }
      const unknown = emptySnapshot("unknown", read.updatedAt);
      cached = { path: resolvedPath, read, snapshot: unknown };
      return unknown;
    }
    if (cached && cached.path === resolvedPath && cached.read === read) {
      return cached.snapshot;
    }
    const parsed = options.parseSnapshot(read.lines, { updatedAt: read.updatedAt, path: resolvedPath });
    const rev: DefaultRevision = {
      path: resolvedPath,
      chainIds: parsed.chainIds,
      prefixDigest: digestChain(parsed.chainIds),
    };
    const result: TranscriptSnapshot = {
      ...parsed,
      extendsPrevious: parsed.extendsPrevious ?? ((previous) => {
        if (previous.chainIds.length === 0) return true;
        const earlier = revisions.get(previous);
        if (!earlier) return previous.chainIds.every((id, index) => parsed.chainIds[index] === id);
        if (earlier.path !== rev.path || parsed.chainIds.length < earlier.chainIds.length) return false;
        if (parsed.chainIds.length === earlier.chainIds.length) return earlier.prefixDigest === rev.prefixDigest;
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
      listeners.clear();
      stopWatching();
      tail?.close();
      tail = null;
    },
  };
}
