import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { HC_EVENTS_SUBDIR } from "../../shared/persisted-names.js";
import type { AgentProbeTable } from "../backend/agent-probes.js";
import { resolveHookEventsDir } from "../backend/hook-events.js";
import {
  clearHookSessionRecord,
  DEFAULT_HOOK_AGENTS,
  expandTilde,
  readHookSessionRecord,
  resolveHookStateDir,
  writeHookSessionRecord,
} from "../backend/hook-store.js";
import type { AgentSessionInfo } from "../backend/protocol.js";
import {
  extractSessionRefFromArgv,
  resolveLayeredSessionRef,
  sanitizeSessionId,
  sanitizeSessionPath,
  type LiveResumeOutcome,
} from "../backend/session-ref.js";
import { createLogger, extractErrorCode } from "../log.js";
import { observability } from "../observability.js";
import { parseHcPaneId, sanitizeHcAddrFilename, toHcPaneId } from "./ids.js";

const log = createLogger("session-ref");
const HC_SESSION_REF_LOG_RATE_LIMIT = { windowMs: 60_000, maxInWindow: 3 } as const;

export { extractSessionRefFromArgv };

export interface HcSessionResolveOptions {
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  hookStateDir?: string;
  hookEventsDir?: string;
  hcStateDir?: string;
  session?: string;
  procRoot?: string;
  probes?: AgentProbeTable;
  /** See `LayeredSessionRefOptions.onUnreadable`. */
  onUnreadable?: () => void;
}

export interface HcHookSessionRecord {
  address: string;
  agent: string;
  kind: "id" | "path";
  value: string;
  updatedAt?: string;
  pid?: number;
}

/** Directory holding per-terminal `herdr-core` session hook JSON files (`~/.local/state/paseo-mux/hc-sessions`). */
export function hcHookStateDir(opts: HcSessionResolveOptions = {}): string {
  return resolveHookStateDir({
    subdir: "hc-sessions",
    envVar: "PASEO_MUX_HC_STATE_DIR",
    explicitDir: opts.hookStateDir,
    home: opts.home,
    env: opts.env,
  });
}

/** Directory holding immutable per-event async hook JSON files for local `herdr-core` terminals (`~/.local/state/paseo-mux/hc-events`). */
export function hcEventsStateDir(opts: HcSessionResolveOptions = {}): string {
  return resolveHookEventsDir({
    subdir: HC_EVENTS_SUBDIR,
    envVar: "PASEO_MUX_HC_EVENTS_DIR",
    explicitDir: opts.hookEventsDir,
    home: opts.home,
    env: opts.env,
  });
}

/** Path of the JSON hook record for one `herdr-core` terminal address (`t6` -> `.../addr-t6.json`). */
export function hcSessionHookFilePath(address: string, opts: HcSessionResolveOptions = {}): string | null {
  const stem = sanitizeHcAddrFilename(address);
  if (!stem) return null;
  return join(hcHookStateDir(opts), `${stem}.json`);
}

/** State directory where `herdr-core` persists `terminals.json` (`~/.local/state/herdr-core/<session>`). */
export function hcCoreStateDir(opts: HcSessionResolveOptions = {}): string {
  if (opts.hcStateDir) return opts.hcStateDir;
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const xdgState = env.XDG_STATE_HOME?.trim();
  const stateRoot = xdgState ? resolve(home, expandTilde(xdgState, home)) : join(home, ".local", "state");
  const session = opts.session || env.HC_SESSION?.trim() || "default";
  return join(stateRoot, "herdr-core", session);
}

/**
 * Layer 1: Read a lightweight `herdr-core` session hook file (`~/.local/state/paseo-mux/hc-sessions/addr-<addr>.json`).
 * Rejects symlinks (`lstat().isFile()`), oversized/malformed files, or mismatched address/agent.
 */
export async function readHcSessionHook(
  address: string,
  expectedAgent: string,
  opts: HcSessionResolveOptions = {},
  livePids?: ReadonlySet<number> | null,
): Promise<AgentSessionInfo | null> {
  const parsedAddr = parseHcPaneId(address);
  if (!parsedAddr || !DEFAULT_HOOK_AGENTS.has(expectedAgent)) return null;
  const filePath = hcSessionHookFilePath(parsedAddr, opts);
  if (!filePath) return null;
  return readHookSessionRecord({
    filePath,
    idField: "address",
    expectedId: parsedAddr,
    sourcePrefix: "hc",
    expectedAgent,
    validateValue: (kind, raw) => (kind === "path" ? sanitizeSessionPath(raw) : sanitizeSessionId(raw)),
    livePids,
  });
}

