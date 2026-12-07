import { STATE_DIR_NAME } from "../../shared/persisted-names.js";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { AgentSessionInfo } from "../backend/protocol.js";
import { isValidRexBlockId, parseRexPaneId, sanitizeRexBlockFilename } from "./ids.js";

const MAX_HOOK_BYTES = 64 * 1024;
const ALLOWED_AGENTS = new Set(["claude", "codex", "agy", "pi"]);

export interface RexHookStoreOptions {
  /** Override `~/.local/state/paseo4herdr/rex-sessions` for deterministic tests. */
  hookStateDir?: string;
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
}

export interface RexHookSessionRecord {
  blockId: string;
  agent: string;
  kind: "id" | "path";
  value: string;
  pid?: number;
  updatedAt: string;
}

function expandTilde(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return resolve(home, value.slice(2));
  return value;
}

/** Directory holding per-block Rex session hook JSON files (`~/.local/state/paseo4herdr/rex-sessions`). */
export function rexHookStateDir(opts: RexHookStoreOptions = {}): string {
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  if (opts.hookStateDir) return resolve(home, expandTilde(opts.hookStateDir, home));
  const envOverride = env.PASEO4HERDR_REX_STATE_DIR?.trim();
  if (envOverride) return resolve(home, expandTilde(envOverride, home));
  const xdg = env.XDG_STATE_HOME?.trim();
  const stateRoot = xdg ? resolve(home, expandTilde(xdg, home)) : join(home, ".local", "state");
  return join(stateRoot, STATE_DIR_NAME, "rex-sessions");
}

/** Path of the JSON hook record for one Rex block (`block:<uuid>` -> `.../block-<uuid>.json`). */
export function rexSessionHookFilePath(blockId: string, opts: RexHookStoreOptions = {}): string | null {
  const safeName = sanitizeRexBlockFilename(blockId);
  if (!safeName) return null;
  return join(rexHookStateDir(opts), `${safeName}.json`);
}

function normalizeBlockId(raw: string): string | null {
  const parsed = parseRexPaneId(raw);
  if (parsed) return parsed;
  return isValidRexBlockId(raw) ? raw : null;
}

function sanitizeHookValue(kind: "id" | "path", raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096 || trimmed.includes("\0") || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return null;
  }
  if (kind === "path") {
    if (!isAbsolute(trimmed) || trimmed.split(/[\\/]/).includes("..")) return null;
    return trimmed;
  }
  if (trimmed.startsWith("-") || trimmed.includes("..") || !/^[A-Za-z0-9][A-Za-z0-9._:-]{1,255}$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Read a lightweight `$REX_BLOCK` session hook file (`~/.local/state/paseo4herdr/rex-sessions/block-<uuid>.json`).
 * Strictly rejects symlinks, oversized files, mismatched block IDs, and malformed values.
 */
export async function readRexSessionHook(
  blockId: string,
  expectedAgent?: string | null,
  opts: RexHookStoreOptions = {},
): Promise<AgentSessionInfo | null> {
  const nativeBlock = normalizeBlockId(blockId);
  if (!nativeBlock) return null;
  const filePath = rexSessionHookFilePath(nativeBlock, opts);
  if (!filePath) return null;

  try {
    const stat = await lstat(filePath);
    if (!stat.isFile() || stat.size > MAX_HOOK_BYTES) return null;
    const raw = JSON.parse(await readFile(filePath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    if (rec.blockId !== nativeBlock) return null;
    if (typeof rec.agent !== "string" || !ALLOWED_AGENTS.has(rec.agent)) return null;
    if (expectedAgent && rec.agent !== expectedAgent) return null;
    if (rec.kind !== "id" && rec.kind !== "path") return null;
    if (typeof rec.value !== "string") return null;
    const value = sanitizeHookValue(rec.kind, rec.value);
    if (!value) return null;
    return {
      source: `rex:${rec.agent}`,
      agent: rec.agent,
      kind: rec.kind,
      value,
    };
  } catch {
    return null;
  }
}

/** Atomically write a Rex session hook record (0700 dir, 0600 file). */
export async function writeRexSessionHook(
  record: Omit<RexHookSessionRecord, "updatedAt"> & { updatedAt?: string },
  opts: RexHookStoreOptions = {},
): Promise<void> {
  const nativeBlock = normalizeBlockId(record.blockId);
  if (!nativeBlock) throw new Error(`Invalid Rex blockId: ${record.blockId}`);
  const filePath = rexSessionHookFilePath(nativeBlock, opts);
  if (!filePath) throw new Error(`Invalid Rex blockId: ${record.blockId}`);
  if (!ALLOWED_AGENTS.has(record.agent)) throw new Error(`Unsupported Rex hook agent: ${record.agent}`);
  const value = sanitizeHookValue(record.kind, record.value);
  if (!value) throw new Error(`Invalid Rex session hook value for ${record.kind}`);

  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.rex-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
  const payload: RexHookSessionRecord = {
    blockId: nativeBlock,
    agent: record.agent,
    kind: record.kind,
    value,
    ...(typeof record.pid === "number" ? { pid: record.pid } : {}),
    updatedAt: record.updatedAt ?? new Date().toISOString(),
  };
  try {
    await writeFile(tmp, `${JSON.stringify(payload)}\n`, { flag: "wx", mode: 0o600 });
    await rename(tmp, filePath);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Remove a Rex session hook file if present. */
export async function clearRexSessionHook(blockId: string, opts: RexHookStoreOptions = {}): Promise<void> {
  const filePath = rexSessionHookFilePath(blockId, opts);
  if (!filePath) return;
  await rm(filePath, { force: true }).catch(() => undefined);
}
