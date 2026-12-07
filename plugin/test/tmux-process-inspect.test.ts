import { describe, expect, it } from "vitest";
import { createTmuxProcessInspector, type ProcessInspectDeps, type TmuxPaneSeed } from "../server/tmux/process.js";

/** `/proc/<pid>/stat` line: pid (comm) state ppid pgrp session tty_nr tpgid ... */
const stat = (pid: number, comm: string, pgrp: number, tpgid: number) => `${pid} (${comm}) S 1 ${pgrp} ${pgrp} 34816 ${tpgid} 0 0`;

function fakeProc(initial: Record<number, { comm: string; pgrp: number; tpgid?: number; argv: string[] }>) {
  const procs = new Map(Object.entries(initial).map(([pid, p]) => [Number(pid), p]));
  const counters = { readdir: 0, statReads: 0, ps: 0 };
  let clock = 0;
  const deps: Partial<ProcessInspectDeps> = {
    platform: "linux",
    now: () => clock,
    readdir: async () => {
      counters.readdir += 1;
      return [...procs.keys()].map(String).concat(["self", "sys"]);
    },
    readFile: async (path) => {
      const m = /^\/proc\/(\d+)\/(stat|cmdline)$/.exec(path);
      const proc = m ? procs.get(Number(m[1])) : undefined;
      if (!m || !proc) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      if (m[2] === "stat") {
        counters.statReads += 1;
        return stat(Number(m[1]), proc.comm, proc.pgrp, proc.tpgid ?? -1);
      }
      return proc.argv.join("\0") + "\0";
    },
    readlink: async () => "/repo",
    execFile: async () => {
      counters.ps += 1;
      return { stdout: "  300   300 S+   claude claude --resume\n" };
    },
  };
  return { procs, counters, deps, tick: (ms: number) => (clock += ms) };
}

const seed = (paneId: string, panePid: number): TmuxPaneSeed => ({
  paneId,
  panePid,
  paneTty: "/dev/pts/3",
  paneCurrentCommand: "zsh",
  paneCurrentPath: "/repo",
});

describe("createTmuxProcessInspector (linux)", () => {
  it("shares one /proc scan across panes inspected within the TTL", async () => {
    const env = fakeProc({
      100: { comm: "zsh", pgrp: 100, tpgid: 105, argv: ["-zsh"] },
      105: { comm: "claude", pgrp: 105, argv: ["claude"] },
      200: { comm: "zsh", pgrp: 200, tpgid: 205, argv: ["-zsh"] },
      205: { comm: "codex", pgrp: 205, argv: ["codex"] },
      206: { comm: "node", pgrp: 205, argv: ["node", "codex.js"] },
    });
    const inspect = createTmuxProcessInspector(env.deps);
    const [a, b] = await Promise.all([inspect(seed("%1", 100)), inspect(seed("%2", 200))]);
    expect(env.counters.readdir).toBe(1);
    expect(a.foreground_process_group_id).toBe(105);
    expect(a.foreground_processes.map((p) => p.name)).toEqual(["claude"]);
    expect(b.foreground_processes.map((p) => p.pid)).toEqual([205, 206]);

    env.tick(10_000);
    await inspect(seed("%1", 100));
    expect(env.counters.readdir).toBe(2);
  });

  it("rescans when the live foreground group is missing from a cached table", async () => {
    const env = fakeProc({
      100: { comm: "zsh", pgrp: 100, tpgid: 100, argv: ["-zsh"] },
    });
    const inspect = createTmuxProcessInspector(env.deps);
    expect((await inspect(seed("%1", 100))).foreground_processes.map((p) => p.name)).toEqual(["zsh"]);
    // claude starts in the pane right after the scan
    env.procs.set(110, { comm: "claude", pgrp: 110, argv: ["claude"] });
    env.procs.get(100)!.tpgid = 110;
    const next = await inspect(seed("%1", 100));
    expect(next.foreground_processes.map((p) => p.name)).toEqual(["claude"]);
    expect(env.counters.readdir).toBe(2);
  });

  it("falls back to ps instead of trusting a scan that hit its deadline", async () => {
    const env = fakeProc({
      100: { comm: "zsh", pgrp: 100, tpgid: 300, argv: ["-zsh"] },
      300: { comm: "claude", pgrp: 300, argv: ["claude"] },
    });
    let clock = 0;
    const inspect = createTmuxProcessInspector({
      ...env.deps,
      now: () => (clock += 5_000), // every check is 5 s later: the 2 s scan deadline trips immediately
    });
    const info = await inspect(seed("%1", 100));
    expect(env.counters.ps).toBeGreaterThan(0);
    expect(info.foreground_process_group_id).toBe(300);
    expect(info.foreground_processes[0]).toMatchObject({ pid: 300, name: "claude" });
  });
});
