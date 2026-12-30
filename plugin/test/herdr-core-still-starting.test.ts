import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ProviderEvent, ProviderPrompt } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentProbeTable, getDefaultAgentProbes } from "../server/backend/agent-probes.js";
import type { BackendRequestFn } from "../server/backend/pane-backend.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import type { RequestOptions } from "../server/backend/types.js";
import { bindingOf } from "../server/binding.js";
import { piResendCheck } from "../server/harness/pi/fallback-screen.js";
import { reloadPiCompanion, submitPiPrompt } from "../server/harness/pi/input-routing.js";
import { createTuiPromptSupport } from "../server/harness/tui-prompt.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { HerdrCoreAgents } from "../server/herdr-core/agents.js";
import { HC_SEND_TIMEOUT_MS, mapHcRpcError } from "../server/herdr-core/transport.js";
import { classifyPromptDelivery } from "../server/prompt.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { REAL_HERDR_CORE_CAPS } from "./support/backend-caps.js";

/** herdr-core 0.1.23's refusal of a terminal whose output has not settled, as it arrives over the wire. */
const STILL_STARTING = {
  code: -32000,
  message: "t1 is still starting: its output has not settled",
  data: { kind: "unavailable", hint: "nothing was typed; check hc read t1, then retry" },
};
const stillStarting = () => mapHcRpcError(STILL_STARTING);
const BOX = ["─".repeat(48), "❯\u00a0", "─".repeat(48), "  ? for shortcuts"].join("\n");
const DRAFT = ["─".repeat(48), "❯\u00a0typed in the terminal", "─".repeat(48), "  ? for shortcuts"].join("\n");

/** Lets the fake harness own the `claude` process of the scripted terminal. */
const fakeProbes = createAgentProbeTable([
  { kind: FAKE_HARNESS_ID, appHints: ["claude-code"], isProcess: (proc) => proc.foreground_processes.some((p) => p.name === "claude") },
]);

/** The real `agentPrompt` over a scripted terminal; `onSend[n]` decides what the n-th `terminal.send` does. */
function fakeCore(kind: string, onSend: Array<() => unknown> = []) {
  const core = {
    term: {
      address: "t1",
      pid: 100,
      state: "live",
      cwd: "/repo",
      status: { app: "claude-code", state: "idle" },
      foreground: { pid: 201, name: "claude", argv: ["claude"], cwd: "/repo" },
    },
    agent: { pane_id: "hc:t1", terminal_id: "hc:t1", agent: kind, agent_status: "idle", state_change_seq: 1, revision: 1 },
    now: 0,
    reads: 0,
    sends: [] as number[],
    agents: undefined as unknown as HerdrCoreAgents,
  };
  core.agents = new HerdrCoreAgents({
    config: { getProbes: () => (kind === FAKE_HARNESS_ID ? fakeProbes : getDefaultAgentProbes()), now: () => core.now },
    rpc: {
      rpcCall: async (method: string, _params: unknown, timeoutMs: number) => {
        if (method !== "terminal.send") {
          core.reads += 1;
          return structuredClone(core.term);
        }
        core.sends.push(timeoutMs);
        return (await onSend[core.sends.length - 1]?.()) ?? { turn: 2, started: true };
      },
    },
    snapshots: { mapTerminal: async () => ({ agent: structuredClone(core.agent) }), invalidate() {} },
    addresses: { nextRevision: () => 2, pendingLaunches: new Map() },
  } as unknown as ConstructorParameters<typeof HerdrCoreAgents>[0]);
  return core;
}

const refuse = () => {
  throw stillStarting();
};
const outcomeOf = (error: unknown) =>
  classifyPromptDelivery(undefined, error, { terminalId: "t", sessionRef: null, accepts: () => true }).type;
const send = (core: ReturnType<typeof fakeCore>, options: RequestOptions = {}) =>
  core.agents.agentPrompt({ target: "hc:t1", text: "hello", expectedPid: 201 }, options);
const failureOf = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected a failure");
    },
    (error: unknown) => error as Error & { code?: string },
  );

