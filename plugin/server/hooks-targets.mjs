import { spawnSync } from "node:child_process";
import path from "node:path";
import {
  CLAUDE_HOOK_EVENT_KEYS,
  CLAUDE_STATUSLINE_SCRIPT_NAME,
  HOOK_SCRIPT_NAME,
  resolveDir,
} from "./uninstall-cleanup-core.mjs";
import { PI_HOOK_EXT_NAME, buildShellHookScript } from "./hooks-shell-script.mjs";
import { buildClaudeStatusLineScript, buildPiTmuxExtension } from "./hooks-aux-scripts.mjs";

/** Minimum Claude Code version supporting `SessionStart` hooks. */
export const CLAUDE_MIN_HOOK_VERSION = "1.0.62";
/** Minimum Antigravity CLI (`agy`) version safe for session hooks (older versions can freeze subagents). */
export const AGY_MIN_HOOK_VERSION = "1.5.22";
/** Minimum Claude Code version verified for synchronous PermissionRequest hook decisions. */
export const CLAUDE_PERMISSION_DECISION_MIN_VERSION = "2.1.332";
/** Per-hook timeout (seconds) registered on synchronous PermissionRequest entries (above max 120s wait). */
export const CLAUDE_PERMISSION_DECISION_TIMEOUT_SEC = 150;

/**
 * Official Claude Code version floors for hook events & features (verified against anthropics/claude-code CHANGELOG.md):
 * - SessionStart:       1.0.62  (installed unconditionally, synchronous — existing behavior)
 * - async: true floor:  2.1.75  (async hooks added ~2.1.0; 2.1.72 fixed stdin delivery; 2.1.75 suppressed noisy completion
 *                                messages by default. All new lifecycle hooks require `async: true` -> gated on >= 2.1.75)
 * - UserPromptSubmit:   1.0.54  (async -> gated on >= 2.1.75)
 * - PermissionRequest:  2.0.45  (async display-only on 2.1.75–2.1.331; synchronous with timeout 150s on >= 2.1.332)
 * - PostToolUse:        1.0.x   (async -> gated on >= 2.1.75)
 * - PostToolUseFailure: ~2.1.0  (async -> gated on >= 2.1.75)
 * - Stop:               1.0.x   (async -> gated on >= 2.1.75)
 * - StopFailure:        2.1.78  (added in 2.1.78, async -> gated on >= 2.1.78)
 * - Interrupt:          2.1.335 (added in 2.1.335, async -> gated on >= 2.1.335)
 *
 * Unknown hook event names cause Claude Code to pause on a "Settings Warning" menu at startup.
 * Therefore when `claude --version` is unavailable or unparsable, ONLY `SessionStart` is registered (fail-closed).
 */
export const CLAUDE_LIFECYCLE_HOOK_SPECS = Object.freeze([
  Object.freeze({ eventKey: "UserPromptSubmit", minVersion: "2.1.75", async: true }),
  Object.freeze({
    eventKey: "PermissionRequest",
    minVersion: "2.1.75",
    async: true,
    syncMinVersion: CLAUDE_PERMISSION_DECISION_MIN_VERSION,
    syncTimeout: CLAUDE_PERMISSION_DECISION_TIMEOUT_SEC,
  }),
  Object.freeze({ eventKey: "PostToolUse", minVersion: "2.1.75", async: true }),
  Object.freeze({ eventKey: "PostToolUseFailure", minVersion: "2.1.75", async: true }),
  Object.freeze({ eventKey: "Stop", minVersion: "2.1.75", async: true }),
  Object.freeze({ eventKey: "StopFailure", minVersion: "2.1.78", async: true }),
  Object.freeze({ eventKey: "Interrupt", minVersion: "2.1.335", async: true }),
]);

