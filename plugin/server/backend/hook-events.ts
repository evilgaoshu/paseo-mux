import { lstat, readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { resolveHookStateDir, type ResolveHookStateDirParams } from "./hook-store.js";
import { readLocalProcessStartTimeMs } from "./process-start-time.js";

/** Default TTL (30 minutes) after which hook lifecycle event files are treated as expired and pruned. */
export const HOOK_EVENT_TTL_MS = 30 * 60 * 1000;
/** Reject event records with timestamps more than 60 seconds in the future (clock-skew safety cap). */
export const HOOK_EVENT_MAX_FUTURE_SKEW_MS = 60 * 1000;
export const MAX_HOOK_EVENT_FILE_BYTES = 64 * 1024;
const MAX_HOOK_ANCESTORS = 64;

export type HookLifecycleEventName =
  | "UserPromptSubmit"
  | "PermissionRequest"
  | "PostToolUse"
  | "PostToolUseFailure"
  | "Stop"
  | "StopFailure"
  | "Interrupt";

export const HOOK_LIFECYCLE_EVENTS: ReadonlySet<string> = new Set<HookLifecycleEventName>([
  "UserPromptSubmit",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "StopFailure",
  "Interrupt",
]);

/** Tie-breaking order when two async hooks capture the exact same millisecond start timestamp. */
const EVENT_TIE_ORDER: Readonly<Record<HookLifecycleEventName, number>> = {
  UserPromptSubmit: 1,
  PermissionRequest: 2,
  PostToolUse: 3,
  PostToolUseFailure: 3,
  Stop: 4,
  StopFailure: 4,
  Interrupt: 4,
};

/** Exact event file naming pattern written by the installed shell hook script. */
const EVENT_FILE_RE = /^(.+)-(\d+)-(ev|perm)-(\d+)-[0-9a-f]{8}\.json$/;

export interface HookEventRecord {
  v: 1;
  id: string;
  agent: string;
  event: HookLifecycleEventName;
  sessionId: string;
  /** Hook start timestamp in Unix epoch milliseconds. */
  ts: number;
  pid: number;
  ancestors: number[];
  agentId?: string;
  toolName?: string;
  toolUseId?: string;
  /** Present ONLY on `PermissionRequest` when `tool_input` fit within the size cap. */
  toolInput?: unknown;
  /** True on `PermissionRequest` when `tool_input` exceeded the size cap (never silently truncated). */
  toolInputTruncated?: boolean;
  toolInputBytes?: number;
  fileName: string;
}

export interface HookDerivedStatus {
  /** Inferred agent status from validated hook events, or `"unknown"` when missing/ambiguous. */
  status: "idle" | "working" | "blocked" | "unknown";
  latestEvent: HookLifecycleEventName | null;
  latestEventTs: number | null;
  /** True only when at least one valid hook event yielded a non-unknown status. */
  hasData: boolean;
  /** Active unresolved `PermissionRequest` (including subagent approvals), if any. */
  activePermission: HookEventRecord | null;
}

export interface ReadHookEventsOptions {
  /** Directory containing immutable per-event JSON files (`tmux-events`, `hc-events`, `rex-events`). */
  eventsDir: string;
  /** Optional pre-fetched `readdir(eventsDir)` listing to share one scan across panes in a snapshot. */
  dirEntries?: readonly string[];
  /** Filename prefix for this pane (e.g. `"pane-7"`, `"addr-t6"`, `"block-abc"`). */
  filePrefix: string;
  /** JSON field holding the pane/terminal/block ID (`"paneId"`, `"address"`, `"blockId"`). */
  idField: string;
  /** Expected value of `record[idField]`. */
  expectedId: string;
  /** Expected agent kind (e.g. `"claude"`). */
  expectedAgent: string;
  /** Bound native session ID. Validation fails closed (returns `[]`) when absent or mismatched. */
  expectedSessionId: string | null | undefined;
  /** Live foreground PIDs of this local pane. Validation fails closed (returns `[]`) when empty/unknown. */
  livePids: ReadonlySet<number> | null | undefined;
  /**
   * Optional preferred foreground agent root PID for the process-start-time check (`ts > startMs`).
   * When unset, checks the matched ancestor PID from `livePids`.
   */
  agentRootPid?: number | null;
  /** False for remote panes: returns `[]` immediately without touching local disk or process table. */
  isLocal: boolean;
  /** Injectable process start-time reader (epoch ms); defaults to `readLocalProcessStartTimeMs`. */
  readProcessStartTimeMs?: (pid: number) => Promise<number | null>;
  /** Clock in ms (for tests); defaults to `Date.now`. */
  now?: () => number;
  /** Event TTL in ms; defaults to {@link HOOK_EVENT_TTL_MS} (30 minutes). */
  ttlMs?: number;
  /** When true (default), best-effort unlink expired files and superseded `PermissionRequest` files. */
  pruneStaleFiles?: boolean;
}

/** Resolve a per-backend hook events directory with explicit override > env override > XDG_STATE_HOME > ~/.local/state. */
export function resolveHookEventsDir(params: ResolveHookStateDirParams): string {
  return resolveHookStateDir(params);
}

/** Read the filenames inside a hook events directory once; returns `[]` when absent or unreadable. */
export async function listHookEventFiles(eventsDir: string): Promise<string[]> {
  try {
    return await readdir(eventsDir);
  } catch {
    return [];
  }
}

/**
 * Strictly parse `ancestors`. Unlike legacy `SessionStart` records, lifecycle event records MUST carry a valid,
 * non-empty `ancestors` array; records missing `ancestors` are rejected outright.
 */
function parseRequiredAncestors(raw: unknown): number[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_HOOK_ANCESTORS) return null;
  for (const pid of raw) {
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  }
  return raw as number[];
}

