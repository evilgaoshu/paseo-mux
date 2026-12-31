import { access, constants, stat, realpath } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import type { PaseoApi } from "./rpc-context.js";

/** Default TTL (ms) for caching `findOnPath` executable lookups. */
export const DEFAULT_FIND_ON_PATH_TTL_MS = 30_000;
const FIND_ON_PATH_CACHE_MAX_ENTRIES = 128;

interface PathLookupCacheEntry {
  value: string | null;
  fetchedAt: number;
}

const findOnPathCache = new Map<string, PathLookupCacheEntry>();

/** Clear the process-wide `findOnPath` TTL cache (for test isolation). */
export function clearFindOnPathCache(): void {
  findOnPathCache.clear();
}

/** First executable `name` on PATH. Paseo terminals run commands without a shell, so pass an absolute path. */
export async function findOnPath(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: { ttlMs?: number; now?: () => number } = {},
): Promise<string | null> {
  const ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_FIND_ON_PATH_TTL_MS);
  const clock = options.now ?? Date.now;
  const pathEnv = env.PATH ?? "";
  const cacheKey = `${name}\0${pathEnv}`;
  if (ttlMs > 0) {
    const cached = findOnPathCache.get(cacheKey);
    if (cached) {
      const age = clock() - cached.fetchedAt;
      if (age >= 0 && age < ttlMs) return cached.value;
      findOnPathCache.delete(cacheKey);
    }
  }
  let found: string | null = null;
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, name);
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) {
      found = candidate;
      break;
    }
  }
  if (ttlMs > 0) {
    if (findOnPathCache.size >= FIND_ON_PATH_CACHE_MAX_ENTRIES) {
      const currentNow = clock();
      for (const [key, entry] of findOnPathCache) {
        const age = currentNow - entry.fetchedAt;
        if (age < 0 || age >= ttlMs) findOnPathCache.delete(key);
      }
      if (findOnPathCache.size >= FIND_ON_PATH_CACHE_MAX_ENTRIES) {
        const oldest = findOnPathCache.keys().next().value;
        if (oldest !== undefined) findOnPathCache.delete(oldest);
      }
    }
    findOnPathCache.set(cacheKey, { value: found, fetchedAt: clock() });
  }
  return found;
}

/** `promise`'s value, or null when it hasn't settled within `ms`: a hung mount can't stall the overview. */
export async function withDeadline<T>(promise: Promise<T | null>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

const CHAT_ACCESS_DEADLINE_MS = 5_000;
export const CHAT_ACCESS_REFUSAL = "Paseo did not confirm that you can open this chat.";

/**
 * Whether the caller can open chat `agentId`, asked with the CALLER's own `context.paseo`. Paseo 0.23.0 and later limit
 * accounts to projects but never look at a plugin RPC's arguments. False also for no such chat and for a failed read.
 */
export async function callerCanReadChat(paseo: PaseoApi, agentId: string): Promise<boolean> {
  try {
    // Out of the account's projects this rejects; for an unknown id it answers null.
    const found = await withDeadline(Promise.resolve(paseo.agents.ref(agentId).refresh()), CHAT_ACCESS_DEADLINE_MS);
    return Boolean(found?.agent);
  } catch {
    return false;
  }
}

/** JSON with sorted keys and without `undefined` fields, so equal content gives equal text. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const field = record[key];
    if (field === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(field)}`);
  }
  return `{${parts.join(",")}}`;
}

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export async function checkDirectory(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error("Enter an absolute folder path");
  let real: string;
  try {
    real = await realpath(path);
    if (!(await stat(real)).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new Error(`${path} is not an existing folder`);
  }
  return real;
}
