import fs from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { PaseoUsageGuard } from "../shared/rpc.js";

export const PASEO_USAGE_GUARD_WARNING =
  'Paseo daemon usage polling is active by default and reads local agent OAuth tokens. Set "daemon": { "usage": { "enabled": false } } in your Paseo config.json to disable it.';

export interface PaseoUsageGuardOptions {
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
}

function resolvePaseoConfigPath(opts: PaseoUsageGuardOptions = {}): string {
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
