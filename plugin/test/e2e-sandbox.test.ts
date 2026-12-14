import { spawnSync } from "node:child_process";
import { access, constants, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveRexBin } from "../server/rex/transport.js";
import {
  buildIsolatedDaemonConfig,
  SANDBOX_AGENT_CLI_NAMES,
  writeIsolatedDaemonConfig,
  writeRexUnreachableStub,
  writeUnavailableAgentCliStubs,
} from "./support/e2e-sandbox.js";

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
});
