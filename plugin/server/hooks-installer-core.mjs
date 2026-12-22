import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CLAUDE_HOOK_EVENT_KEYS,
  CLAUDE_STATUSLINE_SCRIPT_NAME,
  HC_EVENTS_SUBDIR,
  HOOK_DECISION_SOCKET_NAME,
  HOOK_DECISION_SOCKET_SUBDIR,
  HOOK_SCRIPT_NAME,
  REX_EVENTS_SUBDIR,
  TMUX_EVENTS_SUBDIR,
  cleanupStateDirs,
  existingFileMode as existingMode,
  isManagedFile,
  removeAgyHookConfig,
  removeClaudeLikeHookConfig,
  removeClaudeStatusLineConfig,
  tryRmdirIfEmpty,
  writeAtomic,
} from "./uninstall-cleanup-core.mjs";
import {
  CLAUDE_STATUSLINE_MARKER,
  HOOK_APPROVAL_DECISION_MARKER,
  HOOK_EVENTS_MARKER,
  HOOK_PID_ANCESTRY_MARKER,
  PI_HOOK_EXT_NAME,
  TMUX_HOOK_MARKER,
  buildShellHookScript,
} from "./hooks-shell-script.mjs";
import { buildClaudeStatusLineScript, buildPiTmuxExtension } from "./hooks-aux-scripts.mjs";
import {
  AGY_HOOK_TIMEOUT_SEC,
  abbreviateHomePath,
  hasForeignClaudeStatusLine,
  pathKind,
  plannedConfigRemoveAction,
  readRegularText,
  upsertAgyHookConfig,
  upsertClaudeLikeHookConfig,
  upsertClaudeStatusLineConfig,
} from "./hooks-config.mjs";
import {
  AGY_MIN_HOOK_VERSION,
  CLAUDE_LIFECYCLE_HOOK_SPECS,
  CLAUDE_MIN_HOOK_VERSION,
  CLAUDE_PERMISSION_DECISION_MIN_VERSION,
  CLAUDE_PERMISSION_DECISION_TIMEOUT_SEC,
  compareSemver,
  detectClaudeVersion,
  parseClaudeSemver,
  planTargets,
  selectClaudeHookEvents,
  selectTargets,
} from "./hooks-targets.mjs";

export {
  AGY_HOOK_TIMEOUT_SEC,
  AGY_MIN_HOOK_VERSION,
  CLAUDE_HOOK_EVENT_KEYS,
  CLAUDE_LIFECYCLE_HOOK_SPECS,
  CLAUDE_MIN_HOOK_VERSION,
  CLAUDE_PERMISSION_DECISION_MIN_VERSION,
  CLAUDE_PERMISSION_DECISION_TIMEOUT_SEC,
  CLAUDE_STATUSLINE_MARKER,
  CLAUDE_STATUSLINE_SCRIPT_NAME,
  HC_EVENTS_SUBDIR,
  HOOK_APPROVAL_DECISION_MARKER,
  HOOK_DECISION_SOCKET_NAME,
  HOOK_DECISION_SOCKET_SUBDIR,
  HOOK_EVENTS_MARKER,
  HOOK_PID_ANCESTRY_MARKER,
  HOOK_SCRIPT_NAME,
  PI_HOOK_EXT_NAME,
  REX_EVENTS_SUBDIR,
  TMUX_EVENTS_SUBDIR,
  TMUX_HOOK_MARKER,
  buildClaudeStatusLineScript,
  buildPiTmuxExtension,
  buildShellHookScript,
  compareSemver,
  detectClaudeVersion,
  parseClaudeSemver,
  planTargets,
  selectClaudeHookEvents,
  upsertAgyHookConfig,
  upsertClaudeLikeHookConfig,
};

