/**
 * Reader and 4-rule validator for optional lifecycle hook event files written by the managed hook
 * script (`scripts/install-tmux-hooks.mjs --optional`).
 *
 * On-disk storage contract (enforced by the writer):
 * - Each lifecycle event is written atomically as one immutable `0600` JSON file (no read-modify-write
 *   on a shared file) inside `0700` directories `${XDG_STATE_HOME:-~/.local/state}/paseo-mux/{tmux,hc,rex}-events/`.
 * - Data minimization: only `PermissionRequest` may store `toolInput` (capped at 8 KiB, marked
 *   `toolInputTruncated: true` when larger, and pruned immediately on resolution events); prompts,
 *   tool outputs, errors, and assistant messages are never written.
 * - Retention: files expire after 30 minutes (`HOOK_EVENT_TTL_MS`) and are capped by the writer at
 *   24 per pane and 256 per directory.
 */
import { lstat, readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { HC_EVENTS_SUBDIR, REX_EVENTS_SUBDIR, TMUX_EVENTS_SUBDIR } from "../../shared/persisted-names.js";
import { remoteHostOf } from "../../shared/remote.js";
import { createLogger, extractErrorCode, safeFileName } from "../log.js";
import { observability } from "../observability.js";
import { resolveHookStateDir, type HookStoreHostOptions, type ResolveHookStateDirParams } from "./hook-store.js";
import { readLocalProcessStartTimeMs } from "./process-start-time.js";

const log = createLogger("hook-status");
const HOOK_EVENT_REJECT_RATE_WINDOW_MS = 60_000;

export type HookEventRejectionReason =
  | "symlink_or_unsafe"
  | "oversized"
  | "parse_error"
  | "expired_ttl"
  | "future_skew"
  | "pane_mismatch"
  | "agent_mismatch"
  | "session_mismatch"
  | "pid_ancestry_mismatch"
  | "predates_process_start"
  | "process_start_unknown"
  | "read_failed";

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
const TOOL_INPUT_HASH_RE = /^[0-9a-f]{32}$/;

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
  /** Session-salted 32-char lowercase hex SHA-256 digest of canonical `tool_input` on `PermissionRequest`, `PostToolUse`, and `PostToolUseFailure`. */
  toolInputHash?: string;
  /** Present ONLY on `PermissionRequest` when `tool_input` fit within the size cap. */
  toolInput?: unknown;
  /** True on `PermissionRequest` when `tool_input` exceeded the size cap (never silently truncated). */
  toolInputTruncated?: boolean;
  toolInputBytes?: number;
  /**
   * True on `PostToolUse` / `PostToolUseFailure` when the hook script already unlinked one matching
   * `PermissionRequest` file on disk, so replaying the remaining event files does not double-pop a sibling perm.
   */
  prunedPerm?: boolean;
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
  /** True when `status: "blocked"` is backed by an active in-memory synchronous hook decision wait. */
  liveBrokerPermission?: boolean;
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
  /** Optional namespaced pane ID for structured rejection logging (defaults to `<idField>:<expectedId>`). */
  paneId?: string;
}

/** Resolved local backend hook events directory and record identity fields for one local pane. */
export interface LocalPaneHookEventsTarget {
  readonly eventsDir: string;
  readonly filePrefix: string;
  readonly idField: "paneId" | "address" | "blockId";
  readonly expectedId: string;
}

const LOCAL_TMUX_PANE_RE = /^%\d+$/;
const LOCAL_HC_ADDR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LOCAL_REX_UUID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Resolve the local hook events directory and pane identity fields for a local backend pane ID
 * (`tmux:%N`, local `hc:<addr>`, or local `rex:block:<uuid>`).
 * Returns `null` for remote panes, workspace/tab IDs, or unrecognized/unsafe IDs.
 */
