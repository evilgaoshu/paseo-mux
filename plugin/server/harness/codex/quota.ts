import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  clampQuotaPercent,
  normalizeResetMs,
  pruneExpiredQuota,
  readSafeFileTail,
} from "../../quota.js";
import type { HarnessHostContext, QuotaSnapshot, QuotaWindow } from "../types.js";

export const MAX_ROLLOUT_TAIL_BYTES = 256 * 1024;
const CODEX_SCAN_TTL_MS = 10_000;

function expandTilde(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  return value;
}

function resolveDir(configured: string | undefined, fallback: string, home: string): string {
  const trimmed = typeof configured === "string" ? configured.trim() : "";
  return trimmed ? resolve(home, expandTilde(trimmed, home)) : fallback;
}

/** Extract `QuotaSnapshot` from Codex rollout JSONL lines (`event_msg` `token_count` `payload.rate_limits`). */
export function extractCodexQuotaFromLines(lines: readonly string[], nowMs = Date.now()): QuotaSnapshot | null {
  let fiveHour: QuotaWindow | undefined;
  let weekly: QuotaWindow | undefined;
  let updatedAt: string | undefined;

  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i];
    if (!raw || !raw.includes("rate_limits")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const entry = parsed as Record<string, unknown>;
    if (entry.type !== "event_msg") continue;
    const payload = entry.payload && typeof entry.payload === "object" ? (entry.payload as Record<string, unknown>) : null;
    if (!payload || payload.type !== "token_count") continue;
    const rateLimits =
      payload.rate_limits && typeof payload.rate_limits === "object"
        ? (payload.rate_limits as Record<string, unknown>)
        : null;
    if (!rateLimits) continue;

    for (const slot of [rateLimits.primary, rateLimits.secondary]) {
      if (!slot || typeof slot !== "object") continue;
      const rec = slot as Record<string, unknown>;
      const usedPercent = clampQuotaPercent(rec.used_percent);
      if (usedPercent === null) continue;
      const windowMinutes = typeof rec.window_minutes === "number" ? rec.window_minutes : null;
      const resetsAt = normalizeResetMs(rec.resets_at);
      if (resetsAt !== undefined && resetsAt <= nowMs) continue;
      const win: QuotaWindow = { usedPercent, ...(resetsAt !== undefined ? { resetsAt } : {}) };
      if (windowMinutes !== null && windowMinutes <= 360) {
        if (!fiveHour) fiveHour = win;
      } else if (windowMinutes !== null && windowMinutes >= 1440) {
        if (!weekly) weekly = win;
      }
    }
    if (fiveHour || weekly) {
      updatedAt = typeof entry.timestamp === "string" ? entry.timestamp : undefined;
      break;
    }
  }

  if (!fiveHour && !weekly) return null;
  return {
    ...(fiveHour ? { fiveHour } : {}),
    ...(weekly ? { weekly } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

interface CodexScanCacheEntry {
  checkedAt: number;
  filePath: string | null;
  mtimeMs: number;
  quota: QuotaSnapshot | null;
}

const codexScanCache = new Map<string, CodexScanCacheEntry>();

async function findNewestRolloutFile(sessionsDir: string): Promise<{ path: string; mtimeMs: number } | null> {
  let years: string[];
  try {
    years = (await readdir(sessionsDir)).filter((name) => /^\d{4}$/.test(name)).sort().reverse();
  } catch {
    return null;
  }
  for (const year of years) {
    const yearDir = join(sessionsDir, year);
    let months: string[];
    try {
      months = (await readdir(yearDir)).filter((name) => /^\d{2}$/.test(name)).sort().reverse();
    } catch {
      continue;
    }
    for (const month of months) {
      const monthDir = join(yearDir, month);
      let days: string[];
      try {
        days = (await readdir(monthDir)).filter((name) => /^\d{2}$/.test(name)).sort().reverse();
      } catch {
        continue;
      }
      for (const day of days) {
        const dayDir = join(monthDir, day);
        let files: string[];
        try {
          files = (await readdir(dayDir)).filter((f) => f.startsWith("rollout-") && f.endsWith(".jsonl"));
        } catch {
          continue;
        }
        let newest: { path: string; mtimeMs: number } | null = null;
        for (const file of files) {
          const full = join(dayDir, file);
          try {
            const st = await lstat(full);
            if (!st.isFile()) continue;
            if (!newest || st.mtimeMs > newest.mtimeMs) newest = { path: full, mtimeMs: st.mtimeMs };
          } catch {
            // Skip unreadable file.
          }
        }
        if (newest) return newest;
      }
    }
  }
  return null;
}

/**
 * Passively read Codex's latest 5h & weekly rate-limit windows from local `~/.codex/sessions/.../rollout-*.jsonl`.
 * Short-TTL + mtime cached, zero network calls, zero OAuth reads.
 */
export async function readCodexLatestQuota(
  host?: HarnessHostContext,
  nowMs = Date.now(),
): Promise<QuotaSnapshot | null> {
  const home = host?.home ?? homedir();
  const env = host?.env ?? process.env;
  const codexHome = resolveDir(env.CODEX_HOME, join(home, ".codex"), home);
  const sessionsDir = join(codexHome, "sessions");

  const cached = codexScanCache.get(sessionsDir);
  if (cached && nowMs - cached.checkedAt < CODEX_SCAN_TTL_MS) {
    return pruneExpiredQuota(cached.quota, nowMs);
  }

  const newest = await findNewestRolloutFile(sessionsDir);
  if (!newest) {
    codexScanCache.set(sessionsDir, { checkedAt: nowMs, filePath: null, mtimeMs: 0, quota: null });
    return null;
  }
  if (cached && cached.filePath === newest.path && cached.mtimeMs === newest.mtimeMs) {
    cached.checkedAt = nowMs;
    return pruneExpiredQuota(cached.quota, nowMs);
  }

  const tail = await readSafeFileTail(newest.path, MAX_ROLLOUT_TAIL_BYTES);
  const quota = tail !== null ? extractCodexQuotaFromLines(tail.split("\n"), nowMs) : null;
  codexScanCache.set(sessionsDir, { checkedAt: nowMs, filePath: newest.path, mtimeMs: newest.mtimeMs, quota });
  return pruneExpiredQuota(quota, nowMs);
}

/** Clear in-memory Codex passive quota scan cache (for tests). */
export function clearCodexQuotaCacheForTests(): void {
  codexScanCache.clear();
}
