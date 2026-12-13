import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PASEO_CONFIG_BACKUP_PREFIX } from "../shared/persisted-names.js";
import type { PaseoUsageGuard, UsageGuardDisableRefusalReason, UsageGuardDisableResult } from "../shared/rpc.js";

export const PASEO_USAGE_GUARD_WARNING =
  'Paseo daemon usage polling is active by default and reads local agent OAuth tokens. Set "daemon": { "usage": { "enabled": false } } in your Paseo config.json to disable it.';

export interface PaseoUsageGuardOptions {
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
}

export interface DisablePaseoUsageOptions extends PaseoUsageGuardOptions {
  now?: () => number;
}

export function resolvePaseoConfigPath(opts: PaseoUsageGuardOptions = {}): string {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const configured = env.PASEO_HOME?.trim();
  const base = configured ? resolve(home, configured) : join(home, ".paseo");
  return join(base, "config.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface UsageGuardCacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  result: PaseoUsageGuard;
}

const USAGE_GUARD_CACHE_MAX_ENTRIES = 64;
const usageGuardCache = new Map<string, UsageGuardCacheEntry>();

/** Clear the process-wide Paseo usage guard config cache (for test isolation). */
export function clearPaseoUsageGuardCache(): void {
  usageGuardCache.clear();
}

/**
 * Read-only check of `$PASEO_HOME/config.json` (default `~/.paseo/config.json`).
 * Safe only when `daemon.usage.enabled === false`. Never returns or logs any other field from the file.
 * Results are cached by `(path, mtimeMs, ctimeMs, size, ino)` so repeated overview polls avoid re-reading/parsing unchanged files.
 */
export async function checkPaseoUsageGuard(opts: PaseoUsageGuardOptions = {}): Promise<PaseoUsageGuard> {
  const configPath = resolvePaseoConfigPath(opts);
  let st: Awaited<ReturnType<typeof fs.stat>>;
  let raw: string;
  try {
    st = await fs.stat(configPath);
    const cached = usageGuardCache.get(configPath);
    if (
      cached &&
      cached.mtimeMs === st.mtimeMs &&
      cached.size === st.size &&
      cached.ino === st.ino &&
      cached.ctimeMs === st.ctimeMs
    ) {
      return { ...cached.result };
    }
    raw = await fs.readFile(configPath, "utf8");
  } catch {
    usageGuardCache.delete(configPath);
    return { configPath, usageEnabled: "default", safe: false, warning: PASEO_USAGE_GUARD_WARNING };
  }
  let parsed: unknown;
  let result: PaseoUsageGuard;
  try {
    parsed = JSON.parse(raw);
    const daemon = isRecord(parsed) && isRecord(parsed.daemon) ? parsed.daemon : null;
    const usage = daemon && isRecord(daemon.usage) ? daemon.usage : null;
    const enabled = usage?.enabled;
    if (enabled === false) {
      result = { configPath, usageEnabled: false, safe: true, warning: null };
    } else if (enabled === true) {
      result = { configPath, usageEnabled: true, safe: false, warning: PASEO_USAGE_GUARD_WARNING };
    } else {
      result = { configPath, usageEnabled: "default", safe: false, warning: PASEO_USAGE_GUARD_WARNING };
    }
  } catch {
    result = { configPath, usageEnabled: "default", safe: false, warning: PASEO_USAGE_GUARD_WARNING };
  }
  if (usageGuardCache.size >= USAGE_GUARD_CACHE_MAX_ENTRIES && !usageGuardCache.has(configPath)) {
    const oldest = usageGuardCache.keys().next().value;
    if (oldest !== undefined) usageGuardCache.delete(oldest);
  }
  usageGuardCache.set(configPath, {
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    size: st.size,
    ino: st.ino,
    result,
  });
  return { ...result };
}

function formatBackupTimestamp(nowMs: number): string {
  return new Date(nowMs).toISOString().replace(/[:.]/g, "-");
}

async function writeBackupFile(dir: string, originalBytes: Buffer, mode: number, now: () => number): Promise<string> {
  const baseName = `${PASEO_CONFIG_BACKUP_PREFIX}${formatBackupTimestamp(now())}`;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const suffix = attempt === 0 ? "" : `-${randomBytes(3).toString("hex")}`;
    const candidate = join(dir, `${baseName}${suffix}`);
    try {
      await fs.writeFile(candidate, originalBytes, { flag: "wx", mode });
      await fs.chmod(candidate, mode).catch(() => undefined);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST" && attempt < 5) {
        continue;
      }
      throw error;
    }
  }
  throw new Error("Could not allocate a unique backup path for Paseo config.json.");
}

