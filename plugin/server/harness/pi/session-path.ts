import { constants } from "node:fs";
import { lstat, open, opendir, realpath, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import type { AgentSessionRef } from "../../backend/protocol.js";
import { createLogger, extractErrorCode, hashShort } from "../../log.js";
import { observability } from "../../observability.js";
import { parsePiHeader, record, string, type PiSessionHeader } from "./transcript.js";

const log = createLogger("transcript");

class PiScanBudgetError extends Error {
  constructor(readonly reason: "max_entries" | "max_ms") {
    super("Pi session scan exceeded its budget");
    this.name = "PiScanBudgetError";
  }
}

class PiUnsafePathError extends Error {
  constructor() {
    super("Unsafe Pi session root");
    this.name = "PiUnsafePathError";
  }
}

export const MAX_PI_HEADER_BYTES = 1024 * 1024;
export const MAX_PI_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

export interface PiPathContext {
  cwd: string;
  home?: string;
  env?: Readonly<NodeJS.ProcessEnv>;
  /** Trusted process launch metadata, when available. Never parse a shell command string. */
  argv?: readonly string[];
  signal?: AbortSignal;
}

export type PiSessionRef = AgentSessionRef & { source?: string; agent?: string };

const OFFICIAL_PI_REF_SOURCES: ReadonlySet<string> = new Set([
  "hc:pi",
  "rex:pi",
  "rex:resume:pi",
  "tmux:pi",
  "herdr-core:pi-pid",
  "rex:pi-pid",
  "tmux:pi-pid",
]);

/** A ref a backend reported for a Pi pane it detected itself (hook, argv, PID probe, or Rex OSC 7577 resume record). */
export function isOfficialPiRef(ref: PiSessionRef): boolean {
  return ref.agent === "pi" && ref.source !== undefined && OFFICIAL_PI_REF_SOURCES.has(ref.source);
}

function option(argv: readonly string[] | undefined, name: string): string | undefined {
  let value: string | undefined;
  for (let index = 0; argv && index < argv.length; index++) {
    if (argv[index] === "--") break;
    if (argv[index] === name && argv[index + 1]) value = argv[++index];
  }
  return value;
}

function resolveSetting(value: string, cwd: string, home: string): string {
  if (value.startsWith("file://")) return fileURLToPath(value);
  if (value === "~") return home;
  if (value.startsWith("~/")) return resolve(home, value.slice(2));
  return resolve(cwd, value);
}

export function piAgentDir(context: PiPathContext): string {
  const home = context.home ?? homedir();
  const env = context.env ?? process.env;
  const configured = option(context.argv, "--agent-dir") || env.PI_CODING_AGENT_DIR;
  return configured ? resolveSetting(configured, context.cwd, home) : join(home, ".pi", "agent");
}

export function piDefaultSessionDir(cwd: string, agentDir: string): string {
  return join(agentDir, "sessions", `--${resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** A missing descendant is allowed, provided its existing ancestors are real directories. */
export async function safePathState(path: string, type: "file" | "directory"): Promise<"present" | "missing" | "unsafe"> {
  let current = path;
  try {
    while (true) {
      const stat = await lstat(current).catch((error: unknown) => {
        if (!missing(error)) throw error;
        return undefined;
      });
      if (stat) {
        const expected = current === path && type === "file" ? stat.isFile() : stat.isDirectory();
        if (!expected || await realpath(current) !== current) return "unsafe";
        return current === path ? "present" : "missing";
      }
      const parent = dirname(current);
      if (current === parent) return "unsafe";
      current = parent;
    }
  } catch {
    return "unsafe";
  }
}

export function normalizePiSessionPath(value: string): string | undefined {
  if (!isAbsolute(value) || value.includes("\0") || value.split(sep).includes("..") || extname(value) !== ".jsonl") return undefined;
  return normalize(value);
}

export async function openSafePiFile(path: string, maxBytes: number): Promise<{
  file: FileHandle;
  size: number;
  identity: string;
  revision: string;
  updatedAt: string;
} | undefined> {
  if (await safePathState(path, "file") !== "present") return undefined;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return undefined;
  let usable = false;
  try {
    const stat = await file.stat({ bigint: true });
    const current = await lstat(path, { bigint: true });
    usable = stat.isFile() && stat.size <= maxBytes && current.isFile() &&
      current.dev === stat.dev && current.ino === stat.ino && await realpath(path) === path;
    if (usable) {
      const identity = `${stat.dev}:${stat.ino}`;
      const revision = `${identity}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      return { file, size: Number(stat.size), identity, revision, updatedAt: stat.mtime.toISOString() };
    }
  } finally {
    if (!usable) await file.close();
  }
}

