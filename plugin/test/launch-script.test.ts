import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOnlyLaunchScriptLeft, type LaunchScriptDeps } from "../server/backend/launch-script.js";
import type { PaneProcessInfo, PaneProcessInfoProcess } from "../server/backend/protocol.js";
import type { BackendParams } from "../server/backend/pane-backend.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { createRexClient } from "../server/rex/client.js";
import { encodeHcFrame, HC_FRAME_KIND } from "../server/herdr-core/transport.js";
import { createTmuxClient, TMUX_FIELD_SEP } from "../server/tmux/client.js";
import { getDefaultAgentProbes } from "../server/backend/agent-probes.js";
import "../server/harness/registry.js";

const PGID = 105;
type Call = [keyof BackendParams, Record<string, unknown>];
const REFUSAL = "The agent is no longer running in this terminal; only the script that started it is left";

const proc = (pid: number, name: string, argv: string[]): PaneProcessInfoProcess => ({
  pid,
  name,
  argv0: argv[0] ?? null,
  argv,
  cmdline: argv.join(" "),
  cwd: "/repo",
});

/** `#!/bin/sh` run as `claude`: the kernel names the process after the script, `argv[0]` stays the interpreter. */
const script = proc(PGID, "claude", ["/bin/sh", "/usr/local/bin/claude"]);
const agent = proc(106, "claude", ["claude"]);
const sleeper = proc(106, "sleep", ["sleep", "9"]);

const paneOf = (processes: PaneProcessInfoProcess[], leader = processes[0]!): PaneProcessInfo => ({
  pane_id: "pane",
  foreground_process_group_id: leader.pid,
  tty: "/dev/pts/9",
  foreground_processes: processes,
});

const left = (members: PaneProcessInfoProcess[] | null, deps: LaunchScriptDeps = {}, pane = paneOf([script])) =>
  isOnlyLaunchScriptLeft(pane, getDefaultAgentProbes(), {
    listProcessGroup: async () => members,
    readTtyInputMode: async () => "line",
    ...deps,
  });

describe("only the launch script is left in the foreground", () => {
  it.each<[string, PaneProcessInfoProcess[]]>([
    ["only the script", [script]],
    ["the script and another shell", [script, proc(107, "bash", ["bash", "-c", ":"])]],
    ["another program while the terminal reads by the line", [script, sleeper]],
    ["another agent while the terminal reads by the line", [script, proc(106, "codex", ["codex"])]],
  ])("is true for %s", async (_label, members) => {
    await expect(left(members)).resolves.toBe(true);
  });

  it.each<[string, PaneProcessInfoProcess[] | null, LaunchScriptDeps?]>([
    ["the agent the script runs", [script, agent]],
    ["an unrecognised program that reads keys itself", [script, sleeper], { readTtyInputMode: async () => "raw" }],
    ["an unreadable terminal mode", [script, sleeper], { readTtyInputMode: async () => "unknown" }],
    ["an unknown terminal", [script, sleeper], { readTty: async () => null }],
    ["a failed scan", null],
    ["a scan that lost the script", [sleeper]],
    ["an interactive shell", [proc(PGID, "sh", ["/bin/sh", "-i"])]],
    ["a leader that is no longer a shell", [agent, sleeper]],
  ])("is false for %s", async (_label, members, deps) => {
    const pane = deps?.readTty ? { ...paneOf([script]), tty: null } : paneOf([script]);
    await expect(left(members, deps, pane)).resolves.toBe(false);
  });

  it("is false when the scan throws", async () => {
    const listProcessGroup = async () => {
      throw new Error("EACCES");
    };
    await expect(left([], { listProcessGroup })).resolves.toBe(false);
  });

  it("scans nothing unless the leader is a non-interactive shell", async () => {
    const listProcessGroup = vi.fn(async () => [script]);
    await expect(left([], { listProcessGroup }, paneOf([agent]))).resolves.toBe(false);
    expect(listProcessGroup).not.toHaveBeenCalled();
  });

  it.each([
    ["only the script", [script], true],
    ["a zombie beside the script", [script, { ...sleeper, pid: 999 }], true],
    ["the agent", [script, agent], false],
  ] as const)("reads a fresh `ps` table outside Linux: %s", async (_label, members, expected) => {
    const get = vi.fn(async () => ({
      table: {
        byPid: new Map(),
        byPgrp: new Map([
          [PGID, members.map((process) => ({ process, stat: process.pid === 999 ? "Z+" : "S+" }))],
        ]),
      },
    }));
    // Raw mode, so that only what counts as a program in the group decides.
    const deps = { platform: "darwin" as const, psTableCache: { get } as never, readTtyInputMode: async () => "raw" as const };
    await expect(isOnlyLaunchScriptLeft(paneOf([script]), getDefaultAgentProbes(), deps)).resolves.toBe(expected);
    expect(get).toHaveBeenCalledWith(expect.objectContaining({ fresh: true }));
  });
});

