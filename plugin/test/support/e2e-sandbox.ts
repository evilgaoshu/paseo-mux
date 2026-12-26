// Shared E2E sandbox helpers for isolated Paseo daemon & Playwright integration suites (#389).
// IMPORTANT: Keep this module strictly Node-only (zero `playwright` imports, even `import type`,
// and zero DOM globals) so `tsconfig.json` (`test/typecheck-boundary.test.ts`) stays clean.
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";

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

function dedupePathEntries(entries: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of entries) {
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
  }
  return out;
}

function assertNotHostHome(homeDir: string): void {
  if (!homeDir.trim()) {
    throw new Error("Sandbox homeDir must be a non-empty path");
  }
  const resolvedHomeDir = resolve(homeDir);
  const hostHomes = [process.env.HOME, homedir()]
    .filter((dir): dir is string => typeof dir === "string" && dir.length > 0)
    .map((dir) => resolve(dir));
  if (hostHomes.includes(resolvedHomeDir)) {
    throw new Error(`Refusing to write sandbox shell profiles into host HOME: ${resolvedHomeDir}`);
  }
}

const ISOLATED_HOME_SHELL_PROFILES = [
  ".profile",
  ".bash_profile",
  ".bashrc",
  ".zprofile",
  ".zshrc",
] as const;