/**
 * @typedef {{ major: number; minor: number; patch: number; prerelease?: boolean }} Semver
 * @typedef {import("./hooks-config.mjs").ClaudeLikeHookSpec} ClaudeLikeHookSpec
 * @typedef {{ eventKey: string; minVersion: string }} HookSkippedEvent
 * @typedef {{
 *   agentId: "claude";
 *   id: "claude";
 *   label: string;
 *   dir: string;
 *   hookFile: string;
 *   statusLineFile: string;
 *   statusLineScript: string;
 *   configFile: string;
 *   kind: "claude-settings";
 *   eventKey: string;
 *   matcher: string;
 *   eventSpecs: readonly ClaudeLikeHookSpec[];
 *   uninstallEventKeys: readonly string[];
 *   claudeVersion: Semver | null;
 *   cliVersion: string | null;
 *   minVersion: string;
 *   unsupportedReason: string | null;
 *   skippedEvents: ReadonlyArray<HookSkippedEvent>;
 *   script: string;
 * }} ClaudeTarget
 * @typedef {{
 *   agentId: "codex";
 *   id: "codex";
 *   label: string;
 *   dir: string;
 *   hookFile: string;
 *   statusLineFile?: undefined;
 *   statusLineScript?: undefined;
 *   configFile: string;
 *   kind: "codex-hooks";
 *   eventKey: string;
 *   matcher: string | undefined;
 *   eventSpecs: readonly ClaudeLikeHookSpec[];
 *   uninstallEventKeys: readonly string[];
 *   cliVersion: string | null;
 *   minVersion: null;
 *   unsupportedReason: null;
 *   skippedEvents: readonly HookSkippedEvent[];
 *   script: string;
 * }} CodexTarget
 * @typedef {{
 *   agentId: "agy";
 *   id: "antigravity-cli";
 *   label: string;
 *   dir: string;
 *   hookFile: string;
 *   statusLineFile?: undefined;
 *   statusLineScript?: undefined;
 *   configFile: string;
 *   kind: "agy-hooks";
 *   cliVersion: string | null;
 *   minVersion: string;
 *   unsupportedReason: string | null;
 *   skippedEvents: readonly HookSkippedEvent[];
 *   script: string;
 * }} AgyTarget
 * @typedef {{
 *   agentId: "pi";
 *   id: "pi";
 *   label: string;
 *   dir: string;
 *   hookFile: string;
 *   statusLineFile?: undefined;
 *   statusLineScript?: undefined;
 *   configFile: null;
 *   kind: "pi-extension";
 *   cliVersion: string | null;
 *   minVersion: null;
 *   unsupportedReason: null;
 *   skippedEvents: readonly HookSkippedEvent[];
 *   script: string;
 * }} PiTarget
 * @typedef {ClaudeTarget | CodexTarget | AgyTarget | PiTarget} HookTarget
 * @typedef {Readonly<Record<string, string | Semver | null | undefined>>} CliVersionOverrides
 * @typedef {{
 *   claudeVersion?: string | Semver | null;
 *   cliVersions?: CliVersionOverrides;
 *   skipVersionDetect?: boolean;
 * }} PlanTargetsOptions
 */

/**
 * Parse the first `MAJOR.MINOR.PATCH` semver tuple from `--version` output (e.g. `"2.1.332 (Claude Code)"`).
 * Recognises SemVer `-prerelease` suffixes so e.g. `"2.1.335-rc.1"` sorts strictly below `"2.1.335"`.
 * @param {unknown} raw
 * @returns {Semver | null}
 */
export function parseClaudeSemver(raw) {
  if (typeof raw !== "string") return null;
  const match = /\b(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/.exec(raw);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  return { major, minor, patch, prerelease: Boolean(match[4]) };
}

/**
 * Compare two semver tuples (SemVer 2.0 precedence: a prerelease sorts strictly below its matching release).
 * @param {Semver} a
 * @param {Semver} b
 * @returns {number}
 */
export function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  const aPre = Boolean(a.prerelease);
  const bPre = Boolean(b.prerelease);
  if (aPre === bPre) return 0;
  return aPre ? -1 : 1;
}

/**
 * @param {string} command
 * @param {Readonly<Record<string, string | undefined>>} env
 * @returns {string | null}
 */
