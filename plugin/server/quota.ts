import { STATE_DIR_NAME } from "../shared/persisted-names.js";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, constants, lstat, mkdir, open, readdir, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import type { HarnessHostContext, QuotaGroup, QuotaSnapshot, QuotaWindow } from "./harness/types.js";

export interface QuotaMetricRow {
  label: string;
  value: string;
  tone?: "default" | "warning" | "danger";
}

export type AgyExecFn = (
  args: readonly string[],
  options?: { signal?: AbortSignal; timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

const MAX_QUOTA_FILE_BYTES = 128 * 1024;
export const MAX_ROLLOUT_TAIL_BYTES = 256 * 1024;
const CODEX_SCAN_TTL_MS = 10_000;
const AGY_USAGE_TIMEOUT_MS = 20_000;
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

export function claudeQuotaCachePath(host?: HarnessHostContext): string {
  return join(pluginStateBase(host), "claude-quota.json");
}

export function agyQuotaCachePath(host?: HarnessHostContext): string {
  return join(pluginStateBase(host), "agy-quota.json");
}

function clampPercent(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < 0) return 0;
  if (value > 100) return 100;
  return Math.round(value);
}

/** Normalize epoch seconds, epoch milliseconds, or ISO timestamp strings to epoch ms (null if invalid/epoch<=0). */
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

function parseWindow(raw: unknown, nowMs: number): QuotaWindow | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const usedPercent = clampPercent(
    rec.usedPercent ?? rec.used_percent ?? rec.used_percentage ?? rec.usedPct,
  );
  if (usedPercent === null) return undefined;
  const resetsAt = normalizeResetMs(rec.resetsAt ?? rec.resets_at ?? rec.reset_time ?? rec.resetAt);
  if (resetsAt !== undefined && resetsAt <= nowMs) return undefined;
  const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : undefined;
  return { usedPercent, ...(resetsAt !== undefined ? { resetsAt } : {}), ...(label ? { label } : {}) };
}

function parseGroup(raw: unknown, nowMs: number): QuotaGroup | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : "";
  if (!label) return undefined;
  const fiveHour = parseWindow(rec.fiveHour ?? rec.five_hour, nowMs);
  const weekly = parseWindow(rec.weekly ?? rec.seven_day, nowMs);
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

