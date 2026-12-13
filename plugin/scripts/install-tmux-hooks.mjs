#!/usr/bin/env node
// Optional installer for lightweight tmux session-reporting hooks (Claude Code, Codex, Antigravity CLI, Pi).
// Every installed hook exits immediately (no-op) when HERDR_ENV=1 or TMUX_PANE is unset, so it never
// interferes with the backend sessions or plain non-tmux terminals.
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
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
  inspectHooksStatus,
  installHooks,
  parseClaudeSemver,
  planTargets,
  removeHooks,
  selectClaudeHookEvents,
  upsertAgyHookConfig,
  upsertClaudeLikeHookConfig,
} from "../server/hooks-installer-core.mjs";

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
 * @param {readonly string[]} argv
 * @param {Readonly<Record<string, string | undefined>>} [env]
 * @param {string} [home]
 * @param {{
 *   stateCleanupScope?: "hooks" | "all";
 *   claudeVersion?: string | import("../server/hooks-installer-core.mjs").Semver | null;
 *   cliVersions?: import("../server/hooks-installer-core.mjs").CliVersionOverrides;
 * }} [options]
 * @returns {number}
 */
export function main(argv, env = process.env, home = os.homedir(), options = {}) {
  const stateCleanupScope = options.stateCleanupScope ?? "hooks";
  if (stateCleanupScope !== "hooks" && stateCleanupScope !== "all") {
    throw new RangeError(`Unknown stateCleanupScope: ${String(stateCleanupScope)}`);
  }
  const known = new Set(["--optional", "--dry-run", "--uninstall", "--status", "--force"]);
  const unknown = argv.find((arg) => !known.has(arg));
  if (unknown !== undefined) {
    console.error(`Unknown argument: ${unknown}. Usage: install-tmux-hooks [--optional] [--dry-run] [--uninstall] [--status] [--force]`);
    return 1;
  }

  const dryRun = argv.includes("--dry-run");
  const uninstall = argv.includes("--uninstall");
  const statusOnly = argv.includes("--status");
  const force = argv.includes("--force");
  const optional = argv.includes("--optional");

  if (statusOnly) {
    const targets = planTargets(env, home, {
      ...(options.claudeVersion !== undefined ? { claudeVersion: options.claudeVersion } : {}),
      ...(options.cliVersions !== undefined ? { cliVersions: options.cliVersions } : {}),
      skipVersionDetect: true,
    });
    const status = inspectHooksStatus({
      env,
      home,
      ...(options.claudeVersion !== undefined ? { claudeVersion: options.claudeVersion } : {}),
      ...(options.cliVersions !== undefined ? { cliVersions: options.cliVersions } : {}),
      skipVersionDetect: true,
    });
    const byTarget = new Map(status.agents.map((a) => [a.targetId, a]));
    const summary = targets.map((t) => {
      const agent = byTarget.get(t.id);
      const removedPaths = new Set((agent?.removeFiles ?? []).map((f) => f.path));
      return {
        target: t.id,
        dirExists: agent?.profileDirExists ?? false,
        installed: removedPaths.has(t.hookFile),
        hookFile: t.hookFile,
        ...(t.statusLineFile
          ? {
              statusLineInstalled: removedPaths.has(t.statusLineFile),
              statusLineFile: t.statusLineFile,
            }
          : {}),
      };
    });
    console.log(JSON.stringify(summary, null, 2));
    return 0;
  }

  if (uninstall) {
    removeHooks({
      env,
      home,
      dryRun,
      force,
      optional,
      stateCleanupScope,
      log: (msg) => console.log(msg),
      errorLog: (msg) => console.error(msg),
    });
    return 0;
  }

  installHooks({
    env,
    home,
    ...(options.claudeVersion !== undefined ? { claudeVersion: options.claudeVersion } : {}),
    ...(options.cliVersions !== undefined ? { cliVersions: options.cliVersions } : {}),
    dryRun,
    force,
    optional,
    log: (msg) => console.log(msg),
    errorLog: (msg) => console.error(msg),
  });
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv.slice(2), process.env, os.homedir()));
}