/**
 * @typedef {import("./hooks-targets.mjs").Semver} Semver
 * @typedef {import("./hooks-targets.mjs").HookTarget} HookTarget
 * @typedef {import("./hooks-targets.mjs").HookSkippedEvent} HookSkippedEvent
 * @typedef {import("./hooks-targets.mjs").CliVersionOverrides} CliVersionOverrides
 * @typedef {"installed" | "not_installed" | "outdated" | "unsupported"} HookInstallState
 * @typedef {{ path: string; displayPath: string; action: "create" | "update" | "modify" | "remove"; target: string }} PlannedHookFile
 * @typedef {{
 *   id: string;
 *   targetId: string;
 *   label: string;
 *   state: HookInstallState;
 *   profileDir: string;
 *   profileDirDisplay: string;
 *   profileDirExists: boolean;
 *   cliVersion: string | null;
 *   minVersion: string | null;
 *   unsupportedReason: string | null;
 *   foreignConflict: boolean;
 *   foreignFiles: string[];
 *   installFiles: PlannedHookFile[];
 *   removeFiles: PlannedHookFile[];
 *   skippedEvents: HookSkippedEvent[];
 *   detail: string | null;
 * }} HookAgentStatus
 * @typedef {{
 *   id: string;
 *   targetId: string;
 *   outcome: "installed" | "unchanged" | "removed" | "skipped" | "error";
 *   message: string;
 *   filesChanged: string[];
 * }} HookActionResult
 */

/** Shown in the install plan when a user's own Claude statusLine will be chained behind the quota reader. */
export const CHAINED_STATUSLINE_DETAIL =
  "Custom statusLine in settings.json keeps running; Mux reads quota from the same input first.";

/**
 * @param {string} filePath
 * @param {string} [marker]
 * @returns {boolean}
 */
function isOurs(filePath, marker = TMUX_HOOK_MARKER) {
  return isManagedFile(filePath, marker);
}

/**
 * @param {string} dirPath
 * @returns {boolean}
 */