/** Atomically write a `herdr-core` session hook file (0600 file, 0700 dir). */
export async function writeHcSessionHook(
  record: HcHookSessionRecord,
  opts: HcSessionResolveOptions = {},
): Promise<string> {
  const parsedAddr = parseHcPaneId(record.address);
  if (!parsedAddr) throw new Error(`Invalid herdr-core terminal address: ${record.address}`);
  const filePath = hcSessionHookFilePath(parsedAddr, opts)!;
  return writeHookSessionRecord({
    filePath,
    payload: {
      address: parsedAddr,
      agent: record.agent,
      kind: record.kind,
      value: record.value,
      updatedAt: record.updatedAt ?? new Date().toISOString(),
      ...(record.pid !== undefined ? { pid: record.pid } : {}),
    },
  });
}

/** Remove a `herdr-core` session hook file if present. */
export async function clearHcSessionHook(address: string, opts: HcSessionResolveOptions = {}): Promise<void> {
  await clearHookSessionRecord(hcSessionHookFilePath(address, opts));
}

interface PersistedTerminalsCache {
  path: string;
  mtimeMs: number;
  size: number;
  ino: number;
  terminals: Record<string, Record<string, unknown>>;
}

let persistedCache: PersistedTerminalsCache | null = null;

/** The parsed `terminals.json`, null when there is none, or `"unreadable"` when it exists but could not be read. */
async function readPersistedTerminals(
  opts: HcSessionResolveOptions,
): Promise<Record<string, Record<string, unknown>> | "unreadable" | null> {
  const filePath = join(hcCoreStateDir(opts), "terminals.json");
  let stat;
  try {
    stat = await lstat(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    const errno = extractErrorCode(err);
    observability.recordSessionRefMiss("hc_terminals_unreadable");
    log.warn(
      "hc_terminals_file_unreadable",
      { reason: "read_error", errno },
      { key: `hc_terminals:read_error:${errno}`, ...HC_SESSION_REF_LOG_RATE_LIMIT },
    );
    return "unreadable";
  }
  if (!stat.isFile() || stat.size > 4 * 1024 * 1024) {
    observability.recordSessionRefMiss("hc_terminals_unreadable");
    log.warn(
      "hc_terminals_file_unreadable",
      { reason: "unsafe_or_oversized" },
      { key: "hc_terminals:unsafe_or_oversized", ...HC_SESSION_REF_LOG_RATE_LIMIT },
    );
    return "unreadable";
  }
  if (
    persistedCache &&
    persistedCache.path === filePath &&
    persistedCache.mtimeMs === stat.mtimeMs &&
    persistedCache.size === stat.size &&
    persistedCache.ino === stat.ino
  ) {
    return persistedCache.terminals;
  }
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    const errno = extractErrorCode(err);
    observability.recordSessionRefMiss("hc_terminals_unreadable");
    log.warn(
      "hc_terminals_file_unreadable",
      { reason: "read_error", errno },
      { key: `hc_terminals:read_error:${errno}`, ...HC_SESSION_REF_LOG_RATE_LIMIT },
    );
    return "unreadable";
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    observability.recordSessionRefMiss("hc_terminals_unreadable");
    log.warn(
      "hc_terminals_file_unreadable",
      { reason: "invalid_json" },
      { key: "hc_terminals:invalid_json", ...HC_SESSION_REF_LOG_RATE_LIMIT },
    );
    return "unreadable";
  }
  const rawTerms = parsed?.terminals;
  if (!rawTerms || typeof rawTerms !== "object" || Array.isArray(rawTerms)) {
    observability.recordSessionRefMiss("hc_terminals_unreadable");
    log.warn(
      "hc_terminals_file_unreadable",
      { reason: "invalid_json" },
      { key: "hc_terminals:invalid_json", ...HC_SESSION_REF_LOG_RATE_LIMIT },
    );
    return "unreadable";
  }
  const terminals = rawTerms as Record<string, Record<string, unknown>>;
  persistedCache = { path: filePath, mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, terminals };
  return terminals;
}

type ParsedHcResumeWord =
  | { readonly kind: "argv"; readonly argv: string[] }
  | { readonly kind: "cleared" }
  | { readonly kind: "stale" }
  | { readonly kind: "absent" };