function pruneSnapshot(raw: QuotaSnapshot | null, nowMs: number): QuotaSnapshot | null {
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
async function readSafeJsonFile(filePath: string): Promise<Record<string, unknown> | null> {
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
async function readSafeFileTail(filePath: string, maxBytes: number): Promise<string | null> {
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

async function writeSafeJsonFile(filePath: string, data: unknown): Promise<void> {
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
  const fiveHour = parseWindow(rateLimits.fiveHour ?? rateLimits.five_hour, nowMs);
  const weekly = parseWindow(rateLimits.weekly ?? rateLimits.seven_day, nowMs);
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

/**
 * Passively read Antigravity's locally cached quota (`~/.local/state/paseo-mux/agy-quota.json`),
 * populated ONLY when the user explicitly clicks manual refresh (`mux.quota.refreshAgy`).
 */
export async function readAgyQuotaCache(
  host?: HarnessHostContext,
  nowMs = Date.now(),
): Promise<QuotaSnapshot | null> {
  const data = await readSafeJsonFile(agyQuotaCachePath(host));
  if (!data) return null;
  const fiveHour = parseWindow(data.fiveHour ?? data.five_hour, nowMs);
  const weekly = parseWindow(data.weekly ?? data.seven_day, nowMs);
  const groups = Array.isArray(data.groups)
    ? data.groups.map((raw) => parseGroup(raw, nowMs)).filter((group): group is QuotaGroup => group !== undefined)
    : undefined;
  const hasGroups = groups !== undefined && groups.length > 0;
  if (!fiveHour && !weekly && !hasGroups) return null;
  const updatedAt = typeof data.updatedAt === "string" ? data.updatedAt : undefined;
  return {
    ...(fiveHour ? { fiveHour } : {}),
    ...(weekly ? { weekly } : {}),
    ...(hasGroups ? { groups } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function cleanGroupLabel(name: string): string {
  return name
    .trim()
    .replace(/(?:^|\s+)models$/i, "")
    .replace(/\s+and\s+/gi, " & ")
    .trim();
}

function isApiKeySignIn(message: string): boolean {
  return /GEMINI_API_KEY|api[ _-]?key/i.test(message);
}

const API_KEY_NO_QUOTA_MSG =
  "Antigravity reports quota only for Google sign-in. API key billing has no subscription quota.";

/** Parse JSON object from `agy -p "/usage" --output-format json` stdout (tolerating leading non-JSON lines). */
function parseJsonStdout(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("Antigravity `/usage` returned empty output");
  try {
    return JSON.parse(trimmed);
  } catch {
    // Some CLI builds print a warning/banner line before the JSON payload; check the last JSON object line.
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!.trim();
      if (!line.startsWith("{") || !line.endsWith("}")) continue;
      try {
        return JSON.parse(line);
      } catch {
        // Keep scanning.
      }
    }
    throw new Error("Antigravity `/usage` returned non-JSON output");
  }
}

/** Parse the JSON output of `agy -p "/usage" --output-format json` into a `QuotaSnapshot`. */
export function parseAgyUsageOutput(stdout: string, nowMs = Date.now()): QuotaSnapshot {
  const parsed = parseJsonStdout(stdout);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Antigravity `/usage` returned an unexpected payload");
  }
  const root = parsed as Record<string, unknown>;
  const rawStatus = typeof root.status === "string" ? root.status.trim() : "";
  const statusUpper = rawStatus.toUpperCase();
  if (rawStatus && statusUpper !== "SUCCESS" && statusUpper !== "OK") {
    const message =
      (typeof root.error === "string" && root.error.trim()) ||
      (typeof root.response === "string" && root.response.trim()) ||
      `agy usage returned ${rawStatus}`;
    throw new Error(isApiKeySignIn(message) ? API_KEY_NO_QUOTA_MSG : message);
  }
  if (typeof root.error === "string" && root.error.trim()) {
    const message = root.error.trim();
    throw new Error(isApiKeySignIn(message) ? API_KEY_NO_QUOTA_MSG : message);
  }
  const cmd = root.command && typeof root.command === "object" ? (root.command as Record<string, unknown>) : null;
  if (cmd && typeof cmd.name === "string" && cmd.name.trim() && cmd.name.trim().toLowerCase() !== "usage") {
    throw new Error(`Antigravity returned unexpected command "${cmd.name.trim()}" instead of usage`);
  }
  const data = cmd?.data && typeof cmd.data === "object" ? (cmd.data as Record<string, unknown>) : null;
  const groups = Array.isArray(data?.groups) ? data!.groups : [];
  if (groups.length === 0) {
    const rawMsg =
      typeof root.response === "string" && root.response.trim()
        ? root.response.trim()
        : "No subscription quota reported by Antigravity.";
    throw new Error(isApiKeySignIn(rawMsg) ? API_KEY_NO_QUOTA_MSG : rawMsg);
  }

  let fiveHour: QuotaWindow | undefined;
  let weekly: QuotaWindow | undefined;
  const groupByLabel = new Map<string, QuotaGroup>();
  const multiGroup = groups.length > 1;

  for (const rawGroup of groups) {
    if (!rawGroup || typeof rawGroup !== "object") continue;
    const group = rawGroup as Record<string, unknown>;
    const cleanedLabel = typeof group.name === "string" ? cleanGroupLabel(group.name) : "";
    // With several groups only `groups` is displayed, so an unnamed one needs a label or its windows vanish.
    const groupLabel = cleanedLabel || (multiGroup ? "Other" : "");
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    const existingGroup = groupLabel ? groupByLabel.get(groupLabel) : undefined;
    let groupFiveHour: QuotaWindow | undefined = existingGroup?.fiveHour;
    let groupWeekly: QuotaWindow | undefined = existingGroup?.weekly;
    for (const rawBucket of buckets) {
      if (!rawBucket || typeof rawBucket !== "object") continue;
      const bucket = rawBucket as Record<string, unknown>;
      if (bucket.disabled === true) continue;
      const remaining = bucket.remaining_fraction;
      if (typeof remaining !== "number" || !Number.isFinite(remaining)) continue;
      const usedPercent = clampPercent((1 - remaining) * 100);
      if (usedPercent === null) continue;
      // Match Paseo's antigravity-provider: agy reports epoch ("1970-01-01T00:00:00Z") for untouched
      // windows and may report a past reset_time on active buckets; hide invalid/past reset times
      // instead of dropping the bucket itself.
      const parsedReset = normalizeResetMs(bucket.reset_time);
      const resetsAt = parsedReset !== undefined && parsedReset > nowMs ? parsedReset : undefined;
      const win = typeof bucket.window === "string" ? bucket.window.trim().toLowerCase() : "";
      const groupCandidate: QuotaWindow = {
        usedPercent,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      };
      const topCandidate: QuotaWindow = {
        ...groupCandidate,
        ...(multiGroup && groupLabel ? { label: groupLabel } : {}),
      };
      if (win === "5h" || win === "five_hour") {
        if (!fiveHour || topCandidate.usedPercent > fiveHour.usedPercent) fiveHour = topCandidate;
        if (!groupFiveHour || groupCandidate.usedPercent > groupFiveHour.usedPercent) groupFiveHour = groupCandidate;
      } else if (win === "weekly" || win === "7d" || win === "seven_day") {
        if (!weekly || topCandidate.usedPercent > weekly.usedPercent) weekly = topCandidate;
        if (!groupWeekly || groupCandidate.usedPercent > groupWeekly.usedPercent) groupWeekly = groupCandidate;
      }
    }
    if (groupLabel && (groupFiveHour || groupWeekly)) {
      groupByLabel.set(groupLabel, {
        label: groupLabel,
        ...(groupFiveHour ? { fiveHour: groupFiveHour } : {}),
        ...(groupWeekly ? { weekly: groupWeekly } : {}),
      });
    }
  }

  if (!fiveHour && !weekly) {
    throw new Error("No active usage quota windows reported by Antigravity.");
  }

  const parsedGroups = [...groupByLabel.values()];
  return {
    ...(fiveHour ? { fiveHour } : {}),
    ...(weekly ? { weekly } : {}),
    ...(parsedGroups.length > 1 ? { groups: parsedGroups } : {}),
    updatedAt: new Date(nowMs).toISOString(),
  };
}

/** Nested agent-session env vars that should not leak into standalone `agy -p "/usage"` probes. */
const STRIPPED_AGY_SUBPROCESS_ENV = [
  "ANTIGRAVITY_AGENT",
  "ANTIGRAVITY_CONVERSATION_ID",
  "ANTIGRAVITY_CSRF_TOKEN",
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_LS_VERSION",
  "ANTIGRAVITY_PROJECT_ID",
  "ANTIGRAVITY_SOURCE_METADATA",
  "ANTIGRAVITY_TRAJECTORY_ID",
] as const;

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve the `agy` binary across `PATH`, `~/.local/bin/agy`, and `ANTIGRAVITY_AGENTAPI_EXE`. */
export async function resolveAgyBinary(host?: HarnessHostContext, explicitBin?: string): Promise<string> {
  if (explicitBin?.trim()) return explicitBin.trim();
  const home = host?.home ?? homedir();
  const env = host?.env ?? process.env;
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = join(dir, "agy");
    if (await isExecutable(candidate)) return candidate;
  }
  const localBin = join(home, ".local", "bin", "agy");
  if (await isExecutable(localBin)) return localBin;
  const fromEnv = typeof env.ANTIGRAVITY_AGENTAPI_EXE === "string" ? env.ANTIGRAVITY_AGENTAPI_EXE.trim() : "";
  if (fromEnv && (await isExecutable(fromEnv))) return fromEnv;
  return "agy";
}

/** Build a clean environment for `agy -p "/usage"` without nested parent-agent LS/session env vars. */
export function buildAgyUsageEnv(host?: HarnessHostContext): NodeJS.ProcessEnv {
  const home = host?.home ?? homedir();
  const env: NodeJS.ProcessEnv = {
    ...(host?.env ? { ...process.env, ...host.env } : process.env),
  };
  for (const key of STRIPPED_AGY_SUBPROCESS_ENV) delete env[key];
  const localBinDir = join(home, ".local", "bin");
  const pathParts = (env.PATH ?? "").split(delimiter).filter(Boolean);
  if (!pathParts.includes(localBinDir)) {
    env.PATH = [...pathParts, localBinDir].join(delimiter);
  }
  return env;
}

function defaultExecAgy(bin: string): AgyExecFn {
  return (args, options) =>
    new Promise((resolvePromise, reject) => {
      execFile(
        bin,
        [...args],
        {
          encoding: "utf8",
          timeout: options?.timeoutMs ?? AGY_USAGE_TIMEOUT_MS,
          maxBuffer: 2 * 1024 * 1024,
          signal: options?.signal,
          env: options?.env,
        },
        (error, stdout, stderr) => {
          if (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "ENOENT") {
              reject(new Error("Antigravity CLI (`agy`) was not found on PATH."));
              return;
            }
            // Match Paseo's antigravity-provider: never expose raw stderr which may contain auth tokens.
            reject(new Error("Antigravity usage command failed or timed out. Check that agy is signed in."));
            return;
          }
          resolvePromise({ stdout: stdout ?? "", stderr: stderr ?? "" });
        },
      );
    });
}

/**
 * Manual-only Antigravity quota refresh: runs `agy -p "/usage" --output-format json` ONLY when explicitly
 * triggered by a user click (never on a timer or startup), caches the result atomically at `0600`.
 */
export async function refreshAgyQuotaManual(options: {
  host?: HarnessHostContext;
  agyBin?: string;
  execAgy?: AgyExecFn;
  signal?: AbortSignal;
  nowMs?: number;
} = {}): Promise<QuotaSnapshot> {
  const nowMs = options.nowMs ?? Date.now();
  const bin = options.execAgy ? (options.agyBin ?? "agy") : await resolveAgyBinary(options.host, options.agyBin);
  const exec = options.execAgy ?? defaultExecAgy(bin);
  const { stdout } = await exec(["-p", "/usage", "--output-format", "json"], {
    signal: options.signal,
    timeoutMs: AGY_USAGE_TIMEOUT_MS,
    env: buildAgyUsageEnv(options.host),
  });
  const snapshot = parseAgyUsageOutput(stdout, nowMs);
  await writeSafeJsonFile(agyQuotaCachePath(options.host), snapshot);
  return snapshot;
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
      const usedPercent = clampPercent(rec.used_percent);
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
    return pruneSnapshot(cached.quota, nowMs);
  }

  const newest = await findNewestRolloutFile(sessionsDir);
  if (!newest) {
    codexScanCache.set(sessionsDir, { checkedAt: nowMs, filePath: null, mtimeMs: 0, quota: null });
    return null;
  }
  if (cached && cached.filePath === newest.path && cached.mtimeMs === newest.mtimeMs) {
    cached.checkedAt = nowMs;
    return pruneSnapshot(cached.quota, nowMs);
  }

  const tail = await readSafeFileTail(newest.path, MAX_ROLLOUT_TAIL_BYTES);
  const quota = tail !== null ? extractCodexQuotaFromLines(tail.split("\n"), nowMs) : null;
  codexScanCache.set(sessionsDir, { checkedAt: nowMs, filePath: newest.path, mtimeMs: newest.mtimeMs, quota });
  return pruneSnapshot(quota, nowMs);
}

/** Clear in-memory Codex passive quota scan cache (for tests). */
export function clearQuotaCachesForTests(): void {
  codexScanCache.clear();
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

function quotaTone(usedPercent: number): "default" | "warning" | "danger" {
  if (usedPercent >= 90) return "danger";
  if (usedPercent >= 75) return "warning";
  return "default";
}

function formatWindowValue(window: QuotaWindow, nowMs: number, includeLabel: boolean): string {
  const parts = [`${remainingPercent(window.usedPercent)}% left`];
  if (window.resetsAt !== undefined && window.resetsAt > nowMs) {
    parts.push(`resets in ${formatResetIn(window.resetsAt, nowMs)}`);
  }
  if (includeLabel && window.label) parts.push(window.label);
  return parts.join(" · ");
}

/**
 * Format 5h & weekly quota windows into clean `SessionMetric` rows for Paseo's Context Window popover.
 * Drops expired windows (`resetsAt <= nowMs`) and preserves all model groups when multiple are reported.
 */
export function formatQuotaMetrics(quota: QuotaSnapshot | null | undefined, nowMs = Date.now()): QuotaMetricRow[] {
  const pruned = pruneSnapshot(quota ?? null, nowMs);
  if (!pruned) return [];
  const rows: QuotaMetricRow[] = [];

  if (pruned.groups && pruned.groups.length > 1) {
    for (const group of pruned.groups) {
      if (group.weekly) {
        rows.push({
          label: `${group.label} Weekly`,
          value: formatWindowValue(group.weekly, nowMs, false),
          tone: quotaTone(group.weekly.usedPercent),
        });
      }
      if (group.fiveHour) {
        rows.push({
          label: `${group.label} 5h`,
          value: formatWindowValue(group.fiveHour, nowMs, false),
          tone: quotaTone(group.fiveHour.usedPercent),
        });
      }
    }
    return rows;
  }

  const fiveHour = pruned.fiveHour ?? pruned.groups?.[0]?.fiveHour;
  const weekly = pruned.weekly ?? pruned.groups?.[0]?.weekly;
  if (fiveHour) {
    rows.push({
      label: "5h Quota",
      value: formatWindowValue(fiveHour, nowMs, true),
      tone: quotaTone(fiveHour.usedPercent),
    });
  }
  if (weekly) {
    rows.push({
      label: "Weekly Quota",
      value: formatWindowValue(weekly, nowMs, true),
      tone: quotaTone(weekly.usedPercent),
    });
  }
  return rows;
}
