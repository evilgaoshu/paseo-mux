import { TMUX_EVENTS_SUBDIR, TMUX_HOOK_MARKER } from "../../shared/persisted-names.js";
import { join } from "node:path";
import {
  listHookEventFiles,
  readValidatedHookEvents,
  resolveHookEventsDir,
  type HookEventRecord,
} from "../backend/hook-events.js";
import {
  clearHookSessionRecord,
  listHookIntegrations,
  readHookSessionRecord,
  resolveHookStateDir,
  sanitizeStrictHookValue,
  writeHookSessionRecord,
} from "../backend/hook-store.js";
import type { AgentSessionInfo, IntegrationInfo } from "../backend/protocol.js";
import { parseTmuxPaneId, sanitizePaneFilename, toTmuxPaneId } from "./ids.js";

export { TMUX_HOOK_MARKER };

export interface TmuxHookStoreOptions {
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  stateDir?: string;
  eventsDir?: string;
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

/** Directory holding immutable per-event async hook JSON files for tmux panes. */
export function tmuxEventsStateDir(opts: TmuxHookStoreOptions = {}): string {
  return resolveHookEventsDir({
    subdir: TMUX_EVENTS_SUBDIR,
    envVar: "PASEO_MUX_TMUX_EVENTS_DIR",
    explicitDir: opts.eventsDir,
    home: opts.home,
    env: opts.env,
  });
}

export interface ReadTmuxHookEventsParams {
  rawPaneId: string;
  expectedAgent: string;
  expectedSessionId: string | null | undefined;
  livePids: ReadonlySet<number> | null | undefined;
  agentRootPid?: number | null;
  dirEntries?: readonly string[];
  readProcessStartTimeMs?: (pid: number) => Promise<number | null>;
  now?: () => number;
  ttlMs?: number;
  pruneStaleFiles?: boolean;
}

/**
 * Read and strictly validate async lifecycle hook events for a local tmux pane.
 * Rejects records missing `ancestors`, mismatched pane/session/agent, or timestamps not after the foreground process start time.
 */
export async function readTmuxHookEvents(
  params: ReadTmuxHookEventsParams,
  opts: TmuxHookStoreOptions = {},
): Promise<HookEventRecord[]> {
  const parsedPane = parseTmuxPaneId(params.rawPaneId);
  if (!parsedPane) return [];
  const filePrefix = sanitizePaneFilename(parsedPane);
  if (!filePrefix) return [];
  return readValidatedHookEvents({
    eventsDir: tmuxEventsStateDir(opts),
    dirEntries: params.dirEntries,
    filePrefix,
    idField: "paneId",
    expectedId: parsedPane,
    expectedAgent: params.expectedAgent,
    expectedSessionId: params.expectedSessionId,
    livePids: params.livePids,
    agentRootPid: params.agentRootPid,
    isLocal: true,
    readProcessStartTimeMs: params.readProcessStartTimeMs,
    now: params.now,
    ttlMs: params.ttlMs,
    pruneStaleFiles: params.pruneStaleFiles,
    paneId: toTmuxPaneId(parsedPane),
  });
}

export { listHookEventFiles };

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
