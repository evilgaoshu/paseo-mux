import { readdir, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { E2E_DAEMON_SHARDS, e2eDaemonFiles } from "../vitest.e2e-daemon.config.js";

const DAEMON_E2E_FILE_RE = /^daemon-e2e(?:-[a-z0-9-]+)?\.integration\.ts$/;

describe("daemon e2e shards", () => {
  it("cover every daemon e2e file on disk exactly once", async () => {
    const onDisk = (await readdir(new URL("./", import.meta.url)))
      .filter((name) => DAEMON_E2E_FILE_RE.test(name))
      .map((name) => `test/${name}`)
      .sort();
    const sharded = Object.values(E2E_DAEMON_SHARDS).flat();

    expect(new Set(sharded).size, "a file is listed in more than one shard").toBe(sharded.length);
    expect([...sharded].sort()).toEqual(onDisk);
    expect(e2eDaemonFiles(undefined).sort()).toEqual(onDisk);
  });

  it("selects one shard and refuses an unknown name instead of running nothing", () => {
    expect(e2eDaemonFiles("hook-approval")).toEqual(["test/daemon-e2e-hook-approval.integration.ts"]);
    expect(() => e2eDaemonFiles("hook_approval")).toThrow(/Unknown PASEO_MUX_E2E_DAEMON_SHARD/);
  });

  it("PR CI runs every shard and gates on all of them under the required check name", async () => {
    const ci = await readFile(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
    const matrix = ci.match(/e2e-daemon-shard:[\s\S]*?shard:\s*\[([^\]]+)\]/)?.[1];
    expect(matrix?.split(",").map((s) => s.trim().replace(/^"|"$/g, "")).sort()).toEqual(Object.keys(E2E_DAEMON_SHARDS).sort());
    expect(ci).toContain("name: Isolated paseo daemon + real herdr-core, Rex & tmux e2e (ubuntu-latest)\n");
    expect(ci).toMatch(/needs: \[changes, e2e-daemon-shard\]\s+if: \$\{\{ always\(\) \}\}/);
    expect(ci).toMatch(/SHARDS: \$\{\{ needs\.e2e-daemon-shard\.result \}\}\n/);
  });
});
