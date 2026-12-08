import { createHash } from "node:crypto";
import type { GuardedSendKeysResult, PaneProcessInfoResult, PaneReadResult } from "./protocol.js";
import type { GuardedSendKeysOptions, PaneReadOptions } from "./pane-backend.js";
import { BackendError, type RequestOptions } from "./types.js";

/**
 * Compute a deterministic SHA-256 hex digest of terminal screen text for pre-write TOCTOU verification.
 * Line endings are normalized to `\n` so callers and backends always agree across PTY/CLI encodings.
 */
export function hashGuardedScreen(screen: string): string {
  const normalized = screen.replace(/\r\n?/g, "\n");
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

/** Minimal backend surface needed to execute narrow best-effort verify-then-write keystroke delivery. */
export interface BestEffortGuardedWriteBackend {
  paneProcessInfo(paneId: string, options?: RequestOptions, cached?: boolean): Promise<PaneProcessInfoResult>;
  readPane(paneId: string, read: PaneReadOptions, options?: RequestOptions): Promise<PaneReadResult>;
  paneSendKeys(paneId: string, keys: readonly string[], options?: RequestOptions): Promise<unknown>;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof BackendError && error.code === "aborted") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Shared best-effort guarded keystroke delivery for backends without server-side atomic CAS write.
 *
 * Re-verifies optional `expectedPid` (live, uncached) and visible screen hash immediately prior to
 * calling `paneSendKeys`. Any verification mismatch or pre-write read failure returns a structured
 * `rejected` result with `mode: "best-effort"` without invoking `paneSendKeys`.
 */
export async function runBestEffortGuardedSendKeys(
  backend: BestEffortGuardedWriteBackend,
  paneId: string,
  expectedScreenHash: string,
  keys: readonly string[],
  options: GuardedSendKeysOptions = {},
): Promise<GuardedSendKeysResult> {
  const reqOptions: RequestOptions = options.signal ? { signal: options.signal } : {};
  if (options.signal?.aborted) {
    throw new BackendError("aborted", "guardedSendKeys aborted before verification");
  }

  if (typeof options.expectedPid === "number") {
    let proc: PaneProcessInfoResult;
    try {
      proc = await backend.paneProcessInfo(paneId, reqOptions, false);
    } catch (error) {
      if (isAbortError(error)) throw error;
      return {
        type: "rejected",
        mode: "best-effort",
        code: "unavailable",
        message: `Could not verify foreground process before sending keys: ${errorMessage(error)}`,
      };
    }
    if (proc.process_info.foreground_process_group_id !== options.expectedPid) {
      return {
        type: "rejected",
        mode: "best-effort",
        code: "process_changed",
        message: "The foreground process in the terminal changed before keys were sent.",
      };
    }
  }

  const readOptions: PaneReadOptions = {
    source: options.screen?.source ?? "visible",
    ...(options.screen?.lines !== undefined ? { lines: options.screen.lines } : {}),
    stripAnsi: options.screen?.stripAnsi ?? true,
  };
  let read: PaneReadResult;
  try {
    read = await backend.readPane(paneId, readOptions, reqOptions);
  } catch (error) {
    if (isAbortError(error)) throw error;
    return {
      type: "rejected",
      mode: "best-effort",
      code: "unavailable",
      message: `Could not read terminal screen before sending keys: ${errorMessage(error)}`,
    };
  }

  const actualHash = hashGuardedScreen(read.read.text);
  if (actualHash !== expectedScreenHash) {
    return {
      type: "rejected",
      mode: "best-effort",
      code: "screen_changed",
      message: "The terminal screen changed before keys were sent.",
    };
  }

  if (options.signal?.aborted) {
    throw new BackendError("aborted", "guardedSendKeys aborted before sending keys");
  }

  await backend.paneSendKeys(paneId, keys, reqOptions);
  return { type: "ok", mode: "best-effort" };
}