function parseHcResumeWordEntry(entry: unknown, expectedPid: number | null): ParsedHcResumeWord {
  if (Array.isArray(entry) && entry.every((item) => typeof item === "string")) {
    return entry.length === 0 ? { kind: "cleared" } : { kind: "argv", argv: entry as string[] };
  }
  if (!entry || typeof entry !== "object") return { kind: "absent" };
  const obj = entry as Record<string, unknown>;
  // An explicit `record: null` means the live process emitted an empty OSC 7577 clear (e.g. Codex `/new`).
  if ("record" in obj && obj.record === null) {
    return { kind: "cleared" };
  }
  const recObj =
    obj.record && typeof obj.record === "object" && !Array.isArray(obj.record)
      ? (obj.record as Record<string, unknown>)
      : obj;
  // `herdr-core` tracks owner `(pid, start)` liveness via `gone_since`; a non-null timestamp marks an exited/reused process.
  if (recObj.gone_since !== undefined && recObj.gone_since !== null) {
    return { kind: "stale" };
  }
  const owner =
    recObj.owner && typeof recObj.owner === "object" && !Array.isArray(recObj.owner)
      ? (recObj.owner as Record<string, unknown>)
      : null;
  if (owner && typeof owner.pid === "number" && expectedPid !== null && owner.pid !== expectedPid) {
    return { kind: "stale" };
  }
  const nested = recObj.argv;
  if (Array.isArray(nested) && nested.every((item) => typeof item === "string")) {
    return nested.length === 0 ? { kind: "cleared" } : { kind: "argv", argv: nested as string[] };
  }
  return { kind: "absent" };
}

/**
 * Inspect `herdr-core`'s persisted `terminals.json` OSC 7577 `resume.words` for the current foreground PID.
 *
 * Safety invariants:
 * - Local-only: remote addresses (`machine/addr`) always return `{ kind: "absent" }`.
 * - When `foregroundPid !== null`, inspect ONLY `words[String(foregroundPid)]` — never fall through to other PIDs'
 *   records left behind by exited processes or cleared by `/new`.
 * - Reject entries with `gone_since != null` or mismatched `owner.pid` (`herdr-core`'s `owner.start` uses platform
 *   boot ticks/mach time rather than `ps lstart`, so `herdr-core`'s own `gone_since` + exact PID guard PID reuse).
 * - Return `{ kind: "cleared" }` when `words[foregroundPid].record === null` (or `argv: []`) so stale launch-time
 *   `argv` (`codex resume <old>`) is suppressed after in-process `/new`.
 */
