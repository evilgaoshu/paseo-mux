import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchBackendRequest, type PaneBackend, type SendKeysOptions } from "../server/backend/pane-backend.js";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import { BackendError } from "../server/backend/types.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { piAdapter as realPiAdapter } from "../server/harness/pi/adapter.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { LaunchError } from "../server/launch.js";
import { resetAgentInPane } from "../server/reset.js";
import { RestartError, restartAgent, type RestartDeps } from "../server/restart.js";
import { createRexClient } from "../server/rex/client.js";
import { MuxHarnessSession } from "../server/session.js";
import { createTmuxClient } from "../server/tmux/client.js";
import { TMUX_FIELD_SEP } from "../server/tmux/exec.js";
import { createTmuxProcessInspector, type TmuxProcessInspector } from "../server/tmux/process.js";
import { mockBackendRequest } from "./fake-backend.js";
import { owningProcess } from "./support/origin-owner.js";

const SEP = TMUX_FIELD_SEP;
const piAdapter = {
  ...realPiAdapter,
  inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: "restarted" }),
};

function makeTmuxPaneLine(overrides: {
  id?: string;
  command?: string;
  pid?: string;
  paneInMode?: "0" | "1";
  alternateOn?: "0" | "1";
  paneDead?: "0" | "1";
  title?: string;
} = {}): string {
  return [
    overrides.id ?? "%5",
    "$0",
    "dev",
    "@0",
    "main",
    "0",
    "1",
    "/repo",
    overrides.pid ?? "100",
    "/dev/pts/5",
    overrides.command ?? "zsh",
    overrides.paneInMode ?? "0",
    overrides.alternateOn ?? "0",
    overrides.paneDead ?? "0",
    "120",
    "40",
    overrides.title ?? "shell",
  ].join(SEP) + "\n";
}

function makeFakeSessionAdapter(): HarnessAdapter {
  return {
    ...claudeAdapter,
    id: "fake",
    label: "Fake",
    nativeKinds: ["fake"],
    turnEvidence: "status",
    interruptKeys: ["esc"],
    isOccupant: (proc) => proc.foreground_processes.some((p) => p.name === "fake" || p.name === "claude"),
    inspectInput: async ({ pid }) => ({ pid, instanceId: `fake:${pid}` }),
    submitPrompt: async () => ({ type: "accepted" }),
  };
}

