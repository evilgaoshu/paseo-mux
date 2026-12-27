import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getDefaultAgentProbes } from "../server/backend/agent-probes.js";
import type { BackendRequestFn } from "../server/backend/pane-backend.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { BackendError, isAbortError, isPreWriteBackendError } from "../server/backend/types.js";
import { bindingOf } from "../server/binding.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import type { PromptDeliveryContext } from "../server/harness/types.js";
import { HerdrCoreAgents } from "../server/herdr-core/agents.js";
import { classifyPromptDelivery } from "../server/prompt.js";
import { createRexClient } from "../server/rex/client.js";
import { MuxHarnessSession } from "../server/session.js";
import { isDefinitePreWriteStartError } from "../server/signal-guard.js";
import { createTmuxClient } from "../server/tmux/client.js";
import { TMUX_FIELD_SEP } from "../server/tmux/exec.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { REAL_HERDR_CORE_CAPS } from "./support/backend-caps.js";

const EMPTY_SCREEN = ["Claude Code v2.1", "", "─".repeat(48), "❯ ", "─".repeat(48), "  ? for shortcuts"].join("\n");

type Fault = "error" | "abort";

/** Fails a write command by name, or the n-th lookup made before the first write; `writes` holds each attempted write. */
function faultInjector() {
  const inject = {
    writes: [] as string[],
    lookups: 0,
    failLookup: null as { index: number; fault: Fault } | null,
    failWrite: null as string | null,
    check(name: string): void {
      if (name === inject.failWrite) throw new Error(`${name} timed out`);
      if (inject.writes.length > 0 || inject.lookups++ !== inject.failLookup?.index) return;
      if (inject.failLookup.fault === "abort") throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
      throw new Error(`${name} timed out`);
    },
  };
  return inject;
}

function tmuxBackend(foreground = "claude") {
  const inject = faultInjector();
  const client = createTmuxClient({
    promptEnterDelayMs: 0,
    snapshotCacheTtlMs: 0,
    hookStore: { stateDir: "/nonexistent-pmx-test-dir", home: "/nonexistent-pmx-test-home", env: {} },
    execTmux: async ([command = ""]) => {
      if (["send-keys", "paste-buffer"].includes(command)) inject.writes.push(command);
      inject.check(command);
      if (command === "list-panes") {
        const row = ["%5", "$0", "dev", "@0", "main", "0", "1", "/repo", "100", "/dev/pts/5", foreground,
          "0", "0", "0", "120", "40", "worker"];
        return { stdout: `${row.join(TMUX_FIELD_SEP)}\n`, stderr: "" };
      }
      return { stdout: command === "capture-pane" ? EMPTY_SCREEN : "", stderr: "" };
    },
    inspectProcess: async () => {
      inject.check("inspect");
      const pid = foreground === "claude" ? 4242 : 100;
      return {
        pane_id: "tmux:%5",
        shell_pid: 100,
        foreground_process_group_id: pid,
        tty: "/dev/pts/5",
        foreground_processes: [{ pid, name: foreground, argv0: foreground, argv: [foreground], cmdline: foreground }],
      };
    },
  });
  return { inject, paneId: "tmux:%5", pid: foreground === "claude" ? 4242 : 100, request: client.request.bind(client), capabilities: client.capabilities.bind(client) };
}

function rexBackend(foreground = "claude") {
  const inject = faultInjector();
  const pid = foreground === "claude" ? 5150 : 5000;
  const json = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: "" });
  const client = createRexClient({
    promptEnterDelayMs: 0,
    localCacheTtlMs: 0,
    hookStateDir: "/nonexistent-pmx-test-dir",
    home: "/nonexistent-pmx-test-home",
    env: {},
    execRex: async (args) => {
      const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
      const [command = "", sub = ""] = rest;
      if (command === "block" && sub === "call") {
        const method = rest[rest.indexOf("-b") + 2]!;
        inject.check(method);
        if (method === "process") {
          const fg = { pid, name: foreground, argv0: foreground, argv: [foreground], cwd: "/repo" };
          return json({ child: { pid: 5000, name: "zsh" }, foreground: fg });
        }
        if (method === "program_status") return json({ records: [{ app: "claude-code", state: "idle" }] });
        if (method === "input_mode") return json({ echo: true, canonical: false, signals: true });
        if (method === "modes") return json({ screen: "primary", bracketed_paste: true });
        if (method === "size") return json({ columns: 120, rows: 40 });
        if (method === "format") return json({ content: EMPTY_SCREEN, eof: true });
        return json({});
      }
      const write = command === "send" || command === "send-key" ? command : rest[4] === "block.event" ? "paste" : null;
      if (write) inject.writes.push(write);
      inject.check(write ?? (command === "block" ? "block-ls" : command));
      if (command === "ls") return json({ sessions: [{ session_id: "session:s-1", label: "Work" }] });
      if (command === "window") {
        const window = { window_id: "window:w-1", label: "Main", focused_block_id: "block:b-1" };
        return json({ revision: 1, session_id: "session:s-1", active_window_id: "window:w-1", windows: [window] });
      }
      if (command === "block") {
        const block = { block_id: "block:b-1", window_id: "window:w-1", creator_name: "com.superlogical.terminal" };
        return json({ blocks: [{ ...block, label: "claude", placement: "placed" }] });
      }
      return json({});
    },
  });
  return { inject, paneId: "rex:block:b-1", pid, request: client.request.bind(client), capabilities: client.capabilities.bind(client) };
}

