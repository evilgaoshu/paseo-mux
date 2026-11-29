import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { COMPANION_SHA256 } from "./companion-hash.js";
import { piAgentDir } from "./session-path.js";

// Mirrors scripts/install-pi-companion.mjs; keep the two in sync. Pi-local until the shared companion module switches to Pi.
export const PI_COMPANION_INSTALL_NAME = "paseo4herdr-pi-input.ts";
export const PI_COMPANION_MARKER = "// paseo4herdr Pi input companion.";
export const PI_COMPANION_INSTALL_STEP =
  "run `node scripts/install-pi-companion.mjs` from the installed plugin directory (from `plugin/` in a clone)";

export interface PiCompanionStatus { state: "current" | "outdated" | "missing" | "foreign"; path: string; }

/** `$PI_CODING_AGENT_DIR/extensions`, else `~/.pi/agent/extensions`. `PI_CONFIG_DIR` is another harness's setting. */
export function piExtensionDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return path.join(piAgentDir({ cwd: home, env, home }), "extensions");
}

export async function piCompanionInstallStatus(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): Promise<PiCompanionStatus> {
  const target = path.join(piExtensionDir(env, home), PI_COMPANION_INSTALL_NAME);
  let content: string;
  try {
    // A link is never ours, whatever it points at.
    if (!(await fs.lstat(target)).isFile()) return { state: "foreign", path: target };
    content = await fs.readFile(target, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { state: "missing", path: target };
    throw error;
  }
  if (createHash("sha256").update(content).digest("hex") === COMPANION_SHA256) return { state: "current", path: target };
  return { state: content.startsWith(PI_COMPANION_MARKER) ? "outdated" : "foreign", path: target };
}

/** The provider-facing verdict, with a Pi-specific next step. */
export async function piCompanionDiagnostic(env?: NodeJS.ProcessEnv, home?: string): Promise<{ ok: boolean; diagnostic?: string }> {
  const status = await piCompanionInstallStatus(env, home);
  if (status.state === "current") return { ok: true };
  if (status.state === "missing") return { ok: false, diagnostic: `Pi input companion is not installed at ${status.path}; imported agents are read-only. To install it, set up Pi once, ${PI_COMPANION_INSTALL_STEP}, then run /reload in Pi or restart it.` };
  if (status.state === "outdated") return { ok: false, diagnostic: `Pi input companion is outdated. To update it, ${PI_COMPANION_INSTALL_STEP}, then run /reload in Pi or restart it.` };
  return { ok: false, diagnostic: `A different file exists at ${status.path}; it was left untouched. To replace it, run \`node scripts/install-pi-companion.mjs --force\` from the installed plugin directory.` };
}
