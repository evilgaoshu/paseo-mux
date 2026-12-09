#!/usr/bin/env node
// Records and diffs real Superlogical `rex` CLI golden fixtures for offline replay tests.
// Zero external runtime dependencies (Node built-ins only).
//
// Safety guarantees:
// - Always passes `--autostart=false` and `REX_AUTOSTART=0` so recording never starts a daemon unexpectedly.
// - Validates `rex version --json` so Debian/Fedora Perl `(R)?ex` is rejected cleanly.
// - Read-only by default; mutating commands require `--allow-mutating` and run strictly inside a fresh
//   ephemeral `pmx-fixture-session` in an isolated `os.tmpdir()` working directory that is always killed in `finally`.
// - Normalizes home/temp paths, hostname/username, ephemeral session/window/block UUIDs, PIDs, and TTYs so
//   recorded fixtures are deterministic and never leak private user session data.

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, constants, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_FIXTURES_DIR = path.resolve(SCRIPT_DIR, "..", "test", "fixtures", "rex");
export const REX_FIXTURE_SCHEMA_VERSION = 1;
/** Strictly above `REX_BLOCK_EVENT_ARGV_MAX_BYTES` (100 KiB = 102,400 bytes) to exercise the `-` stdin path. */
export const LARGE_BLOCK_EVENT_TEXT_BYTES = 105 * 1024;
const DEFAULT_CMD_TIMEOUT_MS = 10_000;
const EPHEMERAL_SESSION_LABEL = "pmx-fixture-session";
const EPHEMERAL_TAB_LABEL = "pmx-fixture-tab";

/**
 * @typedef {object} RexFixtureCase
 * @property {string} id
 * @property {string} category
 * @property {boolean} mutating
 * @property {string} description
 * @property {string[]} argv
 * @property {number} stdinBytes
 * @property {string | null} stdinPreview
 * @property {string | null} stdinSha256
 * @property {number | null} exitCode
 * @property {string | null} signal
 * @property {string} stdout
 * @property {string} stderr
 * @property {unknown} parsed
 */

/**
 * @typedef {object} RexFixtureMetaEntry
 * @property {string} id
 * @property {string} file
 * @property {string} category
 * @property {boolean} mutating
 * @property {number | null} exitCode
 */

/**
 * @typedef {object} RexFixtureMeta
 * @property {number} schemaVersion
 * @property {string} recordedBy
 * @property {string} recordedAt
 * @property {string} platform
 * @property {"read-only" | "full"} mode
 * @property {string} rexVersion
 * @property {string | null} rexVersionFlag
 * @property {boolean | null} stdinSupported
 * @property {boolean | null} stdinLargeSupported
 * @property {string} stdinProbeDetail
 * @property {boolean | null} sendKeyDashSeparatorSupported
 * @property {RexFixtureMetaEntry[]} fixtures
 */

/**
 * @typedef {object} NormalizationContext
 * @property {string} homeDir
 * @property {string} homeRealDir
 * @property {string} tmpDir
 * @property {string} tmpRealDir
 * @property {string | null} tempCwd
 * @property {string | null} tempCwdReal
 * @property {string | null} tempCwdBase
 * @property {string} hostname
 * @property {string} username
 * @property {Map<string, string>} idMap
 * @property {Map<string, string>} layerMap
 * @property {Map<number, number>} pidMap
 * @property {number} nextPid
 */

/**
 * @typedef {object} ExecResult
 * @property {number | null} exitCode
 * @property {string | null} signal
 * @property {string} stdout
 * @property {string} stderr
 * @property {string | null} spawnErrorCode
 * @property {string | null} spawnErrorMessage
 */

/**
 * @typedef {object} ParsedCliArgs
 * @property {string} outDir
 * @property {string} rexBin
 * @property {boolean} diff
 * @property {boolean} allowMutating
 * @property {boolean} readOnly
 * @property {boolean} help
 * @property {number} timeoutMs
 */

/**
 * @param {unknown} value
 * @returns {Record<string, unknown> | null}
 */
function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value)
    : null;
}

/**
 * @param {unknown} value
 * @returns {string | undefined}
 */
function asString(value) {
  return typeof value === "string" ? value : undefined;
}

/**
 * @param {string} raw
 * @returns {unknown}
 */