function herdrBackend(foreground = "claude") {
  const inject = faultInjector();
  const pid = foreground === "claude" ? 201 : 100;
  const term = {
    address: "t1",
    pid: 100,
    state: "running",
    cwd: "/repo",
    status: { app: "claude-code", state: "idle" },
    foreground: { pid, name: foreground, argv: [foreground], cwd: "/repo" },
    name: "demo",
  };
  const write = async (name: string) => {
    inject.writes.push(name);
    inject.check(name);
    return {};
  };
  const agent = { name: "demo", pane_id: "hc:t1", terminal_id: "hc:t1", agent: "claude", agent_status: "idle", state_change_seq: 1, revision: 1 };
  const agents = new HerdrCoreAgents({
    config: { getProbes: getDefaultAgentProbes, now: () => 0 },
    rpc: {
      rpcCall: async (method: string) => {
        if (method === "terminal.send") return write("send");
        inject.check(method);
        return term;
      },
      sendFramedInput: () => write("input"),
      sendFramedBracketedPaste: () => write("paste"),
    },
    snapshots: {
      mapTerminal: async () => {
        inject.check("map");
        return { agent };
      },
      fetchLiveTerminals: async () => {
        inject.check("list");
        return [term];
      },
      invalidate() {},
      fresh: () => null,
    },
    addresses: { nextRevision: () => 2, pendingLaunches: new Map() },
  } as unknown as ConstructorParameters<typeof HerdrCoreAgents>[0]);
  const request = (async (method: string, params: Record<string, unknown>, options = {}) => {
    const expectedPid = params.expected_pid as number | undefined;
    if (method === "pane.send_text") {
      return agents.sendText("hc:t1", String(params.text), { ...options, expectedPid }, params.bracketed === true);
    }
    if (method === "agent.start") return agents.startAgent({ kind: "claude", paneId: "hc:t1", expectedPid }, options);
    if (method === "agent.prompt") {
      return agents.agentPrompt({ target: "hc:t1", text: String(params.text), expectedPid }, options);
    }
    return { type: "pane_read", read: { pane_id: "hc:t1", text: EMPTY_SCREEN } };
  }) as BackendRequestFn;
  return { agents, inject, paneId: "hc:t1", pid, request, capabilities: () => REAL_HERDR_CORE_CAPS };
}

type Backend = ReturnType<typeof tmuxBackend> | ReturnType<typeof rexBackend> | ReturnType<typeof herdrBackend>;

const BACKENDS = [
  { name: "tmux", make: tmuxBackend, text: "send-keys", paste: "paste-buffer", prompt: "send-keys", start: "send-keys" },
  { name: "rex", make: rexBackend, text: "send", paste: "paste", prompt: "paste", start: "send" },
  { name: "herdr-core", make: herdrBackend, text: "input", paste: "paste", prompt: "send", start: "input" },
] as const;

const sendText = (b: Backend, bracketed = false) =>
  b.request("pane.send_text", { pane_id: b.paneId, text: "hello", expected_pid: b.pid, bracketed });
const prompt = (b: Backend) => b.request("agent.prompt", { target: b.paneId, text: "hello", expected_pid: b.pid });
const start = (b: Backend) => b.request("agent.start", { kind: "claude", pane_id: b.paneId, expected_pid: b.pid } as never);
const outcomeOf = (error: unknown) =>
  classifyPromptDelivery(undefined, error, { terminalId: "t", sessionRef: null, accepts: () => true }).type;