describe.runIf(process.platform === "linux")("the /proc scan of a real script's process group", () => {
  let dir: string;
  let child: ChildProcess | undefined;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "launch-script-"));
  });
  afterEach(async () => {
    if (child?.pid) process.kill(-child.pid, "SIGKILL");
    child = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  async function run(body: string, mode: "raw" | "line") {
    const path = join(dir, "claude");
    await writeFile(path, `${body}\n: > ${join(dir, "up")}\nread line\n`);
    child = spawn("/bin/sh", [path], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
    await vi.waitFor(async () => {
      await rm(join(dir, "up"));
    });
    const leader = proc(child.pid!, "claude", ["/bin/sh", path]);
    return isOnlyLaunchScriptLeft(paneOf([leader]), getDefaultAgentProbes(), { readTtyInputMode: async () => mode });
  }

  it("finds the script alone", async () => {
    await expect(run("", "raw")).resolves.toBe(true);
  });

  it("sees a program the script started", async () => {
    await expect(run("sleep 30 &", "raw")).resolves.toBe(false);
  });
});

/** A pane led by the script, whose group holds the agent until `state.exited`. */
function fixture() {
  const state = { exited: false, scanFails: false };
  const listProcessGroup = vi.fn(async () => (state.scanFails ? null : state.exited ? [script] : [script, agent]));
  return { state, launchScript: { listProcessGroup, readTtyInputMode: async () => "line" as const } };
}

describe("tmux writes once only the script is left", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "launch-script-tmux-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function setup() {
    const { state, launchScript } = fixture();
    const sent: string[][] = [];
    const client = createTmuxClient({
      promptEnterDelayMs: 0,
      snapshotCacheTtlMs: 0,
      launchScript,
      hookStore: { stateDir: join(dir, "hooks"), home: dir, env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          const fields = ["%5", "$0", "dev", "@0", "main", "0", "1", "/repo", "100", "/dev/pts/1", "claude", "worker"];
          return { stdout: `${fields.join(TMUX_FIELD_SEP)}\n`, stderr: "" };
        }
        if (args[0] === "capture-pane") return { stdout: "Ready\n? for shortcuts\n", stderr: "" };
        if (["send-keys", "set-buffer", "paste-buffer"].includes(args[0]!)) sent.push([...args]);
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({ ...paneOf([script]), pane_id: seed.paneId, shell_pid: 100 }),
    });
    return { state, sent, client };
  }

  it.each<Call>([
    ["agent.prompt", { target: "tmux:%5", text: "Fix tests", expected_pid: PGID }],
    ["pane.send_text", { pane_id: "tmux:%5", text: "Fix tests", expected_pid: PGID }],
    ["pane.send_text", { pane_id: "tmux:%5", text: "a\nb", expected_pid: PGID, bracketed: true }],
    ["pane.send_keys", { pane_id: "tmux:%5", keys: ["escape"], expected_pid: PGID }],
  ])("%s writes nothing", async (method, params) => {
    const { state, sent, client } = setup();
    state.exited = true;
    await expect(client.request(method, params)).rejects.toMatchObject({ code: "agent_not_ready", message: REFUSAL });
    expect(sent).toEqual([]);
  });

  it("sends while the agent is there, and when the scan fails", async () => {
    const { state, sent, client } = setup();
    await client.request("agent.prompt", { target: "tmux:%5", text: "one" });
    state.exited = state.scanFails = true;
    await client.request("pane.send_text", { pane_id: "tmux:%5", text: "two", expected_pid: PGID });
    expect(sent.map((args) => args.at(-1))).toEqual(["one", "Enter", "two"]);
  });

  it("withholds Enter when the agent exits after the text was typed", async () => {
    const { state, sent, client } = setup();
    const push = sent.push.bind(sent);
    sent.push = (...args) => {
      state.exited = true;
      return push(...args);
    };
    await expect(client.request("agent.prompt", { target: "tmux:%5", text: "Fix tests" })).rejects.toMatchObject({
      code: "written_not_submitted",
    });
    expect(sent.map((args) => args.at(-1))).toEqual(["Fix tests"]);
  });
});

