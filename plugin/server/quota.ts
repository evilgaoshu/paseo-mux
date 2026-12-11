import { STATE_DIR_NAME } from "../shared/persisted-names.js";
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { mkdir, open, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { HarnessHostContext, QuotaGroup, QuotaSnapshot, QuotaWindow } from "./harness/types.js";

export interface QuotaMetricRow {
  label: string;
  value: string;
  tone?: "default" | "ok" | "warning" | "danger";
}

const MAX_QUOTA_FILE_BYTES = 128 * 1024;
const SAFE_OPEN_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

function expandTilde(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  return value;
}

function resolveDir(configured: string | undefined, fallback: string, home: string): string {
  const trimmed = typeof configured === "string" ? configured.trim() : "";
  return trimmed ? resolve(home, expandTilde(trimmed, home)) : fallback;
}

/** Base state directory (`~/.local/state/paseo-mux`, honoring `XDG_STATE_HOME`). */
export function pluginStateBase(host?: HarnessHostContext): string {
  const home = host?.home ?? homedir();
  const env = host?.env ?? process.env;
  const xdgState = resolveDir(env.XDG_STATE_HOME, join(home, ".local", "state"), home);
  return join(xdgState, STATE_DIR_NAME);
}

/** Path to a named quota cache file inside the plugin state directory. */
export function quotaCachePath(filename: string, host?: HarnessHostContext): string {
  return join(pluginStateBase(host), filename);
}

/** Clamp a finite numeric percentage into `[0, 100]` rounded to the nearest integer. */
export function clampQuotaPercent(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < 0) return 0;
  if (value > 100) return 100;
  return Math.round(value);
}

/** Normalize epoch seconds, epoch milliseconds, or ISO timestamp strings to epoch ms (undefined if invalid/epoch<=0). */
export function normalizeResetMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // Values below 1e12 are Unix seconds; values >= 1e12 are already milliseconds.
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 0) {
      return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

/** Parse a raw quota window object and drop it if its reset time has already passed. */
export function parseQuotaWindow(raw: unknown, nowMs: number): QuotaWindow | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const usedPercent = clampQuotaPercent(
    rec.usedPercent ?? rec.used_percent ?? rec.used_percentage ?? rec.usedPct,
  );
  if (usedPercent === null) return undefined;
  const resetsAt = normalizeResetMs(rec.resetsAt ?? rec.resets_at ?? rec.reset_time ?? rec.resetAt);
  if (resetsAt !== undefined && resetsAt <= nowMs) return undefined;
  const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : undefined;
  return { usedPercent, ...(resetsAt !== undefined ? { resetsAt } : {}), ...(label ? { label } : {}) };
}

/** Parse a raw quota group object and drop expired windows. */
export function parseQuotaGroup(raw: unknown, nowMs: number): QuotaGroup | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : "";
  if (!label) return undefined;
  const fiveHour = parseQuotaWindow(rec.fiveHour ?? rec.five_hour, nowMs);
  const weekly = parseQuotaWindow(rec.weekly ?? rec.seven_day, nowMs);
  if (!fiveHour && !weekly) return undefined;
  return { label, ...(fiveHour ? { fiveHour } : {}), ...(weekly ? { weekly } : {}) };
}

function pruneGroup(group: QuotaGroup, nowMs: number): QuotaGroup | null {
  const fiveHour =
    group.fiveHour && (group.fiveHour.resetsAt === undefined || group.fiveHour.resetsAt > nowMs)
      ? group.fiveHour
      : undefined;
  const weekly =
    group.weekly && (group.weekly.resetsAt === undefined || group.weekly.resetsAt > nowMs)
      ? group.weekly
      : undefined;
  if (!fiveHour && !weekly) return null;
  return { label: group.label, ...(fiveHour ? { fiveHour } : {}), ...(weekly ? { weekly } : {}) };
}

