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

describe("fresh inspection for pre-write checks (#154)", () => {
  it("linux: { fresh: true } never reuses a /proc table scanned before the call", async () => {
    const env = fakeProc({
      100: { comm: "zsh", pgrp: 100, tpgid: 105, argv: ["-zsh"] },
      105: { comm: "claude", pgrp: 105, argv: ["claude"] },
    });
    const inspect = createTmuxProcessInspector(env.deps);
    await inspect(seed("%1", 100));
    expect(env.counters.readdir).toBe(1);
    env.tick(100);
    await inspect(seed("%1", 100));
    expect(env.counters.readdir).toBe(1);
    await inspect(seed("%1", 100), { fresh: true });
    expect(env.counters.readdir).toBe(2);
  });

  it("darwin: a cached ps table still shows an exited agent; { fresh: true } rescans and sees the shell", async () => {
    let clock = 5_000;
    const lstart = "Thu Oct 30 22:13:44 2026";
    let psCalls = 0;
    let tableOut = [
      `  100     1   100   105 Ss   s000     01:00 ${lstart}      zsh -zsh`,
      `  105   100   105   105 S+   s000     00:30 ${lstart}   claude claude`,
    ].join("\n");
    const inspect = createTmuxProcessInspector({
      platform: "darwin",
      now: () => clock,
      execFile: async () => {
        psCalls += 1;
        return { stdout: tableOut };
      },
    });
    const darwinSeed: TmuxPaneSeed = { ...seed("%1", 100), paneTty: "/dev/ttys000" };
    expect((await inspect(darwinSeed)).foreground_process_group_id).toBe(105);
    expect(psCalls).toBe(1);

    // Claude exits within the TTL: the shell takes the terminal back.
    clock += 100;
    tableOut = `  100     1   100   100 Ss+  s000     01:00 ${lstart}      zsh -zsh\n`;

    // Polling may reuse the shared table (and still sees the dead agent)...
    expect((await inspect(darwinSeed)).foreground_processes[0]?.name).toBe("claude");
    expect(psCalls).toBe(1);

    // ...but a pre-write check never does.
    const live = await inspect(darwinSeed, { fresh: true });
    expect(psCalls).toBe(2);
    expect(live.foreground_process_group_id).toBe(100);
    expect(live.foreground_processes[0]?.name).toBe("zsh");
  });

  it("darwin: { fresh: true } does not join a shared scan that started before the call", async () => {
    let clock = 5_000;
    const lstart = "Thu Oct 30 22:13:44 2026";
    const pending: Array<(out: string) => void> = [];
    const inspect = createTmuxProcessInspector({
      platform: "darwin",
      now: () => clock,
      execFile: () => new Promise((resolve) => pending.push((stdout) => resolve({ stdout }))),
    });
    const darwinSeed: TmuxPaneSeed = { ...seed("%1", 100), paneTty: "/dev/ttys000" };
    const polled = inspect(darwinSeed);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pending).toHaveLength(1);

    clock += 10;
    const live = inspect(darwinSeed, { fresh: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pending).toHaveLength(2);

    pending[0]!(`  100     1   100   105 Ss   s000     01:00 ${lstart}      zsh -zsh\n  105   100   105   105 S+   s000     00:30 ${lstart}   claude claude\n`);
    pending[1]!(`  100     1   100   100 Ss+  s000     01:00 ${lstart}      zsh -zsh\n`);
    expect((await polled).foreground_processes[0]?.name).toBe("claude");
    expect((await live).foreground_processes[0]?.name).toBe("zsh");
  });
});

interface FakeSubtreeProc {
  comm: string;
  pgrp: number;
  tpgid?: number;
  argv: string[];
  /** Children per thread ID (`tid -> child pids`). Defaults to main thread `{ [pid]: [] }`. */
  threads?: Record<number, number[]>;
  /** Optional errno to throw when reading `/proc/<pid>/task/<pid>/children`. */
  childrenErrorCode?: string;
}