export function resolveLocalPaneHookEventsTarget(
  paneId: string,
  opts: HookStoreHostOptions = {},
): LocalPaneHookEventsTarget | null {
  if (typeof paneId !== "string" || !paneId || remoteHostOf(paneId) !== null) return null;

  if (paneId.startsWith("tmux:")) {
    const raw = paneId.slice("tmux:".length);
    if (!LOCAL_TMUX_PANE_RE.test(raw)) return null;
    return {
      eventsDir: resolveHookEventsDir({
        subdir: TMUX_EVENTS_SUBDIR,
        envVar: "PASEO_MUX_TMUX_EVENTS_DIR",
        home: opts.home,
        env: opts.env,
      }),
      filePrefix: `pane-${raw.slice(1)}`,
      idField: "paneId",
      expectedId: raw,
    };
  }

  if (paneId.startsWith("hc:")) {
    const raw = paneId.slice("hc:".length);
    if (!raw || raw.startsWith("ws:") || raw.startsWith("tab:") || raw.includes("/") || raw.includes("..")) return null;
    if (!LOCAL_HC_ADDR_RE.test(raw)) return null;
    return {
      eventsDir: resolveHookEventsDir({
        subdir: HC_EVENTS_SUBDIR,
        envVar: "PASEO_MUX_HC_EVENTS_DIR",
        home: opts.home,
        env: opts.env,
      }),
      filePrefix: `addr-${raw}`,
      idField: "address",
      expectedId: raw,
    };
  }

  if (paneId.startsWith("rex:")) {
    const raw = paneId.slice("rex:".length);
    if (!raw.startsWith("block:") || raw.includes("/") || raw.includes("..")) return null;
    const uuid = raw.slice("block:".length);
    if (!LOCAL_REX_UUID_RE.test(uuid)) return null;
    return {
      eventsDir: resolveHookEventsDir({
        subdir: REX_EVENTS_SUBDIR,
        envVar: "PASEO_MUX_REX_EVENTS_DIR",
        home: opts.home,
        env: opts.env,
      }),
      filePrefix: `block-${uuid}`,
      idField: "blockId",
      expectedId: raw,
    };
  }

  return null;
}

/** Resolve a per-backend hook events directory with explicit override > env override > XDG_STATE_HOME > ~/.local/state. */
export function resolveHookEventsDir(params: ResolveHookStateDirParams): string {
  return resolveHookStateDir(params);
}

/** Discriminated result from listing a hook events directory. */
export type HookEventListingResult =
  | { readonly ok: true; readonly entries: string[] }
  | { readonly ok: false; readonly reason: "noEvents" | "parseOrReadError" };

/** Read filenames inside a hook events directory, distinguishing absent directory (`ENOENT`) from I/O errors. */
export async function listHookEventFilesDetailed(eventsDir: string): Promise<HookEventListingResult> {
  try {
    return { ok: true, entries: await readdir(eventsDir) };
  } catch (error) {
    const errorCode = extractErrorCode(error);
    if (errorCode === "ENOENT") {
      return { ok: false, reason: "noEvents" };
    }
    observability.recordHookValidationRejection("read_failed");
    const dir = safeFileName(eventsDir);
    log.warn(
      "hook_events_dir_read_failed",
      { dir, errorCode },
      { key: `dir_read_failed:${dir}:${errorCode}`, windowMs: HOOK_EVENT_REJECT_RATE_WINDOW_MS, maxInWindow: 1 },
    );
    return { ok: false, reason: "parseOrReadError" };
  }
}

/** Read the filenames inside a hook events directory once; returns `[]` when absent or unreadable. */
export async function listHookEventFiles(eventsDir: string): Promise<string[]> {
  const result = await listHookEventFilesDetailed(eventsDir);
  return result.ok ? result.entries : [];
}

/** Primary reason why `readValidatedHookEventsDetailed` returned zero validated events. */
export type HookEventsEmptyReason =
  | "noEvents"
  | "expired"
  | "sessionMismatch"
  | "ancestorsMismatch"
  | "processStartMismatch"
  | "idOrAgentMismatch"
  | "parseOrReadError"
  | "missingSessionId"
  | "foregroundUnknown"
  | "remotePane";

/** Result of `readValidatedHookEventsDetailed` with an exact empty reason when zero records validated. */
export interface ReadValidatedHookEventsResult {
  readonly events: HookEventRecord[];
  readonly emptyReason: HookEventsEmptyReason | null;
}

/** Tie-breaker ranking by furthest validation stage reached for candidates with equal filename timestamps. */
const REJECTION_STAGE: Readonly<Record<HookEventsEmptyReason, number>> = {
  noEvents: 0,
  remotePane: 0,
  missingSessionId: 0,
  foregroundUnknown: 0,
  parseOrReadError: 1,
  idOrAgentMismatch: 2,
  sessionMismatch: 3,
  expired: 4,
  ancestorsMismatch: 5,
  processStartMismatch: 6,
};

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
 * Read and strictly validate hook lifecycle events for one local pane, returning both the validated
 * records and the primary reason when zero records passed validation.
 */
