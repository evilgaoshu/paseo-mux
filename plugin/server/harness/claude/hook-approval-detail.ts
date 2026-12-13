import { lstat, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  HOOK_EVENTS_MARKER,
  HOOK_PID_ANCESTRY_MARKER,
  HOOK_SCRIPT_NAME,
  TMUX_HOOK_MARKER,
} from "../../../shared/persisted-names.js";
import { remoteHostOf } from "../../../shared/remote.js";
import {
  listPendingHookPermissions,
  readValidatedHookEvents,
  resolveLocalPaneHookEventsTarget,
} from "../../backend/hook-events.js";
import { MAX_HOOK_FILE_BYTES } from "../../backend/hook-store.js";
import type { AgentSessionRef } from "../../backend/protocol.js";
import { createLogger } from "../../log.js";
import type {
  HookApprovalDetailLookupResult,
  HookApprovalDetailQuery,
  TuiApprovalHookDetailSource,
} from "../tui-approval-hook.js";
import type { HarnessHostContext } from "../types.js";
import { claudeConfigDir, isValidClaudeSessionId, normalizeClaudeSessionPath } from "./paths.js";

/** Tool name currently scoped for hook-backed approval detail enrichment. */
const ALLOWED_HOOK_TOOL_NAME = "Bash";
const approvalsLog = createLogger("approvals");