describe("tmux startAgent plain-shell and probe-failure write guards (#271 P0-3)", () => {
  let dir = "";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "paseo-mux-write-guards-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("refuses sh -c build.sh, bash wrapper.sh, empty foreground list, and failed OS process probe with zero writes", async () => {
    const failingOsInspector = createTmuxProcessInspector({
      platform: "linux",
      readFile: async () => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      },
      readdir: async () => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      },
      execFile: async () => {
        throw new Error("ps failed");
      },
    });

    const cases: Array<{
      label: string;
      paneCommand: string;
      inspectProcess: TmuxProcessInspector;
    }> = [
      {
        label: "sh -c build.sh",
        paneCommand: "sh",
        inspectProcess: async (seed) => ({
          pane_id: seed.paneId,
          shell_pid: 100,
          foreground_process_group_id: 100,
          tty: seed.paneTty,
          foreground_processes: [
            { pid: 100, name: "sh", argv0: "sh", argv: ["sh", "-c", "build.sh"], cmdline: "sh -c build.sh", cwd: "/repo" },
          ],
        }),
      },
      {
        label: "bash wrapper.sh",
        paneCommand: "bash",
        inspectProcess: async (seed) => ({
          pane_id: seed.paneId,
          shell_pid: 100,
          foreground_process_group_id: 100,
          tty: seed.paneTty,
          foreground_processes: [
            { pid: 100, name: "bash", argv0: "bash", argv: ["bash", "wrapper.sh"], cmdline: "bash wrapper.sh", cwd: "/repo" },
          ],
        }),
      },
      {
        label: "empty foreground_processes",
        paneCommand: "zsh",
        inspectProcess: async (seed) => ({
          pane_id: seed.paneId,
          shell_pid: 100,
          foreground_process_group_id: 100,
          tty: seed.paneTty,
          foreground_processes: [],
        }),
      },
      {
        label: "failed OS process probe (foreground_unknown fallbackProcessInfo)",
        paneCommand: "sh",
        inspectProcess: async (seed, opts) => {
          const info = await failingOsInspector(seed, opts);
          expect(info.foreground_unknown).toBe(true);
          expect(info.foreground_processes).toEqual([]);
          return info;
        },
      },
    ];

    for (const testCase of cases) {
      const writeCalls: string[][] = [];
      let inspectCount = 0;
      const client = createTmuxClient({
        hookStore: { stateDir: join(dir, `hooks-${testCase.label.replace(/\W+/g, "-")}`), home: dir, env: {} },
        sleep: async () => {},
        execTmux: async (args) => {
          if (args[0] === "list-panes") {
            return { stdout: makeTmuxPaneLine({ command: testCase.paneCommand }), stderr: "" };
          }
          writeCalls.push([...args]);
          return { stdout: "", stderr: "" };
        },
        inspectProcess: async (seed, opts) => {
          inspectCount += 1;
          return testCase.inspectProcess!(seed, opts);
        },
      });

      await expect(
        client.startAgent({ kind: "claude", paneId: "tmux:%5", name: "worker" }),
        testCase.label,
      ).rejects.toMatchObject({ code: "agent_pane_busy" });
      expect(writeCalls, testCase.label).toEqual([]);
      // Reusing an existing pane fails fast without duplicating caller-side retry loops.
      expect(inspectCount, testCase.label).toBe(1);
    }
  });

  it("allows plain interactive shells (zsh, -zsh, bash) to start normally", async () => {
    const shells = [
      { name: "zsh", argv: ["zsh"] },
      { name: "zsh", argv: ["-zsh"] },
      { name: "bash", argv: ["/bin/bash"] },
    ];
    for (const shell of shells) {
      const writeCalls: string[][] = [];
      const client = createTmuxClient({
        hookStore: { stateDir: join(dir, `hooks-ok-${shell.argv[0]!.replace(/\W+/g, "")}`), home: dir, env: {} },
        execTmux: async (args) => {
          if (args[0] === "list-panes") {
            return { stdout: makeTmuxPaneLine({ command: shell.name }), stderr: "" };
          }
          writeCalls.push([...args]);
          return { stdout: "", stderr: "" };
        },
        inspectProcess: async (seed) => ({
          pane_id: seed.paneId,
          shell_pid: 100,
          foreground_process_group_id: 100,
          tty: seed.paneTty,
          foreground_processes: [
            { pid: 100, name: shell.name, argv0: shell.argv[0]!, argv: shell.argv, cmdline: shell.argv.join(" "), cwd: "/repo" },
          ],
        }),
      });

      const started = await client.startAgent({ kind: "claude", paneId: "tmux:%5", name: "ok-worker" });
      expect(started.type).toBe("agent_started");
      expect(writeCalls.some((c) => c[0] === "send-keys" && c[1] === "-l")).toBe(true);
    }
  });

  it("recovers from transient empty probes on a freshly created pane (!paneId), and still refuses if never verified", async () => {
    const sleepCalls: number[] = [];
    const writeCalls: string[][] = [];
    let probeCalls = 0;

    const recoveringClient = createTmuxClient({
      hookStore: { stateDir: join(dir, "hooks-new-pane-ok"), home: dir, env: {} },
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      execTmux: async (args) => {
        if (args[0] === "list-sessions") return { stdout: `$0${SEP}dev${SEP}/repo\n`, stderr: "" };
        if (args[0] === "new-window") return { stdout: `$0${SEP}@1${SEP}%9${SEP}/repo${SEP}/repo\n`, stderr: "" };
        if (args[0] === "list-panes") {
          return { stdout: makeTmuxPaneLine({ id: "%9", command: "zsh" }), stderr: "" };
        }
        writeCalls.push([...args]);
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => {
        probeCalls += 1;
        if (probeCalls <= 2) {
          return {
            pane_id: seed.paneId,
            shell_pid: 100,
            foreground_process_group_id: 100,
            tty: seed.paneTty,
            foreground_processes: [],
          };
        }
        return {
          pane_id: seed.paneId,
          shell_pid: 100,
          foreground_process_group_id: 100,
          tty: seed.paneTty,
          foreground_processes: [{ pid: 100, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cmdline: "-zsh", cwd: "/repo" }],
        };
      },
    });

    const started = await recoveringClient.startAgent({ kind: "claude", workspaceId: "tmux:ws:$0", name: "fresh" });
    expect(started.type).toBe("agent_started");
    expect(probeCalls).toBe(3);
    expect(sleepCalls).toHaveLength(2);
    expect(writeCalls.filter((c) => c[0] === "send-keys" && c[1] === "-l")).toHaveLength(1);

    // If the fresh pane never reaches a verified plain shell, refuse with zero send-keys writes.
    const stuckWrites: string[][] = [];
    let stuckProbes = 0;
    const stuckClient = createTmuxClient({
      hookStore: { stateDir: join(dir, "hooks-new-pane-stuck"), home: dir, env: {} },
      sleep: async () => {},
      execTmux: async (args) => {
        if (args[0] === "list-sessions") return { stdout: `$0${SEP}dev${SEP}/repo\n`, stderr: "" };
        if (args[0] === "new-window") return { stdout: `$0${SEP}@1${SEP}%9${SEP}/repo${SEP}/repo\n`, stderr: "" };
        if (args[0] === "list-panes") {
          return { stdout: makeTmuxPaneLine({ id: "%9", command: "zsh" }), stderr: "" };
        }
        stuckWrites.push([...args]);
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => {
        stuckProbes += 1;
        return {
          pane_id: seed.paneId,
          shell_pid: 100,
          foreground_process_group_id: 100,
          tty: seed.paneTty,
          foreground_processes: [],
        };
      },
    });

    await expect(
      stuckClient.startAgent({ kind: "claude", workspaceId: "tmux:ws:$0", name: "never-ready" }),
    ).rejects.toMatchObject({ code: "agent_pane_busy" });
    expect(stuckProbes).toBeGreaterThan(1);
    expect(stuckWrites.filter((c) => c[0] === "send-keys")).toEqual([]);
  });
});

