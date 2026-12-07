import { watch, type FSWatcher } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";

export interface FileTailSnapshot {
  lines: readonly string[];
  updatedAt?: string;
  exists: boolean;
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

/** Complete-line snapshots with incremental append reads and bounded read buffers. */
export class FileTail {
  private lines: string[] = [];
  private partial = Buffer.alloc(0);
  private header = Buffer.alloc(0);
  private offset = 0;
  private identity = "";
  private modifiedNs = 0n;
  private changedNs = 0n;
  private exists = false;
  private cachedRacy = false;
  private cachedSnapshot: FileTailSnapshot | null = null;
  private observedStatKey: string | null = null;
  private polling = false;
  private closed = false;
  private reads: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private watcher?: FSWatcher;
  private timer?: NodeJS.Timeout;
  private readonly pollMs: number;

  constructor(private readonly path: string, options: { pollMs?: number } = {}) {
    this.pollMs = options.pollMs ?? 2000;
    if (!Number.isFinite(this.pollMs) || this.pollMs <= 0) throw new Error("pollMs must be positive");
  }

  snapshot(): Promise<FileTailSnapshot> {
    const read = this.reads.then(() => this.refresh());
    this.reads = read.catch(() => {});
    return read;
  }

  subscribe(listener: () => void): () => void {
    if (this.closed) throw new Error("File tail is closed");
    this.listeners.add(listener);
    if (!this.timer) {
      this.ensureWatcher();
      this.timer = setInterval(() => {
        const hadWatcher = Boolean(this.watcher);
        this.ensureWatcher();
        if (!hadWatcher && this.watcher) {
          this.notify();
          return;
        }
        void this.pollStatAndNotify();
      }, this.pollMs);
      this.timer.unref();
    }
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) this.stopWatching();
    };
  }

  close(): void {
    this.closed = true;
    this.cachedSnapshot = null;
    this.observedStatKey = null;
    this.listeners.clear();
    this.stopWatching();
  }

  private notify(): void {
    if (!this.closed) for (const listener of this.listeners) listener();
  }

  private async pollStatAndNotify(): Promise<void> {
    if (this.closed || !this.listeners.size || this.polling) return;
    this.polling = true;
    try {
      const st = await stat(this.path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        return undefined;
      });
      if (this.closed || !this.listeners.size || st === undefined) return;
      const key = st ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` : "missing";
      if (this.observedStatKey === null) {
        this.observedStatKey = key;
        if (key !== "missing") this.notify();
        return;
      }
      if (key !== this.observedStatKey) {
        this.observedStatKey = key;
        this.notify();
      }
    } finally {
      this.polling = false;
    }
  }

  private ensureWatcher(): void {
    if (this.closed || this.watcher) return;
    try {
      this.watcher = watch(dirname(this.path), { persistent: false }, (_event, file) => {
        if (!file || file.toString() === basename(this.path)) this.notify();
      });
      this.watcher.on("error", () => {
        this.watcher?.close();
        this.watcher = undefined;
      });
    } catch {
      // Polling remains active when the parent is absent or this filesystem cannot watch.
    }
  }

  private stopWatching(): void {
    this.watcher?.close();
    this.watcher = undefined;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private reset(): void {
    this.lines = [];
    this.partial = Buffer.alloc(0);
    this.header = Buffer.alloc(0);
    this.offset = 0;
  }

  private markMissing(): FileTailSnapshot {
    if (!this.exists && this.cachedSnapshot) {
      this.observedStatKey = "missing";
      return this.cachedSnapshot;
    }
    this.reset();
    this.exists = false;
    this.identity = "";
    this.modifiedNs = 0n;
    this.changedNs = 0n;
    this.cachedRacy = false;
    this.observedStatKey = "missing";
    this.cachedSnapshot = { lines: [], exists: false };
    return this.cachedSnapshot;
  }

  private async refresh(): Promise<FileTailSnapshot> {
    if (this.closed) throw new Error("File tail is closed");
    const preStat = await stat(this.path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (this.closed) throw new Error("File tail is closed");
    if (!preStat) return this.markMissing();
    const preIdentity = `${preStat.dev}:${preStat.ino}`;
    const preSize = Number(preStat.size);
    const preKey = `${preIdentity}:${preSize}:${preStat.mtimeNs}:${preStat.ctimeNs}`;
    if (
      this.exists &&
      this.cachedSnapshot &&
      !this.cachedRacy &&
      this.identity === preIdentity &&
      preSize === this.offset &&
      preStat.mtimeNs === this.modifiedNs &&
      preStat.ctimeNs === this.changedNs
    ) {
      this.observedStatKey = preKey;
      return this.cachedSnapshot;
    }
    const file = await open(this.path, "r").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!file) {
      if (this.closed) throw new Error("File tail is closed");
      return this.markMissing();
    }
    try {
      const fileStat = await file.stat({ bigint: true });
      const identity = `${fileStat.dev}:${fileStat.ino}`;
      const size = Number(fileStat.size);
      const statKey = `${identity}:${size}:${fileStat.mtimeNs}:${fileStat.ctimeNs}`;
      const unchangedStat =
        this.exists &&
        this.identity === identity &&
        size === this.offset &&
        fileStat.mtimeNs === this.modifiedNs &&
        fileStat.ctimeNs === this.changedNs;
      let reset = !this.exists || this.identity !== identity || size < this.offset;
      if (!reset && size === this.offset &&
          (fileStat.mtimeNs !== this.modifiedNs || fileStat.ctimeNs !== this.changedNs)) reset = true;
      if (!reset && this.header.length) {
        const prefix = Buffer.alloc(this.header.length);
        const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
        reset = bytesRead !== prefix.length || !prefix.equals(this.header);
      }
      if (!reset && unchangedStat && this.cachedSnapshot) {
        if (this.closed) throw new Error("File tail is closed");
        this.cachedRacy = isRacy(fileStat.mtime.getTime());
        this.observedStatKey = statKey;
        return this.cachedSnapshot;
      }
      if (reset) this.reset();
      const buffer = Buffer.alloc(Math.min(64 * 1024, Math.max(1, size - this.offset)));
      // Bound this refresh to the size observed at open; concurrent appends are read next time.
      while (this.offset < size) {
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - this.offset), this.offset);
        if (!bytesRead) break;
        this.offset += bytesRead;
        const bytes = this.partial.length ? Buffer.concat([this.partial, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead);
        let start = 0;
        for (let end = bytes.indexOf(10, start); end !== -1; end = bytes.indexOf(10, start)) {
          if (!this.header.length) this.header = Buffer.from(bytes.subarray(start, end + 1));
          this.lines.push(bytes.subarray(start, end).toString("utf8").replace(/\r$/, ""));
          start = end + 1;
        }
        this.partial = Buffer.from(bytes.subarray(start));
      }
      if (this.closed) throw new Error("File tail is closed");
      this.identity = identity;
      this.exists = true;
      this.modifiedNs = fileStat.mtimeNs;
      this.changedNs = fileStat.ctimeNs;
      this.cachedRacy = isRacy(fileStat.mtime.getTime());
      this.observedStatKey = statKey;
      this.cachedSnapshot = { lines: [...this.lines], exists: true, updatedAt: fileStat.mtime.toISOString() };
      return this.cachedSnapshot;
    } finally {
      await file.close();
    }
  }
}
