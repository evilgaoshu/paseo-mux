import { rm } from "node:fs/promises";
import type { AgentSessionRef } from "./backend/protocol.js";
import { readSafeJsonFile, writeQuotaCacheAtomic } from "./quota.js";
import {
  FINISHED_UNSEEN_VERSION,
  paneSessionKey,
  type FinishedUnseenEntry,
  type PersistedPayload,
} from "./finished-unseen-identity.js";

function parseSessionRef(raw: unknown): AgentSessionRef | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if ((rec.kind !== "path" && rec.kind !== "id") || typeof rec.value !== "string" || !rec.value) {
    return undefined;
  }
  return { kind: rec.kind, value: rec.value };
}

function parsePersistedEntries(
  raw: Record<string, unknown> | null,
): { entries: FinishedUnseenEntry[]; clean: boolean } | null {
  if (!raw || raw.version !== FINISHED_UNSEEN_VERSION || !Array.isArray(raw.entries)) return null;
  const entries: FinishedUnseenEntry[] = [];
  let clean = true;
  for (const item of raw.entries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      clean = false;
      continue;
    }
    const rec = item as Record<string, unknown>;
    const terminalId = typeof rec.terminalId === "string" && rec.terminalId.length > 0 ? rec.terminalId : null;
    const sessionRef = parseSessionRef(rec.sessionRef);
    const finishedAt =
      typeof rec.finishedAt === "string" && Number.isFinite(Date.parse(rec.finishedAt)) ? rec.finishedAt : null;
    if (!terminalId || sessionRef === undefined || !finishedAt) {
      clean = false;
      continue;
    }
    const agentKind = typeof rec.agentKind === "string" && rec.agentKind.length > 0 ? rec.agentKind : null;
    entries.push(agentKind ? { terminalId, sessionRef, finishedAt, agentKind } : { terminalId, sessionRef, finishedAt });
  }
  return { entries, clean };
}

export interface FinishedUnseenPersistenceOptions {
  filePath: string | null;
  maxEntries: number;
  entries: Map<string, FinishedUnseenEntry>;
  evictOverflow: () => number;
  notifyChange: () => void;
}

/**
 * Atomic JSON persistence coordinator for `FinishedUnseenStore`.
 *
 * Handles lazy one-time loading (safe against symlinks, FIFOs, and corrupt JSON, merging persisted entries beneath
 * pre-load mutations/clears) and serialized coalesced atomic writes.
 */
export class FinishedUnseenPersistence {
  private readonly filePath: string | null;
  private readonly maxEntries: number;
  private readonly entries: Map<string, FinishedUnseenEntry>;
  private readonly evictOverflow: () => number;
  private readonly notifyChange: () => void;

  private loaded: boolean;
  private loadPromise: Promise<void> | null = null;
  private readonly clearedTerminalsBeforeLoad = new Set<string>();
  private writeQueue: Promise<void> = Promise.resolve();
  private lastSavedJson: string | null = null;
  private persistScheduled = false;

  constructor(options: FinishedUnseenPersistenceOptions) {
    this.filePath = options.filePath;
    this.maxEntries = options.maxEntries;
    this.entries = options.entries;
    this.evictOverflow = options.evictOverflow;
    this.notifyChange = options.notifyChange;
    this.loaded = this.filePath === null;
  }

  /** Lazy one-time load from `filePath` (safe against symlinks, FIFOs, and corrupt JSON). */
  async load(): Promise<void> {
    if (this.loaded || !this.filePath) return;
    if (this.loadPromise) return this.loadPromise;
    const filePath = this.filePath;
    this.loadPromise = (async () => {
      const raw = await readSafeJsonFile(filePath);
      const parsed = parsePersistedEntries(raw);
      if (parsed) {
        const sorted = [...parsed.entries].sort((a, b) => Date.parse(a.finishedAt) - Date.parse(b.finishedAt));
        const capped = sorted.length > this.maxEntries ? sorted.slice(sorted.length - this.maxEntries) : sorted;
        // Merge persisted entries beneath any mutations that happened before load resolved.
        const preExisting = new Map(this.entries);
        let droppedByPreLoadClear = false;
        let loadedNewEntry = false;
        this.entries.clear();
        for (const entry of capped) {
          if (this.clearedTerminalsBeforeLoad.has(entry.terminalId)) {
            droppedByPreLoadClear = true;
            continue;
          }
          const key = paneSessionKey(entry.terminalId, entry.sessionRef);
          if (!preExisting.has(key)) loadedNewEntry = true;
          this.entries.set(key, entry);
        }
        for (const [key, entry] of preExisting) {
          this.entries.delete(key);
          this.entries.set(key, entry);
        }
        this.evictOverflow();
        const hadPreExisting = preExisting.size > 0 || droppedByPreLoadClear;
        if (parsed.clean && sorted.length <= this.maxEntries && !hadPreExisting) {
          this.lastSavedJson = this.serializeCurrent();
        }
        this.clearedTerminalsBeforeLoad.clear();
        this.loaded = true;
        if (droppedByPreLoadClear) {
          this.schedulePersist();
        }
        if (loadedNewEntry) {
          this.notifyChange();
        }
      } else {
        // Missing, symlink, or corrupt file: treat disk as empty until a real state change occurs.
        this.lastSavedJson = JSON.stringify({ version: FINISHED_UNSEEN_VERSION, entries: [] } satisfies PersistedPayload);
        this.clearedTerminalsBeforeLoad.clear();
        this.loaded = true;
      }
    })().finally(() => {
      this.loadPromise = null;
    });
    return this.loadPromise;
  }

  /** Wait for any pending load and serialized disk writes to settle (for deterministic tests). */
  async flush(): Promise<void> {
    if (this.loadPromise) await this.loadPromise;
    await this.writeQueue;
  }

  /** Record a terminal clear that occurred before initial load finished, kicking off lazy load. */
  recordClearBeforeLoad(terminalId: string): void {
    if (!this.loaded && this.filePath) {
      this.clearedTerminalsBeforeLoad.add(terminalId);
      void this.load();
    }
  }

  private toPersistedData(): PersistedPayload {
    return {
      version: FINISHED_UNSEEN_VERSION,
      entries: [...this.entries.values()],
    };
  }

  private serializeCurrent(): string {
    return JSON.stringify(this.toPersistedData());
  }

  schedulePersist(): void {
    if (!this.filePath || this.persistScheduled) return;
    this.persistScheduled = true;
    const filePath = this.filePath;
    this.writeQueue = this.writeQueue.then(async () => {
      this.persistScheduled = false;
      if (!this.loaded) {
        await this.load();
      }
      const payload = this.toPersistedData();
      const serialized = JSON.stringify(payload);
      if (serialized === this.lastSavedJson) return;
      try {
        await writeQuotaCacheAtomic(filePath, payload);
        this.lastSavedJson = serialized;
      } catch {
        // Persistence is best-effort; never crash RPCs or poison the write queue.
        // Leave `lastSavedJson` unchanged so a future mutation retries.
      }
    });
  }

  /** Test/cleanup helper: remove persisted file if present. */
  async deleteFile(): Promise<void> {
    if (!this.filePath) return;
    await this.flush();
    await rm(this.filePath, { force: true }).catch(() => undefined);
    this.lastSavedJson = null;
  }
}