function logDetailSkip(
  paneId: string,
  detailStatus: "none" | "ambiguous" | "unavailable",
  reason: string,
  extra: { readonly count?: number; readonly hooksInstalled?: boolean } = {},
): void {
  const rateLimit = { key: `hook_detail:${paneId}:${reason}`, windowMs: 60_000, maxInWindow: 3 };
  const fields = {
    paneId,
    adapter: "claude",
    detailStatus,
    reason,
    ...(extra.count !== undefined ? { count: extra.count } : {}),
    ...(extra.hooksInstalled !== undefined ? { hooksInstalled: extra.hooksInstalled } : {}),
  };
  if (detailStatus === "none") {
    if (extra.hooksInstalled) approvalsLog.info("hook_detail_skipped", fields, rateLimit);
    else approvalsLog.debug("hook_detail_skipped", fields, rateLimit);
  } else {
    approvalsLog.warn("hook_detail_skipped", fields, rateLimit);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extract a validated Claude Code session ID from a bound `AgentSessionRef` (rejects placeholders and invalid IDs). */
export function resolveClaudeHookSessionId(ref: AgentSessionRef | null | undefined): string | null {
  if (!ref) return null;
  if (ref.kind === "id") {
    return isValidClaudeSessionId(ref.value) ? ref.value : null;
  }
  const normalized = normalizeClaudeSessionPath(ref.value);
  if (!normalized) return null;
  const stem = basename(normalized, ".jsonl");
  return isValidClaudeSessionId(stem) ? stem : null;
}

/**
 * Check whether the current host has our managed Claude Code lifecycle-event hook installed.
 * Symlink-safe, size-capped, and never throws; returns `false` on any error or outdated install.
 */
export async function isClaudeLifecycleHookInstalled(host?: HarnessHostContext): Promise<boolean> {
  const hookFile = join(claudeConfigDir({ home: host?.home, env: host?.env }), "hooks", HOOK_SCRIPT_NAME);
  try {
    const st = await lstat(hookFile);
    if (!st.isFile() || st.size > MAX_HOOK_FILE_BYTES) return false;
    const text = await readFile(hookFile, "utf8");
    return (
      text.includes(TMUX_HOOK_MARKER) &&
      text.includes(HOOK_PID_ANCESTRY_MARKER) &&
      text.includes(HOOK_EVENTS_MARKER)
    );
  } catch {
    return false;
  }
}

export interface ClaudeHookApprovalDetailSourceDeps {
  /** Injectable process start-time reader (epoch ms) for deterministic tests. */
  readonly readProcessStartTimeMs?: (pid: number) => Promise<number | null>;
  /** Injectable clock (epoch ms) for deterministic tests. */
  readonly now?: () => number;
  /** Injectable hook-install check for deterministic tests. */
  readonly isHookInstalled?: (host?: HarnessHostContext) => Promise<boolean>;
  /** Optional default host override when `query.host` is unset. */
  readonly defaultHost?: HarnessHostContext;
}

/**
 * Claude-specific `TuiApprovalHookDetailSource` backed by strictly validated `PermissionRequest` hook events.
 *
 * Fail-closed rules:
 * - Remote panes return `{ status: "unavailable" }` immediately without touching local disk or PIDs.
 * - Requires a valid bound session ID, non-empty `livePids`, and valid foreground `target.pid`.
 * - Uses PR B's 4-rule validation (`readValidatedHookEvents`: local pane match, bound sessionId,
 *   non-empty `ancestors` containing a live foreground PID, `ts > processStartMs` within TTL).
 * - Requires **EXACTLY ONE** unhandled valid `PermissionRequest` record; 0 returns `"none"` and >1
 *   (e.g. concurrent subagent approvals) returns `"ambiguous"`.
 * - Scoped strictly to `toolName === "Bash"` with non-truncated `toolInput` carrying a non-empty string `command`.
 * - Never writes `toolInput` or `command` to logs, diagnostics, or errors.
 */
export function createClaudeHookApprovalDetailSource(
  deps: ClaudeHookApprovalDetailSourceDeps = {},
): TuiApprovalHookDetailSource {
  const checkInstalled = deps.isHookInstalled ?? isClaudeLifecycleHookInstalled;

  return {
    async readPendingCommand(query: HookApprovalDetailQuery): Promise<HookApprovalDetailLookupResult> {
      if (remoteHostOf(query.paneId) !== null || remoteHostOf(query.terminalId) !== null) {
        logDetailSkip(query.paneId, "unavailable", "remote_pane");
        return { status: "unavailable" };
      }

      const host = query.host ?? deps.defaultHost;
      const paneTarget =
        resolveLocalPaneHookEventsTarget(query.paneId, host) ??
        resolveLocalPaneHookEventsTarget(query.terminalId, host);
      if (!paneTarget) {
        logDetailSkip(query.paneId, "unavailable", "unsupported_pane");
        return { status: "unavailable" };
      }

      const expectedSessionId = resolveClaudeHookSessionId(query.target.ref);
      if (!expectedSessionId) {
        logDetailSkip(query.paneId, "unavailable", "session_mismatch");
        return { status: "unavailable" };
      }

      if (query.livePids.size === 0 || !Number.isSafeInteger(query.target.pid) || query.target.pid <= 0) {
        logDetailSkip(query.paneId, "unavailable", "pid_mismatch");
        return { status: "unavailable" };
      }

      const events = await readValidatedHookEvents({
        eventsDir: paneTarget.eventsDir,
        filePrefix: paneTarget.filePrefix,
        idField: paneTarget.idField,
        expectedId: paneTarget.expectedId,
        expectedAgent: "claude",
        expectedSessionId,
        livePids: query.livePids,
        agentRootPid: query.target.pid,
        isLocal: true,
        ...(deps.readProcessStartTimeMs ? { readProcessStartTimeMs: deps.readProcessStartTimeMs } : {}),
        ...(deps.now ? { now: deps.now } : {}),
      });

      const pending = listPendingHookPermissions(events);
      if (pending.length > 1) {
        logDetailSkip(query.paneId, "ambiguous", "multiple_pending", { count: pending.length });
        return { status: "ambiguous" };
      }
      if (pending.length === 0) {
        const hooksInstalled = events.length > 0 || (await checkInstalled(host));
        logDetailSkip(query.paneId, "none", "no_pending_event", { hooksInstalled });
        return { status: "none", hooksInstalled };
      }

      const record = pending[0]!;
      if (record.toolName !== ALLOWED_HOOK_TOOL_NAME) {
        logDetailSkip(query.paneId, "unavailable", "non_bash");
        return { status: "unavailable" };
      }
      if (record.toolInputTruncated === true) {
        logDetailSkip(query.paneId, "unavailable", "tool_input_truncated");
        return { status: "unavailable" };
      }
      if (!isPlainObject(record.toolInput)) {
        logDetailSkip(query.paneId, "unavailable", "missing_command");
        return { status: "unavailable" };
      }
      const command = record.toolInput.command;
      if (typeof command !== "string" || command.trim().length === 0) {
        logDetailSkip(query.paneId, "unavailable", "missing_command");
        return { status: "unavailable" };
      }

      return {
        status: "matched",
        detail: {
          recordId: record.fileName,
          toolName: ALLOWED_HOOK_TOOL_NAME,
          command,
          ts: record.ts,
        },
      };
    },
  };
}

/** Default Claude Code hook detail source injected ONLY by `claudeAdapter`. */
export const claudeHookApprovalDetailSource: TuiApprovalHookDetailSource = createClaudeHookApprovalDetailSource();
