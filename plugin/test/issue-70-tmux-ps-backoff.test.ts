import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentInfo, PaneInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import {
  createTmuxClient,
  DEFAULT_TMUX_SNAPSHOT_CACHE_TTL_MS,
  TMUX_FIELD_SEP as SEP,
} from "../server/tmux/client.js";
import {
  createTmuxObserver,
  DEFAULT_TMUX_MAX_POLL_MS,
  DEFAULT_TMUX_POLL_MS,
  type TmuxObserverSnapshot,
} from "../server/tmux/observer.js";
import {
  createTmuxProcessInspector,
  normalizePsTty,
  parsePsTableOutput,
  type TmuxPaneSeed,
} from "../server/tmux/process.js";

afterEach(() => {
  vi.useRealTimers();
});

function makeSeed(overrides: Partial<TmuxPaneSeed> & Pick<TmuxPaneSeed, "paneId" | "panePid" | "paneTty">): TmuxPaneSeed {
  return {
    paneCurrentCommand: "zsh",
    paneCurrentPath: "/repo",
    ...overrides,
  };
}

function makePane(overrides: Partial<PaneInfo> = {}): PaneInfo {
  return {
    pane_id: "tmux:%1",
    terminal_id: "tmux:%1",
    workspace_id: "tmux:ws:$0",
    tab_id: "tmux:tab:@0",
    focused: true,
    number: 1,
    cwd: "/repo",
    foreground_cwd: "/repo",
    restore_error: null,
    label: "claude",
    agent: "claude",
    title: "claude",
    terminal_title: "claude",
    terminal_title_stripped: "claude",
    display_agent: "claude",
    agent_status: "idle",
    state_labels: {},
    tokens: {},
    agent_session: null,
    scroll: null,
    revision: 1,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "tmux:%1",
    name: "claude-1",
    agent: "claude",
    title: "claude",
    terminal_title: "claude",
    terminal_title_stripped: "claude",
    display_agent: "claude",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: null,
    workspace_id: "tmux:ws:$0",
    tab_id: "tmux:tab:@0",
    pane_id: "tmux:%1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: null,
    cwd: "/repo",
    foreground_cwd: "/repo",
    revision: 1,
    ...overrides,
  };
}

