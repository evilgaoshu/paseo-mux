#!/usr/bin/env node
// Runs `tsc --noEmit -p tsconfig.e2e-frontend.json` when `playwright` is installed.
// Keeps `npm run typecheck` working for developers who omit `playwright`, while failing fast in CI
// (`CI=true`) or when `PASEO_MUX_E2E_REQUIRED=1`.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "plugin");
const pluginRequire = createRequire(new URL("../plugin/package.json", import.meta.url));

/**
 * @typedef {{
 *   resolvePlaywright?: () => string;
 *   runTsc?: () => number;
 *   env?: NodeJS.ProcessEnv;
 *   stderr?: (message: string) => void;
 * }} RunFrontendTypecheckOptions
 */

/**
 * @param {() => string} resolvePlaywright
 * @returns {boolean}
 */
function hasPlaywright(resolvePlaywright) {
  try {
    resolvePlaywright();
    return true;
  } catch {
    return false;
  }
}

/**
 * @returns {number}
 */
function defaultRunTsc() {
  const tscBin = pluginRequire.resolve("typescript/bin/tsc");
  const result = spawnSync(process.execPath, [tscBin, "--noEmit", "-p", "tsconfig.e2e-frontend.json"], {
    cwd: PLUGIN_DIR,
    stdio: "inherit",
  });
  if (result.error) {
    process.stderr.write(`[typecheck] failed to run tsc for tsconfig.e2e-frontend.json: ${result.error.message}\n`);
    return 1;
  }
  return result.status ?? 1;
}

/**
 * @param {RunFrontendTypecheckOptions} [options]
 * @returns {number}
 */
export function runFrontendTypecheck(options = {}) {
  const resolvePlaywright = options.resolvePlaywright ?? (() => pluginRequire.resolve("playwright"));
  const runTsc = options.runTsc ?? defaultRunTsc;
  const env = options.env ?? process.env;
  const stderr =
    options.stderr ??
    ((message) => {
      process.stderr.write(message);
    });

  if (hasPlaywright(resolvePlaywright)) {
    return runTsc();
  }

  const required = env.CI === "true" || env.PASEO_MUX_E2E_REQUIRED === "1";
  if (required) {
    stderr(
      "[typecheck] playwright is not installed, but CI=true or PASEO_MUX_E2E_REQUIRED=1 requires tsconfig.e2e-frontend.json to be checked. Run `npm ci` inside plugin/.\n",
    );
    return 1;
  }

  stderr(
    "[typecheck] skipping tsconfig.e2e-frontend.json: playwright is not installed. Set PASEO_MUX_E2E_REQUIRED=1 to fail instead of skipping.\n",
  );
  return 0;
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function samePath(a, b) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

if (typeof process.argv[1] === "string" && samePath(process.argv[1], fileURLToPath(import.meta.url))) {
  process.exit(runFrontendTypecheck());
}