async function writeConfigAtomically(configPath: string, content: string, mode: number, preserveMode: boolean): Promise<void> {
  const dir = dirname(configPath);
  const tmpPath = join(dir, `.config.json.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    await fs.writeFile(tmpPath, content, { flag: "wx", mode });
    if (preserveMode) {
      await fs.chmod(tmpPath, mode).catch(() => undefined);
    }
    await fs.rename(tmpPath, configPath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function refusalResult(
  opts: PaseoUsageGuardOptions,
  configPath: string,
  reason: UsageGuardDisableRefusalReason,
  message: string,
): Promise<UsageGuardDisableResult> {
  usageGuardCache.delete(configPath);
  const guard = await checkPaseoUsageGuard(opts);
  return {
    status: "refused",
    configPath,
    backupPath: null,
    reason,
    message,
    guard,
  };
}

const MANUAL_EDIT_HINT =
  'Edit it manually to set "daemon": { "usage": { "enabled": false } }, then restart the Paseo daemon.';

/**
 * Explicitly sets `daemon.usage.enabled = false` in `$PASEO_HOME/config.json` (default `~/.paseo/config.json`).
 * Invoked only on explicit user action; never auto-called.
 *
 * Safety contract:
 * - Creates parent directory and minimal `{ "daemon": { "usage": { "enabled": false } } }` (`0o600`) when missing.
 * - Refuses without writing or creating a backup when existing content is invalid JSON, non-object root/`daemon`/`daemon.usage`, or not a regular file.
 * - Backs up the original bytes to `config.json.paseo-mux-backup-<timestamp>` in the same directory before modifying an existing valid file.
 * - Writes atomically via a same-directory exclusive temp file + `rename`, preserving existing file mode and all unrelated JSON keys.
 * - Never returns or logs any unrelated fields from `config.json`.
 */
export async function disablePaseoUsagePolling(opts: DisablePaseoUsageOptions = {}): Promise<UsageGuardDisableResult> {
  const configPath = resolvePaseoConfigPath(opts);
  const now = opts.now ?? Date.now;

  let existingStat: Stats | null = null;
  try {
    existingStat = await fs.stat(configPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      // Distinguish a genuinely missing file from a broken symlink.
      const linkStat = await fs.lstat(configPath).catch(() => null);
      if (linkStat) {
        return refusalResult(
          opts,
          configPath,
          "not_a_file",
          `Cannot update ${configPath} because it is not a regular file; it was left untouched. ${MANUAL_EDIT_HINT}`,
        );
      }
      existingStat = null;
    } else {
      throw error;
    }
  }

  if (existingStat === null) {
    const dir = dirname(configPath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const minimalContent = `${JSON.stringify({ daemon: { usage: { enabled: false } } }, null, 2)}\n`;
    await writeConfigAtomically(configPath, minimalContent, 0o600, false);
    usageGuardCache.delete(configPath);
    const guard = await checkPaseoUsageGuard(opts);
    return {
      status: "updated",
      configPath,
      backupPath: null,
      created: true,
      restartRequired: true,
      guard,
    };
  }

  if (!existingStat.isFile()) {
    return refusalResult(
      opts,
      configPath,
      "not_a_file",
      `Cannot update ${configPath} because it is not a regular file; it was left untouched. ${MANUAL_EDIT_HINT}`,
    );
  }

  const rawBytes = await fs.readFile(configPath);
  const rawText = rawBytes.toString("utf8");

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return refusalResult(
      opts,
      configPath,
      "invalid_json",
      `Could not parse ${configPath} as valid JSON; file was left untouched. ${MANUAL_EDIT_HINT}`,
    );
  }

  if (!isRecord(parsed)) {
    return refusalResult(
      opts,
      configPath,
      "invalid_root",
      `${configPath} does not contain a JSON object at the root; file was left untouched. ${MANUAL_EDIT_HINT}`,
    );
  }

  if ("daemon" in parsed && parsed.daemon !== undefined && !isRecord(parsed.daemon)) {
    return refusalResult(
      opts,
      configPath,
      "invalid_daemon",
      `"daemon" in ${configPath} is not a JSON object; file was left untouched. ${MANUAL_EDIT_HINT}`,
    );
  }

  const existingDaemon = isRecord(parsed.daemon) ? parsed.daemon : undefined;
  if (existingDaemon && "usage" in existingDaemon && existingDaemon.usage !== undefined && !isRecord(existingDaemon.usage)) {
    return refusalResult(
      opts,
      configPath,
      "invalid_usage",
      `"daemon.usage" in ${configPath} is not a JSON object; file was left untouched. ${MANUAL_EDIT_HINT}`,
    );
  }

  const existingUsage = existingDaemon && isRecord(existingDaemon.usage) ? existingDaemon.usage : undefined;
  if (existingUsage?.enabled === false) {
    usageGuardCache.delete(configPath);
    const guard = await checkPaseoUsageGuard(opts);
    return {
      status: "already_disabled",
      configPath,
      backupPath: null,
      created: false,
      restartRequired: false,
      guard,
    };
  }

  const nextDoc: Record<string, unknown> = {
    ...parsed,
    daemon: {
      ...(existingDaemon ?? {}),
      usage: {
        ...(existingUsage ?? {}),
        enabled: false,
      },
    },
  };
  const nextContent = `${JSON.stringify(nextDoc, null, 2)}\n`;
  const fileMode = (existingStat.mode & 0o777) || 0o600;
  const backupPath = await writeBackupFile(dirname(configPath), rawBytes, fileMode, now);
  await writeConfigAtomically(configPath, nextContent, fileMode, true);
  usageGuardCache.delete(configPath);
  const guard = await checkPaseoUsageGuard(opts);
  return {
    status: "updated",
    configPath,
    backupPath,
    created: false,
    restartRequired: true,
    guard,
  };
}
