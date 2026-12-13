import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { processInstanceId, type ProcessIdentityDeps } from "../server/backend/process-instance.js";
import {
  readLocalBlockingSubprocess,
  setDefaultBlockingSubprocessReader,
} from "../server/backend/blocking-subprocess.js";
import {
  extractAgentRootPid,
  findLongestRunningDescendant,
  formatSubprocessCommand,
} from "../server/backend/blocking-subprocess-tree.js";
import {
  canonicalTtyDevicePath,
  parsePsEtime,
  parsePsTableOutput,
  PS_TABLE_ARGS,
  PsTableCache,
  resolveLocalProcessTty,
  sharedPsTableCache,
  type PsProcessNode,
  type PsTableCacheLike,
} from "../server/backend/ps-table-cache.js";
import { defaultResolveTty } from "../server/herdr-core/parse.js";
import { defaultReadProcArgv, defaultReadProcTty } from "../server/rex/transport.js";
import { COMPANION_SHA256 } from "../server/harness/pi/companion-hash.js";
import { inspectPiInput, type PiInputDeps } from "../server/harness/pi/input.js";
import { createTmuxProcessInspector, parseLinuxProcStat } from "../server/tmux/process.js";
import { cleanupPi, REF, startPi, tempBase } from "./pi-fake.js";

