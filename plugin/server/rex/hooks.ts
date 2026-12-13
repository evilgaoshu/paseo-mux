import { join } from "node:path";
import { REX_EVENTS_SUBDIR } from "../../shared/persisted-names.js";
import { resolveHookEventsDir } from "../backend/hook-events.js";
import {
  clearHookSessionRecord,
  DEFAULT_HOOK_AGENTS,
  readHookSessionRecord,
  resolveHookStateDir,
  sanitizeStrictHookValue,
  writeHookSessionRecord,
} from "../backend/hook-store.js";
import type { AgentSessionInfo } from "../backend/protocol.js";
import { isValidRexBlockId, parseRexPaneId, sanitizeRexBlockFilename } from "./ids.js";

export interface RexHookStoreOptions {
  /** Override `~/.local/state/paseo-mux/rex-sessions` for deterministic tests. */
  hookStateDir?: string;
  /** Override `~/.local/state/paseo-mux/rex-events` for deterministic tests. */
  hookEventsDir?: string;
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

/** Directory holding per-block Rex session hook JSON files (`~/.local/state/paseo-mux/rex-sessions`). */
export function rexHookStateDir(opts: RexHookStoreOptions = {}): string {
  return resolveHookStateDir({
    subdir: "rex-sessions",
    envVar: "PASEO_MUX_REX_STATE_DIR",
    explicitDir: opts.hookStateDir,
    resolveExplicitDir: true,
    home: opts.home,
    env: opts.env,
  });
}

/** Directory holding immutable per-event async hook JSON files for local Rex blocks (`~/.local/state/paseo-mux/rex-events`). */
export function rexEventsStateDir(opts: RexHookStoreOptions = {}): string {
  return resolveHookEventsDir({
    subdir: REX_EVENTS_SUBDIR,
    envVar: "PASEO_MUX_REX_EVENTS_DIR",
    explicitDir: opts.hookEventsDir,
    resolveExplicitDir: true,
    home: opts.home,
    env: opts.env,
  });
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

/**
 * Read a lightweight `$REX_BLOCK` session hook file (`~/.local/state/paseo-mux/rex-sessions/block-<uuid>.json`).
 * Strictly rejects symlinks, oversized files, mismatched block IDs, and malformed values.
 */
export async function readRexSessionHook(
  blockId: string,
  expectedAgent?: string | null,
  opts: RexHookStoreOptions = {},
  livePids?: ReadonlySet<number> | null,
): Promise<AgentSessionInfo | null> {
  const nativeBlock = normalizeBlockId(blockId);
  if (!nativeBlock) return null;
  const filePath = rexSessionHookFilePath(nativeBlock, opts);
  if (!filePath) return null;
  return readHookSessionRecord({
    filePath,
    idField: "blockId",
    expectedId: nativeBlock,
    sourcePrefix: "rex",
    expectedAgent,
    validateValue: sanitizeStrictHookValue,
    livePids,
  });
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
  if (!DEFAULT_HOOK_AGENTS.has(record.agent)) throw new Error(`Unsupported Rex hook agent: ${record.agent}`);
  const value = sanitizeStrictHookValue(record.kind, record.value);
  if (!value) throw new Error(`Invalid Rex session hook value for ${record.kind}`);

  const payload: Record<string, unknown> = {
    blockId: nativeBlock,
    agent: record.agent,
    kind: record.kind,
    value,
    ...(typeof record.pid === "number" ? { pid: record.pid } : {}),
    updatedAt: record.updatedAt ?? new Date().toISOString(),
  };
  await writeHookSessionRecord({ filePath, payload, tmpPrefix: "rex" });
}

/** Remove a Rex session hook file if present. */
export async function clearRexSessionHook(blockId: string, opts: RexHookStoreOptions = {}): Promise<void> {
  await clearHookSessionRecord(rexSessionHookFilePath(blockId, opts));
}