describe("macOS/BSD shared ps table inspector (#70 item 3)", () => {
  it("normalizes macOS and Linux tty names consistently", () => {
    expect(normalizePsTty("/dev/ttys003")).toBe("s003");
    expect(normalizePsTty("ttys003")).toBe("s003");
    expect(normalizePsTty("s003")).toBe("s003");
    expect(normalizePsTty("/dev/pts/12")).toBe("pts/12");
    expect(normalizePsTty("pts/12")).toBe("pts/12");
    expect(normalizePsTty("??")).toBeNull();
    expect(normalizePsTty("?")).toBeNull();
    expect(normalizePsTty("")).toBeNull();
  });

  it("keeps the ucomm name and --resume argv intact when the executable path contains spaces", () => {
    // With `ucomm` the name column is the executable's basename, so a spaced macOS path only lives in `args`.
    const parsed = parsePsTableOutput(
      "  105   100   105   105 S+   s000       02:15 Thu Oct  3 22:13:44 2026   claude   /Users/x/Library/Application Support/foo/bin/claude --resume abc\n",
    );
    const entry = parsed.byPid.get(105)!;
    expect(entry.ppid).toBe(100);
    expect(entry.elapsedSec).toBe(135);
    expect(entry.lstart).toBe("Thu Oct  3 22:13:44 2026");
    expect(entry.process.name).toBe("claude");
    expect(entry.process.argv?.slice(-2)).toEqual(["--resume", "abc"]);
  });

  it("spawns one shared ps -axww per TTL regardless of pane count and matches s003 <-> /dev/ttys003", async () => {
    let clock = 1_000;
    const psCalls: string[][] = [];
    const lstart = "Thu Oct 30 22:13:44 2026";
    const psStdout = [
      `    1     0     1    -1 Ss   ??       10-00:00:00 ${lstart}  launchd /sbin/launchd`,
      `  500     1   500    -1 S    ??          01:10:00 ${lstart} Electron /Applications/Visual Studio Code.app/Contents/MacOS/Electron --type=renderer`,
      `  100     1   100   105 Ss   s000           12:00 ${lstart}      zsh -zsh`,
      `  105   100   105   105 S+   s000           05:30 ${lstart}   claude claude --resume sess-1`,
      `  200     1   200   205 Ss   s001           12:00 ${lstart}      zsh -zsh`,
      `  206   205   205   205 S+   s001           01:00 ${lstart}     node node codex-helper.js`,
      `  205   200   205   205 S+   s001           05:00 ${lstart}    codex codex --model gpt-5`,
      `  300     1   300   300 Ss+  s002           12:00 ${lstart}      zsh -zsh`,
      `  405     1   405   405 S+   s003           04:00 ${lstart}      agy agy --session agy-1`,
      `  505     1   505   505 S+   ttys004        03:00 ${lstart}       pi pi --mode tui`,
    ].join("\n");

    const parsed = parsePsTableOutput(psStdout, clock);
    expect(parsed.byPid.has(1)).toBe(false);
    expect(parsed.byPid.has(500)).toBe(false);
    expect(parsed.lstartByPid.get(1)).toBe(lstart);
    expect(parsed.lstartByPid.get(500)).toBe(lstart);
    expect(parsed.byTty.has("s003")).toBe(true);
    expect(parsed.byTty.has("s004")).toBe(true);

    const inspect = createTmuxProcessInspector({
      platform: "darwin",
      now: () => clock,
      execFile: async (_file, args) => {
        psCalls.push(args);
        return { stdout: psStdout };
      },
    });

    // 5 panes inspected concurrently (3 by shell pid+tpgid, 2 by tty-only fallback with missing/0 panePid)
    const results = await Promise.all([
      inspect(makeSeed({ paneId: "tmux:%1", panePid: 100, paneTty: "/dev/ttys000" })),
      inspect(makeSeed({ paneId: "tmux:%2", panePid: 200, paneTty: "/dev/ttys001" })),
      inspect(makeSeed({ paneId: "tmux:%3", panePid: 300, paneTty: "/dev/ttys002" })),
      inspect(makeSeed({ paneId: "tmux:%4", panePid: 0, paneTty: "/dev/ttys003" })),
      inspect(makeSeed({ paneId: "tmux:%5", panePid: 9999, paneTty: "/dev/ttys004" })),
    ]);

    expect(psCalls).toHaveLength(1);
    expect(psCalls[0]).toEqual(["-ax", "-ww", "-o", "pid=,ppid=,pgid=,tpgid=,stat=,tty=,etime=,lstart=,ucomm=,args="]);

    expect(results[0]!.foreground_process_group_id).toBe(105);
    expect(results[0]!.foreground_processes[0]).toMatchObject({
      pid: 105,
      name: "claude",
      argv: ["claude", "--resume", "sess-1"],
    });
    // Group leader (205) sorted ahead of child (206)
    expect(results[1]!.foreground_process_group_id).toBe(205);
    expect(results[1]!.foreground_processes.map((p) => p.pid)).toEqual([205, 206]);
    expect(results[2]!.foreground_process_group_id).toBe(300);
    expect(results[2]!.foreground_processes[0]?.name).toBe("zsh");
    // Matched via normalized tty s003 <-> /dev/ttys003 and ttys004 <-> /dev/ttys004
    expect(results[3]!.foreground_process_group_id).toBe(405);
    expect(results[3]!.foreground_processes[0]?.name).toBe("agy");
    expect(results[4]!.foreground_process_group_id).toBe(505);
    expect(results[4]!.foreground_processes[0]?.name).toBe("pi");

    // Subsequent sequential reads within the 500ms TTL still reuse the single ps table.
    clock += 400;
    await inspect(makeSeed({ paneId: "tmux:%1", panePid: 100, paneTty: "/dev/ttys000" }));
    await inspect(makeSeed({ paneId: "tmux:%4", panePid: 0, paneTty: "/dev/ttys003" }));
    expect(psCalls).toHaveLength(1);

    // After TTL expires, one fresh shared ps scan runs.
    clock += 200;
    await inspect(makeSeed({ paneId: "tmux:%1", panePid: 100, paneTty: "/dev/ttys000" }));
    expect(psCalls).toHaveLength(2);
  });

  it("rescans shared ps once on a cached miss before falling back to per-tty ps", async () => {
    let clock = 5_000;
    const psCalls: string[][] = [];
    const lstart = "Thu Oct 30 22:13:44 2026";
    let tableOut = `  100     1   100   100 Ss+  s000           05:00 ${lstart}      zsh -zsh\n`;

    const inspect = createTmuxProcessInspector({
      platform: "darwin",
      now: () => clock,
      execFile: async (_file, args) => {
        psCalls.push(args);
        return { stdout: tableOut };
      },
    });

    const p1 = await inspect(makeSeed({ paneId: "tmux:%1", panePid: 100, paneTty: "/dev/ttys000" }));
    expect(p1.foreground_processes[0]?.name).toBe("zsh");
    expect(psCalls).toHaveLength(1);

    // New pane %2 spawns within TTL on s001 -> misses cached table -> single fresh shared rescan resolves it.
    clock += 100;
    tableOut += `  200     1   200   210 Ss   s001           01:00 ${lstart}      zsh -zsh\n  210   200   210   210 S+   s001           00:10 ${lstart}   claude claude\n`;
    const p2 = await inspect(makeSeed({ paneId: "tmux:%2", panePid: 200, paneTty: "/dev/ttys001" }));
    expect(p2.foreground_process_group_id).toBe(210);
    expect(p2.foreground_processes[0]?.name).toBe("claude");
    expect(psCalls).toHaveLength(2);
    expect(psCalls.every((args) => args[0] === "-ax" && args.includes("-ww"))).toBe(true);
  });

  it("never resolves a new pane from a cached table's reused tty when the table predates the pane's shell", async () => {
    let clock = 5_000;
    const psCalls: string[][] = [];
    const lstart = "Thu Oct 30 22:13:44 2026";
    // A closed pane's shell (pid 100) still sits on s000 in the cached table.
    let tableOut = `  100     1   100   100 Ss+  s000           05:00 ${lstart}     bash -bash\n`;
    const inspect = createTmuxProcessInspector({
      platform: "darwin",
      now: () => clock,
      execFile: async (_file, args) => {
        psCalls.push(args);
        return { stdout: tableOut };
      },
    });
    await inspect(makeSeed({ paneId: "tmux:%0", panePid: 100, paneTty: "/dev/ttys000" }));
    expect(psCalls).toHaveLength(1);

    // Within the TTL, macOS hands ttys000 to a new pane whose shell (300) runs node (310) in the foreground.
    clock += 100;
    tableOut = `  300     1   300   310 Ss   s000           00:20 ${lstart}     bash -bash\n  310   300   310   310 S+   s000           00:10 ${lstart}     node node tui.mjs\n`;
    const info = await inspect(makeSeed({ paneId: "tmux:%1", panePid: 300, paneTty: "/dev/ttys000" }));
    expect(info.foreground_process_group_id).toBe(310);
    expect(info.foreground_processes[0]?.name).toBe("node");
    expect(psCalls).toHaveLength(2);
  });

  it("falls back to per-tty ps -t when shared ps fails or returns unparseable output", async () => {
    const psCalls: string[][] = [];
    const inspect = createTmuxProcessInspector({
      platform: "darwin",
      now: () => 1_000,
      execFile: async (_file, args) => {
        psCalls.push(args);
        if (args[0] === "-ax") {
          throw new Error("ps -ax -ww rejected");
        }
        return { stdout: "  250 250 S+ codex codex --model gpt-5\n" };
      },
    });

    const info = await inspect(makeSeed({ paneId: "tmux:%1", panePid: 100, paneTty: "/dev/ttys003" }));
    expect(info.foreground_process_group_id).toBe(250);
    expect(info.foreground_processes[0]?.name).toBe("codex");
    expect(psCalls).toHaveLength(2);
    expect(psCalls[0]?.[0]).toBe("-ax");
    expect(psCalls[0]).toContain("-ww");
    expect(psCalls[1]).toEqual(["-ww", "-t", "ttys003", "-o", "pid=,pgid=,stat=,ucomm=,args="]);
  });
});