afterEach(async () => {
  setDefaultBlockingSubprocessReader(null);
  await cleanupPi();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Fake pids in these tables do not exist on the test host; stand in for `kill(pid, 0)`. */
const alive = () => true;

function psRow(
  pid: number,
  lstart: string,
  opts: {
    ppid?: number;
    pgid?: number;
    tpgid?: number;
    stat?: string;
    tty?: string;
    etime?: string;
    ucomm?: string;
    args?: string;
  } = {},
): string {
  const ppid = opts.ppid ?? 1;
  const pgid = opts.pgid ?? pid;
  const tpgid = opts.tpgid ?? pgid;
  const stat = opts.stat ?? "S+";
  const tty = opts.tty ?? "s000";
  const etime = opts.etime ?? "01:00";
  const ucomm = opts.ucomm ?? "pi";
  const args = opts.args ?? `${ucomm} --mode tui`;
  return `${String(pid).padStart(5)} ${String(ppid).padStart(5)} ${String(pgid).padStart(5)} ${String(tpgid).padStart(5)} ${stat.padEnd(4)} ${tty.padEnd(7)} ${etime.padStart(11)} ${lstart} ${ucomm.padEnd(16)}   ${args}`;
}

describe("parsePsTableOutput lstart, ppid, and etime parsing", () => {
  it("parses two-digit and space-padded single-digit days, ppid, etime, preserves args with spaces, and allows empty args", () => {
    const stdout = [
      "  105   100   105   105 S+   s000          02:15 Thu Oct  3 22:13:44 2026   claude     /Users/x/Library/Application Support/foo/bin/claude --resume abc",
      "  205   200   205   205 S+   s001       01:02:03 Thu Oct 30 08:05:09 2026    codex     codex --model gpt-5",
      "  305     1   305   305 S+   s002              - Sat Nov  7 03:04:05 2026      zsh    ",
      "    1     0     1     0 Ss   ??       2-03:04:05 Thu Nov 12 21:50:59 2026  launchd     /sbin/launchd",
      "  910   105   910     0 S    ?             00:45 Thu Nov 12 21:51:00 2026    cargo     cargo test --workspace",
    ].join("\n");

    const table = parsePsTableOutput(stdout, 1_000);
    expect(table.at).toBe(1_000);

    const claude = table.byPid.get(105)!;
    expect(claude.ppid).toBe(100);
    expect(claude.elapsedSec).toBe(135);
    expect(claude.lstart).toBe("Thu Oct  3 22:13:44 2026");
    expect(table.lstartByPid.get(105)).toBe("Thu Oct  3 22:13:44 2026");
    expect(claude.process.name).toBe("claude");
    expect(claude.process.cmdline).toBe("/Users/x/Library/Application Support/foo/bin/claude --resume abc");
    expect(claude.process.argv?.slice(-2)).toEqual(["--resume", "abc"]);

    const codex = table.byPid.get(205)!;
    expect(codex.ppid).toBe(200);
    expect(codex.elapsedSec).toBe(3723);
    expect(codex.lstart).toBe("Thu Oct 30 08:05:09 2026");
    expect(codex.process.argv).toEqual(["codex", "--model", "gpt-5"]);

    const zsh = table.byPid.get(305)!;
    expect(zsh.ppid).toBe(1);
    expect(zsh.elapsedSec).toBeNull();
    expect(zsh.lstart).toBe("Sat Nov  7 03:04:05 2026");
    expect(zsh.process.argv).toEqual(["zsh"]);
    expect(zsh.process.cmdline).toBe("zsh");

    // Detached (`??`/`?`) processes are excluded from tmux pane indices (`byPid`/`byTty`) but kept in `lstartByPid`, `allByPid`, and `childrenByPpid`.
    expect(table.byPid.has(1)).toBe(false);
    expect(table.byPid.has(910)).toBe(false);
    expect(table.lstartByPid.get(1)).toBe("Thu Nov 12 21:50:59 2026");
    expect(table.allByPid.get(1)).toMatchObject({ pid: 1, ppid: 0, elapsedSec: 183_845, comm: "launchd" });
    expect(table.allByPid.get(910)).toMatchObject({ pid: 910, ppid: 105, elapsedSec: 45, comm: "cargo" });
    expect(table.childrenByPpid.get(105)?.map((n) => n.pid)).toEqual([910]);
  });

  it("never takes an identity from a missing, placeholder, or invalid lstart, nor from a date inside args", () => {
    const stdout = [
      // Placeholder `?`: kept for pane inspection, never for identity.
      "  101     1   101   101 S+   s000          00:10 ?                          claude   claude --resume abc",
      // Placeholder `-` followed by a valid-looking date inside args: the date is args, not lstart.
      "  102     1   102   102 S+   s000          00:20 -                          echo     echo Thu Oct 30 22:13:44 2026",
      // Missing year
      "  103     1   103   103 S+   s000          00:10 Thu Oct 30 22:13:44        claude   claude",
      // Non-C locale month
      "  104     1   104   104 S+   s000          00:10 Thu Okt 30 22:13:44 2026   claude   claude",
      // Single-digit day missing space padding
      "  105     1   105   105 S+   s000          00:10 Thu Oct 3 22:13:44 2026    claude   claude",
      // Missing lstart column entirely, even when args contain a date
      "  106     1   106   106 S+   s000          00:10 claude   claude --date Thu Oct 30 22:13:44 2026",
      // Trailing characters glued to year
      "  107     1   107   107 S+   s000          00:10 Thu Oct 30 22:13:44 2026x  claude   claude",
      // Valid control line with `?` etime
      "  200     1   200   200 S+   s000              ? Thu Oct  3 22:13:44 2026   pi       pi --mode tui",
    ].join("\n");

    const table = parsePsTableOutput(stdout);
    for (const badPid of [101, 102, 103, 104, 105, 106, 107]) {
      expect(table.lstartByPid.has(badPid), `pid ${badPid} should not be in lstartByPid`).toBe(false);
    }
    expect(table.byPid.get(101)?.lstart).toBeNull();
    expect(table.byPid.get(101)?.elapsedSec).toBe(10);
    expect(table.byPid.get(101)?.process.argv).toEqual(["claude", "--resume", "abc"]);
    expect(table.byPid.get(102)?.process.cmdline).toBe("echo Thu Oct 30 22:13:44 2026");
    for (const droppedPid of [103, 104, 105, 106, 107]) {
      expect(table.byPid.has(droppedPid), `pid ${droppedPid} should not be in byPid`).toBe(false);
    }
    expect(table.byPid.get(200)?.lstart).toBe("Thu Oct  3 22:13:44 2026");
    expect(table.byPid.get(200)?.elapsedSec).toBeNull();
    expect(table.lstartByPid.get(200)).toBe("Thu Oct  3 22:13:44 2026");
  });

  it("keeps a process whose ucomm contains a space in the pane indices and the identity table", () => {
    const lstart = "Thu Oct 30 22:13:44 2026";
    const stdout = [
      `  700     1   700   700 Ss+  s000          05:00 ${lstart}   zsh            -zsh`,
      `  710     1   710   710 S+   s001       01:02:03 ${lstart}   Code Helper    /Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper.app/Contents/MacOS/Code Helper --type=utility`,
    ].join("\n");
    const table = parsePsTableOutput(stdout);
    expect(table.lstartByPid.get(710)).toBe(lstart);
    expect(table.byPid.get(710)?.elapsedSec).toBe(3723);
    expect(table.byPgrp.get(710)?.map((entry) => entry.pid)).toEqual([710]);
    expect(table.byTty.get("s001")?.map((entry) => entry.pid)).toEqual([710]);
  });

  it("parses Linux procps ps output with pts/N and ? ttys", () => {
    const lstart = "Fri Dec 11 10:20:30 2026";
    const stdout = [
      ` 1000     1  1000  1001 Ss   pts/2         10:00 ${lstart} bash            -bash`,
      ` 1001  1000  1001  1001 S+   pts/2         03:10 ${lstart} node            node /usr/local/bin/claude`,
      ` 1002  1001  1002  1001 S    ?             01:30 ${lstart} pytest          python3 -m pytest tests/foo.py`,
    ].join("\n");
    const table = parsePsTableOutput(stdout);
    expect(table.byPid.get(1001)?.ttyKey).toBe("pts/2");
    expect(table.byPid.has(1002)).toBe(false);
    expect(table.childrenByPpid.get(1001)?.[0]).toMatchObject({
      pid: 1002,
      ppid: 1001,
      elapsedSec: 90,
      comm: "pytest",
    });
  });
});

describe("parsePsEtime", () => {
  it("parses mm:ss, hh:mm:ss, and dd-hh:mm:ss and rejects placeholders or malformed values", () => {
    expect(parsePsEtime("00:00")).toBe(0);
    expect(parsePsEtime("00:05")).toBe(5);
    expect(parsePsEtime("5:09")).toBe(309);
    expect(parsePsEtime("59:59")).toBe(3599);
    expect(parsePsEtime("01:02:03")).toBe(3723);
    expect(parsePsEtime("23:59:59")).toBe(86399);
    expect(parsePsEtime("1-00:00:00")).toBe(86400);
    expect(parsePsEtime("29-18:41:13")).toBe(29 * 86400 + 18 * 3600 + 41 * 60 + 13);

    expect(parsePsEtime("-")).toBeNull();
    expect(parsePsEtime("?")).toBeNull();
    expect(parsePsEtime("")).toBeNull();
    expect(parsePsEtime("   ")).toBeNull();
    expect(parsePsEtime("12:60")).toBeNull();
    expect(parsePsEtime("01:60:00")).toBeNull();
    expect(parsePsEtime("1-24:00:00")).toBeNull();
    expect(parsePsEtime("1-02:03")).toBeNull();
    expect(parsePsEtime("-01:00")).toBeNull();
    expect(parsePsEtime("not-a-time")).toBeNull();
  });
});

describe("shared PsTableCache reuse across tmux inspector and processInstanceId", () => {
  it("shares a single macOS ps -ax -ww scan between tmux pane inspection and processInstanceId within 500ms", async () => {
    let clock = 10_000;
    const psCalls: string[][] = [];
    const lstart = "Thu Oct  3 22:13:44 2026";
    const stdout = [
      psRow(100, lstart, { pgid: 100, tpgid: 105, stat: "Ss", tty: "s000", ucomm: "zsh", args: "-zsh" }),
      psRow(105, lstart, { pgid: 105, tpgid: 105, stat: "S+", tty: "s000", ucomm: "claude", args: "claude --resume sess-1" }),
      psRow(900, "Thu Oct 30 09:00:00 2026", { pgid: 900, tpgid: 0, stat: "Ss", tty: "??", ucomm: "node", args: "node daemon.js" }),
    ].join("\n");

    const cache = new PsTableCache({
      now: () => clock,
      execFile: async (_file, args) => {
        psCalls.push(args);
        return { stdout };
      },
    });
    const inspect = createTmuxProcessInspector({ platform: "darwin", psTableCache: cache });

    // Concurrent tmux pane inspection + processInstanceId share one scan.
    const [paneInfo, claudeId, detachedId] = await Promise.all([
      inspect({
        paneId: "tmux:%1",
        panePid: 100,
        paneTty: "/dev/ttys000",
        paneCurrentCommand: "claude",
        paneCurrentPath: "/repo",
      }),
      processInstanceId(105, { platform: "darwin", processAlive: alive, psTableCache: cache }),
      processInstanceId(900, { platform: "darwin", processAlive: alive, psTableCache: cache }),
    ]);

    expect(psCalls).toHaveLength(1);
    expect(psCalls[0]).toEqual(PS_TABLE_ARGS);
    expect(paneInfo.foreground_process_group_id).toBe(105);
    expect(claudeId).toBe(`105@${lstart}`);
    expect(detachedId).toBe("900@Thu Oct 30 09:00:00 2026");

    // Sequential calls within 500ms still hit the same shared snapshot.
    clock += 450;
    expect(await processInstanceId(105, { platform: "darwin", processAlive: alive, psTableCache: cache })).toBe(`105@${lstart}`);
    await inspect({
      paneId: "tmux:%1",
      panePid: 100,
      paneTty: "/dev/ttys000",
      paneCurrentCommand: "claude",
      paneCurrentPath: "/repo",
    });
    expect(psCalls).toHaveLength(1);

    // After 500ms TTL expires, the next call triggers one fresh scan shared again.
    clock += 100;
    expect(await processInstanceId(105, { platform: "darwin", processAlive: alive, psTableCache: cache })).toBe(`105@${lstart}`);
    expect(psCalls).toHaveLength(2);
  });

  it("leaves the Linux /proc path completely unchanged and never queries PsTableCache", async () => {
    const cacheGet = vi.fn<PsTableCacheLike["get"]>();
    const rest = Array.from({ length: 50 }, (_, i) => String(i + 4));
    rest[22 - 4] = "987654321";
    const id = await processInstanceId(321, {
      platform: "linux",
      readFile: async () => `321 (node) S ${rest.join(" ")}\n`,
      psTableCache: { get: cacheGet },
    });
    expect(id).toBe("321@987654321");
    expect(cacheGet).not.toHaveBeenCalled();
  });
});

describe("processInstanceId throw-on-failure contract and per-pid fallback", () => {
  it("throws on null table, missing pid, or unrecognised cached lstart when no fallback execFile is configured", async () => {
    const failingCache = new PsTableCache({
      execFile: async () => {
        throw new Error("ps failed");
      },
      now: () => 1_000,
    });
    await expect(processInstanceId(105, { platform: "darwin", processAlive: alive, psTableCache: failingCache })).rejects.toThrow(
      /ps table scan failed/,
    );

    const partialCache = new PsTableCache({
      execFile: async () => ({ stdout: psRow(100, "Thu Oct 30 22:13:44 2026") }),
      now: () => 1_000,
    });
    await expect(processInstanceId(999, { platform: "darwin", processAlive: alive, psTableCache: partialCache })).rejects.toThrow(
      /no start time/,
    );

    const badStubCache: PsTableCacheLike = {
      get: async () => ({
        fromCache: true,
        table: {
          byPid: new Map(),
          byPgrp: new Map(),
          byTty: new Map(),
          lstartByPid: new Map([
            [10, "?"],
            [11, "  "],
          ]),
          allByPid: new Map(),
          childrenByPpid: new Map(),
          at: 1_000,
        },
      }),
    };
    await expect(processInstanceId(10, { platform: "darwin", processAlive: alive, psTableCache: badStubCache })).rejects.toThrow(
      /unrecognised start time/,
    );
    await expect(processInstanceId(11, { platform: "darwin", processAlive: alive, psTableCache: badStubCache })).rejects.toThrow(
      /no start time/,
    );
  });

  it("falls back to per-pid ps on cache miss or null table, and still throws when fallback fails or returns invalid lstart", async () => {
    const tableLstart = "Thu Oct 30 22:13:44 2026";
    const freshLstart = "Fri Oct 31 01:02:03 2026";
    const tableCache = new PsTableCache({
      execFile: async () => ({ stdout: psRow(105, tableLstart) }),
      now: () => 1_000,
    });

    // Cache hit never invokes fallback execFile.
    const fallbackOk = vi.fn<ProcessIdentityDeps["execFile"]>(async () => ({ stdout: `${freshLstart}\n` }));
    expect(await processInstanceId(105, { platform: "darwin", processAlive: alive, psTableCache: tableCache, execFile: fallbackOk })).toBe(
      `105@${tableLstart}`,
    );
    expect(fallbackOk).not.toHaveBeenCalled();

    // Missing pid falls back to per-pid `ps -o lstart= -p <pid>` and succeeds when valid.
    expect(await processInstanceId(205, { platform: "darwin", processAlive: alive, psTableCache: tableCache, execFile: fallbackOk })).toBe(
      `205@${freshLstart}`,
    );
    expect(fallbackOk).toHaveBeenCalledTimes(1);
    expect(fallbackOk.mock.calls[0]![1]).toEqual(["-o", "lstart=", "-p", "205"]);

    // Missing pid + failing fallback throws.
    const fallbackFail = vi.fn<ProcessIdentityDeps["execFile"]>(async () => {
      throw new Error("ps exited 1");
    });
    await expect(
      processInstanceId(999, { platform: "darwin", processAlive: alive, psTableCache: tableCache, execFile: fallbackFail }),
    ).rejects.toThrow(/ps exited 1/);

    // Null table + invalid fallback output throws.
    const nullCache: PsTableCacheLike = { get: async () => ({ table: null, fromCache: false }) };
    const fallbackBad = vi.fn<ProcessIdentityDeps["execFile"]>(async () => ({ stdout: "?\n" }));
    await expect(
      processInstanceId(999, { platform: "darwin", processAlive: alive, psTableCache: nullCache, execFile: fallbackBad }),
    ).rejects.toThrow(/unrecognised start time/);
  });

  it("refuses a table-served id once the process has exited, even within the 500ms TTL", async () => {
    const lstart = "Thu Oct 30 22:13:44 2026";
    let scans = 0;
    const cache = new PsTableCache({
      now: () => 1_000,
      execFile: async () => {
        scans++;
        return { stdout: psRow(105, lstart) };
      },
    });
    let running = true;
    const deps = { platform: "darwin" as const, psTableCache: cache, processAlive: () => running };
    expect(await processInstanceId(105, deps)).toBe(`105@${lstart}`);
    // The agent exits; the cached table still lists it.
    running = false;
    await expect(processInstanceId(105, deps)).rejects.toThrow(/no longer running/);
    expect(scans).toBe(1);

    // Default liveness probe: a pid above Linux's and macOS's pid_max can never exist.
    const ghost = 4_194_305;
    const ghostCache: PsTableCacheLike = {
      get: async () => ({ fromCache: true, table: parsePsTableOutput(psRow(ghost, lstart), 1_000) }),
    };
    await expect(processInstanceId(ghost, { platform: "darwin", psTableCache: ghostCache })).rejects.toThrow(
      /no longer running/,
    );
  });

  it("reads a fresh id with per-pid ps when available, never via a full table scan", async () => {
    const cacheGet = vi.fn<PsTableCacheLike["get"]>();
    const perPid = vi.fn<ProcessIdentityDeps["execFile"]>(async () => ({ stdout: "Fri Oct 31 01:02:03 2026\n" }));
    expect(
      await processInstanceId(105, { platform: "darwin", psTableCache: { get: cacheGet }, execFile: perPid, fresh: true }),
    ).toBe("105@Fri Oct 31 01:02:03 2026");
    expect(cacheGet).not.toHaveBeenCalled();
    expect(perPid.mock.calls[0]![1]).toEqual(["-o", "lstart=", "-p", "105"]);
  });
});

describe("PsTableCache startedAfter & inspectPiInput post-handshake freshness", () => {
  it("does not join an in-flight scan started at/before startedAfter, joins one started after, and prevents stale completion overwrite", async () => {
    let clock = 1_000;
    const scan1 = deferred<{ stdout: string }>();
    const scan2 = deferred<{ stdout: string }>();
    const scan3 = deferred<{ stdout: string }>();
    const scan4 = deferred<{ stdout: string }>();
    const pending = [scan1, scan2, scan3, scan4];
    let callCount = 0;

    const cache = new PsTableCache({
      now: () => clock,
      execFile: () => {
        const next = pending[callCount++];
        if (!next) throw new Error(`unexpected scan #${callCount}`);
        return next.promise;
      },
    });

    // Scan #1 starts at t=1000 (BEFORE handshake at t=1010).
    const firstReq = cache.get();
    expect(callCount).toBe(1);

    // At t=1010, post-handshake requires fresh scan startedAfter=1010:
    // Scan #1 started at 1000 (<= 1010), so it MUST NOT be joined -> starts Scan #2 at t=1020.
    clock = 1_020;
    const freshReq = cache.get({ fresh: true, startedAfter: 1_010 });
    expect(callCount).toBe(2);

    // Another post-handshake caller with startedAfter=1015 arrives at t=1025 while Scan #2 (startedAt=1020)
    // is still in flight: 1020 > 1015, so it JOINS Scan #2 (no Scan #3 spawned).
    clock = 1_025;
    const joiningReq = cache.get({ fresh: true, startedAfter: 1_015 });
    expect(callCount).toBe(2);

    // Scan #2 finishes FIRST with the newer lstart.
    clock = 1_030;
    scan2.resolve({ stdout: psRow(50, "Fri Oct 31 00:00:02 2026") });
    const [freshRes, joiningRes] = await Promise.all([freshReq, joiningReq]);
    expect(freshRes.fromCache).toBe(false);
    expect(joiningRes.fromCache).toBe(false);
    expect(freshRes.table?.lstartByPid.get(50)).toBe("Fri Oct 31 00:00:02 2026");
    expect(joiningRes.table?.lstartByPid.get(50)).toBe("Fri Oct 31 00:00:02 2026");

    // Scan #1 (older!) finishes LATER: it must NOT overwrite the newer cached table from Scan #2.
    clock = 1_040;
    scan1.resolve({ stdout: psRow(50, "Thu Oct 30 22:13:44 2026") });
    const firstRes = await firstReq;
    expect(firstRes.table?.lstartByPid.get(50)).toBe("Thu Oct 30 22:13:44 2026");

    const cachedAfter = await cache.get();
    expect(cachedAfter.fromCache).toBe(true);
    expect(cachedAfter.table?.lstartByPid.get(50)).toBe("Fri Oct 31 00:00:02 2026");
    expect(callCount).toBe(2);

    // Same-millisecond boundary: a scan started at the exact timestamp `startedAfter` is NOT joined.
    clock = 2_000;
    const boundaryReq = cache.get({ fresh: true });
    expect(callCount).toBe(3);
    const strictAfterReq = cache.get({ fresh: true, startedAfter: 2_000 });
    expect(callCount).toBe(4);
    scan3.resolve({ stdout: psRow(50, "Fri Oct 31 00:00:03 2026") });
    scan4.resolve({ stdout: psRow(50, "Fri Oct 31 00:00:04 2026") });
    const [boundaryRes, strictRes] = await Promise.all([boundaryReq, strictAfterReq]);
    expect(boundaryRes.table?.lstartByPid.get(50)).toBe("Fri Oct 31 00:00:03 2026");
    expect(strictRes.table?.lstartByPid.get(50)).toBe("Fri Oct 31 00:00:04 2026");
  });

  it("inspectPiInput detects process replacement during handshake even within the 500ms cache TTL", async () => {
    let clock = 5_000;
    const pid = process.pid;
    let currentLstart = "Thu Oct 30 22:13:44 2026";
    let scans = 0;

    const cache = new PsTableCache({
      now: () => clock,
      execFile: async () => {
        scans++;
        return { stdout: psRow(pid, currentLstart) };
      },
    });

    // Warm the 500ms cache before inspectPiInput runs.
    expect(await processInstanceId(pid, { platform: "darwin", processAlive: alive, psTableCache: cache })).toBe(`${pid}@${currentLstart}`);
    expect(scans).toBe(1);

    // Hand-rolled companion socket so we can simulate PID replacement while the handshake is in flight.
    const base = await tempBase();
    const dir = path.join(base, `pi-input-${pid}`);
    await fs.mkdir(dir, { mode: 0o700 });
    const sock = path.join(dir, "sock");
    const server = net.createServer((conn) => {
      conn.once("data", (chunk) => {
        const req = JSON.parse(chunk.toString()) as { nonce: string };
        // Process is replaced mid-handshake, still well within the 500ms TTL!
        clock += 50;
        currentLstart = "Thu Oct 30 22:13:45 2026";
        conn.end(
          `${JSON.stringify({
            v: 1,
            nonce: req.nonce,
            pid,
            instanceId: "gen.1",
            companionSha256: COMPANION_SHA256,
            type: "inspected",
            mode: "tui",
            sessionFile: REF.value,
            idle: true,
            leafId: "leaf-1",
            paneId: "tmux:%1",
          })}\n`,
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(sock, resolve));
    await fs.chmod(sock, 0o600);

    try {
      const deps: PiInputDeps = {
        socketBases: [base],
        now: () => clock,
        processIdentity: (p, options) => processInstanceId(p, { platform: "darwin", processAlive: alive, psTableCache: cache, ...options }),
      };

      // Pre-handshake check reuses cached scan #1; post-handshake forces fresh scan #2 and catches replacement.
      await expect(inspectPiInput(pid, REF, undefined, deps)).rejects.toThrow(/changed during the handshake/);
      expect(scans).toBe(2);
    } finally {
      server.close();
    }
  });

  it("inspectPiInput post-handshake rejects an in-flight scan started before handshake began, and joins one started after", async () => {
    const pid = process.pid;
    const initialLstart = "Thu Oct 30 22:13:44 2026";
    const replacedLstart = "Thu Oct 30 22:13:45 2026";

    // Case A: in-flight scan started BEFORE handshake began -> must NOT be joined.
    {
      let clock = 10_000;
      const preScan = deferred<{ stdout: string }>();
      let scanCount = 0;
      const cache = new PsTableCache({
        now: () => clock,
        execFile: async () => {
          scanCount++;
          if (scanCount === 1) return { stdout: psRow(pid, initialLstart) }; // warm cache
          if (scanCount === 2) return preScan.promise; // started before handshake began
          return { stdout: psRow(pid, replacedLstart) }; // fresh post-handshake scan sees replacement
        },
      });

      // Warm cache at t=10000.
      await processInstanceId(pid, { platform: "darwin", processAlive: alive, psTableCache: cache });
      expect(scanCount).toBe(1);

      // Start an unrelated in-flight fresh scan at t=10010 (BEFORE handshake starts at t=10020).
      clock = 10_010;
      const unrelatedScan = cache.get({ fresh: true });
      expect(scanCount).toBe(2);

      const started = await startPi();
      clock = 10_020;
      const deps: PiInputDeps = {
        socketBases: [started.base],
        now: () => clock,
        processIdentity: (p, options) => processInstanceId(p, { platform: "darwin", processAlive: alive, psTableCache: cache, ...options }),
      };

      // Pre-handshake uses warmed cache (t=10000, within 500ms); handshake runs at t=10020;
      // post-handshake sees in-flight scan #2 started at 10010 <= 10020, so it starts scan #3 and catches replacement.
      await expect(inspectPiInput(pid, REF, undefined, deps)).rejects.toThrow(/changed during the handshake/);
      expect(scanCount).toBe(3);

      preScan.resolve({ stdout: psRow(pid, initialLstart) });
      await unrelatedScan;
      await cleanupPi();
    }

    // Case B: in-flight scan started AFTER handshake began -> IS joined (no duplicate scan).
    {
      let clock = 20_000;
      const postScan = deferred<{ stdout: string }>();
      let scanCount = 0;
      const cache = new PsTableCache({
        now: () => clock,
        execFile: async () => {
          scanCount++;
          if (scanCount === 1) return { stdout: psRow(pid, initialLstart) }; // warm cache
          return postScan.promise; // started AFTER handshake began
        },
      });

      // Warm cache at t=20000.
      await processInstanceId(pid, { platform: "darwin", processAlive: alive, psTableCache: cache });
      expect(scanCount).toBe(1);

      const base = await tempBase();
      const dir = path.join(base, `pi-input-${pid}`);
      await fs.mkdir(dir, { mode: 0o700 });
      const sock = path.join(dir, "sock");
      let concurrentScanPromise: Promise<unknown> | null = null;
      const server = net.createServer((conn) => {
        conn.once("data", (chunk) => {
          const req = JSON.parse(chunk.toString()) as { nonce: string };
          // Handshake began at t=20020; now at t=20030 another caller starts a fresh scan.
          clock = 20_030;
          concurrentScanPromise = cache.get({ fresh: true });
          conn.end(
            `${JSON.stringify({
              v: 1,
              nonce: req.nonce,
              pid,
              instanceId: "gen.2",
              companionSha256: COMPANION_SHA256,
              type: "inspected",
              mode: "tui",
              sessionFile: REF.value,
              idle: true,
              leafId: "leaf-2",
              paneId: "tmux:%2",
            })}\n`,
          );
          // Resolve the shared post-handshake scan shortly after the socket reply is flushed.
          setTimeout(() => {
            postScan.resolve({ stdout: psRow(pid, initialLstart) });
          }, 10);
        });
      });
      await new Promise<void>((resolve) => server.listen(sock, resolve));
      await fs.chmod(sock, 0o600);

      try {
        clock = 20_020;
        const deps: PiInputDeps = {
          socketBases: [base],
          now: () => clock,
          processIdentity: (p, options) => processInstanceId(p, { platform: "darwin", processAlive: alive, psTableCache: cache, ...options }),
        };

        const live = await inspectPiInput(pid, REF, undefined, deps);
        await concurrentScanPromise;
        expect(live.instanceId).toBe(`${pid}@${initialLstart}|gen.2`);
        // Only 2 total scans: #1 (pre-warmed) and #2 (started at t=20030 > 20020 and joined by post-handshake).
        expect(scanCount).toBe(2);
      } finally {
        server.close();
      }
    }
  });
});

describe("canonicalTtyDevicePath, defaultResolveTty (herdr-core), and Rex ps/proc enrichment (#193 item 4)", () => {
  it("normalizes macOS and Linux tty names to canonical /dev/... paths matching tmux and composite dedup", () => {
    expect(canonicalTtyDevicePath("s003")).toBe("/dev/ttys003");
    expect(canonicalTtyDevicePath("ttys003")).toBe("/dev/ttys003");
    expect(canonicalTtyDevicePath("/dev/ttys003")).toBe("/dev/ttys003");
    expect(canonicalTtyDevicePath("pts/12")).toBe("/dev/pts/12");
    expect(canonicalTtyDevicePath("/dev/pts/12")).toBe("/dev/pts/12");
    expect(canonicalTtyDevicePath("tty1")).toBe("/dev/tty1");
    expect(canonicalTtyDevicePath("/dev/tty1")).toBe("/dev/tty1");
    expect(canonicalTtyDevicePath("?")).toBeNull();
    expect(canonicalTtyDevicePath("??")).toBeNull();
    expect(canonicalTtyDevicePath("-")).toBeNull();
    expect(canonicalTtyDevicePath("")).toBeNull();
    expect(canonicalTtyDevicePath(null)).toBeNull();
  });

  it("shares one macOS PsTableCache scan across herdr-core defaultResolveTty, Rex defaultReadProcTty/defaultReadProcArgv, and processInstanceId", async () => {
    let clock = 50_000;
    let scans = 0;
    const lstart = "Thu Oct 30 22:13:44 2026";
    let includeNewPid = false;

    const cache = new PsTableCache({
      now: () => clock,
      execFile: async () => {
        scans++;
        const rows = [
          psRow(500, lstart, { pgid: 500, tpgid: 501, stat: "Ss", tty: "ttys007", ucomm: "zsh", args: "-zsh" }),
          psRow(501, lstart, {
            pgid: 501,
            tpgid: 501,
            stat: "S+",
            tty: "s007",
            ucomm: "node",
            args: "node /opt/lib/@anthropic-ai/claude-code/cli.js --resume 11111111-2222-4333-8444-555555555555",
          }),
          psRow(900, lstart, { pgid: 900, tpgid: 0, stat: "Ss", tty: "??", ucomm: "node", args: "node daemon.js" }),
        ];
        if (includeNewPid) {
          rows.push(psRow(600, lstart, { pgid: 600, tpgid: 600, stat: "S+", tty: "ttys008", ucomm: "claude", args: "claude --bare" }));
        }
        return { stdout: rows.join("\n") };
      },
    });

    // Concurrent herdr-core TTY, Rex TTY, Rex argv, and processInstanceId share a single ps scan.
    const [hcTty, rexTty, rexArgv, procId] = await Promise.all([
      defaultResolveTty(500, { platform: "darwin", psTableCache: cache }),
      defaultReadProcTty(501, { platform: "darwin", psTableCache: cache }),
      defaultReadProcArgv(501, { platform: "darwin", psTableCache: cache }),
      processInstanceId(501, { platform: "darwin", processAlive: alive, psTableCache: cache }),
    ]);

    expect(scans).toBe(1);
    expect(hcTty).toBe("/dev/ttys007");
    expect(rexTty).toBe("/dev/ttys007");
    expect(rexArgv).toEqual([
      "node",
      "/opt/lib/@anthropic-ai/claude-code/cli.js",
      "--resume",
      "11111111-2222-4333-8444-555555555555",
    ]);
    expect(procId).toBe(`501@${lstart}`);

    // Detached process (`??`) is known in lstartByPid -> returns null without triggering a rescan.
    expect(await defaultResolveTty(900, { platform: "darwin", psTableCache: cache })).toBeNull();
    expect(await defaultReadProcArgv(900, { platform: "darwin", psTableCache: cache })).toBeNull();
    expect(scans).toBe(1);

    // Freshly started process missing from cached snapshot triggers one fresh scan and resolves cleanly.
    includeNewPid = true;
    clock += 50;
    expect(await defaultResolveTty(600, { platform: "darwin", psTableCache: cache })).toBe("/dev/ttys008");
    expect(await defaultReadProcArgv(600, { platform: "darwin", psTableCache: cache })).toEqual(["claude", "--bare"]);
    expect(scans).toBe(2);
  });

  it("uses Linux /proc/<pid>/fd/0 and /proc/<pid>/cmdline first, falling back to PsTableCache only for non-tty or non-ENOENT errors", async () => {
    const lstart = "Thu Oct 30 22:13:44 2026";
    let psScans = 0;
    const cache = new PsTableCache({
      now: () => 1_000,
      execFile: async () => {
        psScans++;
        return {
          stdout: [
            psRow(701, lstart, { tty: "pts/9", ucomm: "claude", args: "claude" }),
            psRow(702, lstart, { tty: "??", ucomm: "node", args: "node bg.js" }),
          ].join("\n"),
        };
      },
    });

    // 1. Direct Linux /proc/<pid>/fd/0 tty symlink -> never queries PsTableCache.
    expect(
      await resolveLocalProcessTty(701, {
        platform: "linux",
        readlink: async () => "/dev/pts/4",
        psTableCache: cache,
      }),
    ).toBe("/dev/pts/4");
    expect(psScans).toBe(0);

    // 2. Linux /proc/<pid>/cmdline reads NUL-separated argv directly without PsTableCache.
    expect(
      await defaultReadProcArgv(701, {
        platform: "linux",
        readFile: async () => Buffer.from("node\0/usr/local/bin/claude\0--resume\0abc\0"),
        psTableCache: cache,
      }),
    ).toEqual(["node", "/usr/local/bin/claude", "--resume", "abc"]);
    expect(psScans).toBe(0);

    // 3. ENOENT / ESRCH short-circuits to null without spawning ps.
    const enoent = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    expect(
      await resolveLocalProcessTty(9999, {
        platform: "linux",
        readlink: async () => {
          throw enoent;
        },
        psTableCache: cache,
      }),
    ).toBeNull();
    expect(psScans).toBe(0);

    // 4. Non-tty fd/0 (e.g. pipe or /dev/null) falls back safely to PsTableCache controlling tty.
    expect(
      await resolveLocalProcessTty(701, {
        platform: "linux",
        readlink: async () => "pipe:[123456]",
        psTableCache: cache,
      }),
    ).toBe("/dev/pts/9");
    expect(psScans).toBe(1);

    // 5. Detached process with non-tty fd/0 returns null cleanly.
    expect(
      await resolveLocalProcessTty(702, {
        platform: "linux",
        readlink: async () => "/dev/null",
        psTableCache: cache,
      }),
    ).toBeNull();

    // 6. EACCES on /proc/<pid>/fd/0 falls back to PsTableCache.
    const eacces = Object.assign(new Error("EACCES"), { code: "EACCES" });
    expect(
      await defaultResolveTty(701, {
        platform: "linux",
        readlink: async () => {
          throw eacces;
        },
        psTableCache: cache,
      }),
    ).toBe("/dev/pts/9");
  });

  it.runIf(process.platform === "darwin")("resolves real TTY-attached processes via live macOS sharedPsTableCache", async () => {
    const { table } = await sharedPsTableCache.get({ fresh: true });
    expect(table).not.toBeNull();
    const sample = [...(table?.byPid.values() ?? [])][0];
    if (!sample) return; // Headless runner with zero controlling-TTY processes
    const tty = await defaultResolveTty(sample.pid);
    expect(tty).toBe(canonicalTtyDevicePath(sample.ttyKey));
    expect(tty).toMatch(/^\/dev\//);
    const argv = await defaultReadProcArgv(sample.pid);
    expect(argv).toEqual(sample.process.argv);
  });
});

function procNode(
  pid: number,
  ppid: number,
  comm: string,
  opts: { stat?: string; elapsedSec?: number | null; argv?: string[]; cmdline?: string } = {},
): PsProcessNode {
  const argv = opts.argv ?? [comm];
  return {
    pid,
    ppid,
    stat: opts.stat ?? "S",
    elapsedSec: opts.elapsedSec === undefined ? 10 : opts.elapsedSec,
    comm,
    argv,
    cmdline: opts.cmdline ?? argv.join(" "),
  };
}

function buildChildrenMap(nodes: readonly PsProcessNode[]): Map<number, PsProcessNode[]> {
  const map = new Map<number, PsProcessNode[]>();
  for (const node of nodes) {
    const list = map.get(node.ppid);
    if (list) list.push(node);
    else map.set(node.ppid, [node]);
  }
  return map;
}

function linuxStatLine(
  pid: number,
  comm: string,
  state: string,
  ppid: number,
  startTimeTicks: number,
  pgrp = pid,
  tpgid = pid,
): string {
  // Fields 3..22 after `(comm)`: state(0), ppid(1), pgrp(2), session(3), tty_nr(4), tpgid(5), ..., starttime(19)
  const fields = Array.from({ length: 22 }, () => "0");
  fields[0] = state;
  fields[1] = String(ppid);
  fields[2] = String(pgrp);
  fields[3] = String(ppid);
  fields[4] = "0";
  fields[5] = String(tpgid);
  fields[19] = String(startTimeTicks);
  return `${pid} (${comm}) ${fields.join(" ")}\n`;
}

describe("formatSubprocessCommand privacy-safe display labels (#215 item 5)", () => {
  it("keeps executable basename and 1-2 safe subcommand tokens including python -m <module>", () => {
    expect(formatSubprocessCommand("npm", ["/usr/local/bin/npm", "test"])).toBe("npm test");
    expect(formatSubprocessCommand("npm", ["npm", "run", "build", "--watch"])).toBe("npm run build");
    expect(formatSubprocessCommand("npm", ["npm", "run", "test:unit"])).toBe("npm run test:unit");
    expect(formatSubprocessCommand("cargo", ["cargo", "test", "--workspace"])).toBe("cargo test");
    expect(formatSubprocessCommand("git", ["git", "push", "origin", "secret-branch"])).toBe("git push");
    expect(formatSubprocessCommand("docker", ["docker", "compose", "up", "-d"])).toBe("docker compose up");
    expect(formatSubprocessCommand("python3", ["/opt/bin/python3", "-m", "pytest", "tests/secret.py", "-k", "tok"])).toBe(
      "python3 -m pytest",
    );
    expect(formatSubprocessCommand("node", ["/usr/bin/node", "-m", "my.module", "/secret/arg"])).toBe("node -m my.module");
  });

  it("strips paths, flags, KEY=VAL, URLs, secrets, ANSI/control chars, and caps at 60 chars", () => {
    expect(formatSubprocessCommand("sh", ["sh", "-c", "echo supersecret"])).toBe("sh");
    expect(formatSubprocessCommand("-bash", ["-bash", "secret.sh"])).toBe("bash");
    expect(formatSubprocessCommand("curl", ["curl", "-H", "Authorization: Bearer tok", "https://api.example.com/v1"])).toBe(
      "curl",
    );
    expect(formatSubprocessCommand("curl", ["curl", "https://secret.internal/api"])).toBe("curl");
    expect(formatSubprocessCommand("/Users/bob/secret/run.sh", ["/Users/bob/secret/run.sh", "--token=x"])).toBe("run.sh");
    expect(formatSubprocessCommand("make", ["make", "API_KEY=secret", "all"])).toBe("make");
    expect(formatSubprocessCommand("pytest", ["pytest", "~/secret/test.py"])).toBe("pytest");
    expect(formatSubprocessCommand("cmd", ["cmd", "C:\\Users\\bob\\secret.txt"])).toBe("cmd");
    expect(formatSubprocessCommand("python3", ["python3", "-m", "/secret/mod"])).toBe("python3");
    expect(formatSubprocessCommand("python3", ["python3", "a".repeat(40)])).toBe("python3");
    expect(formatSubprocessCommand("\u001b[31mnpm\u001b[0m\n", ["\u001b[31mnpm\u001b[0m", "\u0007test\r"])).toBe("npm test");
    expect(formatSubprocessCommand("x".repeat(80), null)).toHaveLength(60);
    expect(formatSubprocessCommand("", [])).toBe("subprocess");
  });
});

describe("findLongestRunningDescendant and extractAgentRootPid (#215 item 5)", () => {
  it("picks the longest-running non-zombie descendant, skipping intermediate shells with live children and keeping leaf shells", () => {
    const children = buildChildrenMap([
      procNode(200, 100, "sh", { elapsedSec: 120, argv: ["sh", "-c", "npm test"] }),
      procNode(201, 200, "npm", { elapsedSec: 119, argv: ["npm", "test"] }),
      procNode(202, 201, "esbuild", { elapsedSec: 119, argv: ["esbuild", "--serve"] }),
      procNode(203, 100, "git", { elapsedSec: 30, argv: ["git", "status"] }),
      procNode(204, 100, "defunct", { stat: "Z+", elapsedSec: 999, argv: ["defunct"] }),
    ]);

    // `sh` (120s) is skipped because it has a live child; `defunct` (999s) is skipped because it is a zombie;
    // `npm test` (119s, depth 2) beats `esbuild` (119s, depth 3) on depth tie-break.
    expect(findLongestRunningDescendant(children, 100)).toEqual({
      command: "npm test",
      elapsedSec: 119,
    });

    // Leaf shell with no live children (or only a zombie child) remains a candidate.
    const leafShellChildren = buildChildrenMap([
      procNode(300, 100, "-bash", { elapsedSec: 55, argv: ["-bash"] }),
      procNode(301, 300, "dead", { stat: "Z", elapsedSec: 100, argv: ["dead"] }),
    ]);
    expect(findLongestRunningDescendant(leafShellChildren, 100)).toEqual({
      command: "bash",
      elapsedSec: 55,
    });
  });

  it("tie-breaks equal elapsedSec by depth then pid, treats null elapsedSec as -1, guards cycles, and caps at 512 nodes", () => {
    // Same elapsedSec and same depth -> smaller pid wins.
    const tieChildren = buildChildrenMap([
      procNode(505, 100, "cargo", { elapsedSec: 40, argv: ["cargo", "test"] }),
      procNode(502, 100, "npm", { elapsedSec: 40, argv: ["npm", "test"] }),
      procNode(501, 100, "git", { elapsedSec: null, argv: ["git", "fetch"] }),
    ]);
    expect(findLongestRunningDescendant(tieChildren, 100)).toEqual({ command: "npm test", elapsedSec: 40 });

    // `elapsedSec: 0` beats `elapsedSec: null`; `null` still returns when it is the only live descendant.
    const nullOnly = buildChildrenMap([procNode(600, 100, "make", { elapsedSec: null, argv: ["make", "build"] })]);
    expect(findLongestRunningDescendant(nullOnly, 100)).toEqual({ command: "make build", elapsedSec: null });

    // Cycles back to root or between descendants terminate cleanly and never return rootPid.
    const cycleChildren = buildChildrenMap([
      procNode(100, 200, "claude", { elapsedSec: 999 }),
      procNode(200, 100, "node", { elapsedSec: 12, argv: ["node", "worker.js"] }),
      procNode(201, 200, "node", { elapsedSec: 10, argv: ["node", "child.js"] }),
    ]);
    cycleChildren.get(201)?.push(procNode(200, 201, "node", { elapsedSec: 12 }));
    expect(findLongestRunningDescendant(cycleChildren, 100)).toEqual({ command: "node worker.js", elapsedSec: 12 });

    // Node cap (512): node #600 is beyond cap so it is not visited.
    const manyNodes: PsProcessNode[] = [];
    for (let i = 1; i <= 600; i++) {
      manyNodes.push(procNode(1000 + i, 100, `job${i}`, { elapsedSec: i }));
    }
    const capped = findLongestRunningDescendant(buildChildrenMap(manyNodes), 100);
    expect(capped).toEqual({ command: "job512", elapsedSec: 512 });
  });

  it("extracts the agent root PID preferring a non-shell process when the foreground leader is a shell", () => {
    expect(
      extractAgentRootPid({
        foreground_process_group_id: 200,
        foreground_processes: [
          { pid: 200, name: "zsh" },
          { pid: 205, name: "claude" },
        ],
      }),
    ).toBe(205);

    expect(
      extractAgentRootPid({
        foreground_process_group_id: 300,
        foreground_processes: [{ pid: 300, name: "codex" }],
      }),
    ).toBe(300);

    expect(
      extractAgentRootPid({
        foreground_process_group_id: 400,
        foreground_processes: [{ pid: 400, name: "-bash" }],
      }),
    ).toBe(400);

    expect(
      extractAgentRootPid({
        foreground_process_group_id: null,
        foreground_processes: [{ pid: 500, name: "pi" }],
      }),
    ).toBe(500);

    expect(extractAgentRootPid({ foreground_process_group_id: null, foreground_processes: [] })).toBeNull();
  });
});

describe("readLocalBlockingSubprocess across macOS ps, Linux /proc, Windows, and test override (#215 item 5)", () => {
  it("reuses shared PsTableCache on macOS/BSD with zero extra subprocesses and finds detached ?? children", async () => {
    const lstart = "Thu Oct 30 22:13:44 2026";
    let scans = 0;
    const cache = new PsTableCache({
      now: () => 1_000,
      execFile: async () => {
        scans++;
        return {
          stdout: [
            psRow(100, lstart, { ppid: 1, tty: "s000", etime: "10:00", ucomm: "claude", args: "claude" }),
            psRow(101, lstart, { ppid: 100, tty: "??", etime: "02:30", stat: "S", ucomm: "sh", args: "sh -c cargo test" }),
            psRow(102, lstart, { ppid: 101, tty: "??", etime: "02:29", stat: "S", ucomm: "cargo", args: "cargo test --all" }),
          ].join("\n"),
        };
      },
    });

    await cache.get();
    expect(scans).toBe(1);

    // Warm cache hit -> zero additional `ps` calls!
    const found = await readLocalBlockingSubprocess(100, { platform: "darwin", psTableCache: cache });
    expect(found).toEqual({ command: "cargo test", elapsedSec: 149 });
    expect(scans).toBe(1);

    // No descendants -> null, still zero extra scans.
    expect(await readLocalBlockingSubprocess(102, { platform: "darwin", psTableCache: cache })).toBeNull();
    expect(scans).toBe(1);
  });

  it("walks Linux /proc/<pid>/task/<tid>/children (O(subtree), zero subprocesses) including multi-thread tasks", async () => {
    const files: Record<string, string> = {
      "/proc/uptime": "1000.50 2000.00\n",
      "/proc/100/task/100/children": "200",
      "/proc/100/task/101/children": "250",
      "/proc/200/stat": linuxStatLine(200, "bash", "S", 100, 90_000), // elapsed = floor(1000.5 - 900) = 100s
      "/proc/200/cmdline": "bash\0-c\0npm run build\0",
      "/proc/200/task/200/children": "201",
      "/proc/201/stat": linuxStatLine(201, "npm", "S", 200, 90_500), // elapsed = floor(1000.5 - 905) = 95s
      "/proc/201/cmdline": "/usr/bin/npm\0run\0build\0--silent\0",
      "/proc/201/task/201/children": "",
      "/proc/250/stat": linuxStatLine(250, "python3", "S", 100, 98_000), // elapsed = 20s
      "/proc/250/cmdline": "/usr/bin/python3\0-m\0pytest\0tests/a.py\0",
      "/proc/250/task/250/children": "",
    };
    const dirs: Record<string, string[]> = {
      "/proc/100/task": ["100", "101"],
      "/proc/200/task": ["200"],
      "/proc/201/task": ["201"],
      "/proc/250/task": ["250"],
    };
    const readdirSpy = vi.fn(async (p: string) => {
      if (p in dirs) return dirs[p]!;
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
    });

    const result = await readLocalBlockingSubprocess(100, {
      platform: "linux",
      readdir: readdirSpy,
      readFile: async (p) => {
        if (p in files) return files[p]!;
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      },
      now: () => 1_000,
    });

    expect(result).toEqual({ command: "npm run build", elapsedSec: 95 });
    // Never scanned full `/proc`!
    expect(readdirSpy).not.toHaveBeenCalledWith("/proc");
  });

  it("falls back to full Linux /proc scan when /proc/<rootPid>/task/<rootPid>/children is ENOENT", async () => {
    const files: Record<string, string> = {
      "/proc/uptime": "500.90 100.00\n",
      "/proc/100/stat": linuxStatLine(100, "claude", "S", 1, 10_000),
      "/proc/200/stat": linuxStatLine(200, "sh", "S", 100, 40_000), // elapsed = 100s (intermediate shell)
      "/proc/200/cmdline": "/bin/sh\0-c\0git push\0",
      "/proc/201/stat": linuxStatLine(201, "git", "S", 200, 42_000), // elapsed = 80s
      "/proc/201/cmdline": "/usr/bin/git\0push\0origin\0secret\0",
      "/proc/999/stat": linuxStatLine(999, "unrelated", "S", 1, 1_000),
    };
    const cmdlineReads: string[] = [];

    const result = await readLocalBlockingSubprocess(100, {
      platform: "linux",
      readdir: async (p) => {
        if (p === "/proc") return ["100", "200", "201", "999", "self"];
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      },
      readFile: async (p) => {
        if (p.endsWith("/cmdline")) cmdlineReads.push(p);
        if (p in files) return files[p]!;
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      },
      now: () => 1_000,
    });

    expect(result).toEqual({ command: "git push", elapsedSec: 80 });
    // Fallback reads `/proc/<pid>/cmdline` only for descendants of rootPid, not unrelated host PIDs.
    expect(cmdlineReads).not.toContain("/proc/999/cmdline");
  });

  it("returns null on Windows and never throws on errors, and supports setDefaultBlockingSubprocessReader", async () => {
    expect(await readLocalBlockingSubprocess(100, { platform: "win32" })).toBeNull();
    expect(await readLocalBlockingSubprocess(0, { platform: "darwin" })).toBeNull();

    // Failing cache never throws.
    expect(
      await readLocalBlockingSubprocess(100, {
        platform: "darwin",
        psTableCache: {
          get: async () => {
            throw new Error("boom");
          },
        },
      }),
    ).toBeNull();

    // Default reader override is used when deps is omitted, and throwing override returns null.
    setDefaultBlockingSubprocessReader(async (pid) => ({ command: `fake-${pid}`, elapsedSec: 7 }));
    expect(await readLocalBlockingSubprocess(42)).toEqual({ command: "fake-42", elapsedSec: 7 });

    setDefaultBlockingSubprocessReader(async () => {
      throw new Error("override boom");
    });
    expect(await readLocalBlockingSubprocess(42)).toBeNull();
  });

  it("parseLinuxProcStat returns ppid and startTimeTicks without breaking short stat lines", () => {
    const full = parseLinuxProcStat(linuxStatLine(200, "claude (v2)", "S", 100, 987_654, 200, 200));
    expect(full).toEqual({
      comm: "claude (v2)",
      ppid: 100,
      pgrp: 200,
      tpgid: 200,
      startTimeTicks: 987_654,
    });

    const short = parseLinuxProcStat("200 (claude (v2)) S 100 200 100 34817 200 4194304 0 0 0 0");
    expect(short).toEqual({
      comm: "claude (v2)",
      ppid: 100,
      pgrp: 200,
      tpgid: 200,
      startTimeTicks: null,
    });
  });
});