function parseJsonSafe(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

/**
 * Matches `parseRexVersionJson` in `plugin/server/rex/parse.ts`.
 * @param {string} stdout
 * @returns {string | null}
 */
export function parseRexVersionOutput(stdout) {
  const parsed = asRecord(parseJsonSafe(stdout));
  if (!parsed) return null;
  const ver =
    asString(parsed.rex_version)?.trim() ||
    asString(parsed.version)?.trim() ||
    asString(parsed.cli_version)?.trim() ||
    asString(parsed.server_version)?.trim();
  if (ver) return ver;
  const apiVer = parsed.api_version;
  if (typeof apiVer === "string" && apiVer.trim()) return apiVer.trim();
  if (typeof apiVer === "number" && Number.isFinite(apiVer)) return `api-${apiVer}`;
  return null;
}

/**
 * @param {string} value
 * @param {string} home
 * @returns {string}
 */
function expandHome(value, home) {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.resolve(home, value.slice(2));
  return value;
}

/**
 * @param {string} home
 * @param {NodeJS.Platform} platform
 * @returns {string[]}
 */
function defaultRexCandidatePaths(home, platform) {
  /** @type {string[]} */
  const candidates = [];
  if (platform === "darwin") {
    candidates.push(
      path.join(home, "Library", "Application Support", "com.superlogical.rex", "RexServer", "CLI", "rex"),
      path.join(
        home,
        "Library",
        "Application Support",
        "com.superlogical.rex",
        "RexServer",
        "Versions",
        "Current",
        "Rex Server.app",
        "Contents",
        "MacOS",
        "rex",
      ),
      "/Applications/Rex.app/Contents/MacOS/rex",
    );
  }
  candidates.push(path.join(home, ".local", "bin", "rex"));
  if (platform === "darwin") {
    candidates.push("/opt/homebrew/bin/rex");
  }
  candidates.push("/usr/local/bin/rex", "/usr/bin/rex");
  return candidates;
}

/**
 * @param {string} candidate
 * @returns {Promise<boolean>}
 */
async function isExecutable(candidate) {
  try {
    await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the `rex` binary path cleanly (explicit path, PATH lookup, or standard Rex install paths).
 * @param {object} [options]
 * @param {string} [options.rexBin]
 * @param {Readonly<Record<string, string | undefined>>} [options.env]
 * @param {string} [options.home]
 * @param {NodeJS.Platform} [options.platform]
 * @returns {Promise<string | null>}
 */
export async function resolveRexBinary(options = {}) {
  const home = options.home ?? os.homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const requested = (options.rexBin ?? "rex").trim() || "rex";

  const hasSeparator = requested.includes("/") || requested.includes("\\") || requested.startsWith("~");
  if (hasSeparator) {
    const expanded = expandHome(requested, home);
    return (await isExecutable(expanded)) ? expanded : null;
  }

  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string[]} */
  const candidates = [];
  /** @param {string} candidate */
  const push = (candidate) => {
    if (!candidate || seen.has(candidate)) return;
    seen.add(candidate);
    candidates.push(candidate);
  };

  for (const dir of (env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    push(path.join(dir, requested));
  }
  if (requested === "rex") {
    for (const fallback of defaultRexCandidatePaths(home, platform)) {
      push(fallback);
    }
  }

  for (const candidate of candidates) {
    if (await isExecutable(candidate)) return candidate;
  }
  return null;
}

/**
 * @param {string} text
 * @returns {string}
 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * @param {string} input
 * @returns {Promise<string>}
 */
async function safeRealpath(input) {
  try {
    return await realpath(input);
  } catch {
    return input;
  }
}

/**
 * Create a deterministic normalization context for path, user, host, ID, and PID redaction.
 * @param {object} [options]
 * @param {string} [options.homeDir]
 * @param {string} [options.tmpDir]
 * @param {string | null} [options.tempCwd]
 * @param {string} [options.hostname]
 * @param {string} [options.username]
 * @returns {Promise<NormalizationContext>}
 */
export async function createNormalizationContext(options = {}) {
  const homeDir = options.homeDir ?? os.homedir();
  const tmpDir = options.tmpDir ?? os.tmpdir();
  const tempCwd = options.tempCwd ?? null;
  const [homeRealDir, tmpRealDir, tempCwdReal] = await Promise.all([
    safeRealpath(homeDir),
    safeRealpath(tmpDir),
    tempCwd ? safeRealpath(tempCwd) : Promise.resolve(null),
  ]);
  let username = options.username ?? "";
  if (!username) {
    try {
      username = os.userInfo().username;
    } catch {
      username = process.env.USER ?? "";
    }
  }
  return {
    homeDir,
    homeRealDir,
    tmpDir,
    tmpRealDir,
    tempCwd,
    tempCwdReal,
    tempCwdBase: tempCwd ? path.basename(tempCwd) : null,
    hostname: options.hostname ?? os.hostname(),
    username,
    idMap: new Map(),
    layerMap: new Map(),
    pidMap: new Map(),
    nextPid: 10_001,
  };
}

/**
 * Register a dynamic Rex ID mapping (both bare UUID and typed `prefix:uuid`).
 * @param {NormalizationContext} ctx
 * @param {string | null | undefined} actualId
 * @param {string} canonicalId
 */
function registerIdMapping(ctx, actualId, canonicalId) {
  if (!actualId) return;
  ctx.idMap.set(actualId, canonicalId);
  const colonIdx = actualId.indexOf(":");
  const canonicalColonIdx = canonicalId.indexOf(":");
  if (colonIdx !== -1 && canonicalColonIdx !== -1) {
    const bareActual = actualId.slice(colonIdx + 1);
    const bareCanonical = canonicalId.slice(canonicalColonIdx + 1);
    if (bareActual.length >= 6) {
      ctx.idMap.set(bareActual, bareCanonical);
    }
  }
}

/**
 * Normalize paths, hostnames, usernames, TTYs, and mapped Rex IDs in an arbitrary string.
 * @param {string} text
 * @param {NormalizationContext} ctx
 * @returns {string}
 */
export function normalizeRexText(text, ctx) {
  if (!text) return text;
  let out = text;

  // Replace longest IDs first so typed IDs beat bare UUID prefixes.
  const idEntries = [...ctx.idMap.entries()].sort((a, b) => b[0].length - a[0].length);
  for (const [actual, canonical] of idEntries) {
    if (actual && actual !== canonical) {
      out = out.split(actual).join(canonical);
    }
  }

  // Replace longest filesystem paths first (tempCwd before tmpDir before homeDir).
  /** @type {Array<[string, string]>} */
  const pathPairs = [];
  if (ctx.tempCwdReal) pathPairs.push([ctx.tempCwdReal, "<TMP_CWD>"]);
  if (ctx.tempCwd && ctx.tempCwd !== ctx.tempCwdReal) pathPairs.push([ctx.tempCwd, "<TMP_CWD>"]);
  if (ctx.tmpRealDir) pathPairs.push([ctx.tmpRealDir, "<TMPDIR>"]);
  if (ctx.tmpDir && ctx.tmpDir !== ctx.tmpRealDir) pathPairs.push([ctx.tmpDir, "<TMPDIR>"]);
  if (ctx.homeRealDir) pathPairs.push([ctx.homeRealDir, "<HOME>"]);
  if (ctx.homeDir && ctx.homeDir !== ctx.homeRealDir) pathPairs.push([ctx.homeDir, "<HOME>"]);

  // Also replace percent-encoded paths in file:// URLs.
  /** @type {Array<[string, string]>} */
  const expandedPairs = [];
  for (const [rawPath, token] of pathPairs) {
    const trimmed = rawPath.replace(/\/+$/, "");
    if (!trimmed || trimmed === "/") continue;
    expandedPairs.push([trimmed, token]);
    const encoded = encodeURI(trimmed);
    if (encoded !== trimmed) expandedPairs.push([encoded, token]);
  }
  expandedPairs.sort((a, b) => b[0].length - a[0].length);
  for (const [needle, token] of expandedPairs) {
    out = out.split(needle).join(token);
  }

  // Replace tempCwd basename (e.g. zsh `%1~` prompt showing `pmx-rex-fixture-XXXXXX`).
  if (ctx.tempCwdBase && ctx.tempCwdBase.length >= 8) {
    out = out.split(ctx.tempCwdBase).join("<TMP_CWD_BASENAME>");
  }

  // Normalize file://<host>/... hostnames (preserving file:///... triple-slash local URLs).
  out = out.replace(/file:\/\/([^/\s"']+)(?=\/|<TMP_CWD>|<TMPDIR>|<HOME>)/gi, (_match, host) => {
    if (!host) return "file://";
    return "file://<HOST>";
  });

  // Normalize local hostname occurrences.
  const hostCandidates = new Set([ctx.hostname, ctx.hostname.split(".")[0] ?? ""].filter((h) => h.length >= 3));
  for (const host of [...hostCandidates].sort((a, b) => b.length - a.length)) {
    const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(host)}(?![A-Za-z0-9_-])`, "g");
    out = out.replace(re, "<HOST>");
  }

  // Normalize TTY device numbers, macOS login banners, server log hashes, and stream IDs.
  out = out.replace(/\/dev\/pts\/\d+/g, "/dev/pts/0");
  out = out.replace(/\/dev\/ttys\d+/g, "/dev/ttys000");
  out = out.replace(/Last login: [^\r\n]+ on ttys\d+/g, "Last login: <TIMESTAMP> on ttys000");
  out = out.replace(/\/servers\/[0-9a-f]{16,}\.log/gi, "/servers/<SERVER_HASH>.log");
  out = out.replace(/"control-\d+"/g, '"control-1"');

  // Normalize `user@<HOST>` patterns when username is known.
  if (ctx.username && ctx.username.length >= 2) {
    const promptUserRe = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(ctx.username)}@<HOST>`, "g");
    out = out.replace(promptUserRe, "<USER>@<HOST>");
  }

  return out;
}

const VOLATILE_TIMESTAMP_KEYS = new Set([
  "timestamp",
  "ts",
  "created_at",
  "updated_at",
  "started_at",
  "time",
  "at",
]);

const VOLATILE_UPTIME_KEYS = new Set(["uptime", "uptime_ms", "uptime_secs", "uptime_seconds"]);

/**
 * Recursively normalize parsed JSON values (paths, IDs, PIDs, volatile timestamps/uptimes).
 * @param {unknown} value
 * @param {NormalizationContext} ctx
 * @param {string} [parentKey]
 * @returns {unknown}
 */
export function normalizeJsonValue(value, ctx, parentKey) {
  if (typeof value === "string") {
    if (parentKey && VOLATILE_TIMESTAMP_KEYS.has(parentKey)) {
      return "<TIMESTAMP>";
    }
    if (parentKey === "host_id") {
      return "00000000-0000-0000-0000-000000000001";
    }
    if (parentKey === "instance_id") {
      return "00000000-0000-0000-0000-000000000002";
    }
    if (parentKey === "layer_id" && value.startsWith("layer:")) {
      const existing = ctx.layerMap.get(value);
      if (existing) return existing;
      const mapped = `layer:fixture-l${ctx.layerMap.size + 1}`;
      ctx.layerMap.set(value, mapped);
      return mapped;
    }
    if (parentKey === "label" && /^Window [0-9a-f]{8}$/i.test(value)) {
      return "Window fixture1";
    }
    if (parentKey === "user" && ctx.username && value === ctx.username) {
      return "<USER>";
    }
    if (parentKey === "display" && /^uid \d+$/.test(value)) {
      return "uid 1000";
    }
    return normalizeRexText(value, ctx);
  }
  if (typeof value === "number") {
    if (parentKey === "pid" || parentKey === "shell_pid" || parentKey === "foreground_pid" || parentKey === "pgid") {
      const existing = ctx.pidMap.get(value);
      if (existing !== undefined) return existing;
      const mapped = ctx.nextPid++;
      ctx.pidMap.set(value, mapped);
      return mapped;
    }
    if ((parentKey === "uid" || parentKey === "gid" || parentKey === "user_id") && value > 0) {
      return 1000;
    }
    if (parentKey && VOLATILE_UPTIME_KEYS.has(parentKey)) {
      return 0;
    }
    if (parentKey && VOLATILE_TIMESTAMP_KEYS.has(parentKey)) {
      return 0;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeJsonValue(item, ctx));
  }
  const rec = asRecord(value);
  if (!rec) return value;
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [k, v] of Object.entries(rec)) {
    out[k] = normalizeJsonValue(v, ctx, k);
  }
  return out;
}

/**
 * Sanitize `hosts list --json` output so private SSH hostnames/IPs are never leaked while keeping exact schema.
 * @param {unknown} parsed
 * @param {NormalizationContext} ctx
 * @returns {unknown}
 */
function sanitizeHostsListParsed(parsed, ctx) {
  let hostIndex = 1;
  /** @param {unknown} item */
  const sanitizeEntry = (item) => {
    const rec = asRecord(item);
    if (!rec) return normalizeJsonValue(item, ctx);
    const idx = hostIndex++;
    const label = `fixture-host-${idx}.example`;
    /** @param {Record<string, unknown>} target */
    const rewriteHostObj = (target) => {
      /** @type {Record<string, unknown>} */
      const copy = {};
      for (const [k, v] of Object.entries(target)) {
        if (k === "id" && typeof v === "string" && v.startsWith("host:")) {
          copy[k] = `host:fixture-${idx}`;
        } else if (k === "label" && typeof v === "string") {
          copy[k] = label;
        } else if (k === "endpoints" && Array.isArray(v)) {
          copy[k] = v.map((ep, epIdx) => (typeof ep === "string" ? `ssh://${label}${epIdx > 0 ? `?alt=${epIdx}` : ""}` : ep));
        } else if ((k === "endpoint" || k === "address" || k === "host" || k === "hostname") && typeof v === "string") {
          copy[k] = k === "endpoint" ? `ssh://${label}` : label;
        } else {
          copy[k] = normalizeJsonValue(v, ctx, k);
        }
      }
      return copy;
    };
    const nested = asRecord(rec.host);
    if (nested) {
      return { .../** @type {Record<string, unknown>} */ (normalizeJsonValue(rec, ctx)), host: rewriteHostObj(nested) };
    }
    return rewriteHostObj(rec);
  };

  if (Array.isArray(parsed)) {
    return parsed.map(sanitizeEntry);
  }
  const rec = asRecord(parsed);
  if (rec && Array.isArray(rec.hosts)) {
    return {
      .../** @type {Record<string, unknown>} */ (normalizeJsonValue(rec, ctx)),
      hosts: rec.hosts.map(sanitizeEntry),
    };
  }
  return normalizeJsonValue(parsed, ctx);
}

/**
 * Filter/anonymize `ls --json` so pre-existing personal sessions never leak into golden fixtures.
 * @param {unknown} parsed
 * @param {string | null} ephemeralSessionId
 * @param {NormalizationContext} ctx
 * @returns {unknown}
 */
function sanitizeSessionsListParsed(parsed, ephemeralSessionId, ctx) {
  /** @param {unknown[]} list */
  const filterOrAnonymize = (list) => {
    if (ephemeralSessionId) {
      const normalizedTarget = ctx.idMap.get(ephemeralSessionId) ?? ephemeralSessionId;
      const kept = list.filter((item) => {
        const rec = asRecord(item);
        const rawId = asString(rec?.session_id) ?? asString(rec?.id);
        if (!rawId) return false;
        const fullId = rawId.startsWith("session:") ? rawId : `session:${rawId}`;
        return fullId === ephemeralSessionId || fullId === normalizedTarget;
      });
      return kept.map((item) => normalizeJsonValue(item, ctx));
    }
    // Read-only mode: anonymize every pre-existing session ID and label.
    return list.map((item, idx) => {
      const rec = asRecord(item);
      if (!rec) return normalizeJsonValue(item, ctx);
      const copy = /** @type {Record<string, unknown>} */ (normalizeJsonValue(rec, ctx));
      if (typeof copy.session_id === "string") copy.session_id = `session:redacted-${idx + 1}`;
      if (typeof copy.id === "string") copy.id = `session:redacted-${idx + 1}`;
      if (typeof copy.label === "string") copy.label = `redacted-session-${idx + 1}`;
      if (typeof copy.name === "string") copy.name = `redacted-session-${idx + 1}`;
      return copy;
    });
  };

  if (Array.isArray(parsed)) {
    return filterOrAnonymize(parsed);
  }
  const rec = asRecord(parsed);
  if (rec && Array.isArray(rec.sessions)) {
    return {
      .../** @type {Record<string, unknown>} */ (normalizeJsonValue(rec, ctx)),
      sessions: filterOrAnonymize(rec.sessions),
    };
  }
  return normalizeJsonValue(parsed, ctx);
}

/**
 * Normalize `server status --json` so volatile runtime counters don't cause false drift across runs.
 * @param {unknown} parsed
 * @param {NormalizationContext} ctx
 * @returns {unknown}
 */
function sanitizeServerStatusParsed(parsed, ctx) {
  const normalized = normalizeJsonValue(parsed, ctx);
  const rec = asRecord(normalized);
  if (!rec) return normalized;
  /** @type {Record<string, unknown>} */
  const copy = { ...rec };
  for (const countKey of ["sessions", "session_count", "blocks", "block_count", "clients", "client_count"]) {
    if (typeof copy[countKey] === "number" && copy[countKey] > 0) {
      copy[countKey] = 1;
    }
  }
  return copy;
}

/**
 * Execute a single `rex` invocation without ever autostarting a server.
 * @param {string} rexBin
 * @param {readonly string[]} args
 * @param {object} [options]
 * @param {string} [options.stdin]
 * @param {number} [options.timeoutMs]
 * @param {Readonly<Record<string, string | undefined>>} [options.env]
 * @returns {Promise<ExecResult>}
 */
export function runRexCommand(rexBin, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS;
  const env = { ...(options.env ?? process.env), REX_AUTOSTART: "0" };

  return new Promise((resolve) => {
    const child = execFile(
      rexBin,
      [...args],
      {
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        env,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({
            exitCode: 0,
            signal: null,
            stdout: stdout ?? "",
            stderr: stderr ?? "",
            spawnErrorCode: null,
            spawnErrorMessage: null,
          });
          return;
        }
        const err = /** @type {NodeJS.ErrnoException & { code?: number | string; signal?: string | null }} */ (error);
        const exitCode = typeof err.code === "number" ? err.code : null;
        const spawnErrorCode = typeof err.code === "string" ? err.code : null;
        resolve({
          exitCode,
          signal: typeof err.signal === "string" ? err.signal : null,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          spawnErrorCode,
          spawnErrorMessage: spawnErrorCode ? err.message : null,
        });
      },
    );
    if (options.stdin !== undefined) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(options.stdin);
    } else {
      child.stdin?.end();
    }
  });
}