function fakeLinuxSubtreeProc(initial: Record<number, FakeSubtreeProc>) {
  const procs = new Map(Object.entries(initial).map(([pid, p]) => [Number(pid), p]));
  const counters = { readdirProc: 0, readdirTask: 0, statReads: 0, childrenReads: 0, ps: 0 };
  let clock = 0;
  const deps: Partial<ProcessInspectDeps> = {
    platform: "linux",
    now: () => clock,
    readdir: async (path) => {
      if (path === "/proc") {
        counters.readdirProc += 1;
        return [...procs.keys()].map(String).concat(["self", "sys"]);
      }
      const taskMatch = /^\/proc\/(\d+)\/task$/.exec(path);
      if (taskMatch) {
        const pid = Number(taskMatch[1]);
        const proc = procs.get(pid);
        if (!proc) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        counters.readdirTask += 1;
        const tids = proc.threads ? Object.keys(proc.threads) : [String(pid)];
        return tids;
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    readFile: async (path) => {
      const mStat = /^\/proc\/(\d+)\/(stat|cmdline)$/.exec(path);
      if (mStat) {
        const pid = Number(mStat[1]);
        const proc = procs.get(pid);
        if (!proc) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        if (mStat[2] === "stat") {
          counters.statReads += 1;
          return stat(pid, proc.comm, proc.pgrp, proc.tpgid ?? -1);
        }
        return proc.argv.join("\0") + "\0";
      }
      const mChild = /^\/proc\/(\d+)\/task\/(\d+)\/children$/.exec(path);
      if (mChild) {
        const pid = Number(mChild[1]);
        const tid = Number(mChild[2]);
        const proc = procs.get(pid);
        if (!proc) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        if (proc.childrenErrorCode) {
          throw Object.assign(new Error(proc.childrenErrorCode), { code: proc.childrenErrorCode });
        }
        counters.childrenReads += 1;
        const list = proc.threads ? (proc.threads[tid] ?? []) : [];
        return list.join(" ");
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    readlink: async () => "/repo",
    execFile: async () => {
      counters.ps += 1;
      return { stdout: "" };
    },
  };
  return { procs, counters, deps, tick: (ms: number) => (clock += ms) };
}

describe("linux targeted /proc subtree probing (#154)", () => {
  it("reads O(subtree) /proc entries instead of scanning 2000 unrelated PIDs, for both polling and { fresh: true }", async () => {
    const initial: Record<number, FakeSubtreeProc> = {
      100: { comm: "zsh", pgrp: 100, tpgid: 200, argv: ["-zsh"], threads: { 100: [200] } },
      200: { comm: "claude (v2) )", pgrp: 200, tpgid: 200, argv: ["claude", "--resume", "abc"], threads: { 200: [201] } },
      201: { comm: "node", pgrp: 200, tpgid: 200, argv: ["node", "worker.js"], threads: { 201: [] } },
    };
    for (let pid = 1000; pid < 3000; pid++) {
      initial[pid] = { comm: `bg${pid}`, pgrp: pid, tpgid: -1, argv: [`bg${pid}`] };
    }
    const env = fakeLinuxSubtreeProc(initial);
    const inspect = createTmuxProcessInspector(env.deps);

    const polled = await inspect(seed("%1", 100));
    expect(env.counters.readdirProc).toBe(0);
    expect(env.counters.statReads).toBe(3); // only 100, 200, 201 (not 2000 background PIDs)
    expect(polled.foreground_process_group_id).toBe(200);
    expect(polled.foreground_processes.map((p) => ({ pid: p.pid, name: p.name }))).toEqual([
      { pid: 200, name: "claude (v2) )" },
      { pid: 201, name: "node" },
    ]);

    // When claude exits and shell takes foreground back, { fresh: true } immediately sees zsh in 1 stat read.
    env.procs.delete(200);
    env.procs.delete(201);
    env.procs.get(100)!.tpgid = 100;
    env.procs.get(100)!.threads = { 100: [] };
    env.counters.statReads = 0;

    const live = await inspect(seed("%1", 100), { fresh: true });
    expect(env.counters.readdirProc).toBe(0);
    expect(env.counters.statReads).toBe(1);
    expect(live.foreground_process_group_id).toBe(100);
    expect(live.foreground_processes.map((p) => p.name)).toEqual(["zsh"]);
  });

  it("discovers children spawned by non-main threads via /proc/<pid>/task/<tid>/children", async () => {
    const env = fakeLinuxSubtreeProc({
      100: { comm: "zsh", pgrp: 100, tpgid: 200, argv: ["-zsh"], threads: { 100: [200] } },
      200: { comm: "claude", pgrp: 200, tpgid: 200, argv: ["claude"], threads: { 200: [], 205: [206] } },
      206: { comm: "helper", pgrp: 200, tpgid: 200, argv: ["helper"], threads: { 206: [] } },
    });
    const inspect = createTmuxProcessInspector(env.deps);
    const info = await inspect(seed("%1", 100));
    expect(env.counters.readdirProc).toBe(0);
    expect(info.foreground_processes.map((p) => p.pid)).toEqual([200, 206]);
  });

  it("handles exited foreground group leader: finds surviving child in subtree without /proc scan, and falls back when reparented", async () => {
    // Case A: group leader 200 exited, surviving child 201 (pgrp 200) is still under pane shell 100.
    const envDirect = fakeLinuxSubtreeProc({
      100: { comm: "zsh", pgrp: 100, tpgid: 200, argv: ["-zsh"], threads: { 100: [201] } },
      201: { comm: "claude", pgrp: 200, tpgid: 200, argv: ["claude"], threads: { 201: [] } },
    });
    const directInfo = await createTmuxProcessInspector(envDirect.deps)(seed("%1", 100));
    expect(envDirect.counters.readdirProc).toBe(0);
    expect(directInfo.foreground_process_group_id).toBe(200);
    expect(directInfo.foreground_processes.map((p) => p.pid)).toEqual([201]);

    // Case B: group leader 200 exited and surviving child 201 (pgrp 200) was reparented to init (PID 1).
    const envOrphan = fakeLinuxSubtreeProc({
      100: { comm: "zsh", pgrp: 100, tpgid: 200, argv: ["-zsh"], threads: { 100: [] } },
      201: { comm: "claude", pgrp: 200, tpgid: 200, argv: ["claude"], threads: { 201: [] } },
    });
    const orphanInfo = await createTmuxProcessInspector(envOrphan.deps)(seed("%1", 100));
    expect(envOrphan.counters.readdirProc).toBe(1); // fell back to full /proc scan
    expect(orphanInfo.foreground_process_group_id).toBe(200);
    expect(orphanInfo.foreground_processes.map((p) => p.pid)).toEqual([201]);
  });

  it("finds a reparented live group leader and its descendants via direct fgPgid seeding without /proc scan", async () => {
    const env = fakeLinuxSubtreeProc({
      100: { comm: "zsh", pgrp: 100, tpgid: 500, argv: ["-zsh"], threads: { 100: [] } },
      500: { comm: "claude", pgrp: 500, tpgid: 500, argv: ["claude"], threads: { 500: [501] } },
      501: { comm: "node", pgrp: 500, tpgid: 500, argv: ["node"], threads: { 501: [] } },
    });
    const info = await createTmuxProcessInspector(env.deps)(seed("%1", 100));
    expect(env.counters.readdirProc).toBe(0);
    expect(info.foreground_processes.map((p) => p.pid)).toEqual([500, 501]);
  });

  it("falls back to full /proc scan when a descendant's task/children fails with EACCES (e.g. sudo)", async () => {
    const env = fakeLinuxSubtreeProc({
      100: { comm: "zsh", pgrp: 100, tpgid: 200, argv: ["-zsh"], threads: { 100: [200] } },
      200: { comm: "sudo", pgrp: 200, tpgid: 200, argv: ["sudo", "claude"], childrenErrorCode: "EACCES" },
      201: { comm: "claude", pgrp: 200, tpgid: 200, argv: ["claude"] },
    });
    const info = await createTmuxProcessInspector(env.deps)(seed("%1", 100));
    expect(env.counters.readdirProc).toBe(1);
    expect(info.foreground_processes.map((p) => p.pid)).toEqual([200, 201]);
  });
});
