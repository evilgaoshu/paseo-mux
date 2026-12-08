#!/usr/bin/env node
// Installs the Pi input companion (harness-extension/pi.ts) into Pi's extensions directory.
// Resolution and file names mirror server/harness/pi/companion-install.ts; keep them in sync.
// Only its own file is ever written or removed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

export const COMPANION_NAME = "paseo-mux-pi-input.ts";
const MARKER = "// paseo-mux Pi input companion.";
const SOURCE = fileURLToPath(new URL("../harness-extension/pi.ts", import.meta.url));

/**
 * @param {unknown} error
 * @returns {string | undefined}
 */
function errorCode(error) {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorDetail(error) {
  const code = errorCode(error);
  if (code) return code;
  return error instanceof Error ? error.message : String(error);
}

/**
 * @param {string} value
 * @param {string} home
 * @returns {string}
 */
function expandTilde(value, home) {
  if (value === "~") return home;
  if (value.startsWith("~/")) return path.join(home, value.slice(2));
  return value;
}

/**
 * `$PI_CODING_AGENT_DIR`, else `<home>/.pi/agent`. Mirrors `piAgentDir` in `server/harness/pi/session-path.ts`.
 * @param {Readonly<Record<string, string | undefined>>} env
 * @param {string} home
 * @returns {string}
 */
export function resolvePiAgentDir(env, home) {
  const configured = env.PI_CODING_AGENT_DIR;
  if (!configured) return path.join(home, ".pi", "agent");
  if (configured.startsWith("file://")) return fileURLToPath(configured);
  return path.resolve(home, expandTilde(configured, home));
}

/**
 * The real location of `file`, following links in the part that exists.
 * @param {string} file
 * @returns {string}
 */
function realLocation(file) {
  try { return fs.realpathSync(file); }
  catch {
    const parent = path.dirname(file);
    return parent === file ? file : path.join(realLocation(parent), path.basename(file));
  }
}

/**
 * @param {string} directory
 * @param {string} home
 * @returns {boolean}
 */
function insideOmpProfile(directory, home) {
  const relative = path.relative(realLocation(path.join(home, ".omp")), realLocation(directory));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * What sits at `target`: nothing, a regular file's text, or something that cannot be ours (a link, a directory).
 * @param {string} target
 * @returns {{ content: string | undefined; ours: boolean; directory: boolean } | null}
 */
function inspectTarget(target) {
  let stat;
  try { stat = fs.lstatSync(target); }
  catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
  const content = stat.isFile() ? fs.readFileSync(target, "utf8") : undefined;
  return { content, ours: content !== undefined && content.startsWith(MARKER), directory: stat.isDirectory() };
}

/**
 * Write to a new temp file in the same directory, then rename over the target (which replaces a link, never follows it).
 * @param {string} target
 * @param {string} content
 * @returns {void}
 */
function writeAtomic(target, content) {
  const temp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, content, { flag: "wx", mode: 0o644 });
    fs.renameSync(temp, target);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

/**
 * @param {readonly string[]} argv
 * @param {Readonly<Record<string, string | undefined>>} env
 * @param {string} home
 * @returns {number}
 */
export function main(argv, env, home) {
  const known = new Set(["--force", "--uninstall", "--print-path", "--optional"]);
  const unknown = argv.find((arg) => !known.has(arg));
  if (unknown !== undefined) {
    console.error(`Unknown argument: ${unknown}. Usage: install-pi-companion [--force] [--uninstall] [--print-path] [--optional]`);
    return 1;
  }
  const optional = argv.includes("--optional");
  const printPath = argv.includes("--print-path");
  const uninstall = argv.includes("--uninstall");
  let agentDir;
  try {
    agentDir = resolvePiAgentDir(env, home);
  } catch (error) {
    if (optional && !printPath && !uninstall) {
      console.error(`Skipped the Pi input companion: invalid PI_CODING_AGENT_DIR (${errorDetail(error)}). Generic agents work without it.`);
      return 0;
    }
    throw error;
  }
  const extensionDir = path.join(agentDir, "extensions");
  const target = path.join(extensionDir, COMPANION_NAME);
  if (printPath) {
    console.log(target);
    return 0;
  }
  // A skip, not a failure: the plugin installs without Pi, and Generic agents keep working.
  if (insideOmpProfile(extensionDir, home)) {
    console.log(`Skipped the Pi input companion: ${agentDir} is inside ~/.omp. Point PI_CODING_AGENT_DIR at a separate Pi profile, then run this again.`);
    return 0;
  }
  let current;
  try {
    current = inspectTarget(target);
  } catch (error) {
    if (optional) {
      console.error(`Skipped the Pi input companion: could not inspect ${target} (${errorDetail(error)}). Generic agents work without it.`);
      return 0;
    }
    throw error;
  }
  const force = argv.includes("--force");
  if (argv.includes("--uninstall")) {
    if (current === null) {
      console.log(`not installed: ${target}`);
      return 0;
    }
    if (current.directory || (!current.ours && !force)) {
      console.error(`Refusing to remove ${target}: it is not a paseo-mux Pi companion.`);
      return 1;
    }
    fs.rmSync(target);
    console.log(`removed: ${target}`);
    return 0;
  }
  if (!fs.existsSync(agentDir)) {
    console.log(`Skipped the Pi input companion: no Pi profile at ${agentDir}. Generic agents work without it. After setting up Pi, run \`node scripts/install-pi-companion.mjs\` from the plugin directory.`);
    return 0;
  }
  const source = fs.readFileSync(SOURCE, "utf8");
  if (current?.content === source) {
    console.log(`already current: ${target}`);
    return 0;
  }
  let label = "installed";
  if (current !== null) {
    if (current.ours) label = "updated";
    else if (force && !current.directory) label = "replaced";
    else {
      console.error(`Refusing to overwrite ${target}: it is not a paseo-mux Pi companion.${current.directory ? "" : " Rerun with --force to replace it."}`);
      if (optional) {
        console.error("Continuing without the Pi input companion; Generic agents work without it.");
        return 0;
      }
      return 1;
    }
  }
  console.log(`Writing the paseo-mux Pi input companion ${COMPANION_NAME} to ${extensionDir}`);
  try {
    fs.mkdirSync(extensionDir, { recursive: true });
    writeAtomic(target, source);
  } catch (error) {
    if (optional) {
      console.error(`Skipped the Pi input companion: could not write ${target} (${errorDetail(error)}). Generic agents work without it.`);
      return 0;
    }
    throw error;
  }
  console.log(`${label}: ${target}`);
  console.log("Run /reload in running Pi agents (or restart them), then reopen any already-open chat from the Mux screen. Do not also pass this file with -e.");
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2), process.env, os.homedir());
}
