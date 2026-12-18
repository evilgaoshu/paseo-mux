import { describe, expect, it, vi } from "vitest";
import { readLiveLocalProcess, type ProcessIdentityDeps } from "../server/backend/process-instance.js";
import { processInstanceId } from "../server/harness/process-identity.js";

const psDeps = (stdout: string) => {
  const execFile = vi.fn<ProcessIdentityDeps["execFile"]>(async () => ({ stdout }));
  return { execFile, deps: { execFile, platform: "darwin" as const } };
};

/** Build a /proc stat line: pid (comm) state then fields 4..52, with starttime at field 22. */
const statLine = (pid: number, comm: string, starttime: string) => {
  const rest = Array.from({ length: 50 }, (_, i) => String(i + 4)); // fields 4..53
  rest[22 - 4] = starttime;
  return `${pid} (${comm}) S ${rest.join(" ")}\n`;
};

describe("processInstanceId", () => {
  it("returns pid@lstart, trimmed, from ps", async () => {
    const { deps } = psDeps("Thu Oct 30 22:13:44 2026\n");
    expect(await processInstanceId(4242, deps)).toBe("4242@Thu Oct 30 22:13:44 2026");
  });

  it("runs ps as an argv list with a 2 s timeout and LC_ALL=C, no shell", async () => {
    const { execFile, deps } = psDeps("Thu Oct 30 22:13:44 2026\n");
    await processInstanceId(77, deps);
    expect(execFile).toHaveBeenCalledTimes(1);
    const [file, args, options] = execFile.mock.calls[0]!;
    expect(file).toBe("/bin/ps");
    expect(args).toEqual(["-o", "lstart=", "-p", "77"]);
    expect(options.timeout).toBe(2000);
    expect(options.env.LC_ALL).toBe("C");
    expect(options).not.toHaveProperty("shell");
  });

  it("different start times give different ids for the same pid", async () => {
    const a = await processInstanceId(9, psDeps("Thu Oct 30 22:13:44 2026").deps);
    const b = await processInstanceId(9, psDeps("Fri Oct 31 01:00:00 2026").deps);
    expect(a).not.toBe(b);
  });

  it("trims the trailing column padding real macOS ps emits after lstart", async () => {
    const { deps } = psDeps("Sat Oct 31 00:33:57 2026    \n");
    expect(await processInstanceId(9, deps)).toBe("9@Sat Oct 31 00:33:57 2026");
  });

  it("throws when ps fails", async () => {
    const deps = { execFile: async () => { throw new Error("ps exited 1"); }, platform: "darwin" as const };
    await expect(processInstanceId(9, deps)).rejects.toThrow(/ps exited 1/);
  });

  it("throws on empty or blank ps output", async () => {
    await expect(processInstanceId(9, psDeps("").deps)).rejects.toThrow(/no start time/);
    await expect(processInstanceId(9, psDeps("  \n").deps)).rejects.toThrow(/no start time/);
  });

  it("accepts a space-padded day of month", async () => {
    expect(await processInstanceId(9, psDeps("Sat Nov  7 03:04:05 2026\n").deps)).toBe("9@Sat Nov  7 03:04:05 2026");
  });

  it("throws on ps's `?` placeholder for a process it cannot inspect, so no shared id is returned", async () => {
    await expect(processInstanceId(1, psDeps("?\n").deps)).rejects.toThrow(/unrecognised start time/);
  });

  it("throws on any other non-lstart text", async () => {
    for (const text of ["garbage", "Thu Oct 30 22:13:44", "Thu Oct 30 22:13:44 2026 extra", "Thu Okt 30 22:13:44 2026", "jeu. oct. 30 22:13:44 2026", "ps: no such process"]) {
      await expect(processInstanceId(9, psDeps(text).deps), text).rejects.toThrow(/unrecognised start time/);
    }
  });

  it("rejects a non-positive or fractional pid without spawning", async () => {
    const { execFile, deps } = psDeps("x");
    for (const pid of [0, -1, 1.5, NaN]) await expect(processInstanceId(pid, deps)).rejects.toThrow(/invalid pid/);
    expect(execFile).not.toHaveBeenCalled();
  });

  describe("linux /proc", () => {
    const linux = (stat: string | Error) => {
      const readFile = vi.fn<ProcessIdentityDeps["readFile"]>(async () => { if (stat instanceof Error) throw stat; return stat; });
      const execFile = vi.fn<ProcessIdentityDeps["execFile"]>(async () => ({ stdout: "unused" }));
      return { readFile, execFile, deps: { readFile, execFile, platform: "linux" as const } };
    };

    it("reads field 22 of /proc/<pid>/stat and never runs ps", async () => {
      const { readFile, execFile, deps } = linux(statLine(321, "node", "123456789"));
      expect(await processInstanceId(321, deps)).toBe("321@123456789");
      expect(readFile.mock.calls[0]![0]).toBe("/proc/321/stat");
      expect(execFile).not.toHaveBeenCalled();
    });

    it("survives a comm with spaces and parentheses", async () => {
      const { deps } = linux(statLine(5, "my (weird) proc )x", "987"));
      expect(await processInstanceId(5, deps)).toBe("5@987");
    });

    it("throws when /proc cannot be read", async () => {
      await expect(processInstanceId(5, linux(new Error("ENOENT")).deps)).rejects.toThrow(/ENOENT/);
    });

    it("throws on a truncated or non-numeric stat", async () => {
      await expect(processInstanceId(5, linux("5 (node) S 1 2 3\n").deps)).rejects.toThrow(/malformed/);
      await expect(processInstanceId(5, linux("garbage").deps)).rejects.toThrow(/malformed/);
      await expect(processInstanceId(5, linux("").deps)).rejects.toThrow(/malformed/);
    });
  });
});

