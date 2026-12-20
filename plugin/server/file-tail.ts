import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { createLogger, extractErrorCode, hashShort } from "./log.js";
import { observability } from "./observability.js";
import { StatWatch, type StatPollResult, type StatWatchOptions } from "./stat-watch.js";

const log = createLogger("transcript");

type UnusableCause = "not_regular_file" | "max_bytes" | "unsafe_open" | "max_line_bytes" | "max_lines";

interface UnusableMeta {
  cause: UnusableCause;
  errno?: string;
  bytes?: number;
  lines?: number;
}

/** Default upper bound on file size for callers opting into full-file line buffering (64 MiB). */
export const DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024;
/** Default upper bound on a single line (or incomplete trailing line) in bytes (4 MiB). */
export const DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024;

const SAFE_OPEN_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);
const UNSAFE_OPEN_CODES = new Set(["ELOOP", "EMLINK", "EISDIR", "ENXIO"]);
const NEWLINE_BUF = Buffer.from([10]);
const READ_CHUNK_BYTES = 64 * 1024;
/** Bounded retries when a concurrent truncation causes EOF before the size observed at `fstat`. */
const MAX_SHORT_READ_RETRIES = 2;

export interface FileTailOptions {
  /** Fallback `lstat` poll while `fs.watch` cannot be relied on (default 2000ms); see {@link StatWatch}. */
  pollMs?: number;
  /** Watcher-health tuning and test seams for the fallback poll (idle interval, hot window, warm-up, fake watch/clock). */
  watch?: Pick<StatWatchOptions, "idleMs" | "hotMs" | "warmupMs" | "deps">;
  /** Optional upper bound on total file size in bytes (default unlimited for streaming consumption). */
  maxBytes?: number;
  /** Upper bound on a single line (or incomplete trailing line) in bytes (default 4 MiB). */
  maxLineBytes?: number;
  /** Optional upper bound on total completed lines (default unlimited for streaming consumption). */
  maxLines?: number;
  /** Optional cap on bytes read per `read()` call; when reached before EOF, `hasMore` is `true`. */
  maxBytesPerRead?: number;
}

export interface FileTailResetEvent {
  readonly generation: number;
  readonly exists: boolean;
  readonly updatedAt?: string;
  readonly unusable?: "unsafe" | "oversized";
}

export interface FileTailConsumer {
  onReset?(event: FileTailResetEvent): void;
  onLines?(
    lines: readonly string[],
    startLineIndex: number,
    meta: { generation: number; updatedAt?: string },
  ): void;
}

export interface FileTailReadResult {
  readonly exists: boolean;
  readonly updatedAt?: string;
  /**
   * Monotonic reset counter. Stays constant across pure appends and increments whenever the
   * tail resets (initial load, truncation, rotation/inode change, header mismatch, missing, or unusable).
   */
  readonly generation: number;
  readonly lineCount: number;
  readonly newLineCount: number;
  readonly reset: boolean;
  readonly unchanged: boolean;
  readonly hasMore: boolean;
  /**
   * Set when the path exists on disk but cannot be tailed safely:
   * - `"unsafe"`: symlink, FIFO, device, directory, or other non-regular file
   * - `"oversized"`: file exceeds `maxBytes`, a line exceeds `maxLineBytes`, or lines exceed `maxLines`
   */
  readonly unusable?: "unsafe" | "oversized";
}

export interface FileTailDelta extends FileTailReadResult {
  readonly lines: readonly string[];
  readonly startLineIndex: number;
}

/**
 * Coarse filesystem timestamps can leave size, mtime and ctime unchanged across a same-tick rewrite.
 * Like git's racily-clean check, only trust a matching stat without opening the file once the last
 * observed mtime was safely in the past when we read it.
 */
const RACY_WINDOW_MS = 2000;
function isRacy(mtimeMs: number): boolean {
  return !Number.isFinite(mtimeMs) || Date.now() - mtimeMs < RACY_WINDOW_MS;
}

