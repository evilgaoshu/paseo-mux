import { readFile } from "node:fs/promises";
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

/**
 * Read-only check of `$PASEO_HOME/config.json` (default `~/.paseo/config.json`).
 * Safe only when `daemon.usage.enabled === false`. Never returns or logs any other field from the file.
 */
export async function checkPaseoUsageGuard(opts: PaseoUsageGuardOptions = {}): Promise<PaseoUsageGuard> {
  const configPath = resolvePaseoConfigPath(opts);
  let raw: string;
  try {
    raw = await readFile(configPath, "utf8");
  } catch {
    return { configPath, usageEnabled: "default", safe: false, warning: PASEO_USAGE_GUARD_WARNING };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { configPath, usageEnabled: "default", safe: false, warning: PASEO_USAGE_GUARD_WARNING };
  }
  const daemon = isRecord(parsed) && isRecord(parsed.daemon) ? parsed.daemon : null;
  const usage = daemon && isRecord(daemon.usage) ? daemon.usage : null;
  const enabled = usage?.enabled;
  if (enabled === false) {
    return { configPath, usageEnabled: false, safe: true, warning: null };
  }
  if (enabled === true) {
    return { configPath, usageEnabled: true, safe: false, warning: PASEO_USAGE_GUARD_WARNING };
  }
  return { configPath, usageEnabled: "default", safe: false, warning: PASEO_USAGE_GUARD_WARNING };
}