/**
 * True for an NDJSON event that belongs to another (pre-existing, possibly personal) Rex session.
 * @param {string} line
 * @param {string} sessionId
 * @param {NormalizationContext} ctx
 * @returns {boolean}
 */
function isForeignSessionEvent(line, sessionId, ctx) {
  const rec = asRecord(parseJsonSafe(line));
  if (!rec) return false;
  const payload = asRecord(rec.payload);
  const eventSession = asString(rec.session_id) ?? asString(payload?.session_id) ?? null;
  return Boolean(eventSession && eventSession !== sessionId && eventSession !== ctx.idMap.get(sessionId));
}

/**
 * Capture a bounded sample of `rex --autostart=false events --all --json` NDJSON lines while triggering a benign action.
 * @param {string} rexBin
 * @param {string} sessionId
 * @param {string} blockId
 * @param {NormalizationContext} ctx
 * @param {object} [options]
 * @param {Readonly<Record<string, string | undefined>>} [options.env]
 * @param {number} [options.timeoutMs]
 * @returns {Promise<RexFixtureCase>}
 */
async function recordEventsStream(rexBin, sessionId, blockId, ctx, options = {}) {
  const argv = ["--autostart=false", "events", "--all", "--json"];
  const env = { ...(options.env ?? process.env), REX_AUTOSTART: "0" };
  const settleMs = Math.min(options.timeoutMs ?? 1500, 1500);

  /** @type {string[]} */
  const rawLines = [];
  let stderr = "";
  /** @type {number | null} */
  let exitCode = null;
  /** @type {string | null} */
  let signal = null;
  let stoppedByRecorder = false;

  await new Promise((resolve) => {
    const child = spawn(rexBin, argv, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let buf = "";
    let finished = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let hardTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let triggerTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let killTimer = null;

    const finish = () => {
      if (finished) return;
      finished = true;
      if (hardTimer) clearTimeout(hardTimer);
      if (triggerTimer) clearTimeout(triggerTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve(undefined);
    };

    const stopChild = () => {
      stoppedByRecorder = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already-exited child.
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore.
        }
        finish();
      }, 400);
      killTimer.unref?.();
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) rawLines.push(line);
        nl = buf.indexOf("\n");
      }
      // Count only events we keep: stopping on raw lines flaked when the unrelated-session line arrived in one chunk
      // and the second relevant event in a later one.
      if (!stoppedByRecorder && rawLines.filter((l) => !isForeignSessionEvent(l, sessionId, ctx)).length >= 2) {
        stopChild();
      }
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      stderr += `${stderr ? "\n" : ""}${err.message}`;
      finish();
    });
    child.on("exit", (code, sig) => {
      if (stoppedByRecorder) {
        // Normalize recorder-initiated shutdown so catching SIGTERM vs dying on SIGTERM never flakes `--diff`.
        exitCode = null;
        signal = "SIGTERM";
      } else {
        exitCode = code;
        signal = sig;
      }
      finish();
    });

    // Trigger a harmless key event on our ephemeral block so the stream emits real NDJSON events.
    triggerTimer = setTimeout(() => {
      void runRexCommand(rexBin, ["--autostart=false", "send-key", "-s", sessionId, "-b", blockId, "enter"], {
        env,
        timeoutMs: 2000,
      });
    }, 100);
    triggerTimer.unref?.();

    hardTimer = setTimeout(() => {
      stopChild();
    }, settleMs);
    hardTimer.unref?.();
  });

  // Filter out events for unrelated pre-existing user sessions and normalize the remaining NDJSON events.
  /** @type {unknown[]} */
  const parsedEvents = [];
  /** @type {string[]} */
  const normalizedLines = [];
  for (const line of rawLines) {
    if (isForeignSessionEvent(line, sessionId, ctx)) continue;
    const parsed = parseJsonSafe(line);
    const rec = asRecord(parsed);
    if (rec) {
      const normObj = normalizeJsonValue(rec, ctx);
      parsedEvents.push(normObj);
      normalizedLines.push(JSON.stringify(normObj));
    } else {
      normalizedLines.push(normalizeRexText(line, ctx));
    }
  }

  return {
    id: "events-stream",
    category: "events",
    mutating: true,
    description: "Push NDJSON event stream used by createRexObserver (`rex --autostart=false events --all --json`)",
    argv,
    stdinBytes: 0,
    stdinPreview: null,
    stdinSha256: null,
    exitCode,
    signal,
    stdout: normalizedLines.length > 0 ? `${normalizedLines.join("\n")}\n` : "",
    stderr: normalizeRexText(stderr, ctx),
    parsed: parsedEvents.length > 0 ? parsedEvents : null,
  };
}

