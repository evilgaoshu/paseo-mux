export declare const STATE_DIR_NAME: string;
export declare const HOOK_DECISION_SOCKET_SUBDIR: string;
export declare const HOOK_DECISION_SOCKET_NAME: string;
export declare const HOOK_SOCKET_FALLBACK_ROOT: string;
export declare const HOOK_SOCKET_FALLBACK_PREFIX: string;
export declare const MAX_UNIX_SOCKET_PATH_BYTES: number;

export interface ResolveHookSocketPathOptions {
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
  uid?: number;
  getuid?: () => number;
  ensureStateBase?: boolean;
}

export type HookSocketPathResolution =
  | {
      readonly ok: true;
      readonly socketPath: string;
      readonly socketDir: string;
      readonly source: "override" | "primary" | "fallback";
      readonly stateBase: string;
      readonly pathBytes: number;
    }
  | {
      readonly ok: false;
      readonly reason: "path_too_long" | "unsafe_state_base" | "state_base_error";
      readonly message: string;
      readonly candidatePath?: string;
      readonly pathBytes?: number;
    };

export interface CleanupHookSocketDirOptions {
  dryRun?: boolean;
  log?: ((message: string) => void) | null;
  getuid?: () => number;
  checkSafeDir: (dirPath: string) => { safe: boolean; reason?: string };
  result: {
    removedFiles: string[];
    removedStateDirs: string[];
    skippedPaths: Array<{ path: string; reason: string }>;
  };
}

export declare function resolveHookStateBase(options?: {
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
}): string;

export declare function canonicalizeDeepestExistingPath(targetPath: string): string;
export declare function computeHookSocketHash8(stateBase: string): string;
export declare function computeHookSocketFallbackDir(stateBase: string, uid?: number): string;
export declare function resolveHookSocketPath(options?: ResolveHookSocketPathOptions): HookSocketPathResolution;
export declare function cleanupHookSocketDir(dirPath: string, options: CleanupHookSocketDirOptions): void;