describe("herdr-core prompt into a terminal that is still starting", () => {
  it("marks only the hinted `unavailable` as typed nothing", () => {
    expect(outcomeOf(stillStarting())).toBe("rejected");
    expect(stillStarting()).toMatchObject({ code: "unavailable", preWrite: true, reason: "still_starting" });
    expect(stillStarting().message).toBe("The terminal is still starting, so the message was not typed");
    for (const data of [{ kind: "unavailable" }, { kind: "unavailable", hint: "check hc read t1" }, { kind: "hc_error", hint: "nothing was typed" }]) {
      expect(outcomeOf(mapHcRpcError({ message: "nothing was typed", data }))).toBe("uncertain");
    }
  });

  it("sends once more after every check ran again, within one send budget", async () => {
    const core = fakeCore("claude", [
      () => {
        core.now += 5_000;
        refuse();
      },
    ]);
    await expect(send(core)).resolves.toMatchObject({ type: "agent_prompted" });
    expect(core.sends).toEqual([HC_SEND_TIMEOUT_MS, HC_SEND_TIMEOUT_MS - 5_000]);
    expect(core.reads).toBe(2);
  });

  it("stops after the second refusal", async () => {
    const core = fakeCore("claude", [refuse, refuse, refuse]);
    expect(outcomeOf(await failureOf(send(core)))).toBe("rejected");
    expect(core.sends).toHaveLength(2);
  });

  it.each([
    ["an unavailable without the hint", () => mapHcRpcError({ message: "busy", data: { kind: "unavailable" } })],
    ["another hint", () => mapHcRpcError({ message: "busy", data: { kind: "unavailable", hint: "retry later" } })],
    ["a timeout", () => new Error("herdr-core request timed out after 90000 ms (terminal.send)")],
    ["a closed socket", () => new Error("herdr-core socket closed without a response")],
  ])("does not resend after %s", async (_name, error) => {
    const core = fakeCore("claude", [
      () => {
        throw error();
      },
    ]);
    expect(outcomeOf(await failureOf(send(core)))).toBe("uncertain");
    expect(core.sends).toHaveLength(1);
  });

  type Core = ReturnType<typeof fakeCore>;
  it.each<[string, string, (core: Core, abort: AbortController) => void]>([
    ["the foreground process changes", "process_changed", (core) => (core.term.foreground.pid = 999)],
    ["the agent becomes blocked", "agent_blocked", (core) => (core.term.status.state = "blocked")],
    ["the agent starts working", "agent_not_ready", (core) => (core.agent.agent_status = "working")],
    ["the signal aborts", "aborted", (_core, abort) => abort.abort()],
  ])("sends nothing more when %s between the attempts", async (_name, code, change) => {
    const abort = new AbortController();
    const core: Core = fakeCore("claude", [
      () => {
        change(core, abort);
        refuse();
      },
    ]);
    const error = await failureOf(send(core, { signal: abort.signal }));
    expect(error.code).toBe(code);
    expect(outcomeOf(error)).toBe("rejected");
    expect(core.sends).toHaveLength(1);
  });

  it.each<[string, RequestOptions]>([
    ["confirmBeforeResend says no", { confirmBeforeResend: async () => false }],
    ["confirmBeforeResend fails", { confirmBeforeResend: async () => Promise.reject(new Error("unreadable")) }],
    ["mayResend says no", { mayResend: () => false }],
  ])("returns the refusal when %s", async (_name, options) => {
    const core = fakeCore("claude", [refuse]);
    expect(await failureOf(send(core, options))).toMatchObject({ reason: "still_starting", preWrite: true });
    expect(core.sends).toHaveLength(1);
  });
});

const sessions: MuxHarnessSession[] = [];
const tempDirs: string[] = [];
const savedXdgState = process.env.XDG_STATE_HOME;

afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  vi.restoreAllMocks();
  if (savedXdgState === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = savedXdgState;
  for (const dir of tempDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X7cAAAAASUVORK5CYII=";

/** A real session, prompt controller and TUI prompt path in front of the real `agentPrompt`. */
async function rig(onSend: Array<() => unknown>) {
  const core = fakeCore(FAKE_HARNESS_ID, onSend);
  const screen = { text: BOX };
  const events: ProviderEvent[] = [];
  const keys: string[] = [];
  const agent: AgentInfo = {
    ...core.agent,
    agent: FAKE_HARNESS_ID,
    agent_status: "idle",
    cwd: "/repo",
    workspace_id: "hc:ws:1",
    tab_id: "hc:tab:1",
    agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "s-1" },
  } as AgentInfo;
  const transcript = new FakeTranscript();
  transcript.set([{ id: "a0", kind: "assistant", text: "ready" }]);
  const support = createTuiPromptSupport({ harness: "claude", nativeKind: FAKE_HARNESS_ID, label: "Fake", defaultSettleMs: 0 });
  const adapter: HarnessAdapter = { ...makeFakeAdapter(transcript), ...support, imagePasteMode: "bracketed-line" };
  const request = mockBackendRequest((method, params, options) => {
    if (method === "agent.prompt") {
      return core.agents.agentPrompt({ target: "hc:t1", text: String(params?.text), expectedPid: 201 }, options);
    }
    if (method === "agent.get") return { type: "agent_info", agent };
    if (method === "pane.observe_styled") {
      // A coloured frame around default-coloured text: proof that the text was typed (#587).
      return { type: "pane_styled_screen", screen: screen.text.replace(/─+/g, "\x1b[38;5;8m$&\x1b[39m") };
    }
    if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:t1", text: screen.text } };
    if (method === "pane.process_info") {
      const process_info = { pane_id: "hc:t1", foreground_process_group_id: 201, tty: "/dev/pts/1", foreground_processes: [{ pid: 201, name: "fake" }] };
      return { type: "pane_process_info", process_info };
    }
    if (method === "pane.send_keys") keys.push(method);
    return { type: "ok" };
  });
  const session = new MuxHarnessSession("s-hc", bindingOf(agent, adapter), {
    adapter,
    imagePasteSettleMs: 0,
    promptSettleMs: 0,
    capabilities: () => REAL_HERDR_CORE_CAPS,
    listAgents: async () => [structuredClone(agent)],
    request,
    subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
    emit: (event) => events.push(event),
  });
  sessions.push(session);
  await session.open({ cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
  await session.live.reconcile();
  events.length = 0;
  const results = () => events.flatMap((e) => (e.type === "session.prompt_result" ? [e.result] : []));
  return { core, screen, session, events, keys, results };
}

const message = (id: string, image = false): ProviderPrompt => ({
  clientMessageId: id,
  delivery: "auto",
  input: {
    type: "message",
    content: [{ type: "text", text: "hello" }, ...(image ? [{ type: "image" as const, data: PNG, mimeType: "image/png" }] : [])],
  },
});

/** A first `terminal.send` that stays open until `release`, then refuses. */
function heldRefusal() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let reached!: () => void;
  const sent = new Promise<void>((resolve) => (reached = resolve));
  const onSend = async () => {
    reached();
    await gate;
    refuse();
  };
  return { onSend, sent, release };
}

describe("resend of a chat message", () => {
  it("reports a twice-refused message as not written, and lets the same message be sent again", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    const { core, session, results } = await rig([refuse, refuse]);
    await session.prompt(message("m1"));
    expect(results()).toEqual([
      { type: "failed", error: { code: "not_written", message: "The terminal is still starting, so the message was not typed" } },
    ]);
    expect(core.sends).toHaveLength(2);
    expect(lines.filter((line) => line.includes("event=agent_prompt_failed"))).toEqual([
      expect.stringContaining("backendErrorCode=unavailable hasAttachments=false backendReason=still_starting"),
    ]);
    expect(lines.join("\n")).not.toMatch(/has not settled|hello/);

    await session.prompt(message("m1"));
    expect(core.sends).toHaveLength(3);
    expect(results()[1]).toMatchObject({ type: "turn" });
  });

  it("does not resend once Stop was pressed, and sends Stop no key", async () => {
    const first = heldRefusal();
    const { core, session, events, keys, results } = await rig([first.onSend]);
    const prompt = session.prompt(message("m1"));
    await first.sent;
    const stop = session.interrupt("stop-1");
    first.release();
    await Promise.all([prompt, stop]);
    expect(core.sends).toHaveLength(1);
    expect(results()).toEqual([expect.objectContaining({ type: "failed", error: expect.objectContaining({ code: "not_written" }) })]);
    expect(keys).toEqual([]);
    expect(events.some((e) => e.type === "request.completed" && e.requestId === "stop-1")).toBe(true);
  });

  it("does not resend once the chat was closed", async () => {
    const first = heldRefusal();
    const { core, session } = await rig([first.onSend]);
    const prompt = session.prompt(message("m1"));
    await first.sent;
    session.close();
    first.release();
    await prompt;
    expect(core.sends).toHaveLength(1);
  });

  it.each<[string, (session: MuxHarnessSession) => void]>([
    ["turned read-only", (session) => session.freeze("Read-only", "The bound agent changed.")],
    ["moved to another conversation", (session) => void session.state.generation++],
    ["lost its backend", (session) => void (session.state.connected = false)],
  ])("does not resend once the chat %s", async (_name, change) => {
    const first = heldRefusal();
    const { core, session } = await rig([first.onSend]);
    const prompt = session.prompt(message("m1"));
    await first.sent;
    change(session);
    first.release();
    await prompt;
    expect(core.sends).toHaveLength(1);
  });

  it("looks at the screen again and reports what it sees instead of resending", async () => {
    const core = await rig([
      () => {
        core.screen.text = DRAFT;
        refuse();
      },
    ]);
    await core.session.prompt(message("m1"));
    expect(core.core.sends).toHaveLength(1);
    expect(core.results()).toEqual([
      { type: "failed", error: { code: "not_written", message: expect.stringContaining('already has a draft ("typed in the terminal")') } },
    ]);
  });

  it("never resends behind pasted images, and reports them as left in the terminal", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pmx-still-"));
    tempDirs.push(dir);
    process.env.XDG_STATE_HOME = dir;
    const { core, session, results } = await rig([refuse]);
    await session.prompt(message("m1", true));
    expect(core.sends).toHaveLength(1);
    expect(results()).toEqual([
      { type: "failed", error: { code: "written_not_submitted", message: expect.stringContaining("still starting") } },
    ]);
  });
});