/**
 * Build a normalized `RexFixtureCase` from a raw `ExecResult`.
 * @param {object} spec
 * @param {string} spec.id
 * @param {string} spec.category
 * @param {boolean} spec.mutating
 * @param {string} spec.description
 * @param {readonly string[]} spec.argv
 * @param {string | undefined} [spec.stdin]
 * @param {ExecResult} spec.result
 * @param {NormalizationContext} spec.ctx
 * @param {(parsed: unknown) => unknown} [spec.transformParsed]
 * @returns {RexFixtureCase}
 */
function buildFixtureCase(spec) {
  const { id, category, mutating, description, argv, stdin, result, ctx, transformParsed } = spec;
  const normalizedArgv = argv.map((arg) => normalizeRexText(arg, ctx));
  const stdinBytes = stdin !== undefined ? Buffer.byteLength(stdin, "utf8") : 0;
  let stdinPreview = null;
  let stdinSha256 = null;
  if (stdin !== undefined) {
    const normStdin = normalizeRexText(stdin, ctx);
    stdinSha256 = createHash("sha256").update(normStdin, "utf8").digest("hex");
    stdinPreview = normStdin.length <= 256 ? normStdin : `${normStdin.slice(0, 200)}...<${stdinBytes} bytes total>`;
  }

  const rawParsed = parseJsonSafe(result.stdout);
  let normalizedParsed = null;
  let normalizedStdout = normalizeRexText(result.stdout, ctx);
  if (rawParsed !== undefined) {
    normalizedParsed = transformParsed ? transformParsed(rawParsed) : normalizeJsonValue(rawParsed, ctx);
    normalizedStdout = `${JSON.stringify(normalizedParsed, null, 2)}\n`;
  }

  return {
    id,
    category,
    mutating,
    description,
    argv: normalizedArgv,
    stdinBytes,
    stdinPreview,
    stdinSha256,
    exitCode: result.exitCode,
    signal: result.signal,
    stdout: normalizedStdout,
    stderr: normalizeRexText(result.stderr, ctx),
    parsed: normalizedParsed,
  };
}

/**
 * @param {ExecResult} res
 * @returns {boolean}
 */
function isServerUnreachableResult(res) {
  if (res.exitCode === 4) return true;
  const msg = `${res.stderr} ${res.stdout}`.toLowerCase();
  return (
    msg.includes("server unreachable") ||
    msg.includes("not running") ||
    msg.includes("no server") ||
    msg.includes("connection refused")
  );
}

/**
 * Record real `rex` CLI golden fixtures into `outDir`.
 * @param {object} options
 * @param {string} options.outDir
 * @param {string} [options.rexBin]
 * @param {boolean} [options.allowMutating]
 * @param {number} [options.timeoutMs]
 * @param {Readonly<Record<string, string | undefined>>} [options.env]
 * @param {string} [options.homeDir]
 * @param {NodeJS.Platform} [options.platform]
 * @returns {Promise<{ meta: RexFixtureMeta; cases: RexFixtureCase[] }>}
 */
