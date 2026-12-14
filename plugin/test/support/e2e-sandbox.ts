// Shared E2E sandbox helpers for isolated Paseo daemon & Playwright integration suites (#389).
// IMPORTANT: Keep this module strictly Node-only (zero `playwright` imports, even `import type`,
// and zero DOM globals) so `tsconfig.json` (`test/typecheck-boundary.test.ts`) stays clean.
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Agent CLIs probed by `probeCliVersions` / `mux.hooks` that E2E sandboxes isolate on `PATH`. */
export const SANDBOX_AGENT_CLI_NAMES = ["agy", "claude", "codex", "pi"] as const;

export type SandboxAgentCliName = (typeof SANDBOX_AGENT_CLI_NAMES)[number];

export interface IsolatedDaemonConfigOverrides {
  features?: Record<string, unknown>;
  daemon?: Record<string, unknown>;
}

/**
 * Builds a Paseo daemon `config.json` payload with all network-capable background features disabled
 * (`relay`, `usage`, `dictation`, `voiceMode`) so fresh sandbox daemons never attempt external
 * downloads (e.g. local speech models) or OAuth/usage probes during E2E runs.
 */
export function buildIsolatedDaemonConfig(overrides?: IsolatedDaemonConfigOverrides): {
  version: 1;
  pluginsEnabled: true;
  features: Record<string, unknown>;
  daemon: Record<string, unknown>;
} {
  return {
    version: 1,
    pluginsEnabled: true,
    features: {
      dictation: { enabled: false },
      voiceMode: { enabled: false },
      ...overrides?.features,
    },
    daemon: {
      relay: { enabled: false },
      usage: { enabled: false },
      ...overrides?.daemon,
    },
  };
}

/** Writes an isolated `<paseoHome>/config.json` and returns its path. */
export async function writeIsolatedDaemonConfig(
  paseoHome: string,
  overrides?: IsolatedDaemonConfigOverrides,
): Promise<string> {
  const configPath = join(paseoHome, "config.json");
  await writeFile(configPath, `${JSON.stringify(buildIsolatedDaemonConfig(overrides), null, 2)}\n`, "utf8");
  return configPath;
}

/**
 * Writes an executable `rex` stub in `binDir` that exits `4` (`server unreachable`).
 * Prepending `binDir` to `PATH` prevents `resolveRexBin` from falling back to host installs
 * such as `/Applications/Rex.app/Contents/MacOS/rex` on macOS.
 */
export async function writeRexUnreachableStub(binDir: string): Promise<string> {
  const stubPath = join(binDir, "rex");
  await writeFile(stubPath, "#!/bin/sh\necho 'server unreachable' >&2\nexit 4\n", "utf8");
  await chmod(stubPath, 0o755);
  return stubPath;
}

/**
 * Writes fast-exit (`exit 127`) executable stubs in `binDir` for agent CLIs not in `exclude`
 * so sandbox `PATH` lookups never leak into slow or broken host agent CLI binaries.
 */
export async function writeUnavailableAgentCliStubs(
  binDir: string,
  options?: { exclude?: readonly SandboxAgentCliName[] },
): Promise<string[]> {
  const excluded = new Set(options?.exclude ?? []);
  const written: string[] = [];
  for (const name of SANDBOX_AGENT_CLI_NAMES) {
    if (excluded.has(name)) continue;
    const stubPath = join(binDir, name);
    await writeFile(stubPath, "#!/bin/sh\nexit 127\n", "utf8");
    await chmod(stubPath, 0o755);
    written.push(stubPath);
  }
  return written;
}
