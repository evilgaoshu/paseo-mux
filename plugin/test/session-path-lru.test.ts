import { basename, dirname } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LruCache } from "../server/lru.js";

type Node = "file" | "dir" | "symlink";
/** Virtual filesystem under `/vfs/`: the path lookups run against it, so these tests never touch the real disk. */
const vfs = vi.hoisted(() => ({
  nodes: new Map<string, "file" | "dir" | "symlink">(),
  calls: { readdir: 0, opendir: 0, lstat: 0 },
}));

function enoent(path: string): Error {
  return Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
}

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const children = (dir: string) => {
    if (vfs.nodes.get(dir) !== "dir") throw enoent(dir);
    const prefix = `${dir}/`;
    return [...vfs.nodes.keys()]
      .filter((path) => path.startsWith(prefix) && !path.slice(prefix.length).includes("/"))
      .map((path) => path.slice(prefix.length));
  };
  return {
    ...actual,
    readdir: (async (dir: string, ...rest: unknown[]) => {
      if (!dir.startsWith("/vfs/")) return (actual.readdir as (...args: unknown[]) => unknown)(dir, ...rest);
      vfs.calls.readdir++;
      return children(dir);
    }) as unknown as typeof actual.readdir,
    opendir: (async (dir: string, ...rest: unknown[]) => {
      if (!dir.startsWith("/vfs/")) return (actual.opendir as (...args: unknown[]) => unknown)(dir, ...rest);
      vfs.calls.opendir++;
      const names = children(dir);
      return (async function* () {
        for (const name of names) {
          const kind = vfs.nodes.get(`${dir}/${name}`);
          yield { name, isDirectory: () => kind === "dir", isFile: () => kind === "file" };
        }
      })();
    }) as unknown as typeof actual.opendir,
    lstat: (async (path: string, ...rest: unknown[]) => {
      if (!path.startsWith("/vfs/")) return (actual.lstat as (...args: unknown[]) => unknown)(path, ...rest);
      vfs.calls.lstat++;
      const kind = vfs.nodes.get(path);
      if (!kind) throw enoent(path);
      return { isFile: () => kind === "file", isDirectory: () => kind === "dir", isSymbolicLink: () => kind === "symlink" };
    }) as unknown as typeof actual.lstat,
    realpath: (async (path: string, ...rest: unknown[]) => {
      if (!path.startsWith("/vfs/")) return (actual.realpath as (...args: unknown[]) => unknown)(path, ...rest);
      if (!vfs.nodes.has(path)) throw enoent(path);
      return path;
    }) as unknown as typeof actual.realpath,
  };
});

const { clearCodexRolloutPathCache, findCodexRolloutFile } = await import("../server/harness/codex/paths.js");
const { clearClaudeProjectScanCache, resolveClaudeSessionFile } = await import("../server/harness/claude/paths.js");

function add(path: string, kind: Node): void {
  for (let dir = dirname(path); dir !== "/" && !vfs.nodes.has(dir); dir = dirname(dir)) vfs.nodes.set(dir, "dir");
  vfs.nodes.set(path, kind);
}

function resetCalls(): void {
  vfs.calls.readdir = 0;
  vfs.calls.opendir = 0;
  vfs.calls.lstat = 0;
}

beforeEach(() => {
  vfs.nodes.clear();
  resetCalls();
  clearCodexRolloutPathCache();
  clearClaudeProjectScanCache();
});

describe("LruCache", () => {
  it("evicts the least recently used entry beyond its capacity", () => {
    const lru = new LruCache<string, number>(2);
    lru.set("a", 1);
    lru.set("b", 2);
    expect(lru.get("a")).toBe(1);
    lru.set("c", 3);
    expect(lru.size).toBe(2);
    expect(lru.get("b")).toBeUndefined();
    expect(lru.get("a")).toBe(1);
    expect(lru.get("c")).toBe(3);
    expect(() => new LruCache(0)).toThrow();
  });
});