/** Drop expired windows (`resetsAt <= nowMs`) from a quota snapshot; returns null when none remain. */
export function pruneExpiredQuota(raw: QuotaSnapshot | null, nowMs = Date.now()): QuotaSnapshot | null {
  if (!raw) return null;
  const fiveHour =
    raw.fiveHour && (raw.fiveHour.resetsAt === undefined || raw.fiveHour.resetsAt > nowMs)
      ? raw.fiveHour
      : undefined;
  const weekly =
    raw.weekly && (raw.weekly.resetsAt === undefined || raw.weekly.resetsAt > nowMs)
      ? raw.weekly
      : undefined;
  const groups = Array.isArray(raw.groups)
    ? raw.groups.map((group) => pruneGroup(group, nowMs)).filter((group): group is QuotaGroup => group !== null)
    : undefined;
  const hasGroups = groups !== undefined && groups.length > 0;
  if (!fiveHour && !weekly && !hasGroups) return null;
  return {
    ...(fiveHour ? { fiveHour } : {}),
    ...(weekly ? { weekly } : {}),
    ...(hasGroups ? { groups } : {}),
    ...(raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
  };
}

/**
 * Symlink- and FIFO-safe bounded JSON read (`O_NOFOLLOW | O_NONBLOCK`, `fstat().isFile()`, bounded byte size).
 * Returns null on any error, symlink, non-regular file, or oversized payload.
 */
export async function readSafeJsonFile(filePath: string): Promise<Record<string, unknown> | null> {
  let handle: FileHandle;
  try {
    handle = await open(filePath, SAFE_OPEN_FLAGS);
  } catch {
    return null;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_QUOTA_FILE_BYTES) return null;
    const buf = Buffer.alloc(stat.size);
    let totalRead = 0;
    while (totalRead < stat.size) {
      const { bytesRead } = await handle.read(buf, totalRead, stat.size - totalRead, totalRead);
      if (!bytesRead) break;
      totalRead += bytesRead;
    }
    if (totalRead === 0) return null;
    const parsed: unknown = JSON.parse(buf.subarray(0, totalRead).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Symlink- and FIFO-safe positioned tail read (`O_NOFOLLOW | O_NONBLOCK`, `fstat().isFile()`).
 * Allocates and reads at most the last `maxBytes` bytes via `handle.read()`. When seeking past offset 0,
 * discards the leading partial line up to the first newline so decoding begins on a clean line/UTF-8 boundary.
 */
export async function readSafeFileTail(filePath: string, maxBytes: number): Promise<string | null> {
  let handle: FileHandle;
  try {
    handle = await open(filePath, SAFE_OPEN_FLAGS);
  } catch {
    return null;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0) return null;
    // One extra leading byte when seeking: if it is a newline, the window starts on a whole line that must be kept.
    const start = Math.max(0, stat.size - maxBytes - 1);
    const toRead = stat.size - start;
    const buf = Buffer.alloc(toRead);
    let totalRead = 0;
    while (totalRead < toRead) {
      const { bytesRead } = await handle.read(buf, totalRead, toRead - totalRead, start + totalRead);
      if (!bytesRead) break;
      totalRead += bytesRead;
    }
    if (totalRead === 0) return null;
    let slice = buf.subarray(0, totalRead);
    if (start > 0) {
      const firstNl = slice.indexOf(0x0a);
      if (firstNl < 0) return null;
      slice = slice.subarray(firstNl + 1);
    }
    return slice.toString("utf8");
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Atomically write a JSON quota cache file (`0o700` parent dir, `0o600` exclusive temp file + rename). */
export async function writeQuotaCacheAtomic(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await rename(tmp, filePath);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function remainingPercent(usedPercent: number): number {
  return Math.max(0, Math.min(100, 100 - Math.round(usedPercent)));
}

function formatResetIn(resetsAtMs: number, nowMs: number): string {
  const diffMs = Math.max(0, resetsAtMs - nowMs);
  const totalMinutes = Math.round(diffMs / 60_000);
  if (totalMinutes < 1) return "<1m";
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

function quotaTone(usedPercent: number): "ok" | "warning" | "danger" {
  if (usedPercent >= 90) return "danger";
  if (usedPercent >= 75) return "warning";
  return "ok";
}

function formatWindowValue(window: QuotaWindow, nowMs: number, includeLabel: boolean): string {
  const parts = [`${remainingPercent(window.usedPercent)}% left`];
  if (window.resetsAt !== undefined && window.resetsAt > nowMs) {
    parts.push(`Resets in ${formatResetIn(window.resetsAt, nowMs)}`);
  }
  if (includeLabel && window.label) parts.push(window.label);
  return parts.join(" · ");
}

/**
 * Format weekly & 5h quota windows into `SessionMetric` rows for Paseo's Context Window popover.
 * Drops expired windows (`resetsAt <= nowMs`), preserves all model groups when multiple are reported,
 * and uses `ok` / `warning` / `danger` tones to reflect remaining headroom.
 */
export function formatQuotaMetrics(quota: QuotaSnapshot | null | undefined, nowMs = Date.now()): QuotaMetricRow[] {
  const pruned = pruneExpiredQuota(quota ?? null, nowMs);
  if (!pruned) return [];
  const rows: QuotaMetricRow[] = [];

  if (pruned.groups && pruned.groups.length > 1) {
    for (const group of pruned.groups) {
      if (group.weekly) {
        rows.push({
          label: `${group.label} · Weekly`,
          value: formatWindowValue(group.weekly, nowMs, false),
          tone: quotaTone(group.weekly.usedPercent),
        });
      }
      if (group.fiveHour) {
        rows.push({
          label: `${group.label} · 5h`,
          value: formatWindowValue(group.fiveHour, nowMs, false),
          tone: quotaTone(group.fiveHour.usedPercent),
        });
      }
    }
    return rows;
  }

  const weekly = pruned.weekly ?? pruned.groups?.[0]?.weekly;
  const fiveHour = pruned.fiveHour ?? pruned.groups?.[0]?.fiveHour;
  if (weekly) {
    rows.push({
      label: "Weekly limit",
      value: formatWindowValue(weekly, nowMs, true),
      tone: quotaTone(weekly.usedPercent),
    });
  }
  if (fiveHour) {
    rows.push({
      label: "5h limit",
      value: formatWindowValue(fiveHour, nowMs, true),
      tone: quotaTone(fiveHour.usedPercent),
    });
  }
  return rows;
}
