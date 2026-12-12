import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { processInstanceId, type ProcessIdentityDeps } from "../server/backend/process-instance.js";
import {
  canonicalTtyDevicePath,
  parsePsTableOutput,
  PS_TABLE_ARGS,
  PsTableCache,
  resolveLocalProcessTty,
  sharedPsTableCache,
  type PsTableCacheLike,
} from "../server/backend/ps-table-cache.js";
import { defaultResolveTty } from "../server/herdr-core/parse.js";
import { defaultReadProcArgv, defaultReadProcTty } from "../server/rex/transport.js";
import { COMPANION_SHA256 } from "../server/harness/pi/companion-hash.js";
import { inspectPiInput, type PiInputDeps } from "../server/harness/pi/input.js";
import { createTmuxProcessInspector } from "../server/tmux/process.js";
import { cleanupPi, REF, startPi, tempBase } from "./pi-fake.js";

afterEach(cleanupPi);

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

function psRow(pid: number, lstart: string, opts: { pgid?: number; tpgid?: number; stat?: string; tty?: string; ucomm?: string; args?: string } = {}): string {
  const pgid = opts.pgid ?? pid;
  const tpgid = opts.tpgid ?? pgid;
  const stat = opts.stat ?? "S+";
  const tty = opts.tty ?? "s000";
  const ucomm = opts.ucomm ?? "pi";
  const args = opts.args ?? `${ucomm} --mode tui`;
  return `${String(pid).padStart(5)} ${String(pgid).padStart(5)} ${String(tpgid).padStart(5)} ${stat.padEnd(4)} ${tty.padEnd(7)} ${lstart} ${ucomm.padEnd(16)}   ${args}`;
}

describe("parsePsTableOutput lstart parsing", () => {
  it("parses two-digit and space-padded single-digit days, preserves args with spaces, and allows empty args", () => {
    const stdout = [
      "  105   105   105 S+   s000     Thu Oct  3 22:13:44 2026   claude     /Users/x/Library/Application Support/foo/bin/claude --resume abc",
      "  205   205   205 S+   s001     Thu Oct 30 08:05:09 2026    codex     codex --model gpt-5",
      "  305   305   305 S+   s002     Sat Nov  7 03:04:05 2026      zsh    ",
      "    1     1     0 Ss   ??       Thu Nov 12 21:50:59 2026  launchd     /sbin/launchd",
    ].join("\n");

    const table = parsePsTableOutput(stdout, 1_000);
    expect(table.at).toBe(1_000);

    const claude = table.byPid.get(105)!;
    expect(claude.lstart).toBe("Thu Oct  3 22:13:44 2026");
    expect(table.lstartByPid.get(105)).toBe("Thu Oct  3 22:13:44 2026");
    expect(claude.process.name).toBe("claude");
    expect(claude.process.cmdline).toBe("/Users/x/Library/Application Support/foo/bin/claude --resume abc");
    expect(claude.process.argv?.slice(-2)).toEqual(["--resume", "abc"]);

    const codex = table.byPid.get(205)!;
    expect(codex.lstart).toBe("Thu Oct 30 08:05:09 2026");
    expect(codex.process.argv).toEqual(["codex", "--model", "gpt-5"]);

    const zsh = table.byPid.get(305)!;
    expect(zsh.lstart).toBe("Sat Nov  7 03:04:05 2026");
    expect(zsh.process.argv).toEqual(["zsh"]);
    expect(zsh.process.cmdline).toBe("zsh");

    // Detached (`??`) processes are excluded from tmux pane indices (`byPid`/`byTty`) but kept in `lstartByPid`.
    expect(table.byPid.has(1)).toBe(false);
    expect(table.lstartByPid.get(1)).toBe("Thu Nov 12 21:50:59 2026");
  });

  it("never takes an identity from a missing, placeholder, or invalid lstart, nor from a date inside args", () => {
    const stdout = [
      // Placeholder `?`: kept for pane inspection, never for identity.
      "  101   101   101 S+   s000     ?                          claude   claude --resume abc",
      // Placeholder `-` followed by a valid-looking date inside args: the date is args, not lstart.
      "  102   102   102 S+   s000     -                          echo     echo Thu Oct 30 22:13:44 2026",
      // Missing year
      "  103   103   103 S+   s000     Thu Oct 30 22:13:44        claude   claude",
      // Non-C locale month
      "  104   104   104 S+   s000     Thu Okt 30 22:13:44 2026   claude   claude",
      // Single-digit day missing space padding
      "  105   105   105 S+   s000     Thu Oct 3 22:13:44 2026    claude   claude",
      // Missing lstart column entirely, even when args contain a date
      "  106   106   106 S+   s000     claude   claude --date Thu Oct 30 22:13:44 2026",
      // Trailing characters glued to year
      "  107   107   107 S+   s000     Thu Oct 30 22:13:44 2026x  claude   claude",
      // Valid control line
      "  200   200   200 S+   s000     Thu Oct  3 22:13:44 2026   pi       pi --mode tui",
    ].join("\n");

    const table = parsePsTableOutput(stdout);
    for (const badPid of [101, 102, 103, 104, 105, 106, 107]) {
      expect(table.lstartByPid.has(badPid), `pid ${badPid} should not be in lstartByPid`).toBe(false);
    }
    expect(table.byPid.get(101)?.lstart).toBeNull();
    expect(table.byPid.get(101)?.process.argv).toEqual(["claude", "--resume", "abc"]);
    expect(table.byPid.get(102)?.process.cmdline).toBe("echo Thu Oct 30 22:13:44 2026");
    for (const droppedPid of [103, 104, 105, 106, 107]) {
      expect(table.byPid.has(droppedPid), `pid ${droppedPid} should not be in byPid`).toBe(false);
    }
    expect(table.byPid.get(200)?.lstart).toBe("Thu Oct  3 22:13:44 2026");
    expect(table.lstartByPid.get(200)).toBe("Thu Oct  3 22:13:44 2026");
  });

  it("keeps a process whose ucomm contains a space in the pane indices and the identity table", () => {
    const lstart = "Thu Oct 30 22:13:44 2026";
    const stdout = [
      `  700   700   700 Ss+  s000     ${lstart}   zsh            -zsh`,
      `  710   710   710 S+   s001     ${lstart}   Code Helper    /Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper.app/Contents/MacOS/Code Helper --type=utility`,
    ].join("\n");
    const table = parsePsTableOutput(stdout);
    expect(table.lstartByPid.get(710)).toBe(lstart);
    expect(table.byPgrp.get(710)?.map((entry) => entry.pid)).toEqual([710]);
    expect(table.byTty.get("s001")?.map((entry) => entry.pid)).toEqual([710]);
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
