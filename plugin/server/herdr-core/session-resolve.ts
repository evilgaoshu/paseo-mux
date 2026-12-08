import { STATE_DIR_NAME } from "../../shared/persisted-names.js";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, resolve } from "node:path";
import type { AgentSessionInfo, AgentSessionRef } from "../backend/protocol.js";
import { readAgyPidSessionId } from "../harness/agy/paths.js";
import { readClaudePidSessionId } from "../harness/claude/paths.js";
import { parseHcPaneId, sanitizeHcAddrFilename } from "./ids.js";

export interface HcSessionResolveOptions {
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  hookStateDir?: string;
  hcStateDir?: string;
  session?: string;
  procRoot?: string;
}

export interface HcHookSessionRecord {
  address: string;
  agent: string;
  kind: "id" | "path";
  value: string;
  updatedAt?: string;
  pid?: number;
}

const VALID_AGENTS = new Set(["claude", "codex", "agy", "pi"]);
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{3,255}$/;

function expandTilde(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  return value;
}

/** Directory holding per-terminal `herdr-core` session hook JSON files (`~/.local/state/paseo-mux/hc-sessions`). */
export function hcHookStateDir(opts: HcSessionResolveOptions = {}): string {
  if (opts.hookStateDir) return opts.hookStateDir;
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const override = env.PASEO_MUX_HC_STATE_DIR?.trim();
  if (override) return resolve(home, expandTilde(override, home));
  const xdgState = env.XDG_STATE_HOME?.trim();
  const stateRoot = xdgState ? resolve(home, expandTilde(xdgState, home)) : join(home, ".local", "state");
  return join(stateRoot, STATE_DIR_NAME, "hc-sessions");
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

function sanitizeId(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!SAFE_SESSION_ID_RE.test(trimmed) || trimmed.includes("..")) return null;
  return trimmed;
}

function sanitizePath(value: string | undefined): string | null {
  if (!value || value.length > 4096 || value.includes("\0")) return null;
  const trimmed = value.trim();
  if (!isAbsolute(trimmed) || trimmed.split(/[\\/]/).includes("..")) return null;
  return normalize(trimmed);
}

const NODE_ARGV0 = new Set(["node", "nodejs"]);
const argvBaseName = (value: string) => value.slice(Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")) + 1);

function flagValue(argv: readonly string[], names: readonly string[]): string | undefined {
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") break;
    for (const name of names) {
      if (token === name && i + 1 < argv.length) {
        return argv[i + 1];
      }
      if (name.startsWith("--") && token.startsWith(`${name}=`)) {
        return token.slice(name.length + 1);
      }
    }
  }
  return undefined;
}

/**
 * Extract a sanitized `AgentSessionRef` from a running agent's CLI `argv` (e.g. `agy --conversation <id>`,
 * `claude --resume <id>`, `codex resume <id>`, `pi --session <path|id>`).
 */
export function extractSessionRefFromArgv(
  agentKind: string,
  argv: readonly string[] | null | undefined,
): AgentSessionRef | null {
  if (!argv || argv.length < 2) return null;

  switch (agentKind) {
    case "agy": {
      const val = sanitizeId(flagValue(argv, ["--conversation", "--resume", "-r"]));
      return val ? { kind: "id", value: val } : null;
    }
    case "claude": {
      const val = sanitizeId(flagValue(argv, ["--resume", "-r", "--session-id"]));
      return val ? { kind: "id", value: val } : null;
    }
    case "codex": {
      const flagVal = sanitizeId(flagValue(argv, ["--resume", "--session"]));
      if (flagVal) return { kind: "id", value: flagVal };
      // `node .../codex.js resume <id>` (npm install): the first positional is the script, not the subcommand.
      let skipScript = NODE_ARGV0.has(argvBaseName(argv[0] ?? ""));
      for (let i = 1; i < argv.length - 1; i++) {
        const token = argv[i]!;
        if (token.startsWith("-")) continue;
        if (skipScript) {
          skipScript = false;
          continue;
        }
        if (token === "resume") {
          const id = sanitizeId(argv[i + 1]);
          return id ? { kind: "id", value: id } : null;
        }
        break;
      }
      return null;
    }
    case "pi": {
      const raw = flagValue(argv, ["--session", "-s"]);
      if (!raw) return null;
      const abs = sanitizePath(raw);
      if (abs) return { kind: "path", value: abs };
      const id = sanitizeId(raw);
      return id ? { kind: "id", value: id } : null;
    }
    default:
      return null;
  }
}

