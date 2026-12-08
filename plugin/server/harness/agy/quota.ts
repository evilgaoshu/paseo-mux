import { execFile } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import {
  clampQuotaPercent,
  normalizeResetMs,
  parseQuotaGroup,
  parseQuotaWindow,
  quotaCachePath,
  readSafeJsonFile,
  writeQuotaCacheAtomic,
} from "../../quota.js";
import type { HarnessHostContext, QuotaGroup, QuotaSnapshot, QuotaWindow } from "../types.js";

export type AgyExecFn = (
  args: readonly string[],
  options?: { signal?: AbortSignal; timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

const AGY_QUOTA_CACHE_FILE = "agy-quota.json";
const AGY_USAGE_TIMEOUT_MS = 20_000;

export function agyQuotaCachePath(host?: HarnessHostContext): string {
  return quotaCachePath(AGY_QUOTA_CACHE_FILE, host);
}

/**
 * Passively read Antigravity's locally cached quota (`~/.local/state/paseo-mux/agy-quota.json`),
 * populated ONLY when the user explicitly clicks manual refresh (`mux.quota.refresh` / `mux.quota.refresh-agy`).
 */
export async function readAgyQuotaCache(
  host?: HarnessHostContext,
  nowMs = Date.now(),
): Promise<QuotaSnapshot | null> {
  const data = await readSafeJsonFile(agyQuotaCachePath(host));
  if (!data) return null;
  const fiveHour = parseQuotaWindow(data.fiveHour ?? data.five_hour, nowMs);
  const weekly = parseQuotaWindow(data.weekly ?? data.seven_day, nowMs);
  const groups = Array.isArray(data.groups)
    ? data.groups.map((raw) => parseQuotaGroup(raw, nowMs)).filter((group): group is QuotaGroup => group !== undefined)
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
      const usedPercent = clampQuotaPercent((1 - remaining) * 100);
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
  await writeQuotaCacheAtomic(agyQuotaCachePath(options.host), snapshot);
  return snapshot;
}
