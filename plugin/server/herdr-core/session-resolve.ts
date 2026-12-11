import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentProbeTable } from "../backend/agent-probes.js";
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
} from "../backend/session-ref.js";
import { parseHcPaneId, sanitizeHcAddrFilename } from "./ids.js";

export { extractSessionRefFromArgv };

export interface HcSessionResolveOptions {
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  hookStateDir?: string;
  hcStateDir?: string;
  session?: string;
  procRoot?: string;
  probes?: AgentProbeTable;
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
  terminals: Record<string, Record<string, unknown>>;
}

let persistedCache: PersistedTerminalsCache | null = null;

async function readPersistedTerminals(
  opts: HcSessionResolveOptions,
): Promise<Record<string, Record<string, unknown>> | null> {
  const filePath = join(hcCoreStateDir(opts), "terminals.json");
  try {
    const stat = await lstat(filePath);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return null;
    if (
      persistedCache &&
      persistedCache.path === filePath &&
      persistedCache.mtimeMs === stat.mtimeMs &&
      persistedCache.size === stat.size
    ) {
      return persistedCache.terminals;
    }
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>;
    const rawTerms = parsed?.terminals;
    if (!rawTerms || typeof rawTerms !== "object" || Array.isArray(rawTerms)) return null;
    const terminals = rawTerms as Record<string, Record<string, unknown>>;
    persistedCache = { path: filePath, mtimeMs: stat.mtimeMs, size: stat.size, terminals };
    return terminals;
  } catch {
    return null;
  }
}

function argvFromResumeWordEntry(entry: unknown): string[] | null {
  if (Array.isArray(entry) && entry.every((item) => typeof item === "string")) {
    return entry as string[];
  }
  if (!entry || typeof entry !== "object") return null;
  const obj = entry as Record<string, unknown>;
  const nested = obj.record && typeof obj.record === "object" ? (obj.record as Record<string, unknown>).argv : obj.argv;
  if (Array.isArray(nested) && nested.every((item) => typeof item === "string")) {
    return nested as string[];
  }
  return null;
}

/**
 * Layer 4: Read-only fallback reading `herdr-core`'s persisted `terminals.json` OSC 7577 `resume.words`
 * (e.g. `pi --session <id|path>` keyed by PID).
 */
export async function readHcPersistedResumeRef(
  address: string,
  agentKind: string,
  foregroundPid: number | null,
  opts: HcSessionResolveOptions = {},
): Promise<AgentSessionInfo | null> {
  const parsedAddr = parseHcPaneId(address);
  if (!parsedAddr || parsedAddr.includes("/") || !DEFAULT_HOOK_AGENTS.has(agentKind)) return null;
  const terminals = await readPersistedTerminals(opts);
  if (!terminals) return null;

  const entry = terminals[parsedAddr] ?? Object.values(terminals).find((t) => t?.address === parsedAddr);
  if (!entry || typeof entry !== "object") return null;
  const resume = entry.resume as Record<string, unknown> | null | undefined;
  const words = resume?.words;
  if (!words || typeof words !== "object") return null;

  const candidates: Array<{ time: number; argv: string[] }> = [];
  if (Array.isArray(words)) {
    const argv = argvFromResumeWordEntry(words);
    if (argv) candidates.push({ time: 0, argv });
  } else {
    const map = words as Record<string, unknown>;
    if (foregroundPid !== null && Object.hasOwn(map, String(foregroundPid))) {
      const exact = argvFromResumeWordEntry(map[String(foregroundPid)]);
      if (exact) {
        const ref = extractSessionRefFromArgv(agentKind, exact);
        if (ref) return { source: `hc:${agentKind}`, agent: agentKind, ...ref };
      }
    }
    for (const val of Object.values(map)) {
      const argv = argvFromResumeWordEntry(val);
      if (!argv) continue;
      const time = val && typeof val === "object" && typeof (val as Record<string, unknown>).time === "number"
        ? ((val as Record<string, unknown>).time as number)
        : 0;
      candidates.push({ time, argv });
    }
  }

  candidates.sort((a, b) => b.time - a.time);
  for (const candidate of candidates) {
    const ref = extractSessionRefFromArgv(agentKind, candidate.argv);
    if (ref) return { source: `hc:${agentKind}`, agent: agentKind, ...ref };
  }
  return null;
}

/**
 * Resolve `AgentSessionInfo | null` for a `herdr-core` terminal via ordered layers:
 *  1. Hook file (`~/.local/state/paseo-mux/hc-sessions/addr-<addr>.json`) — local only
 *  2. CLI resume flags in `terminal.foreground.argv`
 *  3. Injected native PID session readers from `AgentProbeTable` — local only
 *  4. Read-only `herdr-core` persisted `terminals.json` OSC 7577 `resume.words` — local only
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
    agentKind: input.agentKind,
    argvSourcePrefix: "hc",
    pidSourcePrefix: "herdr-core",
    isLocal,
    readHook: (livePids) => readHcSessionHook(input.address, input.agentKind, opts, livePids),
    foregroundArgv: input.foregroundArgv,
    pid: input.foregroundPid,
    pidContext: { home: opts.home, env: opts.env, procRoot: opts.procRoot },
    probes: opts.probes,
    readFallback: () => readHcPersistedResumeRef(input.address, input.agentKind, input.foregroundPid, opts),
    fallbackLocalOnly: true,
  });
}
