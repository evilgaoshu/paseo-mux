import { TMUX_HOOK_MARKER } from "../../shared/persisted-names.js";
import { join } from "node:path";
import {
  clearHookSessionRecord,
  listHookIntegrations,
  readHookSessionRecord,
  resolveHookStateDir,
  sanitizeStrictHookValue,
  writeHookSessionRecord,
} from "../backend/hook-store.js";
import type { AgentSessionInfo, IntegrationInfo } from "../backend/protocol.js";
import { parseTmuxPaneId, sanitizePaneFilename } from "./ids.js";

export { TMUX_HOOK_MARKER };

export interface TmuxHookStoreOptions {
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  stateDir?: string;
}

export interface TmuxHookSessionRecord {
  paneId: string;
  agent: string;
  kind: "id" | "path";
  value: string;
  updatedAt?: string;
  pid?: number;
}

/** Directory holding per-pane tmux session hook JSON files. */
export function tmuxSessionStateDir(opts: TmuxHookStoreOptions = {}): string {
  return resolveHookStateDir({
    subdir: "tmux-sessions",
    envVar: "PASEO_MUX_TMUX_STATE_DIR",
    explicitDir: opts.stateDir,
    home: opts.home,
    env: opts.env,
  });
}

/** Path of the JSON file recording the active native session for a tmux pane (`%3` -> `.../pane-3.json`). */
export function tmuxSessionFilePath(rawPaneId: string, opts: TmuxHookStoreOptions = {}): string | null {
  const stem = sanitizePaneFilename(rawPaneId);
  if (!stem) return null;
  return join(tmuxSessionStateDir(opts), `${stem}.json`);
}

/**
 * Read a lightweight tmux session hook mapping for `rawPaneId`.
 * Returns `null` on missing, corrupt, symlinked, or mismatched files (never throws).
 */
export async function readTmuxSessionHook(
  rawPaneId: string,
  opts: TmuxHookStoreOptions = {},
  livePids?: ReadonlySet<number> | null,
  expectedAgent?: string | null,
): Promise<AgentSessionInfo | null> {
  const parsedPane = parseTmuxPaneId(rawPaneId);
  if (!parsedPane) return null;
  const filePath = tmuxSessionFilePath(parsedPane, opts);
  if (!filePath) return null;
  return readHookSessionRecord({
    filePath,
    idField: "paneId",
    expectedId: parsedPane,
    sourcePrefix: "tmux",
    expectedAgent,
    validateValue: sanitizeStrictHookValue,
    livePids,
  });
}

/** Atomically write a tmux session hook mapping file (0600 file, 0700 directory). */
export async function writeTmuxSessionHook(
  record: TmuxHookSessionRecord,
  opts: TmuxHookStoreOptions = {},
): Promise<string> {
  const parsedPane = parseTmuxPaneId(record.paneId);
  if (!parsedPane) throw new Error(`Invalid tmux pane id: ${record.paneId}`);
  const filePath = tmuxSessionFilePath(parsedPane, opts)!;
  return writeHookSessionRecord({
    filePath,
    payload: {
      paneId: parsedPane,
      agent: record.agent,
      kind: record.kind,
      value: record.value,
      updatedAt: record.updatedAt ?? new Date().toISOString(),
      ...(record.pid !== undefined ? { pid: record.pid } : {}),
    },
  });
}

/** Remove a pane's tmux session hook mapping file (no-op when absent). */
export async function clearTmuxSessionHook(rawPaneId: string, opts: TmuxHookStoreOptions = {}): Promise<void> {
  await clearHookSessionRecord(tmuxSessionFilePath(rawPaneId, opts));
}

/**
 * Inspect installed lightweight tmux session hooks for Claude, Codex, Antigravity, and Pi.
 * Returns `IntegrationInfo[]` matching `IntegrationListResultSchema`.
 */
export async function listTmuxHookIntegrations(opts: TmuxHookStoreOptions = {}): Promise<IntegrationInfo[]> {
  return listHookIntegrations("tmux hook", opts);
}