describe("pane.send_keys write-guard contract across tmux and Rex (#271 P0-3)", () => {
  let dir = "";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "paseo-mux-send-keys-guards-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("dispatchBackendRequest forwards check_writable and expected_pid while keeping default options untouched", async () => {
    const received: Array<{ paneId: string; keys: readonly string[]; options: SendKeysOptions | undefined }> = [];
    const backend = {
      paneSendKeys: async (paneId: string, keys: readonly string[], options?: SendKeysOptions) => {
        received.push({ paneId, keys, options });
        return { type: "ok" as const };
      },
    } as unknown as PaneBackend;

    const controller = new AbortController();
    const baseOpts = { signal: controller.signal };
    await dispatchBackendRequest(backend, "test", "pane.send_keys", { pane_id: "p1", keys: ["esc"] }, baseOpts);
    await dispatchBackendRequest(
      backend,
      "test",
      "pane.send_keys",
      { pane_id: "p1", keys: ["esc"], check_writable: true, expected_pid: 4242 },
      baseOpts,
    );
    await dispatchBackendRequest(
      backend,
      "test",
      "pane.send_keys",
      { pane_id: "p1", keys: [], check_writable: true },
      baseOpts,
    );

    expect(received[0]?.options).toBe(baseOpts);
    expect(received[1]?.options).toEqual({ signal: controller.signal, checkWritable: true, expectedPid: 4242 });
    expect(received[2]?.options).toEqual({ signal: controller.signal, checkWritable: true });
  });

  it("tmux pane.send_keys guards copy-mode, dead panes, and expected_pid when requested while keeping raw calls unguarded", async () => {
    const writeCalls: string[][] = [];
    let paneInMode: "0" | "1" = "1";
    let paneDead: "0" | "1" = "0";
    let fgPid = 205;

    const client = createTmuxClient({
      hookStore: { stateDir: join(dir, "tmux-send-keys"), home: dir, env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          return { stdout: makeTmuxPaneLine({ command: "claude", paneInMode, paneDead }), stderr: "" };
        }
        writeCalls.push([...args]);
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 100,
        foreground_process_group_id: fgPid,
        tty: seed.paneTty,
        foreground_processes: [{ pid: fgPid, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/repo" }],
      }),
    });

    // Copy-mode blocks guarded send_keys and empty-keys probe.
    await expect(
      client.request("pane.send_keys", { pane_id: "tmux:%5", keys: ["esc"], check_writable: true, expected_pid: 205 }),
    ).rejects.toMatchObject({ code: "agent_not_ready", message: expect.stringMatching(/copy-mode/i) });
    await expect(
      client.request("pane.send_keys", { pane_id: "tmux:%5", keys: [], check_writable: true, expected_pid: 205 }),
    ).rejects.toMatchObject({ code: "agent_not_ready", message: expect.stringMatching(/copy-mode/i) });
    expect(writeCalls).toEqual([]);

    // Dead pane blocks guarded send_keys.
    paneInMode = "0";
    paneDead = "1";
    await expect(
      client.request("pane.send_keys", { pane_id: "tmux:%5", keys: ["esc"], check_writable: true, expected_pid: 205 }),
    ).rejects.toMatchObject({ code: "agent_not_ready", message: expect.stringMatching(/dead/i) });
    expect(writeCalls).toEqual([]);

    // Live writable pane: mismatched expected_pid rejects with process_changed and zero writes.
    paneDead = "0";
    fgPid = 999;
    await expect(
      client.request("pane.send_keys", { pane_id: "tmux:%5", keys: ["esc"], check_writable: true, expected_pid: 205 }),
    ).rejects.toMatchObject({ code: "process_changed" });
    expect(writeCalls).toEqual([]);

    // Matching PID with empty keys succeeds with zero writes; with ["esc"] sends once.
    fgPid = 205;
    await expect(
      client.request("pane.send_keys", { pane_id: "tmux:%5", keys: [], check_writable: true, expected_pid: 205 }),
    ).resolves.toEqual({ type: "ok" });
    expect(writeCalls).toEqual([]);

    await expect(
      client.request("pane.send_keys", { pane_id: "tmux:%5", keys: ["esc"], check_writable: true, expected_pid: 205 }),
    ).resolves.toEqual({ type: "ok" });
    expect(writeCalls).toEqual([["send-keys", "-t", "%5", "--", "Escape"]]);
  });

  it("Rex pane.send_keys blocks password prompts and PID mismatches, allows raw-mode TUI, and keeps raw send_keys unguarded", async () => {
    const writeCalls: string[][] = [];
    let currentInputMode: { echo: boolean; canonical: boolean; signals: boolean } = {
      echo: false,
      canonical: true,
      signals: true,
    };
    let fgPid = 4100;

    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "rex-send-keys"),
      env: {},
      readProcArgv: async () => null,
      execRex: async (args) => {
        const rest = args.filter((arg) => arg !== "--autostart=false");
        if (rest[0] === "ls") {
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
        }
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              windows: [
                {
                  window_id: "window:w-1",
                  label: "W1",
                  focused_block_id: "block:b-1",
                  layers: [{ blocks: [{ block_id: "block:b-1", label: "claude", creator_name: "com.superlogical.terminal" }] }],
                },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2]!;
          if (method === "input_mode") return { stdout: JSON.stringify(currentInputMode), stderr: "" };
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                child: { pid: 4000, name: "zsh" },
                foreground: { pid: fgPid, name: "claude", argv0: "claude", cwd: "/repo" },
              }),
              stderr: "",
            };
          }
          if (method === "program_status") {
            return { stdout: JSON.stringify({ records: [{ app: "claude", state: "working" }] }), stderr: "" };
          }
          if (method === "pwd") return { stdout: JSON.stringify({ pwd: "file://localhost/repo" }), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: "claude" }), stderr: "" };
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          return { stdout: "{}", stderr: "" };
        }
        if (rest[0] === "send-key") {
          writeCalls.push([...rest]);
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    try {
      // Hidden password input blocks guarded send_keys (both with keys and zero-key probe).
      await expect(
        client.request("pane.send_keys", {
          pane_id: "rex:block:b-1",
          keys: ["esc"],
          check_writable: true,
          expected_pid: 4100,
        }),
      ).rejects.toMatchObject({ code: "agent_not_ready", message: expect.stringMatching(/password input|echo disabled/i) });
      await expect(
        client.request("pane.send_keys", {
          pane_id: "rex:block:b-1",
          keys: [],
          check_writable: true,
          expected_pid: 4100,
        }),
      ).rejects.toMatchObject({ code: "agent_not_ready", message: expect.stringMatching(/password input|echo disabled/i) });
      expect(writeCalls).toEqual([]);

      // Normal raw-mode TUI (`echo: false, canonical: false`) MUST NOT be blocked!
      currentInputMode = { echo: false, canonical: false, signals: false };
      await expect(
        client.request("pane.send_keys", {
          pane_id: "rex:block:b-1",
          keys: ["esc"],
          check_writable: true,
          expected_pid: 4100,
        }),
      ).resolves.toEqual({ type: "ok" });
      expect(writeCalls).toEqual([["send-key", "-s", "session:s-1", "-b", "block:b-1", "escape"]]);
      writeCalls.length = 0;

      // PID mismatch blocks with process_changed and zero writes.
      fgPid = 4200;
      await expect(
        client.request("pane.send_keys", {
          pane_id: "rex:block:b-1",
          keys: ["esc"],
          check_writable: true,
          expected_pid: 4100,
        }),
      ).rejects.toMatchObject({ code: "process_changed" });
      expect(writeCalls).toEqual([]);
    } finally {
      client.dispose();
    }
  });
});