export async function readHcPersistedResumeState(
  address: string,
  agentKind: string,
  foregroundPid: number | null,
  opts: HcSessionResolveOptions = {},
): Promise<LiveResumeOutcome> {
  const parsedAddr = parseHcPaneId(address);
  if (!parsedAddr || parsedAddr.includes("/") || !DEFAULT_HOOK_AGENTS.has(agentKind)) {
    return { kind: "absent" };
  }
  const terminals = await readPersistedTerminals(opts);
  if (terminals === "unreadable") return { kind: "unreadable" };
  if (!terminals) return { kind: "absent" };

  const entry = terminals[parsedAddr] ?? Object.values(terminals).find((t) => t?.address === parsedAddr);
  if (!entry || typeof entry !== "object") return { kind: "absent" };
  const resume = entry.resume as Record<string, unknown> | null | undefined;
  const words = resume?.words;
  if (!words || typeof words !== "object") return { kind: "absent" };

  const paneId = toHcPaneId(parsedAddr);
  if (Array.isArray(words)) {
    const parsed = parseHcResumeWordEntry(words, foregroundPid);
    if (parsed.kind === "cleared") {
      log.debug(
        "hc_resume_state",
        { paneId, agent: agentKind, state: "cleared", stale: false },
        { key: `hc_resume:${paneId}:cleared`, ...HC_SESSION_REF_LOG_RATE_LIMIT },
      );
      return { kind: "cleared" };
    }
    if (parsed.kind === "stale") {
      log.debug(
        "hc_resume_state",
        { paneId, agent: agentKind, state: "stale", stale: true },
        { key: `hc_resume:${paneId}:stale`, ...HC_SESSION_REF_LOG_RATE_LIMIT },
      );
      return { kind: "absent" };
    }
    if (parsed.kind !== "argv") return { kind: "absent" };
    const ref = extractSessionRefFromArgv(agentKind, parsed.argv);
    return ref ? { kind: "ref", info: { source: `hc:${agentKind}`, agent: agentKind, ...ref } } : { kind: "absent" };
  }

  const map = words as Record<string, unknown>;
  if (foregroundPid !== null) {
    const key = String(foregroundPid);
    if (!Object.hasOwn(map, key)) return { kind: "absent" };
    const parsed = parseHcResumeWordEntry(map[key], foregroundPid);
    if (parsed.kind === "cleared") {
      log.debug(
        "hc_resume_state",
        { paneId, agent: agentKind, state: "cleared", stale: false },
        { key: `hc_resume:${paneId}:cleared`, ...HC_SESSION_REF_LOG_RATE_LIMIT },
      );
      return { kind: "cleared" };
    }
    if (parsed.kind === "stale") {
      log.debug(
        "hc_resume_state",
        { paneId, agent: agentKind, state: "stale", stale: true },
        { key: `hc_resume:${paneId}:stale`, ...HC_SESSION_REF_LOG_RATE_LIMIT },
      );
      return { kind: "absent" };
    }
    if (parsed.kind !== "argv") return { kind: "absent" };
    const ref = extractSessionRefFromArgv(agentKind, parsed.argv);
    return ref ? { kind: "ref", info: { source: `hc:${agentKind}`, agent: agentKind, ...ref } } : { kind: "absent" };
  }

  // Without a foreground PID, accept only when live non-gone entries agree on a single session ref; never guess.
  let unique: AgentSessionInfo | null = null;
  let sawStale = false;
  for (const val of Object.values(map)) {
    const parsed = parseHcResumeWordEntry(val, null);
    if (parsed.kind === "stale") {
      sawStale = true;
      continue;
    }
    if (parsed.kind !== "argv") continue;
    const ref = extractSessionRefFromArgv(agentKind, parsed.argv);
    if (!ref) continue;
    if (!unique) {
      unique = { source: `hc:${agentKind}`, agent: agentKind, ...ref };
    } else if (unique.kind !== ref.kind || unique.value !== ref.value) {
      log.debug(
        "hc_resume_state",
        { paneId, agent: agentKind, state: "ambiguous", stale: sawStale },
        { key: `hc_resume:${paneId}:ambiguous`, ...HC_SESSION_REF_LOG_RATE_LIMIT },
      );
      return { kind: "ambiguous" };
    }
  }
  return unique ? { kind: "ref", info: unique } : { kind: "absent" };
}

/**
 * Read-only lookup of `herdr-core`'s persisted `terminals.json` OSC 7577 `resume.words`
 * (e.g. `codex resume <id>` or `pi --session <id|path>` keyed by live foreground PID).
 */
export async function readHcPersistedResumeRef(
  address: string,
  agentKind: string,
  foregroundPid: number | null,
  opts: HcSessionResolveOptions = {},
): Promise<AgentSessionInfo | null> {
  const outcome = await readHcPersistedResumeState(address, agentKind, foregroundPid, opts);
  return outcome.kind === "ref" ? outcome.info : null;
}

/**
 * Resolve `AgentSessionInfo | null` for a `herdr-core` terminal via ordered layers:
 *  1. Hook file (`~/.local/state/paseo-mux/hc-sessions/addr-<addr>.json`) — local only
 *  2. Live PID-matched `herdr-core` persisted `terminals.json` OSC 7577 `resume.words` — local only
 *  3. CLI resume flags in `terminal.foreground.argv` (suppressed if OSC 7577 explicitly cleared for this PID)
 *  4. Injected native PID session readers from `AgentProbeTable` — local only
 */
export async function resolveHcSessionRef(
  input: {
    address: string;
    agentKind: string;
    foregroundPid: number | null;
    foregroundArgv?: readonly string[] | null;
  },
  opts: HcSessionResolveOptions = {},
): Promise<AgentSessionInfo | null> {
  const parsedAddr = parseHcPaneId(input.address);
  const isLocal = parsedAddr !== null && !parsedAddr.includes("/");

  return resolveLayeredSessionRef({
    paneId: parsedAddr ? toHcPaneId(parsedAddr) : undefined,
    agentKind: input.agentKind,
    argvSourcePrefix: "hc",
    pidSourcePrefix: "herdr-core",
    isLocal,
    readHook: (livePids) => readHcSessionHook(input.address, input.agentKind, opts, livePids),
    readLiveResume: () => readHcPersistedResumeState(input.address, input.agentKind, input.foregroundPid, opts),
    liveResumeLocalOnly: true,
    foregroundArgv: input.foregroundArgv,
    pid: input.foregroundPid,
    pidContext: { home: opts.home, env: opts.env, procRoot: opts.procRoot },
    probes: opts.probes,
    onUnreadable: opts.onUnreadable,
  });
}