/** Incremental streaming line tailer with bounded read buffers and zero raw-line retention. */
export class FileTail {
  private partial: Buffer = Buffer.alloc(0);
  private header: Buffer = Buffer.alloc(0);
  private offset = 0;
  private fileSize = 0;
  private lineCount = 0;
  private identity = "";
  private modifiedNs = 0n;
  private changedNs = 0n;
  private exists = false;
  private hasObservedMissing = false;
  private generation = 0;
  private unusable: "unsafe" | "oversized" | null = null;
  private cachedRacy = false;
  private hasMore = false;
  private cachedUnchanged: FileTailReadResult | null = null;
  private observedStatKey: string | null = null;
  private polling = false;
  private closed = false;
  private reads: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private readonly statWatch: StatWatch;
  private readonly pollMs: number;
  private readonly maxBytes?: number;
  private readonly maxLineBytes: number;
  private readonly maxLines?: number;
  private readonly maxBytesPerRead?: number;
  private readonly fileHash: string;

  constructor(private readonly path: string, options: FileTailOptions = {}) {
    this.fileHash = hashShort(path);
    this.pollMs = options.pollMs ?? 2000;
    this.maxBytes = options.maxBytes;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.maxLines = options.maxLines;
    this.maxBytesPerRead = options.maxBytesPerRead;
    if (!Number.isFinite(this.pollMs) || this.pollMs <= 0) throw new Error("pollMs must be positive");
    if (this.maxBytes !== undefined && (!Number.isFinite(this.maxBytes) || this.maxBytes <= 0)) {
      throw new Error("maxBytes must be positive");
    }
    if (!Number.isFinite(this.maxLineBytes) || this.maxLineBytes <= 0) throw new Error("maxLineBytes must be positive");
    if (this.maxLines !== undefined && (!Number.isFinite(this.maxLines) || this.maxLines <= 0)) {
      throw new Error("maxLines must be positive");
    }
    if (this.maxBytesPerRead !== undefined && (!Number.isFinite(this.maxBytesPerRead) || this.maxBytesPerRead <= 0)) {
      throw new Error("maxBytesPerRead must be positive");
    }
    this.statWatch = new StatWatch({
      ...options.watch,
      path: this.path,
      fastMs: this.pollMs,
      notify: () => this.notify(),
      poll: () => this.pollStatAndNotify(),
    });
  }

  /** Current fallback poll interval in ms (0 while nobody is subscribed). */
  get pollIntervalMs(): number {
    return this.statWatch.pollIntervalMs;
  }

  async read(consumer?: FileTailConsumer, signal?: AbortSignal): Promise<FileTailReadResult> {
    signal?.throwIfAborted();
    const run = this.reads.then(() => this.refresh(consumer, signal));
    this.reads = run.catch(() => {});
    return run;
  }

  async readDelta(signal?: AbortSignal): Promise<FileTailDelta> {
    const lines: string[] = [];
    let startLineIndex: number | undefined;
    const result = await this.read(
      {
        onReset() {
          lines.length = 0;
          startLineIndex = undefined;
        },
        onLines(batch, batchStart) {
          if (startLineIndex === undefined) startLineIndex = batchStart;
          for (const line of batch) lines.push(line);
        },
      },
      signal,
    );
    return {
      ...result,
      lines,
      startLineIndex: startLineIndex ?? result.lineCount,
    };
  }