describe("Codex rollout path cache", () => {
  const home = "/vfs/codex-home";
  const ctx = { home, env: { CODEX_HOME: home } };
  const id = "01a236f5-d757-7942-b0d8-da27ca53d755";
  const rollout = `${home}/sessions/2026/11/03/rollout-2026-11-03T09-00-00-${id}.jsonl`;

  function seed(): void {
    for (const day of ["01", "02", "03", "04", "05"]) add(`${home}/sessions/2026/11/${day}`, "dir");
    for (const day of ["01", "02", "03", "04", "05", "06", "07", "08"]) add(`${home}/sessions/2026/12/${day}`, "dir");
    add(rollout, "file");
  }

  it("re-verifies a remembered hit with one lstat instead of rescanning the dated directories", async () => {
    seed();
    expect(await findCodexRolloutFile(id, ctx)).toBe(rollout);
    expect(vfs.calls.readdir).toBeGreaterThan(10);
    resetCalls();
    expect(await findCodexRolloutFile(id, ctx)).toBe(rollout);
    expect(vfs.calls.readdir).toBe(0);
    expect(vfs.calls.lstat).toBe(1);
  });

  it("falls back to the full scan when the remembered rollout moved, vanished, or became a symlink", async () => {
    seed();
    expect(await findCodexRolloutFile(id, ctx)).toBe(rollout);
    // Archived: the dated file is gone, the scan finds the archived copy.
    vfs.nodes.delete(rollout);
    const archived = `${home}/archived_sessions/rollout-2026-11-03T09-00-00-${id}.jsonl`;
    add(archived, "file");
    resetCalls();
    expect(await findCodexRolloutFile(id, ctx)).toBe(archived);
    expect(vfs.calls.readdir).toBeGreaterThan(10);
    // A symlink is never accepted, cached or not.
    vfs.nodes.set(archived, "symlink");
    expect(await findCodexRolloutFile(id, ctx)).toBeNull();
    vfs.nodes.delete(archived);
    expect(await findCodexRolloutFile(id, ctx)).toBeNull();
  });

  it("keys hits by CODEX_HOME and never caches a miss", async () => {
    seed();
    const other = { home, env: { CODEX_HOME: "/vfs/other-codex" } };
    expect(await findCodexRolloutFile(id, other)).toBeNull();
    expect(await findCodexRolloutFile(id, ctx)).toBe(rollout);
    resetCalls();
    expect(await findCodexRolloutFile(id, other)).toBeNull();
    expect(vfs.calls.readdir).toBeGreaterThan(0);
  });
});

describe("Claude project-scan path cache", () => {
  const home = "/vfs/home";
  const projects = `${home}/.claude/projects`;
  const id = "11111111-2222-3333-4444-555555555555";
  const cwd = "/vfs/work/drifted";
  const ctx = { cwd, home, env: {} };
  const transcript = `${projects}/-vfs-work-original/${id}.jsonl`;

  function seed(): void {
    add(cwd, "dir");
    for (const name of ["-a", "-b", "-c", "-d"]) add(`${projects}/${name}`, "dir");
    add(transcript, "file");
  }

  it("re-verifies a remembered scan hit instead of opening the projects directory again", async () => {
    seed();
    expect(await resolveClaudeSessionFile({ kind: "id", value: id }, ctx)).toBe(transcript);
    expect(vfs.calls.opendir).toBe(1);
    resetCalls();
    expect(await resolveClaudeSessionFile({ kind: "id", value: id }, ctx)).toBe(transcript);
    expect(vfs.calls.opendir).toBe(0);
  });

  it("still prefers the primary encoded-cwd transcript over a remembered scan hit", async () => {
    seed();
    expect(await resolveClaudeSessionFile({ kind: "id", value: id }, ctx)).toBe(transcript);
    const primary = `${projects}/-vfs-work-drifted/${id}.jsonl`;
    add(primary, "file");
    expect(await resolveClaudeSessionFile({ kind: "id", value: id }, ctx)).toBe(primary);
  });

  it("rescans when the remembered transcript vanished or its project directory became a symlink", async () => {
    seed();
    expect(await resolveClaudeSessionFile({ kind: "id", value: id }, ctx)).toBe(transcript);
    const projectDir = dirname(transcript);
    vfs.nodes.set(projectDir, "symlink");
    resetCalls();
    expect(await resolveClaudeSessionFile({ kind: "id", value: id }, ctx)).toBeNull();
    expect(vfs.calls.opendir).toBe(1);

    vfs.nodes.set(projectDir, "dir");
    expect(await resolveClaudeSessionFile({ kind: "id", value: id }, ctx)).toBe(transcript);
    vfs.nodes.delete(transcript);
    const moved = `${projects}/-c/${basename(transcript)}`;
    add(moved, "file");
    resetCalls();
    expect(await resolveClaudeSessionFile({ kind: "id", value: id }, ctx)).toBe(moved);
    expect(vfs.calls.opendir).toBe(1);
  });
});