describe("herdr-core writes once only the script is left", () => {
  let dir: string;
  let server: Server;
  const sockets: Socket[] = [];
  const writes: string[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "launch-script-hc-"));
    writes.length = 0;
    const term = (address: string) => ({
      address,
      pid: 100,
      cwd: "/repo",
      state: "live",
      turn: 1,
      reported: true,
      title: "claude",
      labels: {},
      status: { app: "claude-code", state: "idle" },
      foreground: { pid: PGID, name: "claude", argv: script.argv, cwd: "/repo" },
    });
    const terminals = [term("t6"), term("box/t7")];
    const answer = (method: string, params: { terminal?: string }) => {
      if (method === "hello") return { generation: 1, version: "0.1.23", framed: true, features: ["events", "status"] };
      if (method === "terminal.list") return { terminals, hidden_finished: 0, machines: [] };
      if (method === "terminal.get") return terminals.find((t) => t.address === params.terminal);
      if (method === "terminal.read") return { text: "> ", complete: true, how: "screen" };
      if (method === "terminal.attach") return { channel: 9 };
      writes.push(method);
      return { turn: 2, started: true, status: "idle" };
    };
    // Newline JSON until `hello` asks for frames, then 9-byte-header frames on channel 0.
    server = createServer((socket) => {
      sockets.push(socket);
      socket.on("error", () => {});
      let buffer = Buffer.alloc(0);
      let framed = false;
      const next = (): string | null => {
        // Typed bytes arrive on the attached channel, not as a request.
        while (framed && buffer.length >= 9 && buffer.readUInt32LE(0) !== 0 && buffer.length >= 9 + buffer.readUInt32LE(5)) {
          if (buffer.readUInt8(4) !== HC_FRAME_KIND.CLOSE) writes.push("input");
          buffer = buffer.subarray(9 + buffer.readUInt32LE(5));
        }
        const start = framed ? 9 : 0;
        const end = framed ? (buffer.length < 9 ? -1 : 9 + buffer.readUInt32LE(5)) : buffer.indexOf(0x0a);
        if (end < 0 || end > buffer.length) return null;
        const message = buffer.subarray(start, end).toString("utf8");
        buffer = buffer.subarray(framed ? end : end + 1);
        return message;
      };
      socket.on("data", (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        for (let message = next(); message !== null; message = next()) {
          const req = JSON.parse(message) as { id: number; method: string; params?: { terminal?: string; framed?: boolean } };
          const reply = JSON.stringify({ id: req.id, result: answer(req.method, req.params ?? {}) });
          socket.write(framed ? encodeHcFrame(0, HC_FRAME_KIND.DATA, Buffer.from(reply)) : `${reply}\n`);
          framed ||= req.method === "hello" && req.params?.framed === true;
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(join(dir, "hc.sock"), resolve));
  });
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  function setup() {
    const { state, launchScript } = fixture();
    const client = createHerdrCoreClient({
      socketPath: join(dir, "hc.sock"),
      home: dir,
      env: {},
      launchScript,
      resolveTty: async () => "/dev/pts/1",
    });
    return { state, launchScript, client };
  }

  const calls = (pane: string): Call[] => [
    ["agent.prompt", { target: pane, text: "Fix tests", expected_pid: PGID }],
    ["pane.send_text", { pane_id: pane, text: "Fix tests", expected_pid: PGID }],
    ["pane.send_text", { pane_id: pane, text: "a\nb", expected_pid: PGID, bracketed: true }],
    ["pane.send_keys", { pane_id: pane, keys: ["escape"], expected_pid: PGID }],
    ["pane.interrupt", { pane_id: pane, expected_pid: PGID }],
  ];

  it.each(calls("hc:t6"))("%s writes nothing (%o)", async (method, params) => {
    const { state, client } = setup();
    state.exited = true;
    await expect(client.request(method, params)).rejects.toMatchObject({ code: "agent_not_ready", message: REFUSAL });
    expect(writes).toEqual([]);
    client.dispose();
  });

  it("sends while the agent is there", async () => {
    const { client } = setup();
    for (const [method, params] of calls("hc:t6")) await client.request(method, params);
    expect(writes).toHaveLength(5);
    client.dispose();
  });

  it("never looks up a remote pane's processes locally", async () => {
    const { state, launchScript, client } = setup();
    state.exited = true;
    for (const [method, params] of calls("hc:box/t7")) await client.request(method, params);
    expect(writes).toHaveLength(5);
    expect(launchScript.listProcessGroup).not.toHaveBeenCalled();
    client.dispose();
  });
});

describe("Rex writes once only the script is left", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "launch-script-rex-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function setup() {
    const { state, launchScript } = fixture();
    const writes: string[] = [];
    const replies: Record<string, unknown> = {
      // Rex reports the interpreter's name and no argv for a script.
      process: { child: { pid: 100, name: "bash" }, foreground: { pid: PGID, name: "bash" }, tty: "/dev/pts/8" },
      program_status: { records: [{ app: "claude", state: "idle" }] },
      input_mode: { echo: false, canonical: false, signals: false },
      modes: { screen: "primary", modes: [] },
    };
    const client = createRexClient({
      home: dir,
      env: {},
      localCacheTtlMs: 0,
      promptEnterDelayMs: 0,
      launchScript,
      readProcArgv: async () => script.argv!,
      readProcTty: async () => "/dev/pts/8",
      execRex: async (args) => {
        const sub = args.filter((a) => !a.startsWith("--autostart"));
        const reply = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: "" });
        if (sub[0] === "ls") return reply([{ id: "session:s1", label: "work" }]);
        if (sub[0] === "window") {
          return reply([{ id: "window:w1", active: true, layers: [{ blocks: [{ id: "block:b1", focused: true }] }] }]);
        }
        if (sub[0] === "send" || sub[0] === "send-key" || sub.includes("block.event")) {
          writes.push(sub[0]!);
          return { stdout: "", stderr: "" };
        }
        return reply(sub[1] === "call" ? (replies[sub.at(-1)!] ?? {}) : {});
      },
    });
    return { state, writes, client };
  }

  it.each<Call>([
    ["agent.prompt", { target: "rex:block:b1", text: "Fix tests", expected_pid: PGID }],
    ["pane.send_text", { pane_id: "rex:block:b1", text: "Fix tests", expected_pid: PGID }],
    ["pane.send_keys", { pane_id: "rex:block:b1", keys: ["escape"], expected_pid: PGID }],
  ])("%s writes nothing", async (method, params) => {
    const { state, writes, client } = setup();
    state.exited = true;
    await expect(client.request(method, params)).rejects.toMatchObject({ code: "agent_not_ready", message: REFUSAL });
    expect(writes).toEqual([]);
    client.dispose();
  });

  it("sends while the agent is there, and withholds Enter once it has exited after the text", async () => {
    const { state, writes, client } = setup();
    await client.request("agent.prompt", { target: "rex:block:b1", text: "one" });
    expect(writes).toHaveLength(2);
    const push = writes.push.bind(writes);
    writes.push = (...args) => {
      state.exited = true;
      return push(...args);
    };
    await expect(client.request("agent.prompt", { target: "rex:block:b1", text: "two" })).rejects.toMatchObject({
      code: "written_not_submitted",
    });
    expect(writes).toHaveLength(3);
    client.dispose();
  });
});
