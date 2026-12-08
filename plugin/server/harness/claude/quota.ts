import { parseQuotaWindow, quotaCachePath, readSafeJsonFile } from "../../quota.js";
import type { HarnessHostContext, QuotaSnapshot } from "../types.js";

const CLAUDE_QUOTA_CACHE_FILE = "claude-quota.json";

export function claudeQuotaCachePath(host?: HarnessHostContext): string {
  return quotaCachePath(CLAUDE_QUOTA_CACHE_FILE, host);
}

/**
 * Passively read Claude Code's local `statusLine`-populated quota cache (`~/.local/state/paseo-mux/claude-quota.json`).
 * Zero network calls, zero OAuth reads; rejects symlinks and drops expired windows.
 */
export async function readClaudeQuotaCache(
  host?: HarnessHostContext,
  nowMs = Date.now(),
): Promise<QuotaSnapshot | null> {
  const data = await readSafeJsonFile(claudeQuotaCachePath(host));
  if (!data) return null;
  const rateLimits =
    data.rate_limits && typeof data.rate_limits === "object" && !Array.isArray(data.rate_limits)
      ? (data.rate_limits as Record<string, unknown>)
      : data;
  const fiveHour = parseQuotaWindow(rateLimits.fiveHour ?? rateLimits.five_hour, nowMs);
  const weekly = parseQuotaWindow(rateLimits.weekly ?? rateLimits.seven_day, nowMs);
  if (!fiveHour && !weekly) return null;
  const updatedAt = typeof data.updatedAt === "string"
    ? data.updatedAt
    : typeof data.updated_at === "string"
      ? data.updated_at
      : undefined;
  return {
    ...(fiveHour ? { fiveHour } : {}),
    ...(weekly ? { weekly } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}
