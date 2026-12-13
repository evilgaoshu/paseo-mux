export declare const STATE_DIR_NAME: string;
export declare const FINISHED_UNSEEN_STATE_FILE: string;
export declare const HOOK_SCRIPT_NAME: string;
export declare const CLAUDE_STATUSLINE_SCRIPT_NAME: string;
export declare const TMUX_EVENTS_SUBDIR: string;
export declare const HC_EVENTS_SUBDIR: string;
export declare const REX_EVENTS_SUBDIR: string;
export declare const HOOK_DECISION_SOCKET_SUBDIR: string;
export declare const HOOK_DECISION_SOCKET_NAME: string;
export declare const CLAUDE_HOOK_EVENT_KEYS: readonly string[];
export declare const LEGACY_HOOKS_ENTRY: string;
export declare const KNOWN_STATE_FILES: readonly string[];

export interface StateDirSafetyOptions {
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
}

export interface StateDirSafetyResult {
  safe: boolean;
  reason?: string;
  resolved?: string;
}

export interface ConfigCleanupOptions {
  dryRun?: boolean;
  removeIfEmpty?: boolean;
}

export type ConfigCleanupStatus = "absent" | "skipped-symlink" | "unchanged" | "removed";

export type CleanupStateScope = "all" | "hooks";

export interface CleanupStateDirsOptions {
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
  dryRun?: boolean;
  scope?: CleanupStateScope;
  getuid?: () => number;
  log?: (message: string) => void;
}

export interface CleanupStateDirsResult {
  removedFiles: string[];
  removedStateDirs: string[];
  skippedPaths: Array<{ path: string; reason: string }>;
}

export declare function expandTilde(value: string, home: string): string;
export declare function resolveDir(configured: string | undefined, fallback: string, home: string): string;
export declare function isPlainObject(value: unknown): value is Record<string, unknown>;
export declare function existingFileMode(target: string, fallback: number): number;
export declare function writeAtomic(target: string, content: string, mode?: number): void;
export declare function tryRmdirIfEmpty(dirPath: string): boolean;
export declare function isManagedFile(filePath: string, marker: string, prefixOnly?: boolean): boolean;
export declare function isSafeStateDir(dirPath: string, options?: StateDirSafetyOptions): StateDirSafetyResult;
export declare function isManagedHookCommand(command: unknown, expectedHookCommand: string): boolean;
export declare function isManagedClaudeStatusLine(statusLine: unknown, expectedStatusLineCommand: string): boolean;
export declare function removeClaudeLikeHookConfig(
  configPath: string,
  hookCommand: string,
  eventKeys: string | readonly string[],
  options?: ConfigCleanupOptions,
): ConfigCleanupStatus;
export declare function removeAgyHookConfig(configPath: string, options?: ConfigCleanupOptions): ConfigCleanupStatus;
export declare function removeClaudeStatusLineConfig(
  configPath: string,
  statusLineCommand: string,
  options?: ConfigCleanupOptions,
): ConfigCleanupStatus;
export declare function cleanupStateDirs(options?: CleanupStateDirsOptions): CleanupStateDirsResult;