async function settingsSessionDir(path: string): Promise<string | undefined> {
  const opened = await openSafePiFile(path, MAX_PI_HEADER_BYTES).catch(() => undefined);
  if (!opened) return undefined;
  try {
    const bytes = Buffer.alloc(opened.size);
    const { bytesRead } = await opened.file.read(bytes);
    return string(record(JSON.parse(bytes.toString("utf8", 0, bytesRead)))?.sessionDir);
  } catch {
    return undefined;
  } finally {
    await opened.file.close();
  }
}

export async function piSessionDir(context: PiPathContext): Promise<string> {
  const { cwd } = context;
  const home = context.home ?? homedir();
  const agentDir = piAgentDir(context);
  const explicit = option(context.argv, "--session-dir") || (context.env ?? process.env).PI_CODING_AGENT_SESSION_DIR;
  if (explicit) return resolveSetting(explicit, cwd, home);
  const project = await settingsSessionDir(join(cwd, ".pi", "settings.json"));
  const setting = project ?? await settingsSessionDir(join(agentDir, "settings.json"));
  return setting ? resolveSetting(setting, cwd, home) : piDefaultSessionDir(cwd, agentDir);
}

async function inspectPiHeader(path: string, maxFileBytes: number): Promise<{ header: PiSessionHeader; size: number } | undefined> {
  const opened = await openSafePiFile(path, maxFileBytes).catch(() => undefined);
  if (!opened) return undefined;
  try {
    const chunks: Buffer[] = [];
    const buffer = Buffer.alloc(4096);
    for (let offset = 0; offset < Math.min(opened.size, MAX_PI_HEADER_BYTES);) {
      const length = Math.min(buffer.length, opened.size - offset, MAX_PI_HEADER_BYTES - offset);
      const { bytesRead } = await opened.file.read(buffer, 0, length, offset);
      if (!bytesRead) break;
      const newline = buffer.subarray(0, bytesRead).indexOf(10);
      chunks.push(Buffer.from(buffer.subarray(0, newline < 0 ? bytesRead : newline)));
      if (newline >= 0) {
        const header = parsePiHeader(Buffer.concat(chunks).toString("utf8"));
        return header ? { header, size: opened.size } : undefined;
      }
      offset += bytesRead;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    await opened.file.close();
  }
}

export async function readPiHeader(path: string): Promise<PiSessionHeader | undefined> {
  return (await inspectPiHeader(path, MAX_PI_TRANSCRIPT_BYTES))?.header;
}

const MAX_SCAN_ENTRIES = 4096;
const MAX_SCAN_MS = 1500;

export function piScanBudget(signal?: AbortSignal) {
  let remaining = MAX_SCAN_ENTRIES;
  const deadline = performance.now() + MAX_SCAN_MS;
  return () => {
    signal?.throwIfAborted();
    if (remaining-- <= 0) throw new PiScanBudgetError("max_entries");
    if (performance.now() > deadline) throw new PiScanBudgetError("max_ms");
  };
}

/** Only descend into Pi's immediate encoded cwd directories, once. */
export async function* scanPiFiles(root: string, descend: boolean, check: () => void): AsyncGenerator<string> {
  check();
  const state = await safePathState(root, "directory");
  if (state === "missing") return;
  if (state === "unsafe") throw new PiUnsafePathError();
  const dir = await opendir(root);
  for await (const entry of dir) {
    check();
    const path = join(root, entry.name);
    if (entry.isFile() && extname(path) === ".jsonl") yield path;
    if (descend && entry.isDirectory() && /^--.*--$/.test(entry.name)) {
      yield* scanPiFiles(path, false, check);
    }
  }
}

/** Pi names a session file `<ISO time with : and . as ->_<session id>.jsonl`; only a full UUID id is taken from it. */
const PI_SESSION_FILE = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

/**
 * Pi's companion names a session by its file, its backend resume report (OSC 7577) by its id. A path and an id are one
 * session only when the file is named for exactly that id. Two paths or two ids are compared by the caller, literally.
 *
 * Not told apart: a copy of the file, same name, in another folder, opened by this same process while the companion
 * answers nothing. The id is all there is to compare then; with the companion up the paths differ and do not match.
 */
export function isSamePiSessionRef(a: AgentSessionRef, b: AgentSessionRef): boolean {
  const [file, id] = a.kind === "path" ? [a, b] : [b, a];
  if (file.kind !== "path" || id.kind !== "id") return false;
  const path = normalizePiSessionPath(file.value);
  return path !== undefined && PI_SESSION_FILE.exec(basename(path))?.[1] === id.value;
}

export interface ResolvedPiSession {
  path: string;
  nativeSessionKey: string;
  /** Pin ID-based lookups across file replacement. */
  expectedSessionId?: string;
}

export async function resolvePiSession(ref: PiSessionRef | null, context: PiPathContext): Promise<ResolvedPiSession | null> {
  if (!ref || ((ref.source !== undefined || ref.agent !== undefined) && !isOfficialPiRef(ref))) return null;
  const { signal } = context;
  try {
    signal?.throwIfAborted();
    if (ref.kind === "path") {
      const path = normalizePiSessionPath(ref.value);
      if (!path) return null;
      const state = await safePathState(path, "file");
      if (state === "unsafe") {
        observability.recordTranscriptEvent("unsafe");
        log.warn(
          "transcript_path_unsafe",
          { adapter: "pi", reason: "unsafe_file_path" },
          { key: `pi:unsafe_path:${hashShort(path)}` },
        );
        return null;
      }
      if (state === "present") {
        const candidate = await inspectPiHeader(path, Number.MAX_SAFE_INTEGER);
        if (!candidate) {
          log.warn(
            "transcript_resolve_failed",
            { adapter: "pi", reason: "bad_header" },
            { key: `pi:bad_header:${hashShort(path)}` },
          );
          return null;
        }
        if (candidate.size > MAX_PI_TRANSCRIPT_BYTES) {
          observability.recordTranscriptEvent("oversized");
          log.warn(
            "transcript_oversized",
            { adapter: "pi" },
            { key: `pi:oversized:${hashShort(path)}` },
          );
          return null;
        }
      }
      signal?.throwIfAborted();
      return { path, nativeSessionKey: path };
    }
    if (ref.kind !== "id" || !ref.value.trim() || ref.value.length > 512 || /[/\\\0]/.test(ref.value)) return null;
    if (!isAbsolute(context.cwd) || context.cwd.includes("\0")) return null;
    const effective = await piSessionDir(context);
    const profileRoot = join(piAgentDir(context), "sessions");
    const roots = new Map([[effective, false], [profileRoot, true]]);
    const check = piScanBudget(signal);
    let match: string | undefined;
    const visited = new Set<string>();
    for (const [root, descend] of roots) {
      for await (const path of scanPiFiles(root, descend, check)) {
        if (visited.has(path)) continue;
        visited.add(path);
        // Bound header reads independently of file size. An oversized exact
        // match must still prevent us from selecting a different file.
        const candidate = await inspectPiHeader(path, Number.MAX_SAFE_INTEGER);
        if (candidate?.header.id !== ref.value) continue;
        if (match) {
          log.warn(
            "transcript_resolve_failed",
            { adapter: "pi", reason: "duplicate_session_id" },
            { key: "pi:duplicate_session_id" },
          );
          return null;
        }
        if (candidate.size > MAX_PI_TRANSCRIPT_BYTES) {
          observability.recordTranscriptEvent("oversized");
          log.warn(
            "transcript_oversized",
            { adapter: "pi" },
            { key: `pi:oversized:${hashShort(path)}` },
          );
          return null;
        }
        match = path;
      }
    }
    check();
    return match ? { path: match, nativeSessionKey: ref.value, expectedSessionId: ref.value } : null;
  } catch (err) {
    // A partial scan cannot establish uniqueness.
    if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) return null;
    if (err instanceof PiScanBudgetError) {
      observability.recordTranscriptEvent("scan_budget_hit");
      log.warn(
        "transcript_scan_budget_hit",
        { adapter: "pi", reason: err.reason },
        { key: `pi:scan_budget:${err.reason}` },
      );
      return null;
    }
    if (err instanceof PiUnsafePathError) {
      observability.recordTranscriptEvent("unsafe");
      log.warn(
        "transcript_path_unsafe",
        { adapter: "pi", reason: "unsafe_session_root" },
        { key: "pi:unsafe_session_root" },
      );
      return null;
    }
    const errno = extractErrorCode(err);
    log.warn(
      "transcript_resolve_failed",
      { adapter: "pi", reason: "unexpected_error", errno },
      { key: `pi:unexpected:${errno}` },
    );
    return null;
  }
}

/** Check a trusted backend path against a known root without walking arbitrary descendants. */
export function inPiForkRoot(path: string, roots: readonly string[], profileRoot?: string): boolean {
  const directory = dirname(path);
  return roots.includes(directory) || (profileRoot !== undefined && dirname(directory) === profileRoot &&
    /^--.*--$/.test(basename(directory)));
}