describe("Stop fallback write guards with real TmuxClient and RexClient (#271 P0-3)", () => {
  let dir = "";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "paseo-mux-stop-guards-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function openWorkingSession(opts: {
    paneId: string;
    request: MuxHarnessSession["deps"]["request"];
    capabilities: NonNullable<MuxHarnessSession["deps"]["capabilities"]>;
    agent: AgentInfo;
  }) {
    const events: ProviderEvent[] = [];
    const adapter = makeFakeSessionAdapter();
    const session = new MuxHarnessSession(
      "stop-guard-sess",
      {
        harness: adapter.id,
        terminalId: opts.paneId,
        agentName: opts.agent.name ?? null,
        sessionRef: { kind: "id", value: "ref-1" },
        cwd: "/repo",
        submittedMessages: {},
      },
      {
        adapter,
        listAgents: async () => [opts.agent],
        request: opts.request,
        capabilities: opts.capabilities,
        subscribe: async () => ({
          [Symbol.asyncIterator]: async function* () {},
          close() {},
        }),
        emit: (event) => {
          events.push(event);
        },
        bindHistoryDelayMs: 0,
      },
    );
    await session.open({ cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
    await session.live.reconcile();
    await session.prompt({
      clientMessageId: "m-stop",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "go" }] },
    });
    return { session, events };
  }

  it("refuses Stop on tmux copy-mode and dead panes with 'Interrupt could not be delivered' and zero keys, and sends once on normal TUI", async () => {
    for (const scenario of [
      { label: "copy-mode", paneInMode: "1" as const, paneDead: "0" as const, match: /copy-mode/i },
      { label: "dead pane", paneInMode: "0" as const, paneDead: "1" as const, match: /dead/i },
    ]) {
      const writeCalls: string[][] = [];
      let paneInMode: "0" | "1" = "0";
      let paneDead: "0" | "1" = "0";
      const client = createTmuxClient({
        hookStore: { stateDir: join(dir, `stop-tmux-${scenario.label.replace(/\W+/g, "-")}`), home: dir, env: {} },
        readProcessInstanceId: async (pid) => `${pid}@start`,
        execTmux: async (args) => {
          if (args[0] === "list-panes") {
            return { stdout: makeTmuxPaneLine({ command: "claude", paneInMode, paneDead }), stderr: "" };
          }
          if (args[0] === "capture-pane") {
            return { stdout: "", stderr: "" };
          }
          writeCalls.push([...args]);
          return { stdout: "", stderr: "" };
        },
        inspectProcess: async (seed) => ({
          pane_id: seed.paneId,
          shell_pid: 100,
          foreground_process_group_id: 555,
          tty: seed.paneTty,
          foreground_processes: [{ pid: 555, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/repo" }],
        }),
      });
      const agent: AgentInfo = {
        terminal_id: "tmux:%5",
        name: "claude-5",
        agent: "fake",
        agent_status: "idle",
        screen_detection_skipped: false,
        state_labels: {},
        tokens: {},
        agent_session: { source: "tmux", agent: "fake", kind: "id", value: "ref-1" },
        workspace_id: "tmux:ws:$0",
        tab_id: "tmux:tab:@0",
        pane_id: "tmux:%5",
        focused: true,
        launch_pending: false,
        interactive_ready: true,
        revision: 1,
        state_change_seq: 1,
      };
      const { session, events } = await openWorkingSession({
        paneId: "tmux:%5",
        request: client.request.bind(client),
        capabilities: client.capabilities.bind(client),
        agent,
      });
      try {
        agent.agent_status = "working";
        paneInMode = scenario.paneInMode;
        paneDead = scenario.paneDead;
        const spyRequested = vi.spyOn(session.state.tracker, "interruptRequested");

        await session.interrupt("stop-blocked");
        expect(writeCalls, scenario.label).toEqual([]);
        expect(spyRequested, scenario.label).not.toHaveBeenCalled();
        expect(
          events.flatMap((e) => (e.type === "session.notice" && e.notice.id === "interrupt-failed" ? [e.notice] : [])),
          scenario.label,
        ).toMatchObject([
          {
            id: "interrupt-failed",
            severity: "error",
            title: "Interrupt could not be delivered",
            description: expect.stringMatching(scenario.match),
          },
        ]);

        // Once pane returns to normal writable TUI, Stop sends Escape exactly once.
        paneInMode = "0";
        paneDead = "0";
        await session.interrupt("stop-ok");
        expect(writeCalls, scenario.label).toEqual([["send-keys", "-t", "%5", "--", "Escape"]]);
        expect(spyRequested, scenario.label).toHaveBeenCalledTimes(1);
      } finally {
        session.close();
        client.dispose();
      }
    }
  });

  it("refuses Stop on Rex hidden password input and allows normal raw-mode TUI to send Escape once", async () => {
    const writeCalls: string[][] = [];
    let currentInputMode = { echo: false, canonical: true, signals: true };

    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "stop-rex"),
      env: {},
      readProcArgv: async () => null,
      readProcessInstanceId: async (pid) => `${pid}@start`,
      execRex: async (args) => {
        const rest = args.filter((arg) => arg !== "--autostart=false");
        if (rest[0] === "ls") {
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
        }
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              windows: [
                {
                  window_id: "window:w-1",
                  label: "W1",
                  focused_block_id: "block:b-1",
                  layers: [{ blocks: [{ block_id: "block:b-1", label: "claude", creator_name: "com.superlogical.terminal" }] }],
                },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2]!;
          if (method === "input_mode") return { stdout: JSON.stringify(currentInputMode), stderr: "" };
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                child: { pid: 4000, name: "zsh" },
                foreground: { pid: 4100, name: "claude", argv0: "claude", cwd: "/repo" },
              }),
              stderr: "",
            };
          }
          if (method === "program_status") {
            return { stdout: JSON.stringify({ records: [{ app: "claude", state: "working" }] }), stderr: "" };
          }
          if (method === "pwd") return { stdout: JSON.stringify({ pwd: "file://localhost/repo" }), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: "claude" }), stderr: "" };
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          return { stdout: "{}", stderr: "" };
        }
        if (rest[0] === "send-key") {
          writeCalls.push([...rest]);
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });
    const agent: AgentInfo = {
      terminal_id: "rex:block:b-1",
      name: "claude-rex",
      agent: "fake",
      agent_status: "idle",
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: { source: "rex", agent: "fake", kind: "id", value: "ref-1" },
      workspace_id: "rex:session:s-1",
      tab_id: "rex:window:w-1",
      pane_id: "rex:block:b-1",
      focused: true,
      launch_pending: false,
      interactive_ready: true,
      revision: 1,
      state_change_seq: 1,
    };
    const { session, events } = await openWorkingSession({
      paneId: "rex:block:b-1",
      request: client.request.bind(client),
      capabilities: client.capabilities.bind(client),
      agent,
    });

    try {
      agent.agent_status = "working";
      const spyRequested = vi.spyOn(session.state.tracker, "interruptRequested");

      await session.interrupt("stop-password");
      expect(writeCalls).toEqual([]);
      expect(spyRequested).not.toHaveBeenCalled();
      expect(
        events.flatMap((e) => (e.type === "session.notice" && e.notice.id === "interrupt-failed" ? [e.notice] : [])),
      ).toMatchObject([
        {
          id: "interrupt-failed",
          severity: "error",
          title: "Interrupt could not be delivered",
          description: expect.stringMatching(/password input|echo disabled/i),
        },
      ]);

      // Normal raw-mode TUI (`echo: false, canonical: false`): Stop delivers Escape once!
      currentInputMode = { echo: false, canonical: false, signals: false };
      await session.interrupt("stop-raw-tui");
      expect(writeCalls).toEqual([["send-key", "-s", "session:s-1", "-b", "block:b-1", "escape"]]);
      expect(spyRequested).toHaveBeenCalledTimes(1);
    } finally {
      session.close();
      client.dispose();
    }
  });
});

