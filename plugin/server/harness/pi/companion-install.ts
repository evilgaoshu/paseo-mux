import { PI_COMPANION_MARKER } from "../../../shared/persisted-names.js";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  COMPANION_INSTALL_NAME,
  COMPANION_INSTALL_STEP,
  COMPANION_REPLACE_STEP,
  COMPANION_UPDATE_STEP,
} from "../../../shared/companion.js";
import { COMPANION_SHA256 } from "./companion-hash.js";
import { COMPANION_SOURCE } from "./companion-source.js";
import { piAgentDir } from "./session-path.js";

// Mirrors the ownership marker in scripts/install-pi-companion.mjs.
export { PI_COMPANION_MARKER };

export interface PiCompanionStatus { state: "current" | "outdated" | "missing" | "foreign"; path: string; }

interface CompanionStatusCacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  state: PiCompanionStatus["state"];
}

const COMPANION_STATUS_CACHE_MAX_ENTRIES = 64;
const companionStatusCache = new Map<string, CompanionStatusCacheEntry>();

/** Clear the process-wide Pi companion SHA-256 status cache (for test isolation). */
export function clearPiCompanionStatusCache(): void {
  companionStatusCache.clear();
}

/** `$PI_CODING_AGENT_DIR/extensions`, else `~/.pi/agent/extensions`. */
export function piExtensionDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return path.join(piAgentDir({ cwd: home, env, home }), "extensions");
}

export async function piCompanionInstallStatus(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): Promise<PiCompanionStatus> {
  const target = path.join(piExtensionDir(env, home), COMPANION_INSTALL_NAME);
  let content: string;
  let st: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    // A link is never ours, whatever it points at.
    st = await fs.lstat(target);
    if (!st.isFile()) {
      companionStatusCache.delete(target);
      return { state: "foreign", path: target };
    }
    const cached = companionStatusCache.get(target);
    if (
      cached &&
      cached.mtimeMs === st.mtimeMs &&
      cached.size === st.size &&
      cached.ino === st.ino &&
      cached.ctimeMs === st.ctimeMs
    ) {
      return { state: cached.state, path: target };
    }
    content = await fs.readFile(target, "utf8");
  } catch (error) {
    companionStatusCache.delete(target);
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { state: "missing", path: target };
    throw error;
  }
  const state: PiCompanionStatus["state"] =
    createHash("sha256").update(content).digest("hex") === COMPANION_SHA256
      ? "current"
      : content.startsWith(PI_COMPANION_MARKER)
        ? "outdated"
        : "foreign";
  if (companionStatusCache.size >= COMPANION_STATUS_CACHE_MAX_ENTRIES && !companionStatusCache.has(target)) {
    const oldest = companionStatusCache.keys().next().value;
    if (oldest !== undefined) companionStatusCache.delete(oldest);
  }
  companionStatusCache.set(target, {
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    size: st.size,
    ino: st.ino,
    state,
  });
  return { state, path: target };
}

/** Whether a `/reload` in Pi would start an input companion. An install that cannot be read counts as one. */
export async function piCompanionInstalled(env?: NodeJS.ProcessEnv, home?: string): Promise<boolean> {
  try {
    const { state } = await piCompanionInstallStatus(env, home);
    return state === "current" || state === "outdated";
  } catch {
    return true;
  }
}

/** The real location of `file`, following links in the part of the path that exists. */
async function realLocation(file: string): Promise<string> {
  try {
    return await fs.realpath(file);
  } catch {
    const parent = path.dirname(file);
    return parent === file ? file : path.join(await realLocation(parent), path.basename(file));
  }
}

/**
 * Writes the bundled companion into Pi's extensions directory, atomically, and returns the new status. The plugin
 * never calls this on its own: only the Install / Update / Replace buttons do, so declining leaves nothing installed.
 * It refuses when there is no Pi profile yet, when the profile is inside `~/.omp`, and when a file that isn't ours
 * occupies the path, unless `replace` is set (a directory is never replaced).
 */
export async function installPiCompanion(options: { replace?: boolean; env?: NodeJS.ProcessEnv; home?: string } = {}): Promise<PiCompanionStatus> {
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const agentDir = piAgentDir({ cwd: home, env, home });
  const profile = await fs.stat(agentDir).catch(() => undefined);
  if (!profile?.isDirectory()) throw new Error(`Pi isn't set up yet: there is no Pi profile at ${agentDir}. Run Pi once, then install the companion.`);
  const extensionDir = path.join(agentDir, "extensions");
  const omp = path.relative(await realLocation(path.join(home, ".omp")), await realLocation(extensionDir));
  if (omp === "" || (!omp.startsWith("..") && !path.isAbsolute(omp))) {
    throw new Error(`${agentDir} is inside ~/.omp. Point PI_CODING_AGENT_DIR at a separate Pi profile, then install the companion.`);
  }
  const status = await piCompanionInstallStatus(env, home);
  if (status.state === "current") return status;
  if (status.state === "foreign") {
    if (!options.replace) throw new Error(`A file that isn't this plugin's companion is at ${status.path}; it was left untouched.`);
    if ((await fs.lstat(status.path)).isDirectory()) throw new Error(`${status.path} is a directory; remove it yourself if you want the companion there.`);
  }
  await fs.mkdir(extensionDir, { recursive: true });
  // A new temp file in the same directory, renamed over the target: a link at the target is replaced, never followed.
  const temp = `${status.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await fs.writeFile(temp, COMPANION_SOURCE, { flag: "wx", mode: 0o644 });
    await fs.rename(temp, status.path);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
  return piCompanionInstallStatus(env, home);
}

/** The provider-facing verdict, with a Pi-specific next step. */
export async function piCompanionDiagnostic(env?: NodeJS.ProcessEnv, home?: string): Promise<{ ok: boolean; diagnostic?: string }> {
  const status = await piCompanionInstallStatus(env, home);
  if (status.state === "current") return { ok: true };
  if (status.state === "missing") return { ok: false, diagnostic: `Pi input companion is not installed at ${status.path}; imported agents are read-only. To install it, set up Pi once, ${COMPANION_INSTALL_STEP}, then run /reload in Pi (or restart it) and reopen any open chat from the Mux screen.` };
  if (status.state === "outdated") return { ok: false, diagnostic: `Pi input companion is outdated. To update it, ${COMPANION_UPDATE_STEP}, then run /reload in Pi (or restart it) and reopen any open chat from the Mux screen.` };
  return { ok: false, diagnostic: `A different file exists at ${status.path}; it was left untouched. Inspect it, then ${COMPANION_REPLACE_STEP} to put the companion there.` };
}
