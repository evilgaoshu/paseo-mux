import type { HookEventRecord } from "../../backend/hook-events.js";
import type { HookWireRequest } from "../../hook-decision-protocol.js";
import { createLogger, extractErrorCode } from "../../log.js";
import { observability, type ApprovalHookConfirmationOutcome } from "../../observability.js";
import {
  CLAUDE_HOOK_ALLOWED_TOOLS,
  CLAUDE_HOOK_INTERACTIVE_DENYLIST,
  isMatchingStopEvent,
  isMatchingToolCompletionEvent,
  type HookConfirmationTracker,
} from "./hook-approval-format.js";

const hookLog = createLogger("hook-decision");

const INFO_FALLBACK_REASONS = new Set([
  "no_active_viewer",
  "no_active_session",
  "session_not_bound",
  "session_disconnected",
  "unsupported_tool",
  "unsupported_agent",
  "unsupported_event",
  "disabled",
  "remote_pane",
]);

/** Allowlist tool names for privacy-safe logging (unknown/custom tool names collapse to `"other"`). */
export function safeClaudeHookTool(toolName: string | undefined): string {
  const trimmed = typeof toolName === "string" ? toolName.trim() : "";
  if (CLAUDE_HOOK_ALLOWED_TOOLS.has(trimmed) || CLAUDE_HOOK_INTERACTIVE_DENYLIST.has(trimmed)) {
    return trimmed;
  }
  return "other";
}

export function logHookRequestReceived(request: HookWireRequest): void {
  observability.recordApprovalHookRequest();
  hookLog.info("request_received", {
    adapter: "claude",
    tool: safeClaudeHookTool(request.toolName),
    isSubagent: Boolean(request.agentId?.trim()),
    inputTruncated: request.toolInputTruncated === true,
  });
}

export function logHookRequestFallback(
  reason: string,
  opts: {
    readonly paneId?: string;
    readonly toolName?: string;
    readonly isSubagent?: boolean;
    readonly errorCode?: string;
  } = {},
): void {
  observability.recordApprovalHookFallback(reason);
  const fields = {
    adapter: "claude",
    reason,
    ...(opts.paneId ? { paneId: opts.paneId } : {}),
    ...(opts.toolName !== undefined ? { tool: safeClaudeHookTool(opts.toolName) } : {}),
    ...(opts.isSubagent !== undefined ? { isSubagent: opts.isSubagent } : {}),
    ...(opts.errorCode ? { errorCode: opts.errorCode } : {}),
  };
  if (INFO_FALLBACK_REASONS.has(reason)) {
    hookLog.info("request_fallback", fields);
  } else {
    hookLog.warn("request_fallback", fields);
  }
}

export function logHookExternalCancel(
  requestId: string,
  paneId: string,
  source: "PostToolUse" | "PostToolUseFailure" | "Stop" | "screen_watch",
): void {
  hookLog.info("cancelled_external", {
    adapter: "claude",
    requestId,
    paneId,
    source,
  });
}

export function logHookConfirmationPending(
  requestId: string,
  paneId: string,
  action: "allow" | "deny",
  toolName: string,
): void {
  hookLog.info("confirmation_pending", {
    adapter: "claude",
    requestId,
    paneId,
    action,
    tool: safeClaudeHookTool(toolName),
    confirmation: "pending",
  });
}

export function logHookConfirmationSettled(
  tracker: HookConfirmationTracker,
  paneId: string,
  settled: ApprovalHookConfirmationOutcome,
  nowMs: number,
): void {
  observability.recordApprovalHookConfirmation(settled);
  const fields = {
    adapter: "claude",
    requestId: tracker.requestId,
    paneId,
    action: tracker.action,
    tool: safeClaudeHookTool(tracker.toolName),
    confirmation: settled,
    durationMs: Math.max(0, nowMs - tracker.deliveredAt),
  };
  if (settled === "confirmed") {
    hookLog.info("confirmation_settled", fields);
  } else {
    hookLog.warn("confirmation_settled", fields);
  }
}

export function logHookInterruptResult(
  paneId: string,
  outcome: "interrupted" | "pending" | "rejected" | "uncertain",
  count: number,
): void {
  const fields = { adapter: "claude", paneId, outcome, count };
  if (outcome === "interrupted") hookLog.info("hook_interrupt", fields);
  else hookLog.warn("hook_interrupt", fields);
}

export function logHookProcessInfoFailed(paneId: string, error: unknown): void {
  hookLog.warn(
    "process_info_failed",
    { adapter: "claude", paneId, errorCode: extractErrorCode(error) },
    { key: `hook_proc_info:${paneId}`, windowMs: 60_000, maxInWindow: 5 },
  );
}

export function findExternallyResolvedHookEntries(
  waiting: ReadonlyArray<{
    readonly requestId: string;
    readonly agentId: string;
    readonly toolName: string;
    readonly toolInputHash?: string;
    readonly ts: number;
  }>,
  events: readonly HookEventRecord[],
): Array<{ readonly requestId: string; readonly source: "PostToolUse" | "PostToolUseFailure" | "Stop" }> {
  const ordered = [...waiting].sort((a, b) => a.ts - b.ts);
  const consumedToolEventIdx = new Set<number>();
  const resolved: Array<{ readonly requestId: string; readonly source: "PostToolUse" | "PostToolUseFailure" | "Stop" }> = [];
  for (const entry of ordered) {
    for (let i = 0; i < events.length; i++) {
      const ev = events[i]!;
      if (ev.ts < entry.ts) continue;
      if (isMatchingStopEvent(ev, entry.agentId)) {
        resolved.push({ requestId: entry.requestId, source: "Stop" });
        break;
      }
      if (!consumedToolEventIdx.has(i) && isMatchingToolCompletionEvent(ev, entry.agentId, entry.toolName, entry.toolInputHash)) {
        consumedToolEventIdx.add(i);
        resolved.push({
          requestId: entry.requestId,
          source: ev.event === "PostToolUseFailure" ? "PostToolUseFailure" : "PostToolUse",
        });
        break;
      }
    }
  }
  return resolved;
}
