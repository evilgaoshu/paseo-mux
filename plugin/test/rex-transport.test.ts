import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultRexCandidatePaths, resolveRexBin, type RexBinFs } from "../server/rex/transport.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pmx-rex-transport-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * Simulate macOS case-insensitive APFS: `access`/`stat` match any casing of a file path,
 * while `readdir` returns the case-preserved on-disk entry names.
 */
function createCaseInsensitiveFs(
  filesByDir: Readonly<Record<string, readonly { name: string; isFile?: boolean; executable?: boolean }[]>>,
): { fs: RexBinFs; readdirCalls: string[] } {
  const readdirCalls: string[] = [];
  const findEntry = (candidate: string) => {
    const dir = dirname(candidate);
    const entries = filesByDir[dir];
    if (!entries) return null;
    const baseLower = basename(candidate).toLowerCase();
    return entries.find((entry) => entry.name.toLowerCase() === baseLower) ?? null;
  };
  const enoent = (path: string) => Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  const eacces = (path: string) => Object.assign(new Error(`EACCES: ${path}`), { code: "EACCES" });

  return {
    readdirCalls,
    fs: {
      async access(path) {
        const entry = findEntry(path);
        if (!entry) throw enoent(path);
        if (entry.executable === false) throw eacces(path);
      },
      async stat(path) {
        const entry = findEntry(path);
        if (!entry) throw enoent(path);
        return { isFile: () => entry.isFile !== false };
      },
      async readdir(dir) {
        readdirCalls.push(dir);
        const entries = filesByDir[dir];
        if (!entries) throw enoent(dir);
        return entries.map((entry) => entry.name);
      },
    },
  };
}

describe("rex/transport resolveRexBin", () => {
  it("omits /Applications/Rex.app/Contents/MacOS/rex from macOS default candidates", () => {
    const fakeHome = "/Users/alice";
    const candidates = defaultRexCandidatePaths(fakeHome, "darwin");

    expect(candidates).not.toContain("/Applications/Rex.app/Contents/MacOS/rex");
    expect(candidates).toContain(
      join(fakeHome, "Library", "Application Support", "com.superlogical.rex", "RexServer", "CLI", "rex"),
    );
    expect(candidates).toContain(
      join(
        fakeHome,
        "Library",
        "Application Support",
        "com.superlogical.rex",
        "RexServer",
        "Versions",
        "Current",
        "Rex Server.app",
        "Contents",
        "MacOS",
        "rex",
      ),
    );
    expect(candidates).toContain(join(fakeHome, ".local", "bin", "rex"));
    expect(candidates).toContain("/opt/homebrew/bin/rex");
  });

  it("rejects case-mismatched GUI binary 'Rex' on simulated macOS case-insensitive APFS", async () => {
    const { fs, readdirCalls } = createCaseInsensitiveFs({
      "/Applications/Rex.app/Contents/MacOS": [{ name: "Rex" }],
      "/opt/bin": [{ name: "Rex" }],
    });

    const resolved = await resolveRexBin({
      home: "/Users/alice",
      env: { PATH: "/Applications/Rex.app/Contents/MacOS:/opt/bin" },
      platform: "darwin",
      fs,
    });

    expect(resolved).toBeNull();
    expect(readdirCalls).toEqual(["/Applications/Rex.app/Contents/MacOS", "/opt/bin"]);
  });

  it("skips a case-mismatched 'Rex' entry on macOS and falls through to an exact lowercase 'rex'", async () => {
    const { fs } = createCaseInsensitiveFs({
      "/Applications/Rex.app/Contents/MacOS": [{ name: "Rex" }],
      "/Users/alice/.local/bin": [{ name: "rex" }],
    });

    const resolved = await resolveRexBin({
      home: "/Users/alice",
      env: { PATH: "/Applications/Rex.app/Contents/MacOS" },
      platform: "darwin",
      fs,
    });

    expect(resolved).toBe("/Users/alice/.local/bin/rex");
  });

  it("fails closed on macOS when readdir cannot verify exact basename casing", async () => {
    const resolved = await resolveRexBin({
      home: "/Users/alice",
      env: { PATH: "/restricted/bin" },
      platform: "darwin",
      fs: {
        async access(path) {
          if (path !== "/restricted/bin/rex") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        async stat() {
          return { isFile: () => true };
        },
        async readdir() {
          throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        },
      },
    });

    expect(resolved).toBeNull();
  });

  it("rejects executable directories named 'rex' and skips readdir on linux", async () => {
    const { fs, readdirCalls } = createCaseInsensitiveFs({
      "/dir-entry": [{ name: "rex", isFile: false }],
      "/real-bin": [{ name: "rex", isFile: true }],
    });

    const resolved = await resolveRexBin({
      home: "/home/alice",
      env: { PATH: "/dir-entry:/real-bin" },
      platform: "linux",
      fs,
    });

    expect(resolved).toBe("/real-bin/rex");
    expect(readdirCalls).toEqual([]);
  });

  it("accepts a lowercase symlink 'rex' pointing to a differently-named executable on real disk", async () => {
    const root = await makeTempDir();
    const binDir = join(root, "bin");
    const targetDir = join(root, "cellar");
    const dirCollision = join(root, "collision");
    await mkdir(binDir, { recursive: true });
    await mkdir(targetDir, { recursive: true });
    await mkdir(join(dirCollision, "rex"), { recursive: true });

    const realTarget = join(targetDir, "RexCLI-1.0.1");
    await writeFile(realTarget, "#!/bin/sh\necho rex 1.0.1\n", "utf8");
    await chmod(realTarget, 0o755);
    const linkPath = join(binDir, "rex");
    await symlink(realTarget, linkPath);

    const resolved = await resolveRexBin({
      home: join(root, "empty-home"),
      env: { PATH: `${dirCollision}:${binDir}` },
      platform: process.platform,
    });

    expect(resolved).toBe(linkPath);
  });

  it("preserves explicit rexBin setting without probing candidates", async () => {
    const resolved = await resolveRexBin({
      rexBin: "~/custom/Rex",
      home: "/Users/alice",
      env: { PATH: "" },
      platform: "darwin",
      fs: {
        async access() {
          throw new Error("should not probe filesystem for explicit rexBin");
        },
      },
    });

    expect(resolved).toBe("/Users/alice/custom/Rex");
  });
});