describe("Pi on herdr-core without the companion", () => {
  const request = (screen: () => string, onPrompt?: (options?: RequestOptions) => Promise<void>): BackendRequestFn =>
    mockBackendRequest(async (method, _params, options) => {
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:t1", text: screen() } };
      await onPrompt?.(options);
      return { type: "agent_prompted", agent: { ...fakeCore("pi").agent, agent: "pi", workspace_id: "w", tab_id: "t" } };
    });
  const signal = new AbortController().signal;

  it("passes the screen check along for a resend", async () => {
    let screen = "pi is ready";
    const allowed: boolean[] = [];
    await submitPiPrompt(
      { pid: 201, ref: { kind: "id", value: "p" }, instanceId: "backend:x", paneId: "hc:t1", terminalId: "hc:t1" },
      "hello",
      {
        delivery: "auto",
        signal,
        capabilities: () => REAL_HERDR_CORE_CAPS,
        request: request(
          () => screen,
          async (options) => {
            allowed.push((await options!.confirmBeforeResend!())!);
            screen = "─".repeat(20) + "\nunsent words\n" + "─".repeat(20);
            allowed.push(await options!.confirmBeforeResend!());
          },
        ),
      },
    );
    expect(allowed).toEqual([true, false]);
  });

  it("passes the same check along for /reload, which needs a proven empty editor", async () => {
    const allowed: boolean[] = [];
    await reloadPiCompanion(
      { terminalId: "hc:t1", paneId: "hc:t1", pid: 201, ref: null },
      {
        signal,
        capabilities: () => REAL_HERDR_CORE_CAPS,
        request: request(
          () => "pi is ready",
          async (options) => void allowed.push(await options!.confirmBeforeResend!()),
        ),
      },
      { probe: async () => ({ reachable: false, current: false }), timeoutMs: 0 },
    );
    expect(allowed).toEqual([false]);
  });

  it("needs a proven empty editor before it resends a command", async () => {
    const check = (command: boolean) => piResendCheck(request(() => "pi is ready"), "hc:t1", signal, command)();
    expect(await check(false)).toBe(true);
    expect(await check(true)).toBe(false);
  });
});