async function safeUnlinkRegular(fullPath: string): Promise<void> {
  try {
    const st = await lstat(fullPath);
    if (st.isFile()) {
      await unlink(fullPath);
    }
  } catch {
    // Best-effort pruning; ignore ENOENT / permission errors.
  }
}

/**
 * Read and strictly validate hook lifecycle events for one local pane.
 *
 * A record is accepted ONLY if ALL hold:
 * 1. Pane is local (`isLocal === true`) and `record[idField] === expectedId` and `record.agent === expectedAgent`
 * 2. `record.sessionId === expectedSessionId` (non-empty bound session ID required)
 * 3. `record.ancestors` is present, valid, and contains a live foreground PID in `livePids`
 * 4. `record.ts` is strictly after the live foreground process's start time (`ts > processStartMs`) and within TTL
 *
 * Records missing `ancestors` are always rejected. Remote panes return `[]` without touching disk or local PIDs.
 * Returned records are sorted ascending by hook start timestamp (`ts`) and tolerate out-of-order writes and duplicates.
 */
export async function readValidatedHookEvents(opts: ReadHookEventsOptions): Promise<HookEventRecord[]> {
  if (!opts.isLocal) return [];
  const expectedSessionId = typeof opts.expectedSessionId === "string" ? opts.expectedSessionId.trim() : "";
  if (!expectedSessionId) return [];
  if (!opts.livePids || opts.livePids.size === 0) return [];

  const entries = opts.dirEntries ?? (await listHookEventFiles(opts.eventsDir));
  if (entries.length === 0) return [];

  const prefixDash = `${opts.filePrefix}-`;
  const nowMs = (opts.now ?? Date.now)();
  const ttlMs = opts.ttlMs ?? HOOK_EVENT_TTL_MS;
  const prune = opts.pruneStaleFiles !== false;
  const readStartTime = opts.readProcessStartTimeMs ?? readLocalProcessStartTimeMs;

  const candidates: Array<{ name: string; fullPath: string; fileTs: number; tag: "ev" | "perm" }> = [];
  for (const name of entries) {
    if (!name.startsWith(prefixDash)) continue;
    const match = EVENT_FILE_RE.exec(name);
    if (!match || match[1] !== opts.filePrefix) continue;
    const fileTs = Number(match[2]);
    if (!Number.isSafeInteger(fileTs) || fileTs <= 0) continue;
    const fullPath = join(opts.eventsDir, name);
    if (nowMs - fileTs > ttlMs) {
      if (prune) void safeUnlinkRegular(fullPath);
      continue;
    }
    candidates.push({ name, fullPath, fileTs, tag: match[3] as "ev" | "perm" });
  }
  if (candidates.length === 0) return [];

  // Cache process start-time lookups within this call (typically 1 PID per pane).
  const startTimeCache = new Map<number, number | null>();
  const getStartTimeMs = async (pid: number): Promise<number | null> => {
    if (startTimeCache.has(pid)) return startTimeCache.get(pid) ?? null;
    const ms = await readStartTime(pid);
    startTimeCache.set(pid, ms);
    return ms;
  };

  const valid: HookEventRecord[] = [];
  for (const cand of candidates) {
    try {
      const stat = await lstat(cand.fullPath);
      if (!stat.isFile() || stat.size > MAX_HOOK_EVENT_FILE_BYTES) continue;
      const raw = JSON.parse(await readFile(cand.fullPath, "utf8")) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const rec = raw as Record<string, unknown>;

      if (rec.v !== 1) continue;
      if (rec[opts.idField] !== opts.expectedId) continue;
      if (rec.agent !== opts.expectedAgent) continue;
      if (typeof rec.event !== "string" || !HOOK_LIFECYCLE_EVENTS.has(rec.event)) continue;
      if (rec.sessionId !== expectedSessionId) continue;
      if (typeof rec.ts !== "number" || !Number.isSafeInteger(rec.ts) || rec.ts <= 0) continue;
      if (nowMs - rec.ts > ttlMs) {
        if (prune) void safeUnlinkRegular(cand.fullPath);
        continue;
      }
      if (rec.ts > nowMs + HOOK_EVENT_MAX_FUTURE_SKEW_MS) continue;

      const ancestors = parseRequiredAncestors(rec.ancestors);
      if (!ancestors) continue;
      const matchedPids = ancestors.filter((pid) => opts.livePids!.has(pid));
      if (matchedPids.length === 0) continue;

      // Verify event timestamp is strictly after the live foreground process start time.
      // When `agentRootPid` is known and live, prefer it so a restarted agent under a long-lived shell wrapper
      // cannot inherit pre-restart events from the old agent.
      const checkPid =
        opts.agentRootPid && opts.livePids.has(opts.agentRootPid) ? opts.agentRootPid : matchedPids[0]!;
      const startMs = await getStartTimeMs(checkPid);
      if (startMs === null || rec.ts <= startMs) continue;

      const eventName = rec.event as HookLifecycleEventName;
      const parsed: HookEventRecord = {
        v: 1,
        id: opts.expectedId,
        agent: opts.expectedAgent,
        event: eventName,
        sessionId: expectedSessionId,
        ts: rec.ts,
        pid: typeof rec.pid === "number" && Number.isSafeInteger(rec.pid) && rec.pid > 0 ? rec.pid : ancestors[0]!,
        ancestors,
        fileName: cand.name,
      };
      if (typeof rec.agentId === "string" && rec.agentId.trim()) {
        parsed.agentId = rec.agentId.trim();
      }
      if (typeof rec.toolName === "string" && rec.toolName.trim()) {
        parsed.toolName = rec.toolName.trim();
      }
      if (typeof rec.toolUseId === "string" && rec.toolUseId.trim()) {
        parsed.toolUseId = rec.toolUseId.trim();
      }
      if (eventName === "PermissionRequest") {
        if (rec.toolInputTruncated === true) {
          parsed.toolInputTruncated = true;
          if (typeof rec.toolInputBytes === "number" && Number.isSafeInteger(rec.toolInputBytes) && rec.toolInputBytes >= 0) {
            parsed.toolInputBytes = rec.toolInputBytes;
          }
        } else if (rec.toolInput !== undefined) {
          parsed.toolInput = rec.toolInput;
        }
      }
      valid.push(parsed);
    } catch {
      // Ignore corrupt or concurrently unlinked event files.
    }
  }

  // Sort ascending by hook start timestamp with deterministic event-order & filename tie-breakers.
  valid.sort((a, b) => {
    if (a.ts !== b.ts) return a.ts - b.ts;
    const orderDiff = EVENT_TIE_ORDER[a.event] - EVENT_TIE_ORDER[b.event];
    if (orderDiff !== 0) return orderDiff;
    return a.fileName.localeCompare(b.fileName);
  });

  // Deduplicate identical retries/duplicates while preserving distinct events.
  const deduped: HookEventRecord[] = [];
  const seen = new Set<string>();
  for (const ev of valid) {
    const key = `${ev.event}|${ev.ts}|${ev.agentId ?? ""}|${ev.toolUseId ?? ""}|${ev.toolName ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(ev);
  }

  // Best-effort scrub superseded PermissionRequest files (e.g. if an async PermissionRequest finished writing after
  // its resolving PostToolUse/Stop already ran) so sensitive `toolInput` does not linger on disk. Scope-aware:
  // only unlinks permissions that are actually cleared by a subsequent event for the same scope (or a main turn boundary).
  if (prune && valid.length > 0) {
    const activePermFiles = new Set<string>();
    const activeByScope = new Map<string, HookEventRecord>();
    for (const ev of deduped) {
      const scopeKey = ev.agentId ?? "";
      const isMain = !ev.agentId;
      if (ev.event === "PermissionRequest") {
        activeByScope.set(scopeKey, ev);
      } else if (ev.event === "PostToolUse" || ev.event === "PostToolUseFailure") {
        activeByScope.delete(scopeKey);
      } else if (isMain) {
        // Main-agent UserPromptSubmit / Stop / StopFailure / Interrupt clears all pending permissions for this turn.
        activeByScope.clear();
      } else {
        activeByScope.delete(scopeKey);
      }
    }
    for (const active of activeByScope.values()) activePermFiles.add(active.fileName);
    for (const ev of valid) {
      if (ev.event === "PermissionRequest" && !activePermFiles.has(ev.fileName)) {
        void safeUnlinkRegular(join(opts.eventsDir, ev.fileName));
      }
    }
  }

  return deduped;
}

/**
 * Derive an agent status from validated, timestamp-sorted hook events.
 * Missing events ALWAYS yield `{ status: "unknown", hasData: false }` — never infer idle, finished, or approved
 * from the absence of events.
 */
export function deriveHookStatus(events: readonly HookEventRecord[]): HookDerivedStatus {
  if (events.length === 0) {
    return { status: "unknown", latestEvent: null, latestEventTs: null, hasData: false, activePermission: null };
  }

  let mainStatus: "unknown" | "idle" | "working" = "unknown";
  const pendingPermissions = new Map<string, HookEventRecord>();
  let latestEvent: HookLifecycleEventName | null = null;
  let latestEventTs: number | null = null;

  for (const ev of events) {
    latestEvent = ev.event;
    latestEventTs = ev.ts;
    const scopeKey = ev.agentId ?? "";
    const isMain = !ev.agentId;

    switch (ev.event) {
      case "UserPromptSubmit":
        if (isMain) {
          mainStatus = "working";
          pendingPermissions.clear();
        }
        break;
      case "PermissionRequest":
        pendingPermissions.set(scopeKey, ev);
        break;
      case "PostToolUse":
      case "PostToolUseFailure":
        pendingPermissions.delete(scopeKey);
        if (isMain) mainStatus = "working";
        break;
      case "Stop":
      case "StopFailure":
      case "Interrupt":
        if (isMain) {
          mainStatus = "idle";
          pendingPermissions.clear();
        } else {
          pendingPermissions.delete(scopeKey);
        }
        break;
    }
  }

  if (pendingPermissions.size > 0) {
    let newestPerm: HookEventRecord | null = null;
    for (const perm of pendingPermissions.values()) {
      if (!newestPerm || perm.ts >= newestPerm.ts) newestPerm = perm;
    }
    return {
      status: "blocked",
      latestEvent: newestPerm?.event ?? latestEvent,
      latestEventTs: newestPerm?.ts ?? latestEventTs,
      hasData: true,
      activePermission: newestPerm,
    };
  }

  if (mainStatus === "unknown") {
    return { status: "unknown", latestEvent, latestEventTs, hasData: false, activePermission: null };
  }

  return {
    status: mainStatus,
    latestEvent,
    latestEventTs,
    hasData: true,
    activePermission: null,
  };
}
