#!/usr/bin/env node
// Unified uninstaller for all paseo-mux user-profile hooks and extensions:
// 1. Lightweight herdr-core / tmux session hooks (Claude Code, Codex, Antigravity CLI, Pi) + state dirs.
// 2. Pi input companion extension (`paseo-mux-pi-input.ts`).
// Only removes entries and files managed by paseo-mux; foreign files are never touched without --force.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main as runTmuxHooks } from "./install-tmux-hooks.mjs";
import { COMPANION_NAME, main as runPiCompanion, resolvePiAgentDir } from "./install-pi-companion.mjs";

const PI_COMPANION_MARKER = "// paseo-mux Pi input companion.";

/**
 * @param {string} filePath
 * @returns {boolean}
 */
function isOurPiCompanion(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile()) return false;
    return fs.readFileSync(filePath, "utf8").startsWith(PI_COMPANION_MARKER);
  } catch {
    return false;
  }
}

/**
 * @param {readonly string[]} argv
 * @param {Readonly<Record<string, string | undefined>>} [env]
 * @param {string} [home]
 * @returns {number}
 */
export function main(argv, env = process.env, home = os.homedir()) {
  const known = new Set(["--dry-run", "--force", "--optional"]);
  const unknown = argv.find((arg) => !known.has(arg));
  if (unknown !== undefined) {
    console.error(`Unknown argument: ${unknown}. Usage: uninstall-hooks [--dry-run] [--force] [--optional]`);
    return 1;
  }

  const dryRun = argv.includes("--dry-run");
  const force = argv.includes("--force");
  const optional = argv.includes("--optional");

  const tmuxArgs = ["--uninstall"];
  if (dryRun) tmuxArgs.push("--dry-run");
  if (force) tmuxArgs.push("--force");
  if (optional) tmuxArgs.push("--optional");

  const tmuxCode = runTmuxHooks(tmuxArgs, env, home, { stateCleanupScope: "all" });
  if (tmuxCode !== 0 && !optional) return tmuxCode;

  let companionCode = 0;
  try {
    const extensionDir = path.join(resolvePiAgentDir(env, home), "extensions");
    const companionPath = path.join(extensionDir, COMPANION_NAME);
    if (dryRun) {
      if (fs.existsSync(companionPath)) {
        if (isOurPiCompanion(companionPath) || force) {
          console.log(`[dry-run] would remove: ${companionPath}`);
        } else {
          console.log(`skipped foreign file: ${companionPath}`);
        }
      } else {
        console.log(`not installed: ${companionPath}`);
      }
    } else {
      const piArgs = ["--uninstall"];
      if (force) piArgs.push("--force");
      if (optional) piArgs.push("--optional");
      companionCode = runPiCompanion(piArgs, env, home);
      if (companionCode === 0) {
        try {
          fs.rmdirSync(extensionDir);
        } catch {
          // Ignore ENOENT / ENOTEMPTY
        }
      }
    }
  } catch (error) {
    if (!optional) throw error;
    console.error(`skipped Pi input companion cleanup: ${error instanceof Error ? error.message : String(error)}`);
  }

  return optional ? 0 : tmuxCode || companionCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv.slice(2), process.env, os.homedir()));
}
