import { describe, expect, it, vi } from "vitest";
import { PiForkScanCache, type PiForkHeader, type PiForkStat } from "../server/harness/pi/forks.js";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const OLD = new Date(NOW - 60_000);

type Entry = { kind: "file" | "dir" | "symlink"; ino: bigint; size: bigint; mtime: Date; header?: PiForkHeader };

function fakeDisk() {
  const entries = new Map<string, Entry>();
  let pathState: "present" | "missing" | "unsafe" = "present";
  const stat = (path: string): PiForkStat => {
    const entry = entries.get(path);
    if (!entry) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    const ns = BigInt(entry.mtime.getTime()) * 1_000_000n;
    return {
      dev: 1n,
      ino: entry.ino,
      size: entry.size,
      mtimeNs: ns,
      ctimeNs: ns,
      mtime: entry.mtime,
      isFile: () => entry.kind === "file",
      isDirectory: () => entry.kind === "dir",
    };
  };
  const deps = {
    lstat: vi.fn(async (path: string) => stat(path)),
    pathState: vi.fn(async () => pathState),
    list: vi.fn(async (dir: string) =>
      [...entries.keys()].filter((path) => path.startsWith(`${dir}/`) && path.endsWith(".jsonl") && entries.get(path)!.kind === "file")),
    readHeader: vi.fn(async (path: string) => entries.get(path)?.header),
    now: () => NOW,
  };
  return {
    entries,
    deps,
    setPathState(state: typeof pathState) {
      pathState = state;
    },
  };
}

const check = () => {};