const submit = (b: Backend, request: BackendRequestFn, extra: Partial<PromptDeliveryContext> = {}) =>
  claudeAdapter.submitPrompt(
    { paneId: b.paneId, terminalId: b.paneId, pid: b.pid, ref: null, instanceId: "inst-1" },
    "hello",
    { delivery: "auto", signal: new AbortController().signal, request, capabilities: b.capabilities, promptSettleMs: 0, ...extra },
  );

describe.each(BACKENDS)("$name: a failure is a definite refusal only before the first write", (backend) => {
  const operations = [
    { name: "pane.send_text", run: sendText, write: backend.text, foreground: "claude" },
    { name: "bracketed pane.send_text", run: (b: Backend) => sendText(b, true), write: backend.paste, foreground: "claude" },
    { name: "agent.prompt", run: prompt, write: backend.prompt, foreground: "claude" },
    { name: "agent.start", run: start, write: backend.start, foreground: "bash" },
  ];

  it.each(operations)("$name", async ({ name, run, write, foreground }) => {
    const clean = backend.make(foreground);
    await run(clean);
    expect(clean.inject.writes).toContain(write);

    let refused = 0;
    for (let index = 0; index < clean.inject.lookups; index++) {
      for (const fault of ["error", "abort"] as const) {
        const b = backend.make(foreground);
        b.inject.failLookup = { index, fault };
        const error: unknown = await run(b).then(
          () => null,
          (thrown: unknown) => thrown,
        );
        if (error === null) continue; // a failure the backend tolerates
        refused += 1;
        const label = `lookup ${index} ${fault}: ${String(error)}`;
        if (name === "agent.start") expect(isDefinitePreWriteStartError(error), label).toBe(true);
        else expect(outcomeOf(error), label).toBe("rejected");
        if (index === 0) expect(isAbortError(error), label).toBe(fault === "abort");
        expect(b.inject.writes, label).toEqual([]);
      }
    }
    expect(refused).toBeGreaterThan(0);

    const b = backend.make(foreground);
    b.inject.failWrite = write;
    const error = await run(b).catch((thrown: unknown) => thrown);
    expect(isPreWriteBackendError(error)).toBe(false);
    expect(isDefinitePreWriteStartError(error)).toBe(false);
    expect(b.inject.writes).toContain(write);
  });

  it("is rejected by the Claude prompt path, written_not_submitted behind pasted images, uncertain after a write", async () => {
    // The lookup fails only once the adapter's own checks have passed, inside the call that would write.
    const failingAtWrite =
      (b: Backend): BackendRequestFn =>
      (method, params, options) => {
        if (method === "pane.send_text" || method === "agent.prompt") {
          b.inject.failLookup = { index: b.inject.lookups, fault: "error" };
        }
        return b.request(method, params, options);
      };
    const refused = backend.make();
    expect((await submit(refused, failingAtWrite(refused))).type).toBe("rejected");
    expect(refused.inject.writes).toEqual([]);
    const behindImages = backend.make();
    const outcome = await submit(behindImages, failingAtWrite(behindImages), { hasPastedAttachments: true });
    expect(outcome.type).toBe("written_not_submitted");

    // tmux and Rex type the text on the split path; herdr-core goes through `agent.prompt`.
    const written = backend.make();
    written.inject.failWrite = backend.name === "herdr-core" ? backend.prompt : backend.text;
    expect((await submit(written, written.request)).type).toBe("uncertain");
  });
});

/** Fails each lookup made before the first write, one at a time: every failure must be a refusal with no write. */
async function refusedAtEveryLookup<B extends { inject: ReturnType<typeof faultInjector> }>(
  make: () => B,
  run: (backend: B) => Promise<unknown>,
): Promise<void> {
  const clean = make();
  await run(clean);
  expect(clean.inject.lookups).toBeGreaterThan(0);
  for (let index = 0; index < clean.inject.lookups; index++) {
    const b = make();
    b.inject.failLookup = { index, fault: "error" };
    const error = await run(b).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(isPreWriteBackendError(error), `lookup ${index}: ${String(error)}`).toBe(true);
    expect(b.inject.writes).toEqual([]);
  }
}

it("tmux: every step before a large buffered paste is preWrite", async () => {
  const text = "x".repeat(9000);
  await refusedAtEveryLookup(tmuxBackend, (b) => b.request("pane.send_text", { pane_id: b.paneId, text, expected_pid: b.pid }));
});

it("herdr-core: every lookup of a prompt addressed by agent name is preWrite", async () => {
  await refusedAtEveryLookup(herdrBackend, (b) => b.agents.agentPrompt({ target: "demo", text: "hello" }));
});