  subscribe(listener: () => void): () => void {
    if (this.closed) throw new Error("File tail is closed");
    this.listeners.add(listener);
    this.statWatch.start();
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) this.statWatch.stop();
    };
  }

  close(): void {
    this.closed = true;
    this.partial = Buffer.alloc(0);
    this.header = Buffer.alloc(0);
    this.cachedUnchanged = null;
    this.observedStatKey = null;
    this.listeners.clear();
    this.statWatch.stop();
  }

  private notify(): void {
    if (!this.closed) for (const listener of this.listeners) listener();
  }

  private async pollStatAndNotify(): Promise<StatPollResult | undefined> {
    if (this.closed || !this.listeners.size || this.polling) return undefined;
    this.polling = true;
    try {
      const st = await lstat(this.path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
        log.debug(
          "transcript_stat_failed",
          { errno: extractErrorCode(error), fileHash: this.fileHash },
          { key: `stat:${this.fileHash}` },
        );
        return undefined;
      });
      if (this.closed || !this.listeners.size || st === undefined) return undefined;
      const key = st ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` : "missing";
      const missing = key === "missing";
      if (this.observedStatKey === null) {
        this.observedStatKey = key;
        if (!missing) this.notify();
        return { changed: false, missing };
      }
      if (key !== this.observedStatKey) {
        this.observedStatKey = key;
        this.notify();
        return { changed: true, missing };
      }
      return { changed: false, missing };
    } finally {
      this.polling = false;
    }
  }

  private resetCursor(): void {
    this.generation++;
    this.partial = Buffer.alloc(0);
    this.header = Buffer.alloc(0);
    this.offset = 0;
    this.lineCount = 0;
    this.hasMore = false;
  }

  private invalidateState(): void {
    this.resetCursor();
    this.exists = false;
    this.hasObservedMissing = false;
    this.unusable = null;
    this.fileSize = 0;
    this.identity = "";
    this.modifiedNs = 0n;
    this.changedNs = 0n;
    this.cachedRacy = false;
    this.cachedUnchanged = null;
    this.observedStatKey = null;
  }

  private markMissing(consumer?: FileTailConsumer): FileTailReadResult {
    if (!this.exists && this.hasObservedMissing && this.cachedUnchanged) {
      this.observedStatKey = "missing";
      return this.cachedUnchanged;
    }
    this.resetCursor();
    this.exists = false;
    this.hasObservedMissing = true;
    this.unusable = null;
    this.fileSize = 0;
    this.identity = "";
    this.modifiedNs = 0n;
    this.changedNs = 0n;
    this.cachedRacy = false;
    this.observedStatKey = "missing";
    this.cachedUnchanged = {
      exists: false,
      generation: this.generation,
      lineCount: 0,
      newLineCount: 0,
      reset: false,
      unchanged: true,
      hasMore: false,
    };
    try {
      consumer?.onReset?.({ generation: this.generation, exists: false });
    } catch (error) {
      this.invalidateState();
      throw error;
    }
    return {
      exists: false,
      generation: this.generation,
      lineCount: 0,
      newLineCount: 0,
      reset: true,
      unchanged: false,
      hasMore: false,
    };
  }

  private logReadError(phase: "stat" | "open" | "read", error: unknown, signal?: AbortSignal): void {
    if (this.closed || signal?.aborted || (error instanceof Error && error.name === "AbortError")) return;
    const errno = extractErrorCode(error);
    log.warn(
      "transcript_read_failed",
      { phase, errno, fileHash: this.fileHash },
      { key: `read_failed:${this.fileHash}:${phase}:${errno}` },
    );
  }

  private recordUnusableTransition(reason: "unsafe" | "oversized", meta: UnusableMeta): void {
    observability.recordTranscriptEvent(reason);
    log.warn(
      "transcript_unusable",
      {
        reason,
        cause: meta.cause,
        errno: meta.errno,
        bytes: meta.bytes,
        lines: meta.lines,
        fileHash: this.fileHash,
      },
      { key: `unusable:${this.fileHash}:${reason}:${meta.cause}` },
    );
  }

  private markUnusable(
    reason: "unsafe" | "oversized",
    meta: UnusableMeta,
    identity: string,
    size: number,
    modifiedNs: bigint,
    changedNs: bigint,
    mtimeMs: number,
    updatedAt: string,
    statKey: string,
    header: Buffer = Buffer.alloc(0),
    consumer?: FileTailConsumer,
  ): FileTailReadResult {
    if (
      this.exists &&
      this.unusable === reason &&
      this.cachedUnchanged &&
      this.identity === identity &&
      this.fileSize === size &&
      this.modifiedNs === modifiedNs &&
      this.changedNs === changedNs
    ) {
      this.cachedRacy = isRacy(mtimeMs);
      this.observedStatKey = statKey;
      return this.cachedUnchanged;
    }
    const transitioning = this.unusable !== reason;
    this.resetCursor();
    this.header = header;
    this.exists = true;
    this.hasObservedMissing = false;
    this.unusable = reason;
    this.identity = identity;
    this.fileSize = size;
    this.modifiedNs = modifiedNs;
    this.changedNs = changedNs;
    this.cachedRacy = isRacy(mtimeMs);
    this.observedStatKey = statKey;
    this.cachedUnchanged = {
      exists: true,
      updatedAt,
      generation: this.generation,
      lineCount: 0,
      newLineCount: 0,
      reset: false,
      unchanged: true,
      hasMore: false,
      unusable: reason,
    };
    try {
      consumer?.onReset?.({ generation: this.generation, exists: true, updatedAt, unusable: reason });
    } catch (error) {
      this.invalidateState();
      throw error;
    }
    if (transitioning) {
      this.recordUnusableTransition(reason, meta);
    }
    return {
      exists: true,
      updatedAt,
      generation: this.generation,
      lineCount: 0,
      newLineCount: 0,
      reset: true,
      unchanged: false,
      hasMore: false,
      unusable: reason,
    };
  }

  private async refresh(consumer?: FileTailConsumer, signal?: AbortSignal): Promise<FileTailReadResult> {
    for (let attempt = 0; ; attempt++) {
      const outcome = await this.refreshOnce(consumer, signal);
      if (outcome !== "short_read") return outcome;
      if (attempt >= MAX_SHORT_READ_RETRIES) {
        const error = Object.assign(new Error("Transcript file was truncated concurrently while reading"), {
          code: "EAGAIN",
        });
        this.logReadError("read", error, signal);
        throw error;
      }
    }
  }

  private async refreshOnce(
    consumer?: FileTailConsumer,
    signal?: AbortSignal,
  ): Promise<FileTailReadResult | "short_read"> {
    signal?.throwIfAborted();
    if (this.closed) throw new Error("File tail is closed");
    const preStat = await lstat(this.path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      this.logReadError("stat", error, signal);
      throw error;
    });
    signal?.throwIfAborted();
    if (this.closed) throw new Error("File tail is closed");
    if (!preStat) return this.markMissing(consumer);
    const preIdentity = `${preStat.dev}:${preStat.ino}`;
    const preSize = Number(preStat.size);
    const preKey = `${preIdentity}:${preStat.size}:${preStat.mtimeNs}:${preStat.ctimeNs}`;
    const preMtimeMs = preStat.mtime.getTime();
    const preUpdatedAt = preStat.mtime.toISOString();
    if (!preStat.isFile()) {
      return this.markUnusable(
        "unsafe",
        { cause: "not_regular_file", bytes: preSize },
        preIdentity,
        preSize,
        preStat.mtimeNs,
        preStat.ctimeNs,
        preMtimeMs,
        preUpdatedAt,
        preKey,
        Buffer.alloc(0),
        consumer,
      );
    }
    if (this.maxBytes !== undefined && preStat.size > BigInt(this.maxBytes)) {
      return this.markUnusable(
        "oversized",
        { cause: "max_bytes", bytes: preSize },
        preIdentity,
        preSize,
        preStat.mtimeNs,
        preStat.ctimeNs,
        preMtimeMs,
        preUpdatedAt,
        preKey,
        Buffer.alloc(0),
        consumer,
      );
    }
    if (
      this.exists &&
      this.cachedUnchanged &&
      !this.cachedRacy &&
      !this.hasMore &&
      this.identity === preIdentity &&
      preSize === this.fileSize &&
      preStat.mtimeNs === this.modifiedNs &&
      preStat.ctimeNs === this.changedNs
    ) {
      this.observedStatKey = preKey;
      return this.cachedUnchanged;
    }
    let openUnsafe = false;
    let openUnsafeErrno: string | undefined;
    const file = await open(this.path, SAFE_OPEN_FLAGS).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      if (error.code && UNSAFE_OPEN_CODES.has(error.code)) {
        openUnsafe = true;
        openUnsafeErrno = extractErrorCode(error);
        return null;
      }
      this.logReadError("open", error, signal);
      throw error;
    });
    if (openUnsafe) {
      signal?.throwIfAborted();
      if (this.closed) throw new Error("File tail is closed");
      const transitioning = this.unusable !== "unsafe";
      this.resetCursor();
      this.exists = true;
      this.hasObservedMissing = false;
      this.unusable = "unsafe";
      this.fileSize = 0;
      this.identity = "";
      this.modifiedNs = 0n;
      this.changedNs = 0n;
      this.cachedRacy = true;
      this.observedStatKey = null;
      this.cachedUnchanged = null;
      try {
        consumer?.onReset?.({ generation: this.generation, exists: true, unusable: "unsafe" });
      } catch (error) {
        this.invalidateState();
        throw error;
      }
      if (transitioning) {
        this.recordUnusableTransition("unsafe", { cause: "unsafe_open", errno: openUnsafeErrno });
      }
      return {
        exists: true,
        generation: this.generation,
        lineCount: 0,
        newLineCount: 0,
        reset: true,
        unchanged: false,
        hasMore: false,
        unusable: "unsafe",
      };
    }
    if (!file) {
      signal?.throwIfAborted();
      if (this.closed) throw new Error("File tail is closed");
      return this.markMissing(consumer);
    }
    try {
      signal?.throwIfAborted();
      if (this.closed) throw new Error("File tail is closed");
      const fileStat = await file.stat({ bigint: true }).catch((error: unknown) => {
        this.logReadError("stat", error, signal);
        throw error;
      });
      signal?.throwIfAborted();
      if (this.closed) throw new Error("File tail is closed");
      const identity = `${fileStat.dev}:${fileStat.ino}`;
      const size = Number(fileStat.size);
      const statKey = `${identity}:${fileStat.size}:${fileStat.mtimeNs}:${fileStat.ctimeNs}`;
      const mtimeMs = fileStat.mtime.getTime();
      const updatedAt = fileStat.mtime.toISOString();
      if (!fileStat.isFile()) {
        return this.markUnusable(
          "unsafe",
          { cause: "not_regular_file", bytes: size },
          identity,
          size,
          fileStat.mtimeNs,
          fileStat.ctimeNs,
          mtimeMs,
          updatedAt,
          statKey,
          Buffer.alloc(0),
          consumer,
        );
      }
      if (this.maxBytes !== undefined && fileStat.size > BigInt(this.maxBytes)) {
        return this.markUnusable(
          "oversized",
          { cause: "max_bytes", bytes: size },
          identity,
          size,
          fileStat.mtimeNs,
          fileStat.ctimeNs,
          mtimeMs,
          updatedAt,
          statKey,
          Buffer.alloc(0),
          consumer,
        );
      }
      // Sticky oversized: keep the first line so later appends, which can only keep it over, are recognised cheaply.
      if (this.exists && this.unusable === "oversized" && this.header.length && this.identity === identity && size >= this.fileSize) {
        signal?.throwIfAborted();
        const prefix = Buffer.alloc(this.header.length);
        const { bytesRead } = await file.read(prefix, 0, prefix.length, 0).catch((error: unknown) => {
          this.logReadError("read", error, signal);
          throw error;
        });
        signal?.throwIfAborted();
        if (bytesRead === prefix.length && prefix.equals(this.header)) {
          if (this.closed) throw new Error("File tail is closed");
          return this.markUnusable(
            "oversized",
            { cause: "max_line_bytes", bytes: size },
            identity,
            size,
            fileStat.mtimeNs,
            fileStat.ctimeNs,
            mtimeMs,
            updatedAt,
            statKey,
            this.header,
            consumer,
          );
        }
      }
      const unchangedStat =
        !this.hasMore &&
        this.exists &&
        this.unusable === null &&
        this.identity === identity &&
        size === this.fileSize &&
        fileStat.mtimeNs === this.modifiedNs &&
        fileStat.ctimeNs === this.changedNs;
      let reset =
        !this.exists ||
        this.unusable !== null ||
        this.identity !== identity ||
        size < this.fileSize ||
        size < this.offset;
      if (
        !reset &&
        size === this.fileSize &&
        (fileStat.mtimeNs !== this.modifiedNs || fileStat.ctimeNs !== this.changedNs)
      ) {
        reset = true;
      }
      if (!reset && this.header.length) {
        const prefix = Buffer.alloc(this.header.length);
        let prefixRead = 0;
        while (prefixRead < prefix.length) {
          signal?.throwIfAborted();
          const { bytesRead } = await file
            .read(prefix, prefixRead, prefix.length - prefixRead, prefixRead)
            .catch((error: unknown) => {
              this.logReadError("read", error, signal);
              throw error;
            });
          if (!bytesRead) break;
          prefixRead += bytesRead;
        }
        signal?.throwIfAborted();
        if (prefixRead < prefix.length) {
          // Concurrent truncation shrank the file below the size observed at `fstat`: retry cleanly instead of
          // emitting a torn reset or empty snapshot.
          this.cachedRacy = true;
          this.observedStatKey = null;
          this.cachedUnchanged = null;
          return "short_read";
        }
        reset = !prefix.equals(this.header);
      }
      if (!reset && unchangedStat && this.cachedUnchanged) {
        if (this.closed) throw new Error("File tail is closed");
        this.cachedRacy = isRacy(mtimeMs);
        this.observedStatKey = statKey;
        return this.cachedUnchanged;
      }

      let readOffset = reset ? 0 : this.offset;
      let partial = reset ? Buffer.alloc(0) : this.partial;
      let header = reset ? Buffer.alloc(0) : this.header;
      let lineCount = reset ? 0 : this.lineCount;
      let pendingReset = reset;
      let newLineCount = 0;
      let shortRead = false;
      let dirty = false;

      const oversized = (cause: "max_line_bytes" | "max_lines", lines: number) =>
        this.markUnusable(
          "oversized",
          { cause, bytes: size, lines },
          identity,
          size,
          fileStat.mtimeNs,
          fileStat.ctimeNs,
          mtimeMs,
          updatedAt,
          statKey,
          header,
          consumer,
        );

      const readEnd =
        this.maxBytesPerRead !== undefined
          ? Math.min(size, readOffset + Math.max(1, Math.floor(this.maxBytesPerRead)))
          : size;

      try {
        if (readOffset < readEnd) {
          const buffer = Buffer.alloc(Math.min(READ_CHUNK_BYTES, readEnd - readOffset));
          // Bound this refresh to the size observed at open (and optional maxBytesPerRead); concurrent appends are read next time.
          while (readOffset < readEnd) {
            signal?.throwIfAborted();
            if (this.closed) throw new Error("File tail is closed");
            const { bytesRead } = await file
              .read(buffer, 0, Math.min(buffer.length, readEnd - readOffset), readOffset)
              .catch((error: unknown) => {
                this.logReadError("read", error, signal);
                throw error;
              });
            signal?.throwIfAborted();
            if (this.closed) throw new Error("File tail is closed");
            if (!bytesRead) {
              shortRead = true;
              break;
            }
            readOffset += bytesRead;
            const chunk = buffer.subarray(0, bytesRead);
            const firstNl = chunk.indexOf(10);
            if (firstNl === -1) {
              if (partial.length + chunk.length > this.maxLineBytes) {
                return oversized("max_line_bytes", lineCount);
              }
              partial = partial.length ? Buffer.concat([partial, chunk]) : Buffer.from(chunk);
              continue;
            }
            if (partial.length + firstNl > this.maxLineBytes) {
              return oversized("max_line_bytes", lineCount);
            }
            if (this.maxLines !== undefined && lineCount >= this.maxLines) {
              return oversized("max_lines", lineCount);
            }
            const batch: string[] = [];
            const batchStart = lineCount;
            const firstBuf = partial.length
              ? Buffer.concat([partial, chunk.subarray(0, firstNl)])
              : chunk.subarray(0, firstNl);
            if (!header.length) header = Buffer.concat([firstBuf, NEWLINE_BUF]);
            batch.push(firstBuf.toString("utf8").replace(/\r$/, ""));
            lineCount++;
            let start = firstNl + 1;
            for (let end = chunk.indexOf(10, start); end !== -1; end = chunk.indexOf(10, start)) {
              if (end - start > this.maxLineBytes) {
                return oversized("max_line_bytes", lineCount);
              }
              if (this.maxLines !== undefined && lineCount >= this.maxLines) {
                return oversized("max_lines", lineCount);
              }
              batch.push(chunk.subarray(start, end).toString("utf8").replace(/\r$/, ""));
              lineCount++;
              start = end + 1;
            }
            const remainder = chunk.subarray(start);
            if (remainder.length > this.maxLineBytes) {
              return oversized("max_line_bytes", lineCount);
            }
            partial = remainder.length ? Buffer.from(remainder) : Buffer.alloc(0);

            if (pendingReset) {
              this.resetCursor();
              this.exists = true;
              this.hasObservedMissing = false;
              this.unusable = null;
              this.cachedUnchanged = null;
              pendingReset = false;
              dirty = true;
              consumer?.onReset?.({ generation: this.generation, exists: true, updatedAt });
            }
            dirty = true;
            this.offset = readOffset;
            this.partial = partial;
            this.header = header;
            this.lineCount = lineCount;
            newLineCount += batch.length;
            consumer?.onLines?.(batch, batchStart, { generation: this.generation, updatedAt });
          }
        }

        signal?.throwIfAborted();
        if (this.closed) throw new Error("File tail is closed");
        if (shortRead) {
          if (dirty) {
            this.invalidateState();
          } else {
            this.cachedRacy = true;
            this.observedStatKey = null;
            this.cachedUnchanged = null;
          }
          return "short_read";
        }
        if (pendingReset) {
          this.resetCursor();
          this.exists = true;
          this.hasObservedMissing = false;
          this.unusable = null;
          this.cachedUnchanged = null;
          pendingReset = false;
          dirty = true;
          consumer?.onReset?.({ generation: this.generation, exists: true, updatedAt });
        }
        this.offset = readOffset;
        this.partial = partial;
        this.header = header;
        this.lineCount = lineCount;
        this.identity = identity;
        this.exists = true;
        this.hasObservedMissing = false;
        this.unusable = null;
        this.modifiedNs = fileStat.mtimeNs;
        this.changedNs = fileStat.ctimeNs;
        this.fileSize = size;
        this.cachedRacy = isRacy(mtimeMs);
        this.observedStatKey = statKey;
        this.hasMore = this.offset < size;
        this.cachedUnchanged = this.hasMore
          ? null
          : {
              exists: true,
              updatedAt,
              generation: this.generation,
              lineCount: this.lineCount,
              newLineCount: 0,
              reset: false,
              unchanged: true,
              hasMore: false,
            };
        return {
          exists: true,
          updatedAt,
          generation: this.generation,
          lineCount: this.lineCount,
          newLineCount,
          reset,
          unchanged: false,
          hasMore: this.hasMore,
        };
      } catch (error) {
        if (dirty) this.invalidateState();
        throw error;
      }
    } finally {
      await file.close();
    }
  }
}
