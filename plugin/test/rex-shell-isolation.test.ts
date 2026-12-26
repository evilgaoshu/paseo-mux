import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prepareIsolatedRexShellEnv } from "./support/e2e-sandbox.js";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const ZSH_BIN = spawnSync("zsh", ["--version"], { stdio: "ignore", timeout: 5_000 }).status === 0 ? "zsh" : null;
const BASH_BIN = spawnSync("bash", ["--version"], { stdio: "ignore", timeout: 5_000 }).status === 0 ? "bash" : null;

async function collectFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(full)));
    } else if (/\.(?:ts|mts|js|mjs)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

function parseKeyValues(stdout: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of stdout.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

/**
 * The shell Rex 1.0.1 picks for a block on macOS: `dscl` found on the server's PATH, not `$SHELL`. On Linux there is no
 * real `dscl`, so without the sandbox stub this returns `accountShell`, as for a host account with that login shell.
 */
function rexMacosBlockShell(serverEnv: NodeJS.ProcessEnv, accountShell: string): string {
  const res = spawnSync("dscl", [".", "-read", "/Users/runner", "UserShell"], {
    encoding: "utf8",
    env: serverEnv,
    timeout: 5_000,
  });
  return /^UserShell:\s*(\S+)/m.exec(res.stdout ?? "")?.[1] ?? accountShell;
}

const LOGIN_PROBE = `printf "HOME=%s\\nPATH0=%s\\nPOISON=%s\\n" "$HOME" "\${PATH%%:*}" "\${POISON_BASH_LOADED:-}"`;

/** Run `shell` as an interactive login shell after `/usr/bin/login -flp` reset HOME to the host account's. */
function runInteractiveLoginShell(shell: string, serverEnv: NodeJS.ProcessEnv, hostHome: string): Record<string, string> {
  const res = spawnSync(shell, ["-l", "-i", "-c", LOGIN_PROBE], {
    encoding: "utf8",
    env: { ...serverEnv, HOME: hostHome },
    timeout: 10_000,
  });
  expect(res.status, res.stderr).toBe(0);
  return parseKeyValues(res.stdout);
}

describe("Rex macOS shell isolation helper (#584)", () => {
  let root: string;
  let poisonHome: string;
  let sandboxHome: string;
  let sandboxBinDir: string;
  let competingBinDir: string;
  let zdotDir: string;

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "pmx-rex-zdot-")));
    poisonHome = join(root, "poison-home");
    sandboxHome = join(root, "sandbox-home");
    sandboxBinDir = join(root, "sandbox-bin");
    competingBinDir = join(root, "competing-bin");
    zdotDir = join(root, "zdot");
    await Promise.all(
      [poisonHome, sandboxHome, sandboxBinDir, competingBinDir].map((dir) => mkdir(dir, { recursive: true })),
    );

    // Poison host dotfiles mimicking a developer Mac (~/.zshrc precmd + ~/.zprofile brew shellenv).
    await writeFile(
      join(poisonHome, ".zshrc"),
      `export POISON_ZSHRC_LOADED=1\nexport PATH='${competingBinDir}':"$PATH"\n`,
      "utf8",
    );
    await writeFile(
      join(poisonHome, ".zprofile"),
      `export POISON_ZPROFILE_LOADED=1\nexport PATH='${competingBinDir}':"$PATH"\n`,
      "utf8",
    );

    // GitHub's macOS runners use bash as the login shell, with a ~/.bash_profile that loads Homebrew.
    await writeFile(join(poisonHome, ".bash_profile"), "export POISON_BASH_LOADED=1\n", "utf8");

    const sandboxPi = join(sandboxBinDir, "pi");
    await writeFile(sandboxPi, "#!/bin/sh\nprintf 'SANDBOX_FAKE_PI\\n'\n", "utf8");
    await chmod(sandboxPi, 0o755);

    const competingPi = join(competingBinDir, "pi");
    await writeFile(competingPi, "#!/bin/sh\nprintf 'HOST_HOMEBREW_PI\\n'\n", "utf8");
    await chmod(competingPi, 0o755);
  });

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("strips host shell-hook env vars, rejects invalid export names, and writes .zprofile, .zshrc, and .shrc", async () => {
    const customZdot = join(root, "zdot-unit");
    const env = await prepareIsolatedRexShellEnv({
      baseEnv: {
        PATH: `${competingBinDir}${delimiter}/usr/bin:/bin`,
        TERM_PROGRAM: "Apple_Terminal",
        TERM_SESSION_ID: "host-session-1",
        BASH_ENV: "/nonexistent/host.sh",
        PROMPT_COMMAND: "echo host",
        UNRELATED_VAR: "keep-me",
      },
      homeDir: sandboxHome,
      zdotDir: customZdot,
      pathPrefixDirs: [sandboxBinDir],
      extraExports: { PI_CODING_AGENT_DIR: join(sandboxHome, ".pi", "agent") },
    });

    expect(env.HOME).toBe(sandboxHome);
    expect(env.ZDOTDIR).toBe(customZdot);
    expect(env.ENV).toBe(join(customZdot, ".shrc"));
    expect(env.SHELL_SESSIONS_DISABLE).toBe("1");
    expect(env.TERM_PROGRAM).toBeUndefined();
    expect(env.TERM_SESSION_ID).toBeUndefined();
    expect(env.BASH_ENV).toBeUndefined();
    expect(env.PROMPT_COMMAND).toBeUndefined();
    expect(env.UNRELATED_VAR).toBe("keep-me");
    expect(env.PATH?.split(delimiter)[0]).toBe(sandboxBinDir);
    expect(env.PI_CODING_AGENT_DIR).toBe(join(sandboxHome, ".pi", "agent"));

    for (const file of [".zprofile", ".zshrc", ".shrc"]) {
      const text = await readFile(join(customZdot, file), "utf8");
      expect(text).toContain(`export HOME='${sandboxHome}'`);
      expect(text).toContain(`export PATH='${sandboxBinDir}'`);
      expect(text).toContain(`export PI_CODING_AGENT_DIR='${join(sandboxHome, ".pi", "agent")}'`);
    }

    await expect(
      prepareIsolatedRexShellEnv({
        baseEnv: {},
        homeDir: sandboxHome,
        zdotDir: customZdot,
        extraExports: { "BAD-NAME": "1" },
      }),
    ).rejects.toThrow(/Invalid POSIX env var name/);
  });

  it.skipIf(!ZSH_BIN)(
    "blocks host ~/.zshrc and defeats PATH reordering in both interactive (`rex new`) and non-interactive (`rex run`) zsh login shells",
    async () => {
      const isolatedEnv = await prepareIsolatedRexShellEnv({
        baseEnv: {
          PATH: `${competingBinDir}${delimiter}/usr/bin:/bin`,
          TERM_PROGRAM: "Apple_Terminal",
          TERM_SESSION_ID: "host-session",
        },
        homeDir: sandboxHome,
        zdotDir,
        pathPrefixDirs: [sandboxBinDir],
        extraExports: { PI_CODING_AGENT_DIR: join(sandboxHome, ".pi", "agent") },
      });

      const probeCmd =
        `printf "POISON_RC=%s\\nPOISON_PROF=%s\\nHOME=%s\\nPATH0=%s\\nPI_PATH=%s\\nPI_OUT=%s\\nPI_DIR=%s\\n" "\${POISON_ZSHRC_LOADED:-}" "\${POISON_ZPROFILE_LOADED:-}" "$HOME" "\${PATH%%:*}" "$(command -v pi)" "$(pi)" "\${PI_CODING_AGENT_DIR:-}"`;

      // Simulate macOS `/usr/bin/login -flp` resetting HOME back to the host user's HOME and `/etc/zprofile`
      // (`path_helper`) moving `competingBinDir` ahead of `sandboxBinDir` on PATH before user dotfiles run.
      const loginReorderedEnv: NodeJS.ProcessEnv = {
        ...isolatedEnv,
        HOME: poisonHome,
        PATH: `${competingBinDir}${delimiter}${sandboxBinDir}${delimiter}/usr/bin:/bin`,
      };

      // 1. Interactive login shell (`rex new`, `rex window new`, `rex block new`).
      const interactive = spawnSync(ZSH_BIN!, ["-l", "-i", "-c", probeCmd], {
        encoding: "utf8",
        env: loginReorderedEnv,
        timeout: 10_000,
      });
      expect(interactive.status, interactive.stderr).toBe(0);
      expect(parseKeyValues(interactive.stdout)).toEqual({
        POISON_RC: "",
        POISON_PROF: "",
        HOME: sandboxHome,
        PATH0: sandboxBinDir,
        PI_PATH: join(sandboxBinDir, "pi"),
        PI_OUT: "SANDBOX_FAKE_PI",
        PI_DIR: join(sandboxHome, ".pi", "agent"),
      });

      // 2. Non-interactive login shell (`rex run -- <cmd>`, used by `+ New`): skips `.zshrc`, so `.zprofile` MUST restore HOME and PATH!
      const nonInteractive = spawnSync(ZSH_BIN!, ["-l", "-c", probeCmd], {
        encoding: "utf8",
        env: loginReorderedEnv,
        timeout: 10_000,
      });
      expect(nonInteractive.status, nonInteractive.stderr).toBe(0);
      expect(parseKeyValues(nonInteractive.stdout)).toEqual({
        POISON_RC: "",
        POISON_PROF: "",
        HOME: sandboxHome,
        PATH0: sandboxBinDir,
        PI_PATH: join(sandboxBinDir, "pi"),
        PI_OUT: "SANDBOX_FAKE_PI",
        PI_DIR: join(sandboxHome, ".pi", "agent"),
      });

      // 3. Control proof (read-only: never executes an unisolated host `pi`):
      //    - Without ZDOTDIR, interactive login zsh loads poisonHome/.zshrc.
      //    - With a `.zshrc`-only ZDOTDIR (missing `.zprofile`), non-interactive login zsh (`rex run`) fails
      //      to put `sandboxBinDir` first on PATH and resolves a non-sandbox `pi` (host `/opt/homebrew/bin/pi`
      //      after macOS `/etc/zprofile` `path_helper`, or `competingBinDir/pi` on Linux).
      const controlProbeCmd =
        `printf "POISON_RC=%s\\nPATH0=%s\\nPI_PATH=%s\\n" "\${POISON_ZSHRC_LOADED:-}" "\${PATH%%:*}" "$(command -v pi || true)"`;
      const unisolatedEnv: NodeJS.ProcessEnv = {
        HOME: poisonHome,
        PATH: `${sandboxBinDir}${delimiter}/usr/bin:/bin`,
      };
      const unisolated = spawnSync(ZSH_BIN!, ["-l", "-i", "-c", controlProbeCmd], {
        encoding: "utf8",
        env: unisolatedEnv,
        timeout: 10_000,
      });
      expect(unisolated.status, unisolated.stderr).toBe(0);
      expect(parseKeyValues(unisolated.stdout).POISON_RC).toBe("1");

      const zshrcOnlyDir = join(root, "zdot-zshrc-only");
      await mkdir(zshrcOnlyDir, { recursive: true });
      await writeFile(join(zshrcOnlyDir, ".zshrc"), `export PATH='${sandboxBinDir}':"$PATH"\n`, "utf8");
      const zshrcOnlyNonInteractive = spawnSync(ZSH_BIN!, ["-l", "-c", controlProbeCmd], {
        encoding: "utf8",
        env: {
          HOME: poisonHome,
          ZDOTDIR: zshrcOnlyDir,
          PATH: `${competingBinDir}${delimiter}${sandboxBinDir}${delimiter}/usr/bin:/bin`,
        },
        timeout: 10_000,
      });
      expect(zshrcOnlyNonInteractive.status, zshrcOnlyNonInteractive.stderr).toBe(0);
      const zshrcOnlyResult = parseKeyValues(zshrcOnlyNonInteractive.stdout);
      expect(zshrcOnlyResult.PATH0).not.toBe(sandboxBinDir);
      expect(zshrcOnlyResult.PI_PATH).not.toBe(join(sandboxBinDir, "pi"));
    },
  );

  it("makes Rex pick zsh on macOS even when the account's login shell is bash, which ignores ZDOTDIR", async () => {
    const env = await prepareIsolatedRexShellEnv({
      baseEnv: { PATH: "/usr/bin:/bin", SHELL: "/bin/sh" },
      homeDir: sandboxHome,
      zdotDir: join(root, "zdot-dscl"),
      pathPrefixDirs: [sandboxBinDir],
    });
    expect(rexMacosBlockShell(env, "bash")).toBe("/bin/zsh");
    expect(env.PATH?.split(delimiter)[0]).toBe(sandboxBinDir);

    // Control: the same sandbox env in a real login bash loads the host profile and keeps the host HOME.
    const bash = runInteractiveLoginShell("bash", env, poisonHome);
    expect(bash.HOME).toBe(poisonHome);
    expect(bash.POISON).toBe("1");
  });

  it.skipIf(!ZSH_BIN)("restores the sandbox HOME in the shell Rex picks for a bash account", async () => {
    const env = await prepareIsolatedRexShellEnv({
      baseEnv: { PATH: "/usr/bin:/bin", SHELL: "/bin/sh" },
      homeDir: sandboxHome,
      zdotDir: join(root, "zdot-bash-account"),
      pathPrefixDirs: [sandboxBinDir],
    });
    const shell = rexMacosBlockShell(env, "bash");
    // Linux may not have zsh at /bin/zsh.
    expect(runInteractiveLoginShell(shell === "/bin/zsh" ? ZSH_BIN! : shell, env, poisonHome)).toEqual({
      HOME: sandboxHome,
      PATH0: sandboxBinDir,
      POISON: "",
    });
  });

  it("sources .shrc via ENV cleanly in POSIX /bin/sh", async () => {
    const shZdot = join(root, "zdot-sh");
    const env = await prepareIsolatedRexShellEnv({
      baseEnv: { PATH: `${competingBinDir}${delimiter}/usr/bin:/bin` },
      homeDir: sandboxHome,
      zdotDir: shZdot,
      pathPrefixDirs: [sandboxBinDir],
    });
    const res = spawnSync(
      "/bin/sh",
      ["-c", `. "$ENV"; printf "HOME=%s\\nPATH0=%s\\nPI=%s\\n" "$HOME" "\${PATH%%:*}" "$(pi)"`],
      {
        encoding: "utf8",
        env: {
          ...env,
          HOME: poisonHome,
          PATH: `${competingBinDir}${delimiter}/usr/bin:/bin`,
        },
        timeout: 10_000,
      },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(parseKeyValues(res.stdout)).toEqual({
      HOME: sandboxHome,
      PATH0: sandboxBinDir,
      PI: "SANDBOX_FAKE_PI",
    });
  });

  it.skipIf(!BASH_BIN)(
    "writes bash/sh profiles into homeDir so Debian login -bash and interactive bash keep sandbox binDir first and preserve host user PATH dirs",
    async () => {
      const freshHome = join(root, "debian-bash-home");
      const freshZdot = join(root, "debian-bash-zdot");
      const fakeLocalBin = join(root, "debian-local-bin");
      await mkdir(fakeLocalBin, { recursive: true });
      const fakeClaude = join(fakeLocalBin, "claude");
      await writeFile(fakeClaude, "#!/bin/sh\nprintf 'LOCAL_BIN_CLAUDE\\n'\n", "utf8");
      await chmod(fakeClaude, 0o755);

      const env = await prepareIsolatedRexShellEnv({
        baseEnv: {
          PATH: `${fakeLocalBin}${delimiter}${competingBinDir}${delimiter}/usr/local/bin:/usr/bin:/bin`,
        },
        homeDir: freshHome,
        zdotDir: freshZdot,
        pathPrefixDirs: [sandboxBinDir],
        extraExports: { PI_CODING_AGENT_DIR: join(freshHome, ".pi", "agent") },
      });

      const probe =
        `printf "HOME=%s\\nPATH0=%s\\nPI_PATH=%s\\nCLAUDE_PATH=%s\\nPI_DIR=%s\\n" "$HOME" "\${PATH%%:*}" "$(command -v pi || true)" "$(command -v claude || true)" "\${PI_CODING_AGENT_DIR:-}"`;
      // Simulate Debian `/etc/profile` resetting PATH to system defaults before `$HOME/.bash_profile` runs.
      const debianResetEnv: NodeJS.ProcessEnv = {
        ...env,
        HOME: freshHome,
        PATH: "/usr/local/bin:/usr/bin:/bin",
      };

      for (const args of [
        ["-l", "-i", "-c", probe],
        ["-l", "-c", probe],
        ["-i", "-c", probe],
      ] as const) {
        const res = spawnSync(BASH_BIN!, [...args], {
          encoding: "utf8",
          env: debianResetEnv,
          timeout: 10_000,
        });
        expect(res.status, `bash ${args.join(" ")}: ${res.stderr}`).toBe(0);
        expect(parseKeyValues(res.stdout), `bash ${args.join(" ")}`).toEqual({
          HOME: freshHome,
          PATH0: sandboxBinDir,
          PI_PATH: join(sandboxBinDir, "pi"),
          CLAUDE_PATH: fakeClaude,
          PI_DIR: join(freshHome, ".pi", "agent"),
        });
      }
    },
  );

  it("every test file spawning a real `rex server run` uses prepareIsolatedRexShellEnv", async () => {
    const files = await collectFiles(TEST_DIR);
    const matched: string[] = [];
    const missing: string[] = [];
    for (const file of files) {
      if (resolve(file) === resolve(fileURLToPath(import.meta.url))) continue;
      const content = await readFile(file, "utf8");
      const spawnsRexServer = /\(\s*(?:REX_BIN|["']rex["'])\s*,\s*\[\s*["']server["']\s*,\s*["']run["']/.test(content);
      if (spawnsRexServer) {
        const rel = relative(TEST_DIR, file);
        matched.push(rel);
        if (!content.includes("prepareIsolatedRexShellEnv")) missing.push(rel);
      }
    }
    expect(matched.length).toBeGreaterThanOrEqual(6);
    expect(missing).toEqual([]);
  });
});