describe("clientMessageId retry after a failed backend lookup", () => {
  const sessions: MuxHarnessSession[] = [];
  const savedXdgState = process.env.XDG_STATE_HOME;
  let stateDir: string | null = null;

  afterEach(async () => {
    while (sessions.length) sessions.pop()!.close();
    if (savedXdgState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = savedXdgState;
    if (stateDir) await fs.rm(stateDir, { recursive: true, force: true });
    stateDir = null;
  });

  const config: ProviderSessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
  const lookupFailure = () => new BackendError("unavailable", "lookup timed out", { preWrite: true });
  const agent = {
    terminal_id: "tmux:%1",
    pane_id: "tmux:%1",
    agent: FAKE_HARNESS_ID,
    name: "demo",
    cwd: "/work",
    agent_status: "idle",
    agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "fake-session-1" },
    workspace_id: "tmux:ws:$0",
    tab_id: "tmux:tab:@0",
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 0,
    revision: 1,
    title: null,
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "fake",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    focused: true,
  } as unknown as AgentInfo;

  /** Opens a session whose `writeMethod` calls throw what `failures` holds, in order (`null`: that call succeeds). */
  async function open(writeMethod: "agent.prompt" | "pane.send_text", failures: Array<Error | null>) {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "pmx-pre-write-"));
    process.env.XDG_STATE_HOME = stateDir;
    const transcript = new FakeTranscript();
    transcript.set([{ id: "a0", kind: "assistant", text: "ready" }]);
    const adapter = {
      ...makeFakeAdapter(transcript),
      ...(writeMethod === "pane.send_text" ? { imagePasteMode: "bracketed-each" as const } : {}),
    };
    const events: ProviderEvent[] = [];
    let writeCalls = 0;
    const session = new MuxHarnessSession("s-pre-write", bindingOf(agent, adapter), {
      adapter,
      imagePasteSettleMs: 0,
      listAgents: async () => [agent],
      request: mockBackendRequest(async (method) => {
        if (method === writeMethod) {
          writeCalls += 1;
          const failure = failures.shift();
          if (failure) throw failure;
          return method === "agent.prompt" ? { type: "agent_prompted", agent } : { type: "ok" };
        }
        if (method === "agent.get") return { type: "agent_info", agent };
        if (method === "pane.process_info") {
          const process_info = {
            pane_id: agent.pane_id,
            foreground_process_group_id: 100,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: 100, name: "fake" }],
          };
          return { type: "pane_process_info", process_info };
        }
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: agent.pane_id, text: "ready >" } };
        return { type: "ok" };
      }),
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (event) => events.push(event),
    });
    sessions.push(session);
    await session.open(config, "skip");
    const send = async (images = 0) => {
      events.length = 0;
      const png = { type: "image" as const, data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X7cAAAAASUVORK5CYII=", mimeType: "image/png" };
      await session.prompt({
        clientMessageId: "m-1",
        delivery: "auto",
        input: { type: "message", content: [...Array.from({ length: images }, () => png), { type: "text", text: "hi" }] },
      });
      const result = events.find((event) => event.type === "session.prompt_result");
      if (result?.type !== "session.prompt_result") throw new Error("no prompt result");
      if (result.result.type === "failed") return result.result.error.code;
      // An unconfirmed `auto` prompt is answered as a turn that the tracker holds as uncertain.
      return session.state.tracker.isUncertain ? "uncertain" : result.result.type;
    };
    return { send, writeCalls: () => writeCalls };
  }

  it("is not_written and can be resent when nothing was written", async () => {
    const rig = await open("agent.prompt", [lookupFailure()]);
    expect(await rig.send()).toBe("not_written");
    expect(await rig.send()).toBe("turn");
    expect(rig.writeCalls()).toBe(2);
  });

  it("is uncertain and never resent when the write command failed", async () => {
    const rig = await open("agent.prompt", [new BackendError("unavailable", "write timed out")]);
    expect(await rig.send()).toBe("uncertain");
    await rig.send();
    expect(rig.writeCalls()).toBe(1);
  });

  it("is not_written when the lookup before the first image paste failed", async () => {
    const rig = await open("pane.send_text", [lookupFailure()]);
    expect(await rig.send(2)).toBe("not_written");
    expect(rig.writeCalls()).toBe(1);
  });

  it("stays uncertain when the lookup before a later image paste failed", async () => {
    const rig = await open("pane.send_text", [null, lookupFailure()]);
    expect(await rig.send(2)).toBe("uncertain");
    await rig.send(2);
    expect(rig.writeCalls()).toBe(2);
  });
});