function dirExists(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Inspect a single target without modifying the filesystem.
 * @param {HookTarget} target
 * @param {string} home
 * @returns {HookAgentStatus}
 */
function inspectTarget(target, home) {
  const abbr = (/** @type {string} */ p) => abbreviateHomePath(p, home);
  const profileDirExists = dirExists(target.dir);
  const hookKind = pathKind(target.hookFile);
  const hookIsOurs = hookKind === "file" && isOurs(target.hookFile, TMUX_HOOK_MARKER);
  const hookText = hookIsOurs ? readRegularText(target.hookFile) : null;
  const hookForeign = hookKind === "non-regular" || (hookKind === "file" && !hookIsOurs);

  const configKind = target.configFile ? pathKind(target.configFile) : "absent";
  const configSymlink = Boolean(target.configFile && configKind === "non-regular");

  const slFile = target.statusLineFile;
  const slKind = slFile ? pathKind(slFile) : "absent";
  const slIsOurs = Boolean(slFile && slKind === "file" && isOurs(slFile, CLAUDE_STATUSLINE_MARKER));
  const slText = slIsOurs && slFile ? readRegularText(slFile) : null;
  const slForeignFile = Boolean(slFile && (slKind === "non-regular" || (slKind === "file" && !slIsOurs)));

  /** @type {string[]} */
  const foreignFiles = [];
  if (hookForeign) foreignFiles.push(abbr(target.hookFile));
  if (configSymlink && target.configFile) foreignFiles.push(abbr(target.configFile));
  if (slForeignFile && slFile) foreignFiles.push(abbr(slFile));
  const foreignConflict = foreignFiles.length > 0;

  /** @type {PlannedHookFile[]} */
  const installFiles = [];
  /** @type {PlannedHookFile[]} */
  const removeFiles = [];
  /** @type {string[]} */
  const details = [];

  let configError = null;
  let configHookUpsert = /** @type {"skipped-symlink" | "unchanged" | "updated" | "error"} */ ("unchanged");
  let hasManagedConfigHook = false;
  let hasManagedStatusLineConfig = false;
  let foreignStatusLineConfig = false;
  let statusLineConfigUpsert = /** @type {"skipped-symlink" | "preserved-custom" | "unchanged" | "updated" | "chained" | "error"} */ ("unchanged");

  if (target.configFile && !configSymlink) {
    try {
      if (target.kind === "agy-hooks") {
        configHookUpsert = upsertAgyHookConfig(target.configFile, target.hookFile, true);
        hasManagedConfigHook = removeAgyHookConfig(target.configFile, { dryRun: true }) === "removed";
      } else {
        configHookUpsert = upsertClaudeLikeHookConfig(target.configFile, target.hookFile, target.eventSpecs, true);
        hasManagedConfigHook =
          removeClaudeLikeHookConfig(target.configFile, target.hookFile, target.uninstallEventKeys, {
            dryRun: true,
            removeIfEmpty: target.kind === "codex-hooks",
          }) === "removed";
      }
      if (slFile) {
        foreignStatusLineConfig = hasForeignClaudeStatusLine(target.configFile, slFile);
        hasManagedStatusLineConfig = removeClaudeStatusLineConfig(target.configFile, slFile, { dryRun: true }) === "removed";
        if (!foreignStatusLineConfig && !slForeignFile) {
          statusLineConfigUpsert = upsertClaudeStatusLineConfig(target.configFile, slFile, true);
        }
      }
    } catch (error) {
      configError = error instanceof Error ? error.message : String(error);
      configHookUpsert = "error";
      statusLineConfigUpsert = "error";
      details.push(`Config error: ${configError}`);
    }
  } else if (configSymlink) {
    configHookUpsert = "skipped-symlink";
    statusLineConfigUpsert = "skipped-symlink";
    details.push("Config file is a symlink and will not be modified.");
  }

  // Plan installFiles (strictly mirrors installHooks)
  const canInstallTarget = !target.unsupportedReason && profileDirExists && !hookForeign && configError === null;
  if (canInstallTarget) {
    if (hookKind === "absent") {
      installFiles.push({ path: target.hookFile, displayPath: abbr(target.hookFile), action: "create", target: target.agentId });
    } else if (hookText !== target.script) {
      installFiles.push({ path: target.hookFile, displayPath: abbr(target.hookFile), action: "update", target: target.agentId });
    }

    let configWillChange = configHookUpsert === "updated";
    if (slFile && target.statusLineScript && target.configFile && !configSymlink) {
      if (foreignStatusLineConfig) {
        details.push("Custom statusLine in settings.json will be preserved.");
      } else if (slForeignFile) {
        details.push("Foreign file occupies statusLine script path and will be preserved.");
      } else {
        if (slKind === "absent") {
          installFiles.push({ path: slFile, displayPath: abbr(slFile), action: "create", target: target.agentId });
        } else if (slText !== target.statusLineScript) {
          installFiles.push({ path: slFile, displayPath: abbr(slFile), action: "update", target: target.agentId });
        }
        if (statusLineConfigUpsert === "chained") {
          details.push(CHAINED_STATUSLINE_DETAIL);
        }
        if (statusLineConfigUpsert === "updated" || statusLineConfigUpsert === "chained") {
          configWillChange = true;
        }
      }
    }
    if (target.configFile && !configSymlink && configWillChange) {
      installFiles.push({
        path: target.configFile,
        displayPath: abbr(target.configFile),
        action: configKind === "absent" ? "create" : "modify",
        target: target.agentId,
      });
    }
  }

  // Plan removeFiles (strictly mirrors removeHooks)
  if (target.configFile && configKind === "file" && (hasManagedConfigHook || hasManagedStatusLineConfig)) {
    const action =
      target.kind === "claude-settings"
        ? "modify"
        : plannedConfigRemoveAction(
            target.configFile,
            target.kind,
            target.hookFile,
            target.kind === "codex-hooks" ? target.uninstallEventKeys : [],
          );
    removeFiles.push({ path: target.configFile, displayPath: abbr(target.configFile), action, target: target.agentId });
  }
  if (hookIsOurs) {
    removeFiles.push({ path: target.hookFile, displayPath: abbr(target.hookFile), action: "remove", target: target.agentId });
  }
  if (slIsOurs && slFile) {
    removeFiles.push({ path: slFile, displayPath: abbr(slFile), action: "remove", target: target.agentId });
  }

  if (hookForeign) {
    details.push("Foreign file or symlink occupies hook script path; it will not be overwritten.");
  } else if (!profileDirExists && !target.unsupportedReason) {
    details.push("Profile directory not found.");
  }

  const hookUpToDate = hookIsOurs && hookText === target.script;
  const configUpToDate = !target.configFile || configHookUpsert === "unchanged";
  const statusLineUpToDate =
    !slFile ||
    (!configSymlink &&
      configError === null &&
      (foreignStatusLineConfig ||
        slForeignFile ||
        statusLineConfigUpsert === "chained" ||
        (slIsOurs && slText === target.statusLineScript && statusLineConfigUpsert === "unchanged")));

  /** @type {HookInstallState} */
  let state;
  if (target.unsupportedReason) {
    state = "unsupported";
  } else if (hookUpToDate && configUpToDate && statusLineUpToDate) {
    state = "installed";
  } else if (hookIsOurs || slIsOurs || hasManagedConfigHook || hasManagedStatusLineConfig) {
    state = "outdated";
  } else {
    state = "not_installed";
  }

  return {
    id: target.agentId,
    targetId: target.id,
    label: target.label,
    state,
    profileDir: target.dir,
    profileDirDisplay: abbr(target.dir),
    profileDirExists,
    cliVersion: target.cliVersion,
    minVersion: target.minVersion,
    unsupportedReason: target.unsupportedReason,
    foreignConflict,
    foreignFiles,
    installFiles,
    removeFiles,
    skippedEvents: [...target.skippedEvents],
    detail: target.unsupportedReason ?? (details.length > 0 ? details.join(" ") : null),
  };
}

/**
 * Pure read-only inspection of session hook status across all (or selected) agents. Never writes to disk.
 * @param {{
 *   env?: Readonly<Record<string, string | undefined>>;
 *   home?: string;
 *   claudeVersion?: string | Semver | null;
 *   cliVersions?: CliVersionOverrides;
 *   skipVersionDetect?: boolean;
 *   targets?: readonly string[];
 * }} [options]
 * @returns {{
 *   agents: HookAgentStatus[];
 *   installFiles: PlannedHookFile[];
 *   removeFiles: PlannedHookFile[];
 *   notices: string[];
 *   summary: string;
 * }}
 */
export function inspectHooksStatus(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const allTargets = planTargets(env, home, {
    ...(options.claudeVersion !== undefined ? { claudeVersion: options.claudeVersion } : {}),
    ...(options.cliVersions !== undefined ? { cliVersions: options.cliVersions } : {}),
    ...(options.skipVersionDetect !== undefined ? { skipVersionDetect: options.skipVersionDetect } : {}),
  });
  const { selected, unknownTargets } = selectTargets(allTargets, options.targets);
  const agents = selected.map((target) => inspectTarget(target, home));
  const installFiles = agents.flatMap((a) => a.installFiles);
  const removeFiles = agents.flatMap((a) => a.removeFiles);
  /** @type {string[]} */
  const notices = [];
  if (unknownTargets.length > 0) {
    notices.push(`Unknown hook target(s) ignored: ${unknownTargets.join(", ")}.`);
  }
  for (const agent of agents) {
    if (agent.unsupportedReason) {
      notices.push(agent.unsupportedReason);
    } else if (agent.skippedEvents.length > 0 && agent.profileDirExists) {
      const verLabel = agent.cliVersion ?? "unknown";
      const skippedList = agent.skippedEvents.map((s) => `${s.eventKey} (>=${s.minVersion})`).join(", ");
      notices.push(`${agent.label} (${verLabel}): skipped unsupported hook events: ${skippedList}`);
    }
  }
  const installedCount = agents.filter((a) => a.state === "installed").length;
  const outdatedCount = agents.filter((a) => a.state === "outdated").length;
  const unsupportedCount = agents.filter((a) => a.state === "unsupported").length;
  const parts = [`${installedCount}/${agents.length} installed`];
  if (outdatedCount > 0) parts.push(`${outdatedCount} outdated`);
  if (unsupportedCount > 0) parts.push(`${unsupportedCount} unsupported`);
  return {
    agents,
    installFiles,
    removeFiles,
    notices,
    summary: `Session hooks: ${parts.join(", ")}.`,
  };
}

/**
 * Install or update managed session hooks for selected targets (or all 4 when `targets` is omitted).
 * @param {{
 *   env?: Readonly<Record<string, string | undefined>>;
 *   home?: string;
 *   claudeVersion?: string | Semver | null;
 *   cliVersions?: CliVersionOverrides;
 *   skipVersionDetect?: boolean;
 *   targets?: readonly string[];
 *   dryRun?: boolean;
 *   force?: boolean;
 *   optional?: boolean;
 *   log?: (message: string) => void;
 *   errorLog?: (message: string) => void;
 * }} [options]
 * @returns {{ ok: boolean; results: HookActionResult[]; notices: string[]; summary: string }}
 */
export function installHooks(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);
  const optional = Boolean(options.optional);
  const log = options.log ?? (() => {});
  const errorLog = options.errorLog ?? log;
  const abbr = (/** @type {string} */ p) => abbreviateHomePath(p, home);

  const allTargets = planTargets(env, home, {
    ...(options.claudeVersion !== undefined ? { claudeVersion: options.claudeVersion } : {}),
    ...(options.cliVersions !== undefined ? { cliVersions: options.cliVersions } : {}),
    ...(options.skipVersionDetect !== undefined ? { skipVersionDetect: options.skipVersionDetect } : {}),
  });
  const { selected, unknownTargets } = selectTargets(allTargets, options.targets);
  /** @type {HookActionResult[]} */
  const results = [];
  /** @type {string[]} */
  const notices = [];
  if (unknownTargets.length > 0) {
    notices.push(`Unknown hook target(s) ignored: ${unknownTargets.join(", ")}.`);
  }

  for (const target of selected) {
    try {
      if (target.unsupportedReason) {
        log(`skipped ${target.id}: ${target.unsupportedReason}`);
        notices.push(target.unsupportedReason);
        results.push({
          id: target.agentId,
          targetId: target.id,
          outcome: "skipped",
          message: target.unsupportedReason,
          filesChanged: [],
        });
        continue;
      }
      if (!dirExists(target.dir)) {
        log(`skipped ${target.id}: profile dir absent (${target.dir})`);
        results.push({
          id: target.agentId,
          targetId: target.id,
          outcome: "skipped",
          message: `Profile directory absent (${abbr(target.dir)}).`,
          filesChanged: [],
        });
        continue;
      }
      const hookKind = pathKind(target.hookFile);
      if (hookKind === "non-regular" || (hookKind === "file" && !isOurs(target.hookFile) && !force)) {
        log(`skipped ${target.id}: foreign file occupies ${target.hookFile}`);
        results.push({
          id: target.agentId,
          targetId: target.id,
          outcome: "skipped",
          message: `Foreign file or symlink occupies ${abbr(target.hookFile)}.`,
          filesChanged: [],
        });
        continue;
      }

      /** @type {string[]} */
      const filesChanged = [];
      const mode = target.kind === "pi-extension" ? 0o644 : 0o755;
      const existingHookText = hookKind === "file" ? readRegularText(target.hookFile) : null;
      const hookChanged = existingHookText !== target.script || existingMode(target.hookFile, 0) !== mode;
      if (hookChanged) {
        if (!dryRun) writeAtomic(target.hookFile, target.script, mode);
        filesChanged.push(abbr(target.hookFile));
      }

      let configNote = "";
      /** @type {"skipped-symlink" | "unchanged" | "updated" | null} */
      let configRes = null;
      if (target.configFile) {
        configRes =
          target.kind === "agy-hooks"
            ? upsertAgyHookConfig(target.configFile, target.hookFile, dryRun)
            : upsertClaudeLikeHookConfig(target.configFile, target.hookFile, target.eventSpecs, dryRun);
        configNote = ` (${path.basename(target.configFile)}: ${configRes})`;
        if (configRes === "updated") {
          filesChanged.push(abbr(target.configFile));
        }
      }
      log(`${dryRun ? "[dry-run] would install" : "installed"} ${target.id}: ${target.hookFile}${configNote}`);

      if (target.kind === "claude-settings" && target.skippedEvents.length > 0) {
        const verLabel = target.claudeVersion
          ? `${target.claudeVersion.major}.${target.claudeVersion.minor}.${target.claudeVersion.patch}`
          : "unknown";
        const skippedSummary = target.skippedEvents.map((s) => `${s.eventKey} (>=${s.minVersion})`).join(", ");
        const note = `note ${target.id} (version ${verLabel}): skipped unsupported hook events: ${skippedSummary}`;
        log(note);
        notices.push(note);
      }

      if (target.statusLineFile && target.statusLineScript && target.configFile) {
        const slKind = pathKind(target.statusLineFile);
        if (hasForeignClaudeStatusLine(target.configFile, target.statusLineFile)) {
          log(`skipped ${target.id} statusLine: custom user statusLine already configured`);
          notices.push(`${target.label}: preserved existing custom statusLine in ${abbr(target.configFile)}.`);
        } else if (
          slKind === "non-regular" ||
          (slKind === "file" && !isOurs(target.statusLineFile, CLAUDE_STATUSLINE_MARKER) && !force)
        ) {
          log(`skipped ${target.id} statusLine: foreign file occupies ${target.statusLineFile}`);
          notices.push(`${target.label}: preserved foreign file at ${abbr(target.statusLineFile)}.`);
        } else {
          const existingSlText = slKind === "file" ? readRegularText(target.statusLineFile) : null;
          const slChanged = existingSlText !== target.statusLineScript || existingMode(target.statusLineFile, 0) !== 0o755;
          if (slChanged) {
            if (!dryRun) writeAtomic(target.statusLineFile, target.statusLineScript, 0o755);
            filesChanged.push(abbr(target.statusLineFile));
          }
          const slRes = upsertClaudeStatusLineConfig(target.configFile, target.statusLineFile, dryRun);
          if ((slRes === "updated" || slRes === "chained") && !filesChanged.includes(abbr(target.configFile))) {
            filesChanged.push(abbr(target.configFile));
          }
          if (slRes === "chained") {
            notices.push(`${target.label}: your custom statusLine in ${abbr(target.configFile)} keeps running after the quota reader.`);
          }
          log(
            `${dryRun ? "[dry-run] would install" : "installed"} ${target.id} statusLine: ${target.statusLineFile} (${path.basename(target.configFile)}: ${slRes})`,
          );
        }
      }

      const outcome =
        filesChanged.length > 0 ? "installed" : configRes === "skipped-symlink" ? "skipped" : "unchanged";
      const message =
        outcome === "installed"
          ? `Updated ${filesChanged.length} file${filesChanged.length === 1 ? "" : "s"}.`
          : configRes === "skipped-symlink"
            ? `Symlinked config ${abbr(target.configFile ?? "")} was not modified.`
            : "Already up to date.";
      results.push({ id: target.agentId, targetId: target.id, outcome, message, filesChanged });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (optional) {
        errorLog(`skipped ${target.id}: ${msg}`);
        results.push({ id: target.agentId, targetId: target.id, outcome: "error", message: msg, filesChanged: [] });
        continue;
      }
      throw error;
    }
  }

  const ok = results.every((r) => r.outcome !== "error");
  const installedCount = results.filter((r) => r.outcome === "installed").length;
  const unchangedCount = results.filter((r) => r.outcome === "unchanged").length;
  const skippedCount = results.filter((r) => r.outcome === "skipped").length;
  const errorCount = results.filter((r) => r.outcome === "error").length;
  const parts = [];
  if (installedCount > 0) parts.push(`${installedCount} installed`);
  if (unchangedCount > 0) parts.push(`${unchangedCount} up to date`);
  if (skippedCount > 0) parts.push(`${skippedCount} skipped`);
  if (errorCount > 0) parts.push(`${errorCount} failed`);
  return {
    ok,
    results,
    notices,
    summary: parts.length > 0 ? `Hook install: ${parts.join(", ")}.` : "No hook targets selected.",
  };
}