function buildIsolatedShellRcContent(options: {
  homeDir: string;
  prefixDirs: readonly string[];
  preservedBaseDirs: readonly string[];
  extraExports?: Readonly<Record<string, string>>;
}): string {
  const { homeDir, prefixDirs, preservedBaseDirs, extraExports } = options;
  const rcLines = [`export HOME=${posixShellQuote(homeDir)}`];
  if (preservedBaseDirs.length > 0) {
    const preservedPath = preservedBaseDirs.join(delimiter);
    rcLines.push(
      `_pmx_base_path=${posixShellQuote(preservedPath)}`,
      `case "${delimiter}\${PATH:-}${delimiter}" in`,
      `  *"${delimiter}$_pmx_base_path${delimiter}"*) ;;`,
      `  *) export PATH="$_pmx_base_path\${PATH:+${delimiter}$PATH}" ;;`,
      "esac",
      "unset _pmx_base_path",
    );
  }
  if (prefixDirs.length > 0) {
    const prefix = prefixDirs.join(delimiter);
    const quotedPrefix = posixShellQuote(prefix);
    rcLines.push(
      `case "\${PATH:-}" in`,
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
  return `${rcLines.join("\n")}\n`;
}

export interface IsolatedShellProfilesOptions {
  /** Sandbox `HOME` directory (created if missing) where login and interactive shell profiles are written. */
  homeDir: string;
  /** Base environment whose `PATH` entries are restored if `/etc/profile` resets `PATH` (e.g. Debian login `-bash`). */
  baseEnv?: NodeJS.ProcessEnv;
  /** Directories kept strictly at the front of `PATH` after `/etc/profile` or macOS `/etc/zprofile` (`path_helper`). */
  pathPrefixDirs?: readonly string[];
  /** Extra environment variables re-exported by every generated shell startup file. */
  extraExports?: Readonly<Record<string, string>>;
}

/**
 * Writes login and interactive shell profiles (`.profile`, `.bash_profile`, `.bashrc`, `.zprofile`, `.zshrc`)
 * into an isolated sandbox `homeDir` (created if missing).
 *
 * On Debian Linux, login shells (`-bash`, `-sh`, `-zsh` spawned by `tmux` or `rex`) source `/etc/profile`,
 * which unconditionally resets `PATH` to system defaults and wipes both sandbox `bin` directories and host
 * user tool directories (such as `~/.local/bin` where `claude` is installed). On macOS, `/etc/zprofile`
 * (`path_helper`) reorders system directories ahead of sandbox entries. Writing these profiles restores
 * `baseEnv.PATH` and keeps `pathPrefixDirs` first without ever touching the host user's `$HOME`.
 */
export async function writeIsolatedShellProfiles(options: IsolatedShellProfilesOptions): Promise<string[]> {
  const { homeDir, baseEnv, extraExports } = options;
  assertNotHostHome(homeDir);
  const prefixDirs = dedupePathEntries(options.pathPrefixDirs ?? []);
  const prefixSet = new Set(prefixDirs);
  const preservedBaseDirs = dedupePathEntries((baseEnv?.PATH ?? "").split(delimiter)).filter(
    (dir) => !prefixSet.has(dir),
  );
  const rcContent = buildIsolatedShellRcContent({
    homeDir,
    prefixDirs,
    preservedBaseDirs,
    extraExports,
  });

  await mkdir(homeDir, { recursive: true });
  const written = ISOLATED_HOME_SHELL_PROFILES.map((file) => join(homeDir, file));
  await Promise.all(written.map((filePath) => writeFile(filePath, rcContent, "utf8")));
  return written;
}

/** Shell that sandbox Rex blocks run on macOS, whatever the account's login shell is. Every macOS ships it. */
const REX_MACOS_SANDBOX_SHELL = "/bin/zsh";

/**
 * Writes a `dscl` stub that answers Rex's login-shell query (`dscl . -read /Users/<user> UserShell`) with
 * `REX_MACOS_SANDBOX_SHELL` and passes every other call to the real tool.
 */
async function writeLoginShellDsclStub(stubDir: string): Promise<void> {
  await mkdir(stubDir, { recursive: true });
  const stubPath = join(stubDir, "dscl");
  const script = [
    "#!/bin/sh",
    'if [ "$#" -eq 4 ] && [ "$2" = "-read" ] && [ "$4" = "UserShell" ]; then',
    `  echo "UserShell: ${REX_MACOS_SANDBOX_SHELL}"`,
    "  exit 0",
    "fi",
    'exec /usr/bin/dscl "$@"',
  ];
  await writeFile(stubPath, `${script.join("\n")}\n`, "utf8");
  await chmod(stubPath, 0o755);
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
 * On macOS, Rex 1.0.1 ignores `SHELL` and asks `dscl` (found on the server's `PATH`) for the account's login shell.
 * Interactive blocks (`rex new`) start it through `/usr/bin/login -flp <user>`, which resets `HOME` to the host
 * account; command blocks (`rex run -- <cmd>`) start it directly as a non-interactive login shell. Both run the system
 * profile (`/usr/libexec/path_helper`), which moves `/opt/homebrew/bin` and system directories ahead of sandbox `PATH`
 * entries; interactive blocks also load the host's own startup files (clobbering terminal titles via `precmd`).
 *
 * Only zsh can be pointed away from the host `HOME` through the environment: a login bash (GitHub's macOS runners) reads
 * the host `~/.bash_profile` and never looks at `ZDOTDIR`. So a `dscl` stub makes Rex pick zsh for any account, and
 * `ZDOTDIR` points at sandbox `.zprofile` / `.zshrc` files that restore `HOME` and `PATH` AFTER `path_helper` runs.
 *
 * On Debian Linux, Rex starts login `-bash` with `HOME=homeDir` (ignoring `ZDOTDIR`), and `/etc/profile` unconditionally
 * resets `PATH` to system defaults, wiping both `pathPrefixDirs` and host user directories (e.g. `~/.local/bin`). Writing
 * `.profile`, `.bash_profile`, `.bashrc`, `.zprofile`, and `.zshrc` into `homeDir` restores `baseEnv.PATH` and keeps
 * `pathPrefixDirs` first in every login and interactive shell. Account settings and host dotfiles are never touched.
 */
export async function prepareIsolatedRexShellEnv(
  options: IsolatedRexShellEnvOptions,
): Promise<NodeJS.ProcessEnv> {
  const { baseEnv, homeDir, zdotDir, extraExports } = options;
  assertNotHostHome(homeDir);
  const prefixDirs = dedupePathEntries(options.pathPrefixDirs ?? []);
  const prefixSet = new Set(prefixDirs);
  const preservedBaseDirs = dedupePathEntries((baseEnv.PATH ?? "").split(delimiter)).filter(
    (dir) => !prefixSet.has(dir),
  );
  const rcContent = buildIsolatedShellRcContent({
    homeDir,
    prefixDirs,
    preservedBaseDirs,
    extraExports,
  });

  await Promise.all([mkdir(homeDir, { recursive: true }), mkdir(zdotDir, { recursive: true })]);
  const dsclStubDir = join(zdotDir, "bin");

  const homeFiles = ISOLATED_HOME_SHELL_PROFILES.map((file) => join(homeDir, file));
  const zdotFiles = [".zprofile", ".zshrc", ".shrc"].map((file) => join(zdotDir, file));
  const uniqueProfileFiles = [...new Set([...homeFiles, ...zdotFiles].map((filePath) => resolve(filePath)))];

  await Promise.all([
    writeLoginShellDsclStub(dsclStubDir),
    ...uniqueProfileFiles.map((filePath) => writeFile(filePath, rcContent, "utf8")),
  ]);

  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of REX_HOST_SHELL_LEAKY_ENV_NAMES) {
    delete env[key];
  }
  env.HOME = homeDir;
  env.ZDOTDIR = zdotDir;
  env.ENV = join(zdotDir, ".shrc");
  env.SHELL_SESSIONS_DISABLE = "1";
  // The stub goes after `pathPrefixDirs`, so `binDir` stays first on PATH, and before the host's `/usr/bin/dscl`.
  env.PATH = [...prefixDirs, dsclStubDir, ...preservedBaseDirs].join(delimiter);
  if (extraExports) {
    for (const [key, value] of Object.entries(extraExports)) {
      env[key] = value;
    }
  }
  return env;
}