export async function recordRexFixtures(options) {
  const outDir = path.resolve(options.outDir);
  const allowMutating = options.allowMutating === true;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;

  const resolvedBin = await resolveRexBinary({
    rexBin: options.rexBin ?? "rex",
    env,
    home: homeDir,
    platform,
  });
  if (!resolvedBin) {
    throw new Error(
      `rex binary not found (${options.rexBin ?? "rex"}). Install Superlogical Rex or pass --rex-bin <path>.`,
    );
  }

  const tempCwd = allowMutating ? await mkdtemp(path.join(os.tmpdir(), "pmx-rex-fixture-")) : null;
  const ctx = await createNormalizationContext({ homeDir, tempCwd });

  /** @type {RexFixtureCase[]} */
  const cases = [];
  /** @type {string | null} */
  let ephemeralSessionId = null;

  try {
    // 1. `rex --version` (note: real Rex 1.0.1 uses `rex version` and rejects `--version` with exit 2)
    const versionFlagRes = await runRexCommand(resolvedBin, ["--version"], { env, timeoutMs });
    if (versionFlagRes.spawnErrorCode === "ENOENT") {
      throw new Error(`rex binary could not be executed (ENOENT): ${resolvedBin}`);
    }
    cases.push(
      buildFixtureCase({
        id: "version-flag",
        category: "probe",
        mutating: false,
        description: "CLI `--version` flag probe (`rex --version`)",
        argv: ["--version"],
        result: versionFlagRes,
        ctx,
      }),
    );

    // 1b. `rex version` (human-readable version output)
    const versionTextRes = await runRexCommand(resolvedBin, ["version"], { env, timeoutMs });
    cases.push(
      buildFixtureCase({
        id: "version-text",
        category: "probe",
        mutating: false,
        description: "Human-readable CLI version subcommand (`rex version`)",
        argv: ["version"],
        result: versionTextRes,
        ctx,
      }),
    );

    // 2. `rex version --json`
    const versionJsonRes = await runRexCommand(resolvedBin, ["version", "--json"], { env, timeoutMs });
    const rexVersion = parseRexVersionOutput(versionJsonRes.stdout);
    if (!rexVersion) {
      throw new Error(
        `Binary at ${resolvedBin} did not return valid Superlogical Rex JSON from 'rex version --json' ` +
          `(exit=${versionJsonRes.exitCode}, stdout=${JSON.stringify(versionJsonRes.stdout.slice(0, 120))})`,
      );
    }
    cases.push(
      buildFixtureCase({
        id: "version-json",
        category: "probe",
        mutating: false,
        description: "Superlogical Rex version JSON probe used by RexClient.rexStatus()",
        argv: ["version", "--json"],
        result: versionJsonRes,
        ctx,
      }),
    );

    // 3. `rex --autostart=false server status --json`
    const serverStatusArgs = ["--autostart=false", "server", "status", "--json"];
    const serverStatusRes = await runRexCommand(resolvedBin, serverStatusArgs, { env, timeoutMs });
    if (serverStatusRes.exitCode !== 0 && isServerUnreachableResult(serverStatusRes)) {
      throw new Error(
        `Rex server is not running or unreachable (exit=${serverStatusRes.exitCode}). ` +
          `Start the Rex server before recording fixtures (this script enforces --autostart=false and REX_AUTOSTART=0).`,
      );
    }
    cases.push(
      buildFixtureCase({
        id: "server-status",
        category: "probe",
        mutating: false,
        description: "Live server status probe (`rex --autostart=false server status --json`)",
        argv: serverStatusArgs,
        result: serverStatusRes,
        ctx,
        transformParsed: (parsed) => sanitizeServerStatusParsed(parsed, ctx),
      }),
    );

    // 4. `rex --autostart=false hosts list --json`
    const hostsListArgs = ["--autostart=false", "hosts", "list", "--json"];
    const hostsListRes = await runRexCommand(resolvedBin, hostsListArgs, { env, timeoutMs });
    cases.push(
      buildFixtureCase({
        id: "hosts-list",
        category: "discovery",
        mutating: false,
        description: "Remote Rex host discovery (`rex --autostart=false hosts list --json`)",
        argv: hostsListArgs,
        result: hostsListRes,
        ctx,
        transformParsed: (parsed) => sanitizeHostsListParsed(parsed, ctx),
      }),
    );

    // 5. Safe error probe: missing session
    const missingSessionArgs = ["--autostart=false", "window", "ls", "-s", "session:pmx-fixture-nonexistent", "--json"];
    const missingSessionRes = await runRexCommand(resolvedBin, missingSessionArgs, { env, timeoutMs });
    cases.push(
      buildFixtureCase({
        id: "error-missing-session",
        category: "error",
        mutating: false,
        description: "Error response when listing windows for a nonexistent session",
        argv: missingSessionArgs,
        result: missingSessionRes,
        ctx,
      }),
    );

    /** @type {boolean | null} */
    let stdinSupported = null;
    /** @type {boolean | null} */
    let stdinLargeSupported = null;
    let stdinProbeDetail =
      "not probed (re-run with --allow-mutating to probe `api call ... block.event -` in an isolated temporary session)";
    /** @type {boolean | null} */
    let sendKeyDashSeparatorSupported = null;

    if (!allowMutating) {
      // Read-only `ls --json` (anonymizing any personal user sessions).
      const lsArgs = ["--autostart=false", "ls", "--json"];
      const lsRes = await runRexCommand(resolvedBin, lsArgs, { env, timeoutMs });
      cases.push(
        buildFixtureCase({
          id: "session-ls",
          category: "discovery",
          mutating: false,
          description: "Session listing (`rex --autostart=false ls --json`) with pre-existing sessions anonymized",
          argv: lsArgs,
          result: lsRes,
          ctx,
          transformParsed: (parsed) => sanitizeSessionsListParsed(parsed, null, ctx),
        }),
      );
    } else {
      // Full mutating recording inside a fresh ephemeral session in `tempCwd`.
      const newArgs = ["--autostart=false", "new", EPHEMERAL_SESSION_LABEL, "--cwd", /** @type {string} */ (tempCwd), "--json"];
      const newRes = await runRexCommand(resolvedBin, newArgs, { env, timeoutMs });
      const created = asRecord(parseJsonSafe(newRes.stdout));
      const rawSessionId = asString(created?.session_id) ?? asString(created?.id);
      if (newRes.exitCode !== 0 || !rawSessionId) {
        throw new Error(
          `Failed to create ephemeral Rex recording session (exit=${newRes.exitCode}): ${newRes.stderr || newRes.stdout}`,
        );
      }
      const sessionId = rawSessionId.startsWith("session:") ? rawSessionId : `session:${rawSessionId}`;
      ephemeralSessionId = sessionId;
      registerIdMapping(ctx, sessionId, "session:fixture-s1");

      const initialWindows = Array.isArray(created?.initial_windows) ? created.initial_windows : [];
      const firstInitWin = asRecord(initialWindows[0]);
      const rawWindowId = asString(created?.window_id) ?? asString(firstInitWin?.window_id) ?? null;
      const rawBlockId =
        asString(created?.block_id) ??
        (Array.isArray(created?.block_ids) ? asString(created.block_ids[0]) : undefined) ??
        (Array.isArray(firstInitWin?.block_ids) ? asString(firstInitWin.block_ids[0]) : undefined) ??
        null;

      let windowId = rawWindowId ? (rawWindowId.startsWith("window:") ? rawWindowId : `window:${rawWindowId}`) : null;
      let blockId = rawBlockId ? (rawBlockId.startsWith("block:") ? rawBlockId : `block:${rawBlockId}`) : null;

      if (windowId) registerIdMapping(ctx, windowId, "window:fixture-w1");
      if (blockId) registerIdMapping(ctx, blockId, "block:fixture-b1");

      cases.push(
        buildFixtureCase({
          id: "workspace-create",
          category: "lifecycle",
          mutating: true,
          description: "Create ephemeral workspace/session (`rex --autostart=false new <label> --cwd <cwd> --json`)",
          argv: newArgs,
          result: newRes,
          ctx,
        }),
      );

      // `ls --json` filtered to our ephemeral session so replay stays coherent and private sessions never leak.
      const lsArgs = ["--autostart=false", "ls", "--json"];
      const lsRes = await runRexCommand(resolvedBin, lsArgs, { env, timeoutMs });
      cases.push(
        buildFixtureCase({
          id: "session-ls",
          category: "discovery",
          mutating: false,
          description: "Session listing (`rex --autostart=false ls --json`) filtered to the ephemeral fixture session",
          argv: lsArgs,
          result: lsRes,
          ctx,
          transformParsed: (parsed) => sanitizeSessionsListParsed(parsed, sessionId, ctx),
        }),
      );

      // `window ls -s <sessionId> --json`
      const winLsArgs = ["--autostart=false", "window", "ls", "-s", sessionId, "--json"];
      const winLsRes = await runRexCommand(resolvedBin, winLsArgs, { env, timeoutMs });
      // Fill windowId / blockId from `window ls` if `new --json` omitted them.
      if (!windowId || !blockId) {
        const winParsed = asRecord(parseJsonSafe(winLsRes.stdout));
        const wins = Array.isArray(winParsed?.windows) ? winParsed.windows : [];
        const firstWin = asRecord(wins[0]);
        if (!windowId) {
          const w = asString(firstWin?.window_id) ?? asString(firstWin?.id);
          if (w) {
            windowId = w.startsWith("window:") ? w : `window:${w}`;
            registerIdMapping(ctx, windowId, "window:fixture-w1");
          }
        }
        if (!blockId) {
          const focused = asString(firstWin?.focused_block_id);
          const layers = Array.isArray(firstWin?.layers) ? firstWin.layers : [];
          const firstLayer = asRecord(layers[0]);
          const firstBlk = asRecord(Array.isArray(firstLayer?.blocks) ? firstLayer.blocks[0] : null);
          const b = focused ?? asString(firstBlk?.block_id) ?? asString(firstBlk?.id);
          if (b) {
            blockId = b.startsWith("block:") ? b : `block:${b}`;
            registerIdMapping(ctx, blockId, "block:fixture-b1");
          }
        }
      }
      cases.push(
        buildFixtureCase({
          id: "window-ls",
          category: "discovery",
          mutating: false,
          description: "Window and embedded layer/block listing (`rex --autostart=false window ls -s <session> --json`)",
          argv: winLsArgs,
          result: winLsRes,
          ctx,
        }),
      );

      // `block ls -s <sessionId> --json`
      const blkLsArgs = ["--autostart=false", "block", "ls", "-s", sessionId, "--json"];
      const blkLsRes = await runRexCommand(resolvedBin, blkLsArgs, { env, timeoutMs });
      if (!blockId) {
        const blkParsed = asRecord(parseJsonSafe(blkLsRes.stdout));
        const blks = Array.isArray(blkParsed?.blocks) ? blkParsed.blocks : [];
        const firstBlk = asRecord(blks[0]);
        const b = asString(firstBlk?.block_id) ?? asString(firstBlk?.id);
        if (b) {
          blockId = b.startsWith("block:") ? b : `block:${b}`;
          registerIdMapping(ctx, blockId, "block:fixture-b1");
        }
      }
      cases.push(
        buildFixtureCase({
          id: "block-ls",
          category: "discovery",
          mutating: false,
          description: "Fallback block listing (`rex --autostart=false block ls -s <session> --json`)",
          argv: blkLsArgs,
          result: blkLsRes,
          ctx,
        }),
      );

      if (!windowId || !blockId) {
        throw new Error(`Ephemeral session ${sessionId} did not yield an initial window/block ID`);
      }

      // Block inspection calls (`process`, `pwd`, `title`, `program_status`, `program_resume_records`)
      /** @type {Array<[string, string, string]>} */
      const blockCalls = [
        ["block-call-process", "process", "Inspect block shell/foreground process payload (`block call ... process`)"],
        ["block-call-pwd", "pwd", "Inspect block working directory URL (`block call ... pwd`)"],
        ["block-call-title", "title", "Inspect block terminal title (`block call ... title`)"],
        ["block-call-program-status", "program_status", "Inspect OSC 7501 program status (`block call ... program_status`)"],
        [
          "block-call-program-resume-records",
          "program_resume_records",
          "Inspect OSC 7577 program resume records (`block call ... program_resume_records`)",
        ],
      ];
      for (const [id, method, description] of blockCalls) {
        const args = ["--autostart=false", "block", "call", "-s", sessionId, "-b", blockId, method];
        const res = await runRexCommand(resolvedBin, args, { env, timeoutMs });
        cases.push(
          buildFixtureCase({
            id,
            category: "inspect",
            mutating: false,
            description,
            argv: args,
            result: res,
            ctx,
          }),
        );
      }

      // Input & key sending
      const sendArgs = ["--autostart=false", "send", "-s", sessionId, "-b", blockId];
      const sendStdin = "echo pmx-fixture-ok";
      const sendRes = await runRexCommand(resolvedBin, sendArgs, { stdin: sendStdin, env, timeoutMs });
      cases.push(
        buildFixtureCase({
          id: "send-text-stdin",
          category: "input",
          mutating: true,
          description: "Send raw UTF-8 text via stdin (`rex --autostart=false send -s <session> -b <block>`)",
          argv: sendArgs,
          stdin: sendStdin,
          result: sendRes,
          ctx,
        }),
      );

      const sendEnterArgs = ["--autostart=false", "send-key", "-s", sessionId, "-b", blockId, "enter"];
      const sendEnterRes = await runRexCommand(resolvedBin, sendEnterArgs, { env, timeoutMs });
      cases.push(
        buildFixtureCase({
          id: "send-key-enter",
          category: "input",
          mutating: true,
          description: "Send Enter key (`rex --autostart=false send-key -s <session> -b <block> enter`)",
          argv: sendEnterArgs,
          result: sendEnterRes,
          ctx,
        }),
      );

      const sendMappedArgs = [
        "--autostart=false",
        "send-key",
        "-s",
        sessionId,
        "-b",
        blockId,
        "escape",
        "pageup",
        "delete",
        "ctrl+c",
      ];
      const sendMappedRes = await runRexCommand(resolvedBin, sendMappedArgs, { env, timeoutMs });
      cases.push(
        buildFixtureCase({
          id: "send-key-mapped",
          category: "input",
          mutating: true,
          description: "Send mapped multi-key list (`send-key ... escape pageup delete ctrl+c`)",
          argv: sendMappedArgs,
          result: sendMappedRes,
          ctx,
        }),
      );

      // Commit 779ce86 / 876e5fa: `--` separator before dash-prefixed keys (using valid printable key `-`)
      const sendDashArgs = ["--autostart=false", "send-key", "-s", sessionId, "-b", blockId, "--", "-"];
      const sendDashRes = await runRexCommand(resolvedBin, sendDashArgs, { env, timeoutMs });
      sendKeyDashSeparatorSupported = sendDashRes.exitCode === 0;
      cases.push(
        buildFixtureCase({
          id: "send-key-dash-separator",
          category: "input",
          mutating: true,
          description: "Send dash-prefixed key with `--` flag terminator (`send-key ... -- -`)",
          argv: sendDashArgs,
          result: sendDashRes,
          ctx,
        }),
      );

      // `api call block.event` positional JSON (small payload <= 100 KiB)
      const smallEventJson = JSON.stringify({
        block_id: blockId,
        event: { type: "paste", payload: { text: "pmx-small-paste" } },
      });
      const apiArgvArgs = ["--autostart=false", "api", "call", "-s", sessionId, "block.event", smallEventJson];
      const apiArgvRes = await runRexCommand(resolvedBin, apiArgvArgs, { env, timeoutMs });
      cases.push(
        buildFixtureCase({
          id: "api-call-block-event-argv",
          category: "api",
          mutating: true,
          description: "Small positional JSON `api call block.event` (`<= 100 KiB`, used for standard pastes/prompts)",
          argv: apiArgvArgs,
          result: apiArgvRes,
          ctx,
        }),
      );

      // CRITICAL PROBE (commits 876e5fa & 779ce86): does real `rex` support `api call <method> -` via stdin?
      const stdinProbeJson = JSON.stringify({
        block_id: blockId,
        event: { type: "paste", payload: { text: "pmx-stdin-probe" } },
      });
      const apiStdinArgs = ["--autostart=false", "api", "call", "-s", sessionId, "block.event", "-"];
      const apiStdinRes = await runRexCommand(resolvedBin, apiStdinArgs, {
        stdin: stdinProbeJson,
        env,
        timeoutMs,
      });
      stdinSupported = apiStdinRes.exitCode === 0;
      const smallProbeBytes = Buffer.byteLength(stdinProbeJson, "utf8");
      cases.push(
        buildFixtureCase({
          id: "api-call-block-event-stdin-probe",
          category: "api",
          mutating: true,
          description: "Explicit probe of whether `rex api call -s <session> block.event -` accepts JSON via stdin",
          argv: apiStdinArgs,
          stdin: stdinProbeJson,
          result: apiStdinRes,
          ctx,
        }),
      );

      if (stdinSupported) {
        // Also verify a >100 KiB payload via `-` + stdin (strictly above `REX_BLOCK_EVENT_ARGV_MAX_BYTES`).
        const largeEventJson = JSON.stringify({
          block_id: blockId,
          event: { type: "paste", payload: { text: "x".repeat(LARGE_BLOCK_EVENT_TEXT_BYTES) } },
        });
        const largeProbeBytes = Buffer.byteLength(largeEventJson, "utf8");
        const apiLargeRes = await runRexCommand(resolvedBin, apiStdinArgs, {
          stdin: largeEventJson,
          env,
          timeoutMs,
        });
        stdinLargeSupported = apiLargeRes.exitCode === 0;
        cases.push(
          buildFixtureCase({
            id: "api-call-block-event-stdin-large",
            category: "api",
            mutating: true,
            description: "Large (>100 KiB) `rex api call -s <session> block.event -` payload delivered via stdin",
            argv: apiStdinArgs,
            stdin: largeEventJson,
            result: apiLargeRes,
            ctx,
          }),
        );
        stdinProbeDetail = stdinLargeSupported
          ? `supported: small (${smallProbeBytes} B) and large (${largeProbeBytes} B) stdin JSON accepted by \`api call ... -\``
          : `partial: small (${smallProbeBytes} B) stdin JSON succeeded, but large (${largeProbeBytes} B) failed with exit=${apiLargeRes.exitCode}: ${normalizeRexText(apiLargeRes.stderr || apiLargeRes.stdout, ctx).trim().slice(0, 200)}`;
      } else {
        stdinLargeSupported = false;
        const errSnippet = normalizeRexText(apiStdinRes.stderr || apiStdinRes.stdout, ctx)
          .trim()
          .slice(0, 200);
        stdinProbeDetail = `unsupported: \`api call -s <session> block.event -\` (${smallProbeBytes} B stdin) exited with code=${apiStdinRes.exitCode}${errSnippet ? ` (${errSnippet})` : ""}`;
      }

      // Capture text & VT formats
      const captureTextArgs = ["--autostart=false", "capture", "-s", sessionId, "-b", blockId, "--format=text", "--trim"];
      const captureTextRes = await runRexCommand(resolvedBin, captureTextArgs, { env, timeoutMs });
      cases.push(
        buildFixtureCase({
          id: "capture-text",
          category: "capture",
          mutating: false,
          description: "Capture terminal text (`rex --autostart=false capture ... --format=text --trim`)",
          argv: captureTextArgs,
          result: captureTextRes,
          ctx,
        }),
      );

      const captureVtArgs = ["--autostart=false", "capture", "-s", sessionId, "-b", blockId, "--format=vt", "--trim"];
      const captureVtRes = await runRexCommand(resolvedBin, captureVtArgs, { env, timeoutMs });
      cases.push(
        buildFixtureCase({
          id: "capture-vt",
          category: "capture",
          mutating: false,
          description: "Capture raw VT/ANSI output (`rex --autostart=false capture ... --format=vt --trim`)",
          argv: captureVtArgs,
          result: captureVtRes,
          ctx,
        }),
      );

      // Focus block
      const focusArgs = ["--autostart=false", "block", "focus", "-s", sessionId, blockId];
      const focusRes = await runRexCommand(resolvedBin, focusArgs, { env, timeoutMs });
      cases.push(
        buildFixtureCase({
          id: "block-focus",
          category: "lifecycle",
          mutating: true,
          description: "Focus block in attached GUI client (`rex --autostart=false block focus -s <session> <block>`)",
          argv: focusArgs,
          result: focusRes,
          ctx,
        }),
      );

      // Create tab (`window new`)
      const winNewArgs = [
        "--autostart=false",
        "window",
        "new",
        "-s",
        sessionId,
        EPHEMERAL_TAB_LABEL,
        "--cwd",
        /** @type {string} */ (tempCwd),
        "--focus=false",
        "--json",
      ];
      const winNewRes = await runRexCommand(resolvedBin, winNewArgs, { env, timeoutMs });
      const winNewParsed = asRecord(parseJsonSafe(winNewRes.stdout));
      const rawWin2 = asString(winNewParsed?.window_id) ?? asString(winNewParsed?.id) ?? null;
      const rawBlk2 =
        asString(winNewParsed?.block_id) ??
        (Array.isArray(winNewParsed?.block_ids) ? asString(winNewParsed.block_ids[0]) : undefined) ??
        null;
      const window2Id = rawWin2 ? (rawWin2.startsWith("window:") ? rawWin2 : `window:${rawWin2}`) : null;
      const block2Id = rawBlk2 ? (rawBlk2.startsWith("block:") ? rawBlk2 : `block:${rawBlk2}`) : null;
      if (window2Id) registerIdMapping(ctx, window2Id, "window:fixture-w2");
      if (block2Id) registerIdMapping(ctx, block2Id, "block:fixture-b2");
      cases.push(
        buildFixtureCase({
          id: "tab-create",
          category: "lifecycle",
          mutating: true,
          description: "Create window/tab (`rex --autostart=false window new -s <session> ... --focus=false --json`)",
          argv: winNewArgs,
          result: winNewRes,
          ctx,
        }),
      );

      // Run command (`rex run`)
      const runArgs = [
        "--autostart=false",
        "run",
        "-s",
        sessionId,
        "--cwd",
        /** @type {string} */ (tempCwd),
        "--keep-open",
        "--focus=false",
        "--json",
        "--",
        "sh",
        "-c",
        "echo pmx-run-ok",
      ];
      const runRes = await runRexCommand(resolvedBin, runArgs, { env, timeoutMs });
      const runParsed = asRecord(parseJsonSafe(runRes.stdout));
      const rawRunWin = asString(runParsed?.window_id) ?? null;
      const rawRunBlk =
        asString(runParsed?.block_id) ??
        (Array.isArray(runParsed?.block_ids) ? asString(runParsed.block_ids[0]) : undefined) ??
        null;
      const runWindowId = rawRunWin ? (rawRunWin.startsWith("window:") ? rawRunWin : `window:${rawRunWin}`) : null;
      const runBlockId = rawRunBlk ? (rawRunBlk.startsWith("block:") ? rawRunBlk : `block:${rawRunBlk}`) : null;
      if (runWindowId && !ctx.idMap.has(runWindowId)) registerIdMapping(ctx, runWindowId, "window:fixture-w3");
      if (runBlockId && !ctx.idMap.has(runBlockId)) registerIdMapping(ctx, runBlockId, "block:fixture-b3");
      cases.push(
        buildFixtureCase({
          id: "run-command",
          category: "lifecycle",
          mutating: true,
          description: "Spawn command block (`rex --autostart=false run -s <session> --cwd <cwd> --keep-open --focus=false --json -- ...`)",
          argv: runArgs,
          result: runRes,
          ctx,
        }),
      );

      // Events NDJSON stream sample
      cases.push(await recordEventsStream(resolvedBin, sessionId, blockId, ctx, { env, timeoutMs: Math.min(timeoutMs, 1500) }));

      // Error probes inside the ephemeral session
      const missingBlockArgs = [
        "--autostart=false",
        "block",
        "call",
        "-s",
        sessionId,
        "-b",
        "block:pmx-fixture-nonexistent",
        "process",
      ];
      const missingBlockRes = await runRexCommand(resolvedBin, missingBlockArgs, { env, timeoutMs });
      cases.push(
        buildFixtureCase({
          id: "error-missing-block",
          category: "error",
          mutating: false,
          description: "Error response when calling a block method on a nonexistent block ID",
          argv: missingBlockArgs,
          result: missingBlockRes,
          ctx,
        }),
      );

      const unknownMethodArgs = ["--autostart=false", "api", "call", "-s", sessionId, "pmx.nonexistent.method", "{}"];
      const unknownMethodRes = await runRexCommand(resolvedBin, unknownMethodArgs, { env, timeoutMs });
      cases.push(
        buildFixtureCase({
          id: "error-unknown-api-method",
          category: "error",
          mutating: false,
          description: "Error response when invoking an unknown `rex api call` method",
          argv: unknownMethodArgs,
          result: unknownMethodRes,
          ctx,
        }),
      );

      // Close block (`block close`)
      const closeBlockTarget = runBlockId ?? block2Id;
      if (closeBlockTarget) {
        const blkCloseArgs = ["--autostart=false", "block", "close", "-s", sessionId, closeBlockTarget];
        const blkCloseRes = await runRexCommand(resolvedBin, blkCloseArgs, { env, timeoutMs });
        cases.push(
          buildFixtureCase({
            id: "block-close",
            category: "lifecycle",
            mutating: true,
            description: "Close block (`rex --autostart=false block close -s <session> <block>`)",
            argv: blkCloseArgs,
            result: blkCloseRes,
            ctx,
          }),
        );
      }

      // Close window (`window close`)
      if (window2Id) {
        const winCloseArgs = ["--autostart=false", "window", "close", "-s", sessionId, window2Id];
        const winCloseRes = await runRexCommand(resolvedBin, winCloseArgs, { env, timeoutMs });
        cases.push(
          buildFixtureCase({
            id: "window-close",
            category: "lifecycle",
            mutating: true,
            description: "Close window (`rex --autostart=false window close -s <session> <window>`)",
            argv: winCloseArgs,
            result: winCloseRes,
            ctx,
          }),
        );
      }

      // Kill ephemeral session (`rex kill`) — also performs cleanup!
      const killArgs = ["--autostart=false", "kill", sessionId];
      const killRes = await runRexCommand(resolvedBin, killArgs, { env, timeoutMs });
      ephemeralSessionId = null;
      cases.push(
        buildFixtureCase({
          id: "workspace-close",
          category: "lifecycle",
          mutating: true,
          description: "Kill ephemeral session (`rex --autostart=false kill <session>`)",
          argv: killArgs,
          result: killRes,
          ctx,
        }),
      );
    }

    const versionFlagLine =
      versionFlagRes.stdout.trim().split("\n")[0]?.trim() ||
      versionTextRes.stdout.trim().split("\n")[0]?.trim() ||
      null;

    /** @type {RexFixtureMeta} */
    const meta = {
      schemaVersion: REX_FIXTURE_SCHEMA_VERSION,
      recordedBy: "plugin/scripts/record-rex-fixtures.mjs",
      recordedAt: new Date().toISOString(),
      platform: `${platform}-${os.arch()}`,
      mode: allowMutating ? "full" : "read-only",
      rexVersion,
      rexVersionFlag: versionFlagLine ? normalizeRexText(versionFlagLine, ctx) : null,
      stdinSupported,
      stdinLargeSupported,
      stdinProbeDetail,
      sendKeyDashSeparatorSupported,
      fixtures: cases.map((c) => ({
        id: c.id,
        file: `cases/${c.id}.json`,
        category: c.category,
        mutating: c.mutating,
        exitCode: c.exitCode,
      })),
    };

    const casesDir = path.join(outDir, "cases");
    await mkdir(casesDir, { recursive: true });
    // Remove stale case files that are no longer produced in this recording mode.
    const existingCaseFiles = await readdir(casesDir).catch(() => []);
    const nextFileSet = new Set(cases.map((c) => `${c.id}.json`));
    for (const file of existingCaseFiles) {
      if (file.endsWith(".json") && !nextFileSet.has(file)) {
        await rm(path.join(casesDir, file), { force: true });
      }
    }

    for (const fixtureCase of cases) {
      await writeFile(path.join(casesDir, `${fixtureCase.id}.json`), `${JSON.stringify(fixtureCase, null, 2)}\n`, "utf8");
    }
    await writeFile(path.join(outDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");

    return { meta, cases };
  } finally {
    if (ephemeralSessionId) {
      await runRexCommand(resolvedBin, ["--autostart=false", "kill", ephemeralSessionId], {
        env,
        timeoutMs: 5000,
      }).catch(() => undefined);
    }
    if (tempCwd) {
      await rm(tempCwd, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/**
 * Load a recorded fixture directory (`meta.json` + all `cases/*.json`).
 * Returns `null` if `meta.json` does not exist.
 * @param {string} [dir]
 * @returns {Promise<{ dir: string; meta: RexFixtureMeta; cases: RexFixtureCase[] } | null>}
 */
export async function loadRexFixtureSet(dir = DEFAULT_FIXTURES_DIR) {
  const metaPath = path.join(dir, "meta.json");
  let rawMeta;
  try {
    rawMeta = await readFile(metaPath, "utf8");
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code === "ENOENT") return null;
    throw err;
  }
  const meta = /** @type {RexFixtureMeta} */ (JSON.parse(rawMeta));
  /** @type {RexFixtureCase[]} */
  const cases = [];
  for (const entry of meta.fixtures ?? []) {
    const rawCase = await readFile(path.join(dir, entry.file), "utf8");
    cases.push(/** @type {RexFixtureCase} */ (JSON.parse(rawCase)));
  }
  return { dir, meta, cases };
}

/**
 * Produce a compact line-by-line unified diff snippet between two text blocks.
 * @param {string} label
 * @param {string} expectedText
 * @param {string} actualText
 * @returns {string}
 */
function formatLineDiff(label, expectedText, actualText) {
  const oldLines = expectedText.split("\n");
  const newLines = actualText.split("\n");
  const maxLen = Math.max(oldLines.length, newLines.length);
  /** @type {string[]} */
  const lines = [`--- expected/${label}`, `+++ recorded/${label}`];
  let shown = 0;
  for (let i = 0; i < maxLen; i++) {
    const a = oldLines[i];
    const b = newLines[i];
    if (a === b) continue;
    lines.push(`@@ line ${i + 1} @@`);
    if (a !== undefined) lines.push(`- ${a}`);
    if (b !== undefined) lines.push(`+ ${b}`);
    shown++;
    if (shown >= 25) {
      lines.push("... (diff truncated)");
      break;
    }
  }
  return lines.join("\n");
}

/**
 * Strip volatile timestamp fields from `meta.json` before comparing for drift.
 * @param {RexFixtureMeta} meta
 * @returns {Record<string, unknown>}
 */
function comparableMeta(meta) {
  const { recordedAt: _recordedAt, ...rest } = meta;
  return rest;
}

/**
 * Compare an existing golden fixture directory against a freshly recorded fixture directory.
 * @param {string} expectedDir
 * @param {string} actualDir
 * @param {object} [options]
 * @param {boolean} [options.readOnlySubset]
 * @returns {Promise<{ hasDrift: boolean; summary: string[]; diffs: string[] }>}
 */
export async function diffFixtureDirectories(expectedDir, actualDir, options = {}) {
  const expected = await loadRexFixtureSet(expectedDir);
  if (!expected) {
    throw new Error(`No checked-in golden fixtures found at ${path.join(expectedDir, "meta.json")}`);
  }
  const actual = await loadRexFixtureSet(actualDir);
  if (!actual) {
    throw new Error(`No recorded fixtures found at ${path.join(actualDir, "meta.json")}`);
  }

  /** @type {string[]} */
  const summary = [];
  /** @type {string[]} */
  const diffs = [];

  if (options.readOnlySubset) {
    const expSub = {
      schemaVersion: expected.meta.schemaVersion,
      rexVersion: expected.meta.rexVersion,
      rexVersionFlag: expected.meta.rexVersionFlag,
    };
    const actSub = {
      schemaVersion: actual.meta.schemaVersion,
      rexVersion: actual.meta.rexVersion,
      rexVersionFlag: actual.meta.rexVersionFlag,
    };
    const expMetaStr = JSON.stringify(expSub, null, 2);
    const actMetaStr = JSON.stringify(actSub, null, 2);
    if (expMetaStr !== actMetaStr) {
      summary.push("meta.json (read-only fields) drifted");
      diffs.push(formatLineDiff("meta.json", expMetaStr, actMetaStr));
    }
  } else {
    const expMetaStr = JSON.stringify(comparableMeta(expected.meta), null, 2);
    const actMetaStr = JSON.stringify(comparableMeta(actual.meta), null, 2);
    if (expMetaStr !== actMetaStr) {
      summary.push("meta.json drifted");
      diffs.push(formatLineDiff("meta.json", expMetaStr, actMetaStr));
    }
  }

  const expectedById = new Map(expected.cases.map((c) => [c.id, c]));
  const actualById = new Map(actual.cases.map((c) => [c.id, c]));
  const allIds = options.readOnlySubset
    ? [...actualById.keys()]
        .filter((id) => !(id === "session-ls" && expected.meta.mode === "full" && actual.meta.mode === "read-only"))
        .sort()
    : [...new Set([...expectedById.keys(), ...actualById.keys()])].sort();

  for (const id of allIds) {
    const expCase = expectedById.get(id);
    const actCase = actualById.get(id);
    if (!expCase && actCase) {
      summary.push(`added case: ${id}`);
      diffs.push(`+ added cases/${id}.json (exitCode=${actCase.exitCode})`);
      continue;
    }
    if (expCase && !actCase) {
      summary.push(`removed case: ${id}`);
      diffs.push(`- removed cases/${id}.json (exitCode=${expCase.exitCode})`);
      continue;
    }
    const expStr = JSON.stringify(expCase, null, 2);
    const actStr = JSON.stringify(actCase, null, 2);
    if (expStr !== actStr) {
      summary.push(`changed case: ${id}`);
      diffs.push(formatLineDiff(`cases/${id}.json`, expStr, actStr));
    }
  }

  return {
    hasDrift: summary.length > 0,
    summary,
    diffs,
  };
}

/**
 * Parse CLI arguments for `record-rex-fixtures.mjs`.
 * @param {readonly string[]} argv
 * @returns {ParsedCliArgs}
 */
export function parseCliArgs(argv) {
  /** @type {ParsedCliArgs} */
  const parsed = {
    outDir: DEFAULT_FIXTURES_DIR,
    rexBin: "rex",
    diff: false,
    allowMutating: false,
    readOnly: false,
    help: false,
    timeoutMs: DEFAULT_CMD_TIMEOUT_MS,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg === "--diff") {
      parsed.diff = true;
    } else if (arg === "--allow-mutating") {
      parsed.allowMutating = true;
    } else if (arg === "--read-only") {
      parsed.readOnly = true;
    } else if (arg === "--out") {
      const next = argv[++i];
      if (!next) throw new Error("--out requires a directory path");
      parsed.outDir = path.resolve(next);
    } else if (arg?.startsWith("--out=")) {
      const val = arg.slice("--out=".length);
      if (!val) throw new Error("--out requires a directory path");
      parsed.outDir = path.resolve(val);
    } else if (arg === "--rex-bin") {
      const next = argv[++i];
      if (!next) throw new Error("--rex-bin requires a binary path or name");
      parsed.rexBin = next;
    } else if (arg?.startsWith("--rex-bin=")) {
      const val = arg.slice("--rex-bin=".length);
      if (!val) throw new Error("--rex-bin requires a binary path or name");
      parsed.rexBin = val;
    } else if (arg === "--timeout-ms") {
      const next = Number(argv[++i]);
      if (!Number.isFinite(next) || next <= 0) throw new Error("--timeout-ms requires a positive number");
      parsed.timeoutMs = next;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return parsed;
}

const USAGE = `Usage: node plugin/scripts/record-rex-fixtures.mjs [options]

Record or diff real Superlogical \`rex\` CLI golden fixtures.

Options:
  --out <dir>         Output directory for golden fixtures (default: plugin/test/fixtures/rex)
  --rex-bin <path>    Path or name of the \`rex\` binary (default: rex)
  --allow-mutating    Create an ephemeral temp session to record lifecycle, input, capture, and
                      \`api call ... block.event -\` stdin probe fixtures (always killed in finally)
  --diff              Re-record into a temporary directory and diff against checked-in golden files
                      (exits non-zero on drift)
  --read-only         Allow --diff against a read-only subset even if checked-in fixtures are full
  --timeout-ms <ms>   Per-command timeout in milliseconds (default: ${DEFAULT_CMD_TIMEOUT_MS})
  -h, --help          Show this help message
`;

/**
 * CLI entry point.
 * @param {readonly string[]} argv
 * @param {object} [io]
 * @param {(line: string) => void} [io.log]
 * @param {(line: string) => void} [io.error]
 * @param {Readonly<Record<string, string | undefined>>} [io.env]
 * @param {string} [io.homeDir]
 * @returns {Promise<number>}
 */
export async function main(argv, io = {}) {
  const log = io.log ?? ((line) => console.log(line));
  const error = io.error ?? ((line) => console.error(line));
  const env = io.env ?? process.env;
  const homeDir = io.homeDir ?? os.homedir();

  let args;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    error(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
    return 1;
  }

  if (args.help) {
    log(USAGE);
    return 0;
  }

  if (args.diff) {
    const existing = await loadRexFixtureSet(args.outDir);
    if (!existing) {
      error(
        `No checked-in golden fixtures found at ${path.join(args.outDir, "meta.json")}. ` +
          `Record them first with: node plugin/scripts/record-rex-fixtures.mjs --allow-mutating --out ${args.outDir}`,
      );
      return 1;
    }
    if (existing.meta.mode === "full" && !args.allowMutating && !args.readOnly) {
      error(
        `Checked-in fixtures at ${args.outDir} were recorded in 'full' mode. ` +
          `Pass --allow-mutating --diff to re-record all fixtures in an isolated temporary session, or pass --read-only to diff read-only probes only.`,
      );
      return 1;
    }
    const tempOut = await mkdtemp(path.join(os.tmpdir(), "pmx-rex-diff-"));
    try {
      await recordRexFixtures({
        outDir: tempOut,
        rexBin: args.rexBin,
        allowMutating: args.allowMutating,
        timeoutMs: args.timeoutMs,
        env,
        homeDir,
      });
      const result = await diffFixtureDirectories(args.outDir, tempOut, {
        readOnlySubset: args.readOnly && !args.allowMutating,
      });
      if (!result.hasDrift) {
        log(`No drift detected against golden fixtures in ${args.outDir} (${existing.cases.length} cases).`);
        return 0;
      }
      error(`Rex fixture drift detected (${result.summary.length} change(s)):\n${result.summary.map((s) => `  - ${s}`).join("\n")}\n\n${result.diffs.join("\n\n")}`);
      return 1;
    } catch (err) {
      error(err instanceof Error ? err.message : String(err));
      return 1;
    } finally {
      await rm(tempOut, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  try {
    const { meta, cases } = await recordRexFixtures({
      outDir: args.outDir,
      rexBin: args.rexBin,
      allowMutating: args.allowMutating,
      timeoutMs: args.timeoutMs,
      env,
      homeDir,
    });
    log(
      `Recorded ${cases.length} Rex golden fixtures (mode=${meta.mode}, rexVersion=${meta.rexVersion}, ` +
        `stdinSupported=${String(meta.stdinSupported)}) -> ${args.outDir}`,
    );
    if (!args.allowMutating) {
      log(
        `Note: ran in read-only mode. Re-run with --allow-mutating to record lifecycle, input, capture, and \`api call ... block.event -\` stdin probe fixtures in an isolated temporary session.`,
      );
    }
    return 0;
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