/**
 * Layer 1: Read a lightweight `herdr-core` session hook file (`~/.local/state/paseo-mux/hc-sessions/addr-<addr>.json`).
 * Rejects symlinks (`lstat().isFile()`), oversized/malformed files, or mismatched address/agent.
 */
export async function readHcSessionHook(
  address: string,
  expectedAgent: string,
  opts: HcSessionResolveOptions = {},
): Promise<AgentSessionInfo | null> {
  const parsedAddr = parseHcPaneId(address);
  if (!parsedAddr || !VALID_AGENTS.has(expectedAgent)) return null;
  const filePath = hcSessionHookFilePath(parsedAddr, opts);
  if (!filePath) return null;

  try {
    const stat = await lstat(filePath);
    if (!stat.isFile() || stat.size > 64 * 1024) return null;
    const raw = JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (raw.address !== parsedAddr || raw.agent !== expectedAgent) return null;
    const kind = raw.kind === "path" || raw.kind === "id" ? raw.kind : null;
    const rawVal = typeof raw.value === "string" ? raw.value : undefined;
    const value = kind === "path" ? sanitizePath(rawVal) : kind === "id" ? sanitizeId(rawVal) : null;
    if (!kind || !value) return null;
    return {
      source: `hc:${expectedAgent}`,
      agent: expectedAgent,
      kind,
      value,
    };
  } catch {
    return null;
  }
}

/** Atomically write a `herdr-core` session hook file (0600 file, 0700 dir). */
export async function writeHcSessionHook(
  record: HcHookSessionRecord,
  opts: HcSessionResolveOptions = {},
): Promise<string> {
  const parsedAddr = parseHcPaneId(record.address);
  if (!parsedAddr) throw new Error(`Invalid herdr-core terminal address: ${record.address}`);
  const dir = hcHookStateDir(opts);
  const filePath = hcSessionHookFilePath(parsedAddr, opts)!;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const payload = JSON.stringify({
    address: parsedAddr,
    agent: record.agent,
    kind: record.kind,
    value: record.value,
    updatedAt: record.updatedAt ?? new Date().toISOString(),
    ...(record.pid !== undefined ? { pid: record.pid } : {}),
  });
  try {
    await writeFile(tmp, payload + "\n", { flag: "wx", mode: 0o600 });
    await rename(tmp, filePath);
    return filePath;
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Remove a `herdr-core` session hook file if present. */
export async function clearHcSessionHook(address: string, opts: HcSessionResolveOptions = {}): Promise<void> {
  const filePath = hcSessionHookFilePath(address, opts);
  if (!filePath) return;
  await rm(filePath, { force: true }).catch(() => undefined);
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
 * Layer 3: Read-only fallback reading `herdr-core`'s persisted `terminals.json` OSC 7577 `resume.words`
 * (e.g. `pi --session <id|path>` keyed by PID).
 */
export async function readHcPersistedResumeRef(
  address: string,
  agentKind: string,
  foregroundPid: number | null,
  opts: HcSessionResolveOptions = {},
): Promise<AgentSessionInfo | null> {
  const parsedAddr = parseHcPaneId(address);
  if (!parsedAddr || parsedAddr.includes("/") || !VALID_AGENTS.has(agentKind)) return null;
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
 *  3. Native PID session records (Claude `~/.claude/sessions/<pid>.json`, Antigravity `/proc/<pid>/fd/*` `presence/<id>.lock`) — local only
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

  if (isLocal) {
    const fromHook = await readHcSessionHook(input.address, input.agentKind, opts);
    if (fromHook) return fromHook;
  }

  const fromArgv = extractSessionRefFromArgv(input.agentKind, input.foregroundArgv);
  if (fromArgv) {
    return { source: `hc:${input.agentKind}`, agent: input.agentKind, ...fromArgv };
  }

  if (!isLocal) return null;

  if (input.agentKind === "claude" && typeof input.foregroundPid === "number") {
    const pidSessionId = await readClaudePidSessionId(input.foregroundPid, { home: opts.home, env: opts.env });
    if (pidSessionId) {
      return { source: "herdr-core:claude-pid", agent: "claude", kind: "id", value: pidSessionId };
    }
  }

  if (input.agentKind === "agy" && typeof input.foregroundPid === "number") {
    const pidSessionId = await readAgyPidSessionId(input.foregroundPid, {
      home: opts.home,
      env: opts.env,
      procRoot: opts.procRoot,
    });
    if (pidSessionId) {
      return { source: "herdr-core:agy-pid", agent: "agy", kind: "id", value: pidSessionId };
    }
  }

  return readHcPersistedResumeRef(input.address, input.agentKind, input.foregroundPid, opts);
}