describe("TmuxClient TTL alignment and bounded-concurrency captureSnapshot (#70 item 3)", () => {
  it("aligns DEFAULT_TMUX_SNAPSHOT_CACHE_TTL_MS with DEFAULT_TMUX_POLL_MS", () => {
    expect(DEFAULT_TMUX_SNAPSHOT_CACHE_TTL_MS).toBe(DEFAULT_TMUX_POLL_MS);
  });

  it("inspects all panes before capture-pane using bounded concurrency, preserves order, and spawns one macOS ps", async () => {
    let clock = 10_000;
    const psCalls: string[][] = [];
    let captureInFlight = 0;
    let maxCaptureConcurrency = 0;
    const captureOrder: string[] = [];

    const paneCount = 12;
    const listPanesStdout = Array.from({ length: paneCount }, (_, i) => {
      const n = i + 1;
      const isAgent = n % 2 === 1; // 6 odd panes are claude, 6 even panes are zsh
      return [
        `%${n}`,
        "$0",
        "dev",
        "@0",
        "main",
        String(i),
        n === 1 ? "1" : "0",
        `/repo/${n}`,
        String(1000 + n),
        `/dev/ttys${String(n).padStart(3, "0")}`,
        isAgent ? "claude" : "zsh",
        `pane-${n}`,
      ].join(SEP);
    }).join("\n") + "\n";

    const lstart = "Thu Oct 30 22:13:44 2026";
    const psStdout = Array.from({ length: paneCount }, (_, i) => {
      const n = i + 1;
      const shellPid = 1000 + n;
      const tty = `s${String(n).padStart(3, "0")}`;
      if (n % 2 === 1) {
        const agentPid = 2000 + n;
        return [
          `${shellPid} 1 ${shellPid} ${agentPid} Ss ${tty} 05:00 ${lstart} zsh -zsh`,
          `${agentPid} ${shellPid} ${agentPid} ${agentPid} S+ ${tty} 01:00 ${lstart} claude claude`,
        ].join("\n");
      }
      return `${shellPid} 1 ${shellPid} ${shellPid} Ss+ ${tty} 05:00 ${lstart} zsh -zsh`;
    }).join("\n");

    const client = createTmuxClient({
      now: () => clock,
      hookStore: { stateDir: join(tmpdir(), "nonexistent-tmux-hooks-70"), home: tmpdir(), env: {} },
      processDeps: {
        platform: "darwin",
        now: () => clock,
        execFile: async (_file, args) => {
          psCalls.push(args);
          return { stdout: psStdout };
        },
      },
      execTmux: async (args) => {
        if (args[0] === "list-panes") return { stdout: listPanesStdout, stderr: "" };
        if (args[0] === "capture-pane") {
          const paneId = args[3]!;
          captureOrder.push(paneId);
          captureInFlight++;
          maxCaptureConcurrency = Math.max(maxCaptureConcurrency, captureInFlight);
          // Advance simulated clock past the 500ms ps table TTL during capture-pane: because Phase 1
          // finishes all process inspection first, this must NOT trigger a second ps scan.
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
          clock += 200;
          captureInFlight--;
          return { stdout: "All done.\n? for shortcuts\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const snap = await client.snapshotState();

    // Only one macOS ps -ax -ww call across all 12 panes, despite clock advancing > 500ms during capture-pane.
    expect(psCalls).toHaveLength(1);
    expect(psCalls[0]?.[0]).toBe("-ax");
    expect(psCalls[0]).toContain("-ww");

    // capture-pane ran concurrently (>1) for the 6 agent panes only, bounded within <= 8.
    expect(captureOrder).toHaveLength(6);
    expect(maxCaptureConcurrency).toBeGreaterThan(1);
    expect(maxCaptureConcurrency).toBeLessThanOrEqual(8);

    // Returned panes and agents preserve original tmux list-panes order.
    expect(snap.panes.map((p) => p.pane_id)).toEqual(Array.from({ length: paneCount }, (_, i) => `tmux:%${i + 1}`));
    expect(snap.agents.map((a) => a.pane_id)).toEqual(["tmux:%1", "tmux:%3", "tmux:%5", "tmux:%7", "tmux:%9", "tmux:%11"]);
  });

  it("caps inspectProcess concurrency at 8 while preserving pane order", async () => {
    let inspectInFlight = 0;
    let maxInspectConcurrency = 0;
    const paneCount = 14;
    const listPanesStdout = Array.from({ length: paneCount }, (_, i) =>
      [`%${i + 1}`, "$0", "dev", "@0", "main", String(i), "0", "/repo", String(100 + i), `/dev/pts/${i}`, "zsh", `p${i + 1}`].join(SEP),
    ).join("\n") + "\n";

    const client = createTmuxClient({
      hookStore: { stateDir: join(tmpdir(), "nonexistent-tmux-hooks-70b"), home: tmpdir(), env: {} },
      execTmux: async (args) => (args[0] === "list-panes" ? { stdout: listPanesStdout, stderr: "" } : { stdout: "", stderr: "" }),
      inspectProcess: async (seed): Promise<PaneProcessInfo> => {
        inspectInFlight++;
        maxInspectConcurrency = Math.max(maxInspectConcurrency, inspectInFlight);
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        inspectInFlight--;
        return {
          pane_id: seed.paneId,
          shell_pid: seed.panePid,
          foreground_process_group_id: seed.panePid,
          tty: seed.paneTty,
          foreground_processes: [
            { pid: seed.panePid, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cmdline: "-zsh", cwd: "/repo" },
          ],
        };
      },
    });

    const snap = await client.snapshotState();
    expect(maxInspectConcurrency).toBeGreaterThan(1);
    expect(maxInspectConcurrency).toBeLessThanOrEqual(8);
    expect(snap.panes.map((p) => p.pane_id)).toEqual(Array.from({ length: paneCount }, (_, i) => `tmux:%${i + 1}`));
  });
});

describe("createTmuxObserver adaptive idle backoff (#70 item 3)", () => {
  it("backs off poll interval when idle and resets immediately on change, working/blocked status, or reconnect", async () => {
    vi.useFakeTimers();

    const pollTimes: number[] = [];
    let currentSnap: TmuxObserverSnapshot = {
      panes: [makePane({ agent_status: "idle", title: "idle-1" })],
      agents: [makeAgent({ agent_status: "idle", title: "idle-1" })],
    };
    let shouldFailNext = false;

    const sub = createTmuxObserver(
      {
        snapshotState: async () => {
          pollTimes.push(Date.now());
          if (shouldFailNext) {
            shouldFailNext = false;
            throw new Error("transient tmux error");
          }
          return currentSnap;
        },
      },
      { pollMs: DEFAULT_TMUX_POLL_MS, maxPollMs: DEFAULT_TMUX_MAX_POLL_MS },
    );

    const events: string[] = [];
    const pump = (async () => {
      for await (const ev of sub) {
        events.push(ev.event);
      }
    })();

    // Initial poll at t=0
    await vi.advanceTimersByTimeAsync(0);
    expect(pollTimes).toHaveLength(1);
    expect(events).toEqual(["observer.connected", "pane.agent_detected"]);

    // 3 unchanged idle polls stay at base 1500ms (streaks 1, 2, 3)
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(1500);
    }
    expect(pollTimes).toHaveLength(4);

    // 4th unchanged idle poll hits streak 4 -> next wait doubles to 3000ms
    await vi.advanceTimersByTimeAsync(1500);
    expect(pollTimes).toHaveLength(5);

    await vi.advanceTimersByTimeAsync(1500);
    expect(pollTimes).toHaveLength(5); // still sleeping for 3000ms
    await vi.advanceTimersByTimeAsync(1500);
    expect(pollTimes).toHaveLength(6); // fired at +3000ms; next wait doubles to 6000ms (capped)

    await vi.advanceTimersByTimeAsync(5999);
    expect(pollTimes).toHaveLength(6);
    await vi.advanceTimersByTimeAsync(1);
    expect(pollTimes).toHaveLength(7); // fired at +6000ms

    // Still capped at 6000ms (does not grow to 12000ms)
    await vi.advanceTimersByTimeAsync(6000);
    expect(pollTimes).toHaveLength(8);

    // A pane change resets interval back to 1500ms immediately
    currentSnap = {
      panes: [makePane({ agent_status: "idle", title: "idle-2", revision: 2 })],
      agents: [makeAgent({ agent_status: "idle", title: "idle-2", revision: 2 })],
    };
    await vi.advanceTimersByTimeAsync(6000);
    expect(pollTimes).toHaveLength(9);
    await vi.advanceTimersByTimeAsync(1500);
    expect(pollTimes).toHaveLength(10); // back to 1500ms!

    // Working agent never backs off even across many unchanged polls
    currentSnap = {
      panes: [makePane({ agent_status: "working", title: "idle-2", revision: 3 })],
      agents: [makeAgent({ agent_status: "working", title: "idle-2", revision: 3 })],
    };
    await vi.advanceTimersByTimeAsync(1500);
    const beforeWorking = pollTimes.length;
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(1500);
    }
    expect(pollTimes.length - beforeWorking).toBe(6);

    // Blocked agent also stays at base 1500ms
    currentSnap = {
      panes: [makePane({ agent_status: "blocked", title: "idle-2", revision: 4 })],
      agents: [makeAgent({ agent_status: "blocked", title: "idle-2", revision: 4 })],
    };
    await vi.advanceTimersByTimeAsync(1500);
    const beforeBlocked = pollTimes.length;
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(1500);
    }
    expect(pollTimes.length - beforeBlocked).toBe(6);

    // Back to idle -> back off to 3000ms -> transient failure resets retry wait to 1500ms
    currentSnap = {
      panes: [makePane({ agent_status: "idle", title: "idle-2", revision: 5 })],
      agents: [makeAgent({ agent_status: "idle", title: "idle-2", revision: 5 })],
    };
    await vi.advanceTimersByTimeAsync(1500); // status changed -> reset
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(1500); // streaks 1..4 -> now backed off to 3000ms
    }
    shouldFailNext = true;
    const beforeErr = pollTimes.length;
    await vi.advanceTimersByTimeAsync(3000); // error fires and resets wait to 1500ms
    expect(pollTimes.length).toBe(beforeErr + 1);
    expect(events.at(-1)).toBe("observer.disconnected");

    await vi.advanceTimersByTimeAsync(1500); // reconnects promptly at 1500ms
    expect(pollTimes.length).toBe(beforeErr + 2);
    expect(events.at(-1)).toBe("observer.connected");

    sub.close();
    await pump;
  });

  it("local activity resets idle backoff and cuts a backed-off sleep down to pollMs", async () => {
    vi.useFakeTimers();

    const pollTimes: number[] = [];
    const snap: TmuxObserverSnapshot = {
      panes: [makePane({ agent_status: "idle", title: "idle-1" })],
      agents: [makeAgent({ agent_status: "idle", title: "idle-1" })],
    };
    const listeners = new Set<() => void>();
    const sub = createTmuxObserver(
      {
        snapshotState: async () => {
          pollTimes.push(Date.now());
          return snap;
        },
      },
      {
        pollMs: DEFAULT_TMUX_POLL_MS,
        maxPollMs: DEFAULT_TMUX_MAX_POLL_MS,
        onActivity: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    );
    const pump = (async () => {
      for await (const _ of sub) { /* drain */ }
    })();

    // Back off to the 6000ms cap: initial poll + 4 idle polls at 1500 + one at 3000.
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(1500);
    await vi.advanceTimersByTimeAsync(3000);
    expect(pollTimes).toHaveLength(6);
    const sleepStart = Date.now();

    // 500ms into the 6000ms sleep Paseo sends input: the next poll lands 1500ms later, not 5500ms later.
    await vi.advanceTimersByTimeAsync(500);
    expect(listeners.size).toBe(1);
    for (const listener of listeners) listener();
    await vi.advanceTimersByTimeAsync(1499);
    expect(pollTimes).toHaveLength(6);
    await vi.advanceTimersByTimeAsync(1);
    expect(pollTimes).toHaveLength(7);
    expect(pollTimes[6]! - sleepStart).toBe(2000);

    // The streak restarted too: the following idle polls are back at the 1500ms base.
    await vi.advanceTimersByTimeAsync(1500);
    expect(pollTimes).toHaveLength(8);

    sub.close();
    await pump;
    expect(listeners.size).toBe(0);
  });
});