/**
 * Safely remove managed session hooks for selected targets (or all 4 when `targets` is omitted).
 * Preserves all foreign files, custom user hooks/statusLine, and symlinks.
 * @param {{
 *   env?: Readonly<Record<string, string | undefined>>;
 *   home?: string;
 *   targets?: readonly string[];
 *   dryRun?: boolean;
 *   force?: boolean;
 *   optional?: boolean;
 *   stateCleanupScope?: "hooks" | "all";
 *   log?: (message: string) => void;
 *   errorLog?: (message: string) => void;
 * }} [options]
 * @returns {{ ok: boolean; results: HookActionResult[]; notices: string[]; summary: string }}
 */
export function removeHooks(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);
  const optional = Boolean(options.optional);
  const stateCleanupScope = options.stateCleanupScope ?? "hooks";
  if (stateCleanupScope !== "hooks" && stateCleanupScope !== "all") {
    throw new RangeError(`Unknown stateCleanupScope: ${String(stateCleanupScope)}`);
  }
  const log = options.log ?? (() => {});
  const errorLog = options.errorLog ?? log;
  const abbr = (/** @type {string} */ p) => abbreviateHomePath(p, home);

  const allTargets = planTargets(env, home, { skipVersionDetect: true });
  const { selected, remaining, unknownTargets } = selectTargets(allTargets, options.targets);
  /** @type {HookActionResult[]} */
  const results = [];
  /** @type {string[]} */
  const notices = [];
  if (unknownTargets.length > 0) {
    notices.push(`Unknown hook target(s) ignored: ${unknownTargets.join(", ")}.`);
  }

  for (const target of selected) {
    try {
      /** @type {string[]} */
      const filesChanged = [];
      /** @type {string | null} */
      let skippedReason = null;

      if (target.configFile) {
        if (target.kind === "agy-hooks") {
          const res = removeAgyHookConfig(target.configFile, { dryRun });
          if (res === "skipped-symlink") {
            log(`skipped symlinked config: ${target.configFile}`);
            skippedReason = `Skipped symlinked config (${abbr(target.configFile)}).`;
          } else if (res === "removed") {
            filesChanged.push(abbr(target.configFile));
          }
        } else {
          const hookRes = removeClaudeLikeHookConfig(target.configFile, target.hookFile, target.uninstallEventKeys, {
            dryRun,
            removeIfEmpty: target.kind === "codex-hooks",
          });
          if (hookRes === "skipped-symlink") {
            log(`skipped symlinked config: ${target.configFile}`);
            skippedReason = `Skipped symlinked config (${abbr(target.configFile)}).`;
          } else {
            if (hookRes === "removed") filesChanged.push(abbr(target.configFile));
            if (target.statusLineFile) {
              const slRes = removeClaudeStatusLineConfig(target.configFile, target.statusLineFile, { dryRun });
              if (slRes === "removed" && !filesChanged.includes(abbr(target.configFile))) {
                filesChanged.push(abbr(target.configFile));
              }
            }
          }
        }
      }

      /**
       * @param {string} filePath
       * @param {string} marker
       */
      const removeHookArtifact = (filePath, marker) => {
        let stat;
        try {
          stat = fs.lstatSync(filePath);
        } catch {
          return;
        }
        if (!stat.isFile()) {
          log(`skipped non-regular file: ${filePath}`);
          skippedReason ??= `Skipped non-regular file (${abbr(filePath)}).`;
          return;
        }
        if (!isOurs(filePath, marker) && !force) {
          log(`skipped foreign file: ${filePath}`);
          skippedReason ??= `Skipped foreign file (${abbr(filePath)}).`;
          return;
        }
        if (!dryRun) {
          fs.rmSync(filePath);
          tryRmdirIfEmpty(path.dirname(filePath));
        }
        filesChanged.push(abbr(filePath));
        log(`${dryRun ? "[dry-run] would remove" : "removed"}: ${filePath}`);
      };

      removeHookArtifact(target.hookFile, TMUX_HOOK_MARKER);
      if (target.statusLineFile) {
        removeHookArtifact(target.statusLineFile, CLAUDE_STATUSLINE_MARKER);
      }

      const outcome = filesChanged.length > 0 ? "removed" : skippedReason ? "skipped" : "unchanged";
      const message =
        outcome === "removed"
          ? `Removed managed hooks (${filesChanged.length} file${filesChanged.length === 1 ? "" : "s"}).`
          : skippedReason ?? "No managed hooks found.";
      results.push({ id: target.agentId, targetId: target.id, outcome, message, filesChanged });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (optional) {
        errorLog(`skipped ${target.id}: ${msg}`);
        results.push({ id: target.agentId, targetId: target.id, outcome: "error", message: msg, filesChanged: [] });
        continue;
      }
      throw error;
    }
  }

  // Only remove shared state dirs when removing all targets or when no other managed hook remains installed.
  const shouldCleanState =
    options.targets === undefined ||
    remaining.length === 0 ||
    !remaining.some((t) => isOurs(t.hookFile, TMUX_HOOK_MARKER));
  if (shouldCleanState && selected.length > 0) {
    cleanupStateDirs({ env, home, dryRun, scope: stateCleanupScope, log });
  }

  const ok = results.every((r) => r.outcome !== "error");
  const removedCount = results.filter((r) => r.outcome === "removed").length;
  const unchangedCount = results.filter((r) => r.outcome === "unchanged").length;
  const skippedCount = results.filter((r) => r.outcome === "skipped").length;
  const errorCount = results.filter((r) => r.outcome === "error").length;
  const parts = [];
  if (removedCount > 0) parts.push(`${removedCount} removed`);
  if (unchangedCount > 0) parts.push(`${unchangedCount} not installed`);
  if (skippedCount > 0) parts.push(`${skippedCount} skipped`);
  if (errorCount > 0) parts.push(`${errorCount} failed`);
  return {
    ok,
    results,
    notices,
    summary: parts.length > 0 ? `Hook removal: ${parts.join(", ")}.` : "No hook targets selected.",
  };
}