describe("readLiveLocalProcess", () => {
  const linuxStatWithState = (pid: number, comm: string, state: string, starttime: string) => {
    const rest = Array.from({ length: 50 }, (_, i) => String(i + 4));
    rest[22 - 4] = starttime;
    return `${pid} (${comm}) ${state} ${rest.join(" ")}\n`;
  };

  it("rejects non-positive or fractional pids without touching /proc or ps", async () => {
    const readFile = vi.fn<ProcessIdentityDeps["readFile"]>(async () => "");
    const execFile = vi.fn<ProcessIdentityDeps["execFile"]>(async () => ({ stdout: "" }));
    for (const pid of [0, -1, 1.5, NaN]) {
      await expect(readLiveLocalProcess(pid, { readFile, execFile, platform: "darwin" })).rejects.toThrow(/invalid pid/);
      await expect(readLiveLocalProcess(pid, { readFile, execFile, platform: "linux" })).rejects.toThrow(/invalid pid/);
    }
    expect(readFile).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
  });

  it("refuses win32 (fail closed)", async () => {
    await expect(readLiveLocalProcess(42, { platform: "win32" })).rejects.toThrow(/unsupported on win32/);
  });

  describe("linux /proc", () => {
    const makeLinuxDeps = (files: Record<string, string | Error>) => {
      const readFile = vi.fn<ProcessIdentityDeps["readFile"]>(async (path) => {
        const value = files[path];
        if (value instanceof Error) throw value;
        if (value === undefined) throw new Error(`ENOENT: ${path}`);
        return value;
      });
      const execFile = vi.fn<ProcessIdentityDeps["execFile"]>(async () => ({ stdout: "unused" }));
      return { readFile, execFile, deps: { readFile, execFile, platform: "linux" as const } };
    };

    it("parses /proc/<pid>/stat and /proc/<pid>/cmdline including comm with spaces/parens", async () => {
      const { readFile, execFile, deps } = makeLinuxDeps({
        "/proc/321/stat": linuxStatWithState(321, "zsh (login)", "S", "987654"),
        "/proc/321/cmdline": "-zsh\0-i\0\0",
      });
      await expect(readLiveLocalProcess(321, deps)).resolves.toEqual({
        pid: 321,
        name: "zsh (login)",
        argv: ["-zsh", "-i"],
        cmdline: "-zsh -i",
        instanceId: "321@987654",
      });
      expect(readFile).toHaveBeenCalledWith("/proc/321/stat", "utf8");
      expect(readFile).toHaveBeenCalledWith("/proc/321/cmdline", "utf8");
      expect(execFile).not.toHaveBeenCalled();
    });

    it("refuses zombie or dead states (Z, X, x) and missing state", async () => {
      for (const state of ["Z", "X", "x"]) {
        const { deps } = makeLinuxDeps({
          "/proc/12/stat": linuxStatWithState(12, "zsh", state, "555"),
          "/proc/12/cmdline": "-zsh\0",
        });
        await expect(readLiveLocalProcess(12, deps), state).rejects.toThrow(/not alive/);
      }
      const { deps: emptyAfterParen } = makeLinuxDeps({
        "/proc/12/stat": "12 (zsh)   \n",
        "/proc/12/cmdline": "-zsh\0",
      });
      await expect(readLiveLocalProcess(12, emptyAfterParen)).rejects.toThrow(/not alive/);
    });

    it("refuses empty /proc/<pid>/cmdline or malformed stat", async () => {
      for (const cmdline of ["", "\0", "\0\0"]) {
        const { deps } = makeLinuxDeps({
          "/proc/12/stat": linuxStatWithState(12, "zsh", "S", "555"),
          "/proc/12/cmdline": cmdline,
        });
        await expect(readLiveLocalProcess(12, deps)).rejects.toThrow(/empty \/proc cmdline/);
      }
      const { deps: badStat } = makeLinuxDeps({
        "/proc/12/stat": "12 (zsh) S 1 2 3\n",
        "/proc/12/cmdline": "-zsh\0",
      });
      await expect(readLiveLocalProcess(12, badStat)).rejects.toThrow(/no start time/);
    });
  });

  describe("darwin / POSIX targeted ps", () => {
    it("runs targeted per-pid ps -ww with LC_ALL=C (never psTableCache) and parses stat, lstart, ucomm, args", async () => {
      const execFile = vi.fn<ProcessIdentityDeps["execFile"]>(async () => ({
        stdout: "Ss   Sat Nov  7 03:04:05 2026     zsh   -zsh -l\n",
      }));
      const psTableCache = { get: vi.fn(async () => ({ table: null, fromCache: false })) };
      const proc = await readLiveLocalProcess(77, { execFile, psTableCache, platform: "darwin" });
      expect(proc).toEqual({
        pid: 77,
        name: "zsh",
        argv: ["-zsh", "-l"],
        cmdline: "-zsh -l",
        instanceId: "77@Sat Nov  7 03:04:05 2026",
      });
      expect(psTableCache.get).not.toHaveBeenCalled();
      expect(execFile).toHaveBeenCalledTimes(1);
      const [file, args, options] = execFile.mock.calls[0]!;
      expect(file).toBe("/bin/ps");
      expect(args).toEqual(["-ww", "-p", "77", "-o", "stat=,lstart=,ucomm=,args="]);
      expect(options.timeout).toBe(2000);
      expect(options.env.LC_ALL).toBe("C");
    });

    it("refuses zombie processes, unrecognised lstart, empty args, and unexpected line counts", async () => {
      const cases = [
        { stdout: "Z    Thu Oct 30 22:13:44 2026 zsh -zsh\n", match: /zombie/ },
        { stdout: "Z+   Thu Oct 30 22:13:44 2026 sh /bin/sh\n", match: /zombie/ },
        { stdout: "Ss   ? zsh -zsh\n", match: /unrecognised process line/ },
        { stdout: "Ss   Thu Okt 30 22:13:44 2026 zsh -zsh\n", match: /unrecognised process line/ },
        { stdout: "Ss   Thu Oct 30 22:13:44 2026 zsh\n", match: /empty args/ },
        { stdout: "Ss   Thu Oct 30 22:13:44 2026 zsh   \n", match: /empty args/ },
        { stdout: "\n", match: /unexpected output/ },
        { stdout: "Ss Thu Oct 30 22:13:44 2026 zsh -zsh\nSs Thu Oct 30 22:13:44 2026 zsh -zsh\n", match: /unexpected output/ },
      ];
      for (const tc of cases) {
        const { deps } = psDeps(tc.stdout);
        await expect(readLiveLocalProcess(9, deps), tc.stdout).rejects.toThrow(tc.match);
      }
    });
  });
});
