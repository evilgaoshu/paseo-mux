import { spawnSync } from "node:child_process";
import { access, chmod, constants, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveRexBin } from "../server/rex/transport.js";
import {
  buildIsolatedDaemonConfig,
  SANDBOX_AGENT_CLI_NAMES,
  writeIsolatedDaemonConfig,
  writeIsolatedShellProfiles,
  writeRexUnreachableStub,
  writeUnavailableAgentCliStubs,
} from "./support/e2e-sandbox.js";

const BASH_BIN = spawnSync("bash", ["--version"], { stdio: "ignore", timeout: 5_000 }).status === 0 ? "bash" : null;

function parseKeyValues(stdout: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of stdout.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

describe("e2e-sandbox helpers (#389)", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "pmx-sandbox-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  it("buildIsolatedDaemonConfig disables relay, usage, dictation, and voiceMode by default", () => {
    expect(buildIsolatedDaemonConfig()).toEqual({
      version: 1,
      pluginsEnabled: true,
      features: {
        dictation: { enabled: false },
        voiceMode: { enabled: false },
      },
      daemon: {
        relay: { enabled: false },
        usage: { enabled: false },
      },
    });
  });

  it("buildIsolatedDaemonConfig merges features and daemon overrides while preserving defaults", () => {
    expect(
      buildIsolatedDaemonConfig({
        features: { webUi: { enabled: true } },
        daemon: { listen: "127.0.0.1:43210" },
      }),
    ).toEqual({
      version: 1,
      pluginsEnabled: true,
      features: {
        dictation: { enabled: false },
        voiceMode: { enabled: false },
        webUi: { enabled: true },
      },
      daemon: {
        relay: { enabled: false },
        usage: { enabled: false },
        listen: "127.0.0.1:43210",
      },
    });
  });

  it("writeIsolatedDaemonConfig writes valid JSON to <paseoHome>/config.json", async () => {
    const paseoHome = await makeTempDir();
    const writtenPath = await writeIsolatedDaemonConfig(paseoHome, {
      features: { webUi: { enabled: true } },
      daemon: { listen: "127.0.0.1:12345" },
    });
    expect(writtenPath).toBe(join(paseoHome, "config.json"));
    const raw = await readFile(writtenPath, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(JSON.parse(raw)).toEqual({
      version: 1,
      pluginsEnabled: true,
      features: {
        dictation: { enabled: false },
        voiceMode: { enabled: false },
        webUi: { enabled: true },
      },
      daemon: {
        relay: { enabled: false },
        usage: { enabled: false },
        listen: "127.0.0.1:12345",
      },
    });
  });

  it("writeRexUnreachableStub writes executable rex exiting 4 and wins in resolveRexBin before /Applications/Rex.app", async () => {
    const root = await makeTempDir();
    const binDir = join(root, "bin");
    const home = join(root, "home");
    await mkdir(binDir, { recursive: true });
    await mkdir(home, { recursive: true });

    const stubPath = await writeRexUnreachableStub(binDir);
    expect(stubPath).toBe(join(binDir, "rex"));
    await expect(access(stubPath, constants.X_OK)).resolves.toBeUndefined();

    const result = spawnSync(stubPath, ["--autostart=false", "version"], { encoding: "utf8", timeout: 5_000 });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(4);
    expect(result.stderr).toContain("server unreachable");

    const resolved = await resolveRexBin({ env: { PATH: binDir }, home });
    expect(resolved).toBe(stubPath);
  });

  it("writeUnavailableAgentCliStubs creates executable fast-exit stubs and respects exclude", async () => {
    const root = await makeTempDir();
    const binDir = join(root, "bin");
    await mkdir(binDir, { recursive: true });

    const customClaude = join(binDir, "claude");
    await writeFile(customClaude, "#!/bin/sh\necho custom-claude\nexit 0\n", "utf8");

    const written = await writeUnavailableAgentCliStubs(binDir, { exclude: ["claude", "agy"] });
    expect(written).toEqual([join(binDir, "codex"), join(binDir, "pi")]);
    expect(await readFile(customClaude, "utf8")).toContain("custom-claude");
    await expect(access(join(binDir, "agy"), constants.F_OK)).rejects.toThrow();

    for (const stubPath of written) {
      await expect(access(stubPath, constants.X_OK)).resolves.toBeUndefined();
      const res = spawnSync(stubPath, ["--version"], { encoding: "utf8", timeout: 5_000 });
      expect(res.error).toBeUndefined();
      expect(res.status).toBe(127);
    }

    const binDirAll = join(root, "bin-all");
    await mkdir(binDirAll, { recursive: true });
    const allWritten = await writeUnavailableAgentCliStubs(binDirAll);
    expect(allWritten).toEqual(SANDBOX_AGENT_CLI_NAMES.map((name) => join(binDirAll, name)));
  });

  it.skipIf(!BASH_BIN)(
    "writeIsolatedShellProfiles restores sandbox binDir and preserved user PATH dirs after Debian /etc/profile PATH reset in login and interactive bash",
    async () => {
      const root = await realpath(await makeTempDir());
      // Intentionally do not pre-create homeDir: helper must mkdir recursively.
      const homeDir = join(root, "nested", "home");
      const binDir = join(root, "bin");
      const fakeLocalBin = join(root, "user-local-bin");
      const competingBin = join(root, "competing-bin");
      await Promise.all([binDir, fakeLocalBin, competingBin].map((d) => mkdir(d, { recursive: true })));

      const sandboxPi = join(binDir, "pi");
      await writeFile(sandboxPi, "#!/bin/sh\necho SANDBOX_PI\n", "utf8");
      await chmod(sandboxPi, 0o755);

      const competingPi = join(competingBin, "pi");
      await writeFile(competingPi, "#!/bin/sh\necho COMPETING_PI\n", "utf8");
      await chmod(competingPi, 0o755);

      const fakeClaude = join(fakeLocalBin, "claude");
      await writeFile(fakeClaude, "#!/bin/sh\necho USER_LOCAL_CLAUDE\n", "utf8");
      await chmod(fakeClaude, 0o755);

      const baseEnv: NodeJS.ProcessEnv = {
        PATH: [binDir, fakeLocalBin, competingBin, "/usr/local/bin", "/usr/bin", "/bin"].join(delimiter),
      };
      const written = await writeIsolatedShellProfiles({
        homeDir,
        baseEnv,
        pathPrefixDirs: [binDir],
        extraExports: { SANDBOX_MARKER: "ok" },
      });
      expect(written.map((p) => p.slice(homeDir.length + 1))).toEqual([
        ".profile",
        ".bash_profile",
        ".bashrc",
        ".zprofile",
        ".zshrc",
      ]);

      const probe =
        `printf "HOME=%s\\nPATH0=%s\\nCLAUDE=%s\\nPI=%s\\nMARKER=%s\\n" "$HOME" "\${PATH%%:*}" "$(command -v claude || true)" "$(command -v pi || true)" "\${SANDBOX_MARKER:-}"`;
      // Simulate Debian `/etc/profile` unconditionally resetting PATH to system dirs before user profiles run.
      const debianResetEnv: NodeJS.ProcessEnv = {
        HOME: homeDir,
        PATH: "/usr/local/bin:/usr/bin:/bin",
      };

      for (const [shell, args] of [
        [BASH_BIN!, ["-l", "-c", probe]],
        [BASH_BIN!, ["-l", "-i", "-c", probe]],
        [BASH_BIN!, ["-i", "-c", probe]],
        ["/bin/sh", ["-l", "-c", probe]],
      ] as const) {
        const res = spawnSync(shell, [...args], { encoding: "utf8", env: debianResetEnv, timeout: 10_000 });
        expect(res.status, `${shell} ${args.join(" ")}: ${res.stderr}`).toBe(0);
        expect(parseKeyValues(res.stdout), `${shell} ${args.join(" ")}`).toEqual({
          HOME: homeDir,
          PATH0: binDir,
          CLAUDE: fakeClaude,
          PI: sandboxPi,
          MARKER: "ok",
        });
      }

      // Idempotency: sourcing `.bash_profile` then `.bashrc` must not grow PATH twice.
      const idempotent = spawnSync(
        BASH_BIN!,
        ["-l", "-c", 'first="$PATH"; . "$HOME/.bashrc"; printf "SAME=%s\\n" "$([ "$first" = "$PATH" ] && echo 1 || echo 0)"'],
        { encoding: "utf8", env: debianResetEnv, timeout: 10_000 },
      );
      expect(idempotent.status, idempotent.stderr).toBe(0);
      expect(parseKeyValues(idempotent.stdout).SAME).toBe("1");
    },
  );

  it("writeIsolatedShellProfiles refuses host HOME and invalid export names", async () => {
    const hostHome = process.env.HOME || homedir();
    await expect(writeIsolatedShellProfiles({ homeDir: hostHome })).rejects.toThrow(/host HOME/);
    await expect(writeIsolatedShellProfiles({ homeDir: homedir() })).rejects.toThrow(/host HOME/);

    const tempHome = join(await makeTempDir(), "h");
    await expect(
      writeIsolatedShellProfiles({ homeDir: tempHome, extraExports: { "BAD-KEY": "1" } }),
    ).rejects.toThrow(/Invalid POSIX env var name/);
  });
});