function detectCliVersionRaw(command, env) {
  if (!env.PATH?.trim()) return null;
  try {
    const res = spawnSync(command, ["--version"], {
      env: /** @type {NodeJS.ProcessEnv} */ ({ ...env }),
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.error || res.status !== 0) return null;
    const out = typeof res.stdout === "string" ? res.stdout.trim() : "";
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Detect installed Claude Code version via `claude --version`. Returns `null` (fail-closed) when `PATH` is empty,
 * `claude` is missing, times out, fails, or prints an unparsable version string.
 * @param {Readonly<Record<string, string | undefined>>} env
 * @returns {Semver | null}
 */
export function detectClaudeVersion(env) {
  return parseClaudeSemver(detectCliVersionRaw("claude", env));
}

/**
 * Extract a concise display version string from a raw CLI version or Semver object.
 * @param {string | Semver | null | undefined} raw
 * @returns {{ semver: Semver | null; display: string | null }}
 */
function resolveSemverDisplay(raw) {
  if (raw == null) return { semver: null, display: null };
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return { semver: null, display: null };
    const match = /\b(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/.exec(trimmed);
    const semver = parseClaudeSemver(trimmed);
    return { semver, display: match ? match[0] : trimmed };
  }
  return {
    semver: raw,
    display: `${raw.major}.${raw.minor}.${raw.patch}${raw.prerelease ? "-prerelease" : ""}`,
  };
}

/**
 * Select the Claude hook event specs safe to register for `version`.
 * `SessionStart` is always registered; lifecycle events are registered only when `version` is parsed and meets each
 * event's minimum floor.
 * @param {Semver | null} version
 * @returns {{ registered: ClaudeLikeHookSpec[]; skipped: HookSkippedEvent[] }}
 */
export function selectClaudeHookEvents(version) {
  /** @type {ClaudeLikeHookSpec[]} */
  const registered = [{ eventKey: "SessionStart", matcher: "startup|resume|clear|compact|fork", async: false }];
  /** @type {HookSkippedEvent[]} */
  const skipped = [];
  for (const spec of CLAUDE_LIFECYCLE_HOOK_SPECS) {
    const floor = parseClaudeSemver(spec.minVersion);
    if (version && floor && compareSemver(version, floor) >= 0) {
      if ("syncMinVersion" in spec && "syncTimeout" in spec) {
        const syncFloor = parseClaudeSemver(spec.syncMinVersion);
        if (syncFloor && compareSemver(version, syncFloor) >= 0) {
          registered.push({ eventKey: spec.eventKey, async: false, timeout: spec.syncTimeout });
          continue;
        }
      }
      registered.push({ eventKey: spec.eventKey, async: spec.async });
    } else {
      skipped.push({ eventKey: spec.eventKey, minVersion: spec.minVersion });
    }
  }
  return { registered, skipped };
}

/**
 * @param {Readonly<Record<string, string | undefined>>} env
 * @param {string} home
 * @param {PlanTargetsOptions} [options]
 * @returns {HookTarget[]}
 */
export function planTargets(env, home, options = {}) {
  const claudeDir = resolveDir(env.CLAUDE_CONFIG_DIR, path.join(home, ".claude"), home);
  const codexDir = resolveDir(env.CODEX_HOME, path.join(home, ".codex"), home);
  const agyDir = resolveDir(env.ANTIGRAVITY_CLI_CONFIG_DIR, path.join(home, ".gemini", "config"), home);
  const piDir = resolveDir(env.PI_CODING_AGENT_DIR, path.join(home, ".pi", "agent"), home);

  const cliVersions = options.cliVersions;
  const claudeRaw =
    options.claudeVersion !== undefined
      ? options.claudeVersion
      : cliVersions && Object.hasOwn(cliVersions, "claude")
        ? cliVersions.claude
        : options.skipVersionDetect
          ? null
          : detectCliVersionRaw("claude", env);
  const claudeVer = resolveSemverDisplay(claudeRaw);

  const agyRaw =
    cliVersions && Object.hasOwn(cliVersions, "agy")
      ? cliVersions.agy
      : cliVersions && Object.hasOwn(cliVersions, "antigravity-cli")
        ? cliVersions["antigravity-cli"]
        : options.skipVersionDetect
          ? null
          : detectCliVersionRaw("agy", env);
  const agyVer = resolveSemverDisplay(agyRaw);

  const codexVer = resolveSemverDisplay(cliVersions?.codex);
  const piVer = resolveSemverDisplay(cliVersions?.pi);

  const claudeMin = parseClaudeSemver(CLAUDE_MIN_HOOK_VERSION);
  const claudeUnsupportedReason =
    claudeVer.semver && claudeMin && compareSemver(claudeVer.semver, claudeMin) < 0
      ? `Claude Code ${claudeVer.display} is below minimum supported version ${CLAUDE_MIN_HOOK_VERSION} for session hooks.`
      : null;

  const agyMin = parseClaudeSemver(AGY_MIN_HOOK_VERSION);
  const agyUnsupportedReason =
    agyVer.semver && agyMin && compareSemver(agyVer.semver, agyMin) < 0
      ? `Antigravity (agy) ${agyVer.display} is below minimum supported version ${AGY_MIN_HOOK_VERSION} (older versions can freeze subagents).`
      : null;

  const claudeSelection = selectClaudeHookEvents(claudeVer.semver);
  const claudePermissionDecisions = claudeSelection.registered.some(
    (spec) => spec.eventKey === "PermissionRequest" && spec.async === false,
  );
  return [
    {
      agentId: "claude",
      id: "claude",
      label: "Claude Code",
      dir: claudeDir,
      hookFile: path.join(claudeDir, "hooks", HOOK_SCRIPT_NAME),
      statusLineFile: path.join(claudeDir, "hooks", CLAUDE_STATUSLINE_SCRIPT_NAME),
      statusLineScript: buildClaudeStatusLineScript(),
      configFile: path.join(claudeDir, "settings.json"),
      kind: "claude-settings",
      eventKey: "SessionStart",
      matcher: "startup|resume|clear|compact|fork",
      eventSpecs: claudeSelection.registered,
      uninstallEventKeys: CLAUDE_HOOK_EVENT_KEYS,
      claudeVersion: claudeVer.semver,
      cliVersion: claudeVer.display,
      minVersion: CLAUDE_MIN_HOOK_VERSION,
      unsupportedReason: claudeUnsupportedReason,
      skippedEvents: claudeSelection.skipped,
      script: buildShellHookScript({
        agent: "claude",
        idFields: ["session_id"],
        pathFields: ["transcript_path"],
        permissionDecisions: claudePermissionDecisions,
      }),
    },
    {
      agentId: "codex",
      id: "codex",
      label: "Codex",
      dir: codexDir,
      hookFile: path.join(codexDir, "hooks", HOOK_SCRIPT_NAME),
      configFile: path.join(codexDir, "hooks.json"),
      kind: "codex-hooks",
      eventKey: "SessionStart",
      matcher: undefined,
      eventSpecs: [{ eventKey: "SessionStart" }],
      uninstallEventKeys: ["SessionStart"],
      cliVersion: codexVer.display,
      minVersion: null,
      unsupportedReason: null,
      skippedEvents: [],
      script: buildShellHookScript({ agent: "codex", idFields: ["session_id"], pathFields: ["transcript_path"] }),
    },
    {
      agentId: "agy",
      id: "antigravity-cli",
      label: "Antigravity (agy)",
      dir: agyDir,
      hookFile: path.join(agyDir, "hooks", HOOK_SCRIPT_NAME),
      configFile: path.join(agyDir, "hooks.json"),
      kind: "agy-hooks",
      cliVersion: agyVer.display,
      minVersion: AGY_MIN_HOOK_VERSION,
      unsupportedReason: agyUnsupportedReason,
      skippedEvents: [],
      script: buildShellHookScript({
        agent: "agy",
        idFields: ["conversationId", "conversation_id"],
        pathFields: ["transcriptPath", "transcript_path"],
        emitEmptyJson: true,
      }),
    },
    {
      agentId: "pi",
      id: "pi",
      label: "Pi",
      dir: piDir,
      hookFile: path.join(piDir, "extensions", PI_HOOK_EXT_NAME),
      configFile: null,
      kind: "pi-extension",
      cliVersion: piVer.display,
      minVersion: null,
      unsupportedReason: null,
      skippedEvents: [],
      script: buildPiTmuxExtension(),
    },
  ];
}

/**
 * Filter planned targets by optional user-supplied `targets` list (accepts either `agentId` or `target.id`).
 * @param {readonly HookTarget[]} allTargets
 * @param {readonly string[] | undefined} requested
 * @returns {{ selected: HookTarget[]; remaining: HookTarget[]; unknownTargets: string[] }}
 */
export function selectTargets(allTargets, requested) {
  if (requested === undefined) {
    return { selected: [...allTargets], remaining: [], unknownTargets: [] };
  }
  const wanted = new Set(requested.map((t) => t.trim()).filter(Boolean));
  /** @type {HookTarget[]} */
  const selected = [];
  /** @type {HookTarget[]} */
  const remaining = [];
  const matchedKeys = new Set();
  for (const target of allTargets) {
    if (wanted.has(target.agentId) || wanted.has(target.id)) {
      selected.push(target);
      matchedKeys.add(target.agentId);
      matchedKeys.add(target.id);
    } else {
      remaining.push(target);
    }
  }
  const unknownTargets = [...wanted].filter((key) => !matchedKeys.has(key));
  return { selected, remaining, unknownTargets };
}