describe("restartAgent and resetAgentInPane write guards (#271 P0-3)", () => {
  const SESSION = { source: "tmux:pi", agent: "pi", kind: "path", value: "/s/a.jsonl" };

  function makeRestartRig(opts: {
    preKillSendKeysError?: Error;
    resetTerminal?: boolean;
    resetTerminalError?: Error;
    startError?: Error;
  }) {
    const signals: number[] = [];
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let phase: "old" | "shell" | "new" = "old";
    let clock = 0;

    const deps: RestartDeps = {
      ...(opts.resetTerminal
        ? {
            capabilities: () => ({
              closePane: true,
              processIdentity: { local: true, remote: false },
              guardedWrite: "best-effort",
              terminalAttach: false,
              ansiScreenRead: true,
              resetTerminal: true,
            }),
          }
        : {}),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      signal: (pid) => {
        signals.push(pid);
        phase = "shell";
      },
      readProcessInstanceId: async (pid) => `${pid}@start`,
      inspectLocalProcess: async (pid) => ({
        pid,
        name: "zsh",
        argv: ["-zsh"],
        cmdline: "-zsh",
        instanceId: `${pid}@start`,
      }),
      request: mockBackendRequest(async (method, params) => {
        calls.push({ method, params });
        if (method === "agent.list") {
          return {
            type: "agent_list",
            agents:
              phase === "shell"
                ? []
                : [
                    {
                      terminal_id: "tmux:%5",
                      name: "pi-5",
                      agent: "pi",
                      agent_status: "idle",
                      agent_session: SESSION,
                      workspace_id: "tmux:ws:$0",
                      tab_id: "tmux:tab:@0",
                      pane_id: "tmux:%5",
                      focused: true,
                      interactive_ready: true,
                      revision: 1,
                    },
                  ],
          };
        }
        if (method === "pane.process_info") {
          const info: PaneProcessInfo =
            phase === "old"
              ? {
                  pane_id: "tmux:%5",
                  shell_pid: 5,
                  foreground_process_group_id: 10,
                  foreground_processes: [{ pid: 10, name: "node", argv0: "pi" }],
                }
              : {
                  pane_id: "tmux:%5",
                  shell_pid: 5,
                  foreground_process_group_id: 5,
                  foreground_processes: [{ pid: 5, name: "zsh", argv0: "-zsh", argv: ["-zsh"] }],
                };
          return { type: "pane_process_info", process_info: info };
        }
        if (method === "pane.process_identity") {
          return {
            type: "pane_process_identity",
            supported: true,
            remote: false,
            host: null,
            pid: phase === "old" ? 10 : 5,
            instanceId: null,
            tty: null,
          };
        }
        if (method === "pane.send_keys") {
          const keys = (params?.keys as string[] | undefined) ?? [];
          if (keys.length === 0 && opts.preKillSendKeysError && params?.check_writable === true) {
            throw opts.preKillSendKeysError;
          }
          return { type: "ok" };
        }
        if (method === "pane.reset_terminal") {
          if (opts.resetTerminalError) throw opts.resetTerminalError;
          return { type: "ok" };
        }
        if (method === "agent.start") {
          if (opts.startError) throw opts.startError;
          phase = "new";
          return {
            type: "agent_started",
            agent: {
              terminal_id: "tmux:%5",
              name: "pi-5",
              agent: null,
              agent_status: "unknown",
              agent_session: null,
              workspace_id: "tmux:ws:$0",
              tab_id: "tmux:tab:@0",
              pane_id: "tmux:%5",
              focused: true,
              launch_pending: true,
              interactive_ready: false,
              revision: 2,
            },
          };
        }
        throw new Error(`unexpected ${method}`);
      }),
    };
    return { deps, signals, calls, getClock: () => clock };
  }

  it("refuses restartAgent BEFORE sending SIGTERM when the pane is in copy-mode, dead, or at a password prompt", async () => {
    const blockReason = "tmux pane tmux:%5 is in copy-mode and cannot accept automated writes";
    const { deps, signals, calls } = makeRestartRig({
      preKillSendKeysError: new BackendError("agent_not_ready", blockReason),
    });

    const err = await restartAgent(deps, piAdapter, { terminalId: "tmux:%5", paneId: "tmux:%5" }).catch((e) => e);
    expect(err).toBeInstanceOf(RestartError);
    expect(String(err)).toContain(blockReason);
    expect(String(err)).toContain("nothing was changed");
    expect(signals).toEqual([]);
    expect(calls.some((c) => c.method === "agent.start")).toBe(false);
    expect(
      calls.filter((c) => c.method === "pane.send_keys").flatMap((c) => (c.params?.keys as string[]) ?? []),
    ).toEqual([]);
  });

  it("reports reason and manual launch command when resetting the terminal fails after SIGTERM", async () => {
    const blockReason = "Rex pane rex:block:b-1 is waiting for hidden password input (echo disabled) and cannot accept automated writes";
    const { deps, signals, calls } = makeRestartRig({
      resetTerminal: true,
      resetTerminalError: new BackendError("agent_not_ready", blockReason),
    });

    const err = await restartAgent(deps, piAdapter, { terminalId: "tmux:%5", paneId: "tmux:%5" }).catch((e) => e);
    expect(err).toBeInstanceOf(RestartError);
    expect(signals).toEqual([10]);
    expect(String(err)).toContain("Pi stopped, but resetting the terminal failed:");
    expect(String(err)).toContain(blockReason);
    expect(String(err)).toContain("Run `pi --session /s/a.jsonl` in the pane.");
    expect(calls.some((c) => c.method === "agent.start")).toBe(false);
  });

  it("fails immediately with manual launch command when agent.start rejects pre-write with agent_not_ready", async () => {
    const blockReason = "tmux pane tmux:%5 is in copy-mode and cannot accept automated writes";
    const { deps, signals, getClock } = makeRestartRig({
      startError: new BackendError("agent_not_ready", blockReason),
    });

    const err = await restartAgent(deps, piAdapter, { terminalId: "tmux:%5", paneId: "tmux:%5" }).catch((e) => e);
    expect(err).toBeInstanceOf(RestartError);
    expect(signals).toEqual([10]);
    expect(String(err)).toContain("Pi stopped, but starting it again failed:");
    expect(String(err)).toContain(blockReason);
    expect(String(err)).toContain("Run `pi --session /s/a.jsonl` in the pane.");
    // Must not hang polling for READY_TIMEOUT_MS (30s) treating agent_not_ready as uncertain.
    expect(getClock()).toBeLessThan(5_000);
  });

  it("refuses resetAgentInPane Stage 2 BEFORE sending SIGTERM when the pane is not writable", async () => {
    const signals: number[] = [];
    const starts: unknown[] = [];
    let clock = 0;
    const blockReason = "tmux pane tmux:%5 is in copy-mode and cannot accept automated writes";

    const request = mockBackendRequest(async (method) => {
      if (method === "pane.list") {
        return {
          type: "pane_list",
          panes: [
            {
              pane_id: "tmux:%5",
              terminal_id: "tmux:%5",
              workspace_id: "tmux:ws:$0",
              tab_id: "tmux:tab:@0",
              focused: true,
              agent_status: "idle",
              cwd: "/repo",
              foreground_cwd: "/repo",
              revision: 1,
            },
          ],
        };
      }
      if (method === "agent.list") {
        return {
          type: "agent_list",
          agents: [
            {
              terminal_id: "tmux:%5",
              name: "claude-5",
              agent: "claude",
              agent_status: "idle",
              // Null sessionRef skips Stage 1 and goes straight to Stage 2 SIGTERM.
              agent_session: null,
              workspace_id: "tmux:ws:$0",
              tab_id: "tmux:tab:@0",
              pane_id: "tmux:%5",
              focused: true,
              interactive_ready: true,
              revision: 1,
            },
          ],
        };
      }
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: "tmux:%5",
            shell_pid: 5,
            foreground_process_group_id: 200,
            foreground_processes: [{ pid: 200, name: "claude", argv0: "claude", argv: ["claude"] }],
          },
        };
      }
      if (method === "pane.process_identity") {
        return {
          type: "pane_process_identity",
          supported: true,
          remote: false,
          host: null,
          pid: 200,
          instanceId: "200@start",
          tty: "/dev/pts/5",
        };
      }
      if (method === "pane.read") {
        return { type: "pane_read", read: { pane_id: "tmux:%5", text: "❯ \n" } };
      }
      if (method === "pane.send_keys") {
        throw new BackendError("agent_not_ready", blockReason);
      }
      if (method === "agent.start") {
        starts.push(method);
        return { type: "agent_started" };
      }
      throw new Error(`unexpected ${method}`);
    });

    const err = await resetAgentInPane(
      {
        request,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        signal: (pid) => signals.push(pid),
        checkDirectory: async () => {},
        readProcessInstanceId: async (pid: number) => `${pid}@start`,
        inspectLocalProcess: async (pid) => ({
          pid,
          name: "zsh",
          argv: ["-zsh"],
          cmdline: "-zsh",
          instanceId: `${pid}@start`,
        }),
      },
      claudeAdapter,
      { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: false },
      { terminalId: "tmux:%5", paneId: "tmux:%5", owner: owningProcess(200, "200@start") },
      new AbortController().signal,
    ).catch((e) => e);

    expect(err).toBeInstanceOf(LaunchError);
    expect((err as LaunchError).code).toBe("not_ready");
    expect(String(err)).toContain(blockReason);
    expect(String(err)).toContain("nothing was changed");
    expect(signals).toEqual([]);
    expect(starts).toEqual([]);
  });
});