describe("PiForkScanCache", () => {
  it("reuses an unchanged directory listing and unchanged headers, re-reading only what changed", async () => {
    const disk = fakeDisk();
    disk.entries.set("/s", { kind: "dir", ino: 1n, size: 3n, mtime: OLD });
    disk.entries.set("/s/a.jsonl", { kind: "file", ino: 2n, size: 10n, mtime: OLD, header: { id: "A" } });
    disk.entries.set("/s/b.jsonl", { kind: "file", ino: 3n, size: 10n, mtime: OLD, header: { id: "B", parentSession: "/s/a.jsonl" } });
    const cache = new PiForkScanCache(disk.deps);

    const scan = async () => {
      const out: Array<[string, PiForkHeader | undefined]> = [];
      for (const path of await cache.listJsonl("/s", check)) out.push([path, await cache.header(path)]);
      return out;
    };

    expect(await scan()).toEqual([["/s/a.jsonl", { id: "A" }], ["/s/b.jsonl", { id: "B", parentSession: "/s/a.jsonl" }]]);
    expect(disk.deps.list).toHaveBeenCalledTimes(1);
    expect(disk.deps.readHeader).toHaveBeenCalledTimes(2);

    // Nothing changed: no listing, no header reads; the directory safety check still runs.
    expect(await scan()).toHaveLength(2);
    expect(disk.deps.list).toHaveBeenCalledTimes(1);
    expect(disk.deps.readHeader).toHaveBeenCalledTimes(2);
    expect(disk.deps.pathState).toHaveBeenCalledTimes(2);

    // An append to one file (new size and mtime) re-reads only that header.
    disk.entries.set("/s/a.jsonl", { kind: "file", ino: 2n, size: 20n, mtime: new Date(NOW - 30_000), header: { id: "A" } });
    await scan();
    expect(disk.deps.readHeader).toHaveBeenCalledTimes(3);
    expect(disk.deps.readHeader).toHaveBeenLastCalledWith("/s/a.jsonl");

    // A replacement with the same size and mtime but a new inode is re-read too.
    disk.entries.set("/s/b.jsonl", { kind: "file", ino: 9n, size: 10n, mtime: OLD, header: { id: "B2", parentSession: "/s/a.jsonl" } });
    expect((await scan())[1]).toEqual(["/s/b.jsonl", { id: "B2", parentSession: "/s/a.jsonl" }]);
    expect(disk.deps.readHeader).toHaveBeenCalledTimes(4);

    // A new fork moves the directory mtime: the directory is listed again and only the new header is read.
    disk.entries.set("/s/c.jsonl", { kind: "file", ino: 4n, size: 10n, mtime: OLD, header: { id: "C", parentSession: "/s/a.jsonl" } });
    disk.entries.set("/s", { kind: "dir", ino: 1n, size: 4n, mtime: new Date(NOW - 10_000) });
    expect((await scan()).map(([path]) => path)).toEqual(["/s/a.jsonl", "/s/b.jsonl", "/s/c.jsonl"]);
    expect(disk.deps.list).toHaveBeenCalledTimes(2);
    expect(disk.deps.readHeader).toHaveBeenCalledTimes(5);
  });

  it("never caches a stat inside the racy window", async () => {
    const disk = fakeDisk();
    const fresh = new Date(NOW - 500);
    disk.entries.set("/s", { kind: "dir", ino: 1n, size: 1n, mtime: fresh });
    disk.entries.set("/s/a.jsonl", { kind: "file", ino: 2n, size: 10n, mtime: fresh, header: { id: "A" } });
    const cache = new PiForkScanCache(disk.deps);
    for (let i = 0; i < 3; i++) {
      await cache.listJsonl("/s", check);
      await cache.header("/s/a.jsonl");
    }
    expect(disk.deps.list).toHaveBeenCalledTimes(3);
    expect(disk.deps.readHeader).toHaveBeenCalledTimes(3);
  });

  it("decides presence and file type live and keeps rejecting unsafe roots", async () => {
    const disk = fakeDisk();
    disk.entries.set("/s", { kind: "dir", ino: 1n, size: 1n, mtime: OLD });
    disk.entries.set("/s/a.jsonl", { kind: "file", ino: 2n, size: 10n, mtime: OLD, header: { id: "A", parentSession: "/p.jsonl" } });
    const cache = new PiForkScanCache(disk.deps);
    expect(await cache.header("/s/a.jsonl")).toEqual({ id: "A", parentSession: "/p.jsonl" });

    // Replaced by a symlink (lstat does not follow it): no header, and no read through the link.
    disk.entries.set("/s/a.jsonl", { kind: "symlink", ino: 2n, size: 10n, mtime: OLD, header: { id: "A" } });
    expect(await cache.header("/s/a.jsonl")).toBeUndefined();
    disk.entries.delete("/s/a.jsonl");
    expect(await cache.header("/s/a.jsonl")).toBeUndefined();
    expect(disk.deps.readHeader).toHaveBeenCalledTimes(1);

    // A cached listing is never served for a root that became unsafe or disappeared.
    await cache.listJsonl("/s", check);
    disk.setPathState("unsafe");
    await expect(cache.listJsonl("/s", check)).rejects.toThrow("Unsafe Pi session root");
    disk.setPathState("missing");
    expect(await cache.listJsonl("/s", check)).toEqual([]);
  });

  it("caches an unreadable header as absent until the file changes", async () => {
    const disk = fakeDisk();
    disk.entries.set("/s/garbage.jsonl", { kind: "file", ino: 2n, size: 3n, mtime: OLD });
    const cache = new PiForkScanCache(disk.deps);
    expect(await cache.header("/s/garbage.jsonl")).toBeUndefined();
    expect(await cache.header("/s/garbage.jsonl")).toBeUndefined();
    expect(disk.deps.readHeader).toHaveBeenCalledTimes(1);
    disk.entries.set("/s/garbage.jsonl", { kind: "file", ino: 2n, size: 40n, mtime: OLD, header: { id: "G", parentSession: "/p.jsonl" } });
    expect(await cache.header("/s/garbage.jsonl")).toEqual({ id: "G", parentSession: "/p.jsonl" });
  });

  it("stops the scan when the budget check throws", async () => {
    const disk = fakeDisk();
    disk.entries.set("/s", { kind: "dir", ino: 1n, size: 1n, mtime: OLD });
    const cache = new PiForkScanCache(disk.deps);
    await expect(cache.listJsonl("/s", () => { throw new Error("budget"); })).rejects.toThrow("budget");
    expect(disk.deps.pathState).not.toHaveBeenCalled();
  });
});