export async function readValidatedHookEventsDetailed(
  opts: ReadHookEventsOptions,
): Promise<ReadValidatedHookEventsResult> {
  if (!opts.isLocal) return { events: [], emptyReason: "remotePane" };
  if (!opts.livePids || opts.livePids.size === 0) return { events: [], emptyReason: "foregroundUnknown" };
  const expectedSessionId = typeof opts.expectedSessionId === "string" ? opts.expectedSessionId.trim() : "";
  if (!expectedSessionId) return { events: [], emptyReason: "missingSessionId" };

  let entries: readonly string[];
  if (opts.dirEntries !== undefined) {
    entries = opts.dirEntries;
  } else {
    const listed = await listHookEventFilesDetailed(opts.eventsDir);
    if (!listed.ok) return { events: [], emptyReason: listed.reason };
    entries = listed.entries;
  }
  if (entries.length === 0) return { events: [], emptyReason: "noEvents" };

  const prefixDash = `${opts.filePrefix}-`;
  const nowMs = (opts.now ?? Date.now)();
  const ttlMs = opts.ttlMs ?? HOOK_EVENT_TTL_MS;
  const prune = opts.pruneStaleFiles !== false;
  const readStartTime = opts.readProcessStartTimeMs ?? readLocalProcessStartTimeMs;

  const paneKey = opts.paneId || `${opts.idField}:${opts.expectedId}`;
  const recordRejection = (reason: HookEventRejectionReason, fileName: string, errorCode?: string): void => {
    observability.recordHookValidationRejection(reason);
    const fields = {
      paneId: paneKey,
      agent: opts.expectedAgent,
      reason,
      file: safeFileName(fileName),
      ...(errorCode ? { errorCode } : {}),
    };
    const rateLimit = {
      key: `reject:${paneKey}:${reason}`,
      windowMs: HOOK_EVENT_REJECT_RATE_WINDOW_MS,
      maxInWindow: 1,
    };
    if (reason === "expired_ttl") {
      log.debug("hook_event_rejected", fields, rateLimit);
    } else {
      log.warn("hook_event_rejected", fields, rateLimit);
    }
  };

  let primaryRejection: { fileTs: number; reason: HookEventsEmptyReason } | null = null;
  const noteRejection = (fileTs: number, reason: HookEventsEmptyReason): void => {
    if (
      !primaryRejection ||
      fileTs > primaryRejection.fileTs ||
      (fileTs === primaryRejection.fileTs && REJECTION_STAGE[reason] > REJECTION_STAGE[primaryRejection.reason])
    ) {
      primaryRejection = { fileTs, reason };
    }
  };

  const candidates: Array<{ name: string; fullPath: string; fileTs: number; tag: "ev" | "perm" }> = [];
  for (const name of entries) {
    if (!name.startsWith(prefixDash)) continue;
    const match = EVENT_FILE_RE.exec(name);
    if (!match || match[1] !== opts.filePrefix) continue;
    const fileTs = Number(match[2]);
    if (!Number.isSafeInteger(fileTs) || fileTs <= 0) continue;
    const fullPath = join(opts.eventsDir, name);
    if (nowMs - fileTs > ttlMs) {
      noteRejection(fileTs, "expired");
      recordRejection("expired_ttl", name);
      if (prune) void safeUnlinkRegular(fullPath);
      continue;
    }
    candidates.push({ name, fullPath, fileTs, tag: match[3] as "ev" | "perm" });
  }
  if (candidates.length === 0) {
    const best = primaryRejection as { fileTs: number; reason: HookEventsEmptyReason } | null;
    return { events: [], emptyReason: best ? best.reason : "noEvents" };
  }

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
    let text: string;
    try {
      const stat = await lstat(cand.fullPath);
      if (!stat.isFile()) {
        noteRejection(cand.fileTs, "parseOrReadError");
        recordRejection("symlink_or_unsafe", cand.name);
        continue;
      }
      if (stat.size > MAX_HOOK_EVENT_FILE_BYTES) {
        noteRejection(cand.fileTs, "parseOrReadError");
        recordRejection("oversized", cand.name);
        continue;
      }
      text = await readFile(cand.fullPath, "utf8");
    } catch (error) {
      const errorCode = extractErrorCode(error);
      if (errorCode !== "ENOENT") {
        noteRejection(cand.fileTs, "parseOrReadError");
        recordRejection("read_failed", cand.name, errorCode);
      }
      continue;
    }

    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch {
      noteRejection(cand.fileTs, "parseOrReadError");
      recordRejection("parse_error", cand.name);
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      noteRejection(cand.fileTs, "parseOrReadError");
      recordRejection("parse_error", cand.name);
      continue;
    }
    const rec = raw as Record<string, unknown>;

    if (rec.v !== 1) {
      noteRejection(cand.fileTs, "parseOrReadError");
      recordRejection("parse_error", cand.name);
      continue;
    }
    if (rec[opts.idField] !== opts.expectedId) {
      noteRejection(cand.fileTs, "idOrAgentMismatch");
      recordRejection("pane_mismatch", cand.name);
      continue;
    }
    if (rec.agent !== opts.expectedAgent) {
      noteRejection(cand.fileTs, "idOrAgentMismatch");
      recordRejection("agent_mismatch", cand.name);
      continue;
    }
    if (typeof rec.event !== "string" || !HOOK_LIFECYCLE_EVENTS.has(rec.event)) {
      noteRejection(cand.fileTs, "parseOrReadError");
      recordRejection("parse_error", cand.name);
      continue;
    }
    if (rec.sessionId !== expectedSessionId) {
      noteRejection(cand.fileTs, "sessionMismatch");
      recordRejection("session_mismatch", cand.name);
      continue;
    }
    if (typeof rec.ts !== "number" || !Number.isSafeInteger(rec.ts) || rec.ts <= 0) {
      noteRejection(cand.fileTs, "parseOrReadError");
      recordRejection("parse_error", cand.name);
      continue;
    }
    if (nowMs - rec.ts > ttlMs) {
      noteRejection(cand.fileTs, "expired");
      recordRejection("expired_ttl", cand.name);
      if (prune) void safeUnlinkRegular(cand.fullPath);
      continue;
    }
    if (rec.ts > nowMs + HOOK_EVENT_MAX_FUTURE_SKEW_MS) {
      noteRejection(cand.fileTs, "expired");
      recordRejection("future_skew", cand.name);
      continue;
    }

    const ancestors = parseRequiredAncestors(rec.ancestors);
    if (!ancestors) {
      noteRejection(cand.fileTs, "ancestorsMismatch");
      recordRejection("pid_ancestry_mismatch", cand.name);
      continue;
    }
    const matchedPids = ancestors.filter((pid) => opts.livePids!.has(pid));
    if (matchedPids.length === 0) {
      noteRejection(cand.fileTs, "ancestorsMismatch");
      recordRejection("pid_ancestry_mismatch", cand.name);
      continue;
    }

    // Verify event timestamp is strictly after the live foreground process start time.
    // When `agentRootPid` is known and live, prefer it so a restarted agent under a long-lived shell wrapper
    // cannot inherit pre-restart events from the old agent.
    const checkPid =
      opts.agentRootPid && opts.livePids.has(opts.agentRootPid) ? opts.agentRootPid : matchedPids[0]!;
    let startMs: number | null;
    try {
      startMs = await getStartTimeMs(checkPid);
    } catch (error) {
      noteRejection(cand.fileTs, "parseOrReadError");
      recordRejection("read_failed", cand.name, extractErrorCode(error));
      continue;
    }
    if (startMs === null) {
      noteRejection(cand.fileTs, "processStartMismatch");
      recordRejection("process_start_unknown", cand.name);
      continue;
    }
    if (rec.ts <= startMs) {
      noteRejection(cand.fileTs, "processStartMismatch");
      recordRejection("predates_process_start", cand.name);
      continue;
    }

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
    if (eventName === "PostToolUse" || eventName === "PostToolUseFailure") {
      if (rec.prunedPerm === true) {
        parsed.prunedPerm = true;
      }
      if (typeof rec.toolInputHash === "string" && TOOL_INPUT_HASH_RE.test(rec.toolInputHash)) {
        parsed.toolInputHash = rec.toolInputHash;
      }
    }
    if (eventName === "PermissionRequest") {
      if (typeof rec.toolInputHash === "string" && TOOL_INPUT_HASH_RE.test(rec.toolInputHash)) {
        parsed.toolInputHash = rec.toolInputHash;
      }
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
  }

  if (valid.length === 0) {
    const best = primaryRejection as { fileTs: number; reason: HookEventsEmptyReason } | null;
    return { events: [], emptyReason: best ? best.reason : "noEvents" };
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
    const key = `${ev.event}|${ev.ts}|${ev.agentId ?? ""}|${ev.toolUseId ?? ""}|${ev.toolName ?? ""}|${ev.toolInputHash ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(ev);
  }

  // Best-effort scrub superseded PermissionRequest files (e.g. if an async PermissionRequest finished writing after
  // its resolving PostToolUse/Stop already ran) so sensitive `toolInput` does not linger on disk. Scope-aware:
  // preserves all concurrent unhandled PermissionRequests (same-scope or cross-scope) so ambiguity detection
  // fails closed, and avoids unlinking a superseded perm while its same scope still has another active perm
  // (otherwise a subsequent poll would replay the unmarked PostToolUse against the remaining active perm).
  if (prune && valid.length > 0) {
    const pending = listPendingHookPermissions(deduped);
    const activePermFiles = new Set<string>(pending.map((active) => active.fileName));
    const activeScopes = new Set<string>(pending.map((active) => active.agentId ?? ""));
    for (const ev of valid) {
      if (
        ev.event === "PermissionRequest" &&
        !activePermFiles.has(ev.fileName) &&
        !activeScopes.has(ev.agentId ?? "")
      ) {
        void safeUnlinkRegular(join(opts.eventsDir, ev.fileName));
      }
    }
  }

  return { events: deduped, emptyReason: null };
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
  const result = await readValidatedHookEventsDetailed(opts);
  return result.events;
}

/**
 * Return all currently unhandled `PermissionRequest` records from validated, timestamp-sorted hook events.
 * Preserves concurrent unresolved permissions across both different subagent scopes (`agentId`) and multiple
 * concurrent requests within the same scope so callers can strictly require `pending.length === 1`.
 */
export function listPendingHookPermissions(events: readonly HookEventRecord[]): HookEventRecord[] {
  const pendingByScope = new Map<string, HookEventRecord[]>();

  for (const ev of events) {
    const scopeKey = ev.agentId ?? "";
    const isMain = !ev.agentId;

    switch (ev.event) {
      case "UserPromptSubmit":
        if (isMain) pendingByScope.clear();
        break;
      case "PermissionRequest": {
        const queue = pendingByScope.get(scopeKey);
        if (queue) queue.push(ev);
        else pendingByScope.set(scopeKey, [ev]);
        break;
      }
      case "PostToolUse":
      case "PostToolUseFailure": {
        if (ev.prunedPerm) break;
        const queue = pendingByScope.get(scopeKey);
        if (!queue || queue.length === 0) break;
        let removeIdx = -1;
        const toolMatches = (item: HookEventRecord): boolean =>
          !ev.toolName || !item.toolName || item.toolName === ev.toolName;
        if (ev.toolUseId) {
          removeIdx = queue.findIndex((item) => item.toolUseId === ev.toolUseId);
        }
        if (removeIdx < 0 && ev.toolInputHash) {
          // Prefer exact toolInputHash match within the same scope and compatible tool so parallel
          // same-tool calls resolve their own PermissionRequest without popping a sibling.
          removeIdx = queue.findIndex((item) => toolMatches(item) && item.toolInputHash === ev.toolInputHash);
        }
        if (removeIdx < 0) {
          // Fallback for legacy records missing toolInputHash on either side; if BOTH carry distinct
          // toolInputHash values, never pop a mismatched PermissionRequest.
          removeIdx = queue.findIndex(
            (item) =>
              toolMatches(item) &&
              !(ev.toolInputHash && item.toolInputHash && item.toolInputHash !== ev.toolInputHash),
          );
        }
        if (removeIdx >= 0) {
          queue.splice(removeIdx, 1);
        }
        if (queue.length === 0) pendingByScope.delete(scopeKey);
        break;
      }
      case "Stop":
      case "StopFailure":
      case "Interrupt":
        if (isMain) pendingByScope.clear();
        else pendingByScope.delete(scopeKey);
        break;
    }
  }

  const pending: HookEventRecord[] = [];
  for (const queue of pendingByScope.values()) {
    for (const item of queue) pending.push(item);
  }
  pending.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.fileName.localeCompare(b.fileName)));
  return pending;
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
  let latestEvent: HookLifecycleEventName | null = null;
  let latestEventTs: number | null = null;

  for (const ev of events) {
    latestEvent = ev.event;
    latestEventTs = ev.ts;
    const isMain = !ev.agentId;

    switch (ev.event) {
      case "UserPromptSubmit":
        if (isMain) mainStatus = "working";
        break;
      case "PostToolUse":
      case "PostToolUseFailure":
        if (isMain) mainStatus = "working";
        break;
      case "Stop":
      case "StopFailure":
      case "Interrupt":
        if (isMain) mainStatus = "idle";
        break;
    }
  }

  const pending = listPendingHookPermissions(events);
  if (pending.length > 0) {
    const newestPerm = pending[pending.length - 1]!;
    return {
      status: "blocked",
      latestEvent: newestPerm.event,
      latestEventTs: newestPerm.ts,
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
