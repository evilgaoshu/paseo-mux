// Shared E2E sandbox helpers for isolated Paseo daemon & Playwright integration suites (#389).
// IMPORTANT: Keep this module strictly Node-only (zero `playwright` imports, even `import type`,
// and zero DOM globals) so `tsconfig.json` (`test/typecheck-boundary.test.ts`) stays clean.
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";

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

const VALID_POSIX_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const REX_HOST_SHELL_LEAKY_ENV_NAMES = [
  "TERM_PROGRAM",
  "TERM_SESSION_ID",
  "BASH_ENV",
  "PROMPT_COMMAND",
] as const;

function posixShellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export interface IsolatedRexShellEnvOptions {
  /** Base environment for `rex server run` (not mutated). */
  baseEnv: NodeJS.ProcessEnv;
  /** Sandbox `HOME` directory restored after macOS `/usr/bin/login -flp` resets `HOME`. */
  homeDir: string;
  /** Dedicated `ZDOTDIR` directory (created if missing) where `.zprofile`, `.zshrc`, and `.shrc` are written. */
  zdotDir: string;
  /** Directories prepended to `PATH` both in the returned env and after `/etc/zprofile` (`path_helper`). */
  pathPrefixDirs?: readonly string[];
  /** Extra environment variables exported in the returned env and re-exported in `.zprofile`, `.zshrc`, and `.shrc`. */
  extraExports?: Readonly<Record<string, string>>;
}

/**
 * Prepares an isolated shell environment for a sandbox `rex server run` process (#584).
 *
 * On macOS, Rex launches interactive blocks via `/usr/bin/login -flp <user> /bin/zsh` (interactive login shell)
 * and command blocks (`rex run -- <cmd>`) through the user's login shell without interactive config (non-interactive
 * login shell). Both reset `HOME` to the host account and run `/etc/zprofile` (`/usr/libexec/path_helper`), which
 * moves `/opt/homebrew/bin` and system directories ahead of sandbox `PATH` entries; interactive blocks also load
 * host `~/.zshrc` (clobbering terminal titles via `precmd`) and `/etc/zshrc_$TERM_PROGRAM`.
 *
 * Pointing `ZDOTDIR` at a dedicated sandbox directory with `.zprofile`, `.zshrc`, and `.shrc` blocks host startup
 * files, restores sandbox `HOME`, and prepends `pathPrefixDirs` AFTER `/etc/zprofile` (`path_helper`) runs in
 * both interactive (`rex new`) and non-interactive (`rex run`) login shells.
 */
export async function prepareIsolatedRexShellEnv(
  options: IsolatedRexShellEnvOptions,
): Promise<NodeJS.ProcessEnv> {
  const { baseEnv, homeDir, zdotDir, extraExports } = options;
  const pathPrefixDirs = (options.pathPrefixDirs ?? []).filter((dir) => dir.length > 0);
  await mkdir(zdotDir, { recursive: true });

  const rcLines = [`export HOME=${posixShellQuote(homeDir)}`];
  if (pathPrefixDirs.length > 0) {
    const prefix = pathPrefixDirs.join(delimiter);
    const quotedPrefix = posixShellQuote(prefix);
    rcLines.push(
      'case "$PATH" in',
      `  ${quotedPrefix}${delimiter}*|${quotedPrefix}) ;;`,
      `  *) export PATH=${quotedPrefix}"\${PATH:+${delimiter}$PATH}" ;;`,
      "esac",
    );
  }
  if (extraExports) {
    for (const [key, value] of Object.entries(extraExports)) {
      if (!VALID_POSIX_ENV_NAME_RE.test(key)) {
        throw new Error(`Invalid POSIX env var name in extraExports: ${JSON.stringify(key)}`);
      }
      rcLines.push(`export ${key}=${posixShellQuote(value)}`);
    }
  }
  const rcContent = `${rcLines.join("\n")}\n`;

  await Promise.all([
    writeFile(join(zdotDir, ".zprofile"), rcContent, "utf8"),
    writeFile(join(zdotDir, ".zshrc"), rcContent, "utf8"),
    writeFile(join(zdotDir, ".shrc"), rcContent, "utf8"),
  ]);

  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of REX_HOST_SHELL_LEAKY_ENV_NAMES) {
    delete env[key];
  }
  env.HOME = homeDir;
  env.ZDOTDIR = zdotDir;
  env.ENV = join(zdotDir, ".shrc");
  env.SHELL_SESSIONS_DISABLE = "1";
  if (pathPrefixDirs.length > 0) {
    const prefix = pathPrefixDirs.join(delimiter);
    env.PATH = env.PATH ? `${prefix}${delimiter}${env.PATH}` : prefix;
  }
  if (extraExports) {
    for (const [key, value] of Object.entries(extraExports)) {
      env[key] = value;
    }
  }
  return env;
}
