import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCompositeBackend } from "../server/backend/composite.js";
import { hashGuardedScreen } from "../server/backend/guarded-write.js";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { BackendError } from "../server/backend/types.js";
import { bindingOf } from "../server/binding.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { createTuiPromptSupport } from "../server/harness/tui-prompt.js";
import type { HarnessAdapter, PromptDelivery, PromptDeliveryContext } from "../server/harness/types.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { createRexClient } from "../server/rex/client.js";
import { MuxHarnessSession } from "../server/session.js";
import { createTmuxClient } from "../server/tmux/client.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { REAL_HERDR_CORE_CAPS, REAL_REX_CAPS, REAL_TMUX_CAPS, realBackendCapabilities } from "./support/backend-caps.js";

const TMUX_CAPABILITIES: BackendCapabilities = REAL_TMUX_CAPS;
const REX_CAPABILITIES: BackendCapabilities = REAL_REX_CAPS;
const HC_CAPABILITIES: BackendCapabilities = REAL_HERDR_CORE_CAPS;

const tmuxCaps = (): BackendCapabilities => TMUX_CAPABILITIES;

function capabilitiesForPane(paneId?: string): BackendCapabilities {
  if (paneId?.startsWith("hc:")) return realBackendCapabilities("herdr-core", paneId);
  if (paneId?.startsWith("rex:")) return realBackendCapabilities("rex", paneId);
  return realBackendCapabilities("tmux", paneId);
}

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X7cAAAAASUVORK5CYII=";

const BASE_CONFIG: ProviderSessionConfig = {
  cwd: "/work",
  env: { PASEO_AGENT_ID: "agent-guards" },
  mcpServers: {},
  settings: {},
  persist: true,
};

const CLAUDE_EMPTY_SCREEN = [
  "Claude Code v2.1",
  "",
  "────────────────────────────────────────────────",
  "❯ ",
  "────────────────────────────────────────────────",
  "  ? for shortcuts",
].join("\n");

const CLAUDE_DRAFT_SCREEN = [
  "Claude Code v2.1",
  "",
  "\x1b[38;5;244m────────────────────────────────────────────────\x1b[39m",
  "\x1b[39m❯\u00a0half-typed terminal note",
  "\x1b[38;5;244m────────────────────────────────────────────────\x1b[39m",
  "  ? for shortcuts",
].join("\n");

const CLAUDE_BASH_SCREEN = [
  "Claude Code v2.1",
  "",
  "────────────────────────────────────────────────",
  "! git status",
  "────────────────────────────────────────────────",
  "  ! for bash mode",
].join("\n");

const CLAUDE_COMPLETION_SCREEN = [
  "Claude Code v2.1",
  "",
  "────────────────────────────────────────────────",
  "❯ inspect @foo",
  "────────────────────────────────────────────────",
  "❯ src/foo.ts",
  "  src/foobar.ts",
].join("\n");

const CODEX_EMPTY_SCREEN = [
  "Codex CLI",
  "",
  "› ",
  "  ? for shortcuts · 95% context left",
].join("\n");

const CODEX_DRAFT_SCREEN = [
  "Codex CLI",
  "",
  "\x1b[1m\x1b[39m›\x1b[0m finish refactor",
  "  ? for shortcuts · 95% context left",
].join("\n");

const AGY_EMPTY_SCREEN = [
  "Antigravity",
  "\x1b[38;5;244m╭──────────────────────────────────────────────╮\x1b[39m",
  "\x1b[38;5;244m│\x1b[39m > \x1b[2mAsk anything...\x1b[0m                            \x1b[38;5;244m│\x1b[39m",
  "\x1b[38;5;244m╰──────────────────────────────────────────────╯\x1b[39m",
].join("\n");

const AGY_DRAFT_SCREEN = [
  "Antigravity",
  "\x1b[38;5;244m╭──────────────────────────────────────────────╮\x1b[39m",
  "\x1b[38;5;244m│\x1b[39m > draft in progress                          \x1b[38;5;244m│\x1b[39m",
  "\x1b[38;5;244m╰──────────────────────────────────────────────╯\x1b[39m",
].join("\n");

function claudeScreenWith(inputLine: string, below: readonly string[] = ["  ? for shortcuts"]): string {
  return [
    "Claude Code v2.1",
    "",
    "────────────────────────────────────────────────",
    inputLine,
    "────────────────────────────────────────────────",
    ...below,
  ].join("\n");
}

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "tmux:%1",
    pane_id: "tmux:%1",
    agent: FAKE_HARNESS_ID,
    name: "demo",
    cwd: "/work",
    foreground_cwd: "/work",
    title: null,
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "fake",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "fake-session-1" },
    workspace_id: "tmux:ws:$0",
    tab_id: "tmux:tab:@0",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 0,
    revision: 1,
    ...overrides,
  };
}

function makeTarget(overrides: Partial<{
  pid: number;
  paneId: string;
  terminalId: string;
  agentKind: string | null;
  ref: AgentInfo["agent_session"] extends infer R ? (R extends { kind: infer K; value: infer V } ? { kind: K; value: V } | null : null) : null;
}> = {}) {
  return {
    pid: 4242,
    ref: { kind: "id" as const, value: "12345678-1234-1234-1234-1234567890ab" },
    instanceId: "4242:start",
    paneId: "tmux:%1",
    terminalId: "tmux:%1",
    agentKind: "claude",
    ...overrides,
  };
}

/**
 * Live occupant replies for the tmux split path's pre-write check (`agent.get` + `pane.process_info`): by default an
 * idle, ready Claude Code agent in `tmux:%1` whose foreground process group is `makeTarget()`'s pid. Returns undefined
 * for every other method.
 */
/**
 * Replies for the tmux occupant check (`agent.get`, `pane.process_info`). With `params`, also emulates tmux
 * `agent.prompt`'s `expected_pid` check: throws `process_changed` (nothing written) when the live PID differs.
 */
function occupantReply(
  method: string,
  overrides: { agent?: Partial<AgentInfo>; pid?: number } = {},
  params?: Record<string, unknown>,
): unknown {
  if (method === "agent.prompt" && typeof params?.expected_pid === "number" && params.expected_pid !== (overrides.pid ?? 4242)) {
    throw new BackendError("process_changed", "The foreground process in the terminal changed");
  }
  if (method === "agent.get") {
    return { type: "agent_info", agent: makeAgent({ agent: "claude", ...overrides.agent }) };
  }
  if (method === "pane.process_info") {
    return {
      type: "pane_process_info",
      process_info: {
        pane_id: "tmux:%1",
        foreground_process_group_id: overrides.pid ?? 4242,
        tty: "/dev/pts/1",
        foreground_processes: [{ pid: overrides.pid ?? 4242, name: "claude" }],
      },
    };
  }
  return undefined;
}

/** The pre-write calls, then nothing but reads: a box that does not match is read again for a while (#660). */
function expectOnlyReadsAfterPaste(methods: readonly string[]): void {
  expect(methods.slice(0, 4)).toEqual(["pane.read", "agent.get", "pane.process_info", "pane.send_text"]);
  expect(methods.length).toBeGreaterThan(4);
  expect(methods.slice(4).every((method) => method === "pane.read")).toBe(true);
}

const tempDirs: string[] = [];
const savedXdgState = process.env.XDG_STATE_HOME;

afterEach(async () => {
  if (savedXdgState === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = savedXdgState;
  while (tempDirs.length) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("written_not_submitted turn lifecycle in MuxHarnessSession", () => {
  it("auto turn: releases reservation, emits failed prompt_result with exact message, emits no session.turn, never resends, and admits a subsequent prompt", async () => {
    const transcript = new FakeTranscript();
    transcript.set([{ id: "a0", kind: "assistant", text: "Ready" }]);
    const agent = makeAgent({ agent_status: "idle" });
    const exactMessage =
      "Prompt text is sitting in the terminal input, unsent — a completion menu opened after pasting. Submit or clear it in the terminal.";
    let callCount = 0;

    const base = makeFakeAdapter(transcript);
    const submitPrompt = vi.fn(async (): Promise<PromptDelivery> => {
      callCount += 1;
      if (callCount === 1) return { type: "written_not_submitted", message: exactMessage };
      return { type: "accepted" };
    });
    const adapter: HarnessAdapter = { ...base, submitPrompt };

    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("sess-wns-auto", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: agent.pane_id,
              foreground_process_group_id: 77,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 77, name: "fake" }],
            },
          };
        }
        return {};
      }),
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (event) => events.push(event),
    });

    try {
      await session.open(BASE_CONFIG, "skip");

      await session.prompt({
        clientMessageId: "msg-wns-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "inspect @foo" }] },
      });

      expect(submitPrompt).toHaveBeenCalledTimes(1);
      expect(events.filter((e) => e.type === "session.turn")).toHaveLength(0);
      expect(
        events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "msg-wns-1"),
      ).toMatchObject({
        type: "session.prompt_result",
        clientMessageId: "msg-wns-1",
        result: { type: "failed", error: { message: exactMessage } },
      });
      expect(session.state.tracker.activeTurn).toBeNull();
      expect(session.state.tracker.isUncertain).toBe(false);
      expect(session.state.pending).toBeNull();
      expect(session.state.workingSeen).toBe(false);

      // A subsequent prompt is admitted cleanly.
      await session.prompt({
        clientMessageId: "msg-ok-2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "safe follow-up" }] },
      });
      expect(submitPrompt).toHaveBeenCalledTimes(2);
      expect(
        events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "msg-ok-2"),
      ).toMatchObject({
        type: "session.prompt_result",
        clientMessageId: "msg-ok-2",
        result: { type: "turn" },
      });
    } finally {
      session.close();
    }
  });

  it("steer turn: emits failed prompt_result with exact message (no uncertain prefix), keeps active turn intact, and never resends", async () => {
    const transcript = new FakeTranscript();
    transcript.set([{ id: "a0", kind: "assistant", text: "Ready" }]);
    let currentAgent = makeAgent({ agent_status: "idle" });
    const exactMessage =
      "Prompt text is sitting in the terminal input, unsent — the terminal switched to shell/bash mode after pasting. Submit or clear it in the terminal.";

    const base = makeFakeAdapter(transcript);
    const submitPrompt = vi.fn(async (_target, _text, ctx: PromptDeliveryContext): Promise<PromptDelivery> => {
      if (ctx.delivery === "steer") {
        return { type: "written_not_submitted", message: exactMessage };
      }
      return { type: "accepted" };
    });
    const adapter: HarnessAdapter = { ...base, supportsSteer: true, submitPrompt };

    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("sess-wns-steer", bindingOf(currentAgent, adapter), {
      adapter,
      listAgents: async () => [currentAgent],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: currentAgent.pane_id,
              foreground_process_group_id: 77,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 77, name: "fake" }],
            },
          };
        }
        return {};
      }),
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (event) => events.push(event),
    });

    try {
      await session.open(BASE_CONFIG, "skip");

      await session.prompt({
        clientMessageId: "turn-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Start task" }] },
      });
      const activeTurnId = session.state.tracker.activeTurn;
      expect(activeTurnId).toBeTruthy();

      currentAgent = makeAgent({ agent_status: "working", state_change_seq: 2 });
      transcript.append({ id: "u1", kind: "user", text: "Start task" });
      await session.live.reconcile();

      const turnsBefore = events.filter((e) => e.type === "session.turn").length;

      await session.prompt({
        clientMessageId: "steer-wns",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "!ls" }] },
      });

      expect(submitPrompt).toHaveBeenCalledTimes(2);
      expect(
        events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-wns"),
      ).toMatchObject({
        type: "session.prompt_result",
        clientMessageId: "steer-wns",
        result: { type: "failed", error: { message: exactMessage } },
      });
      expect(session.state.tracker.activeTurn).toBe(activeTurnId);
      expect(events.filter((e) => e.type === "session.turn")).toHaveLength(turnsBefore);
    } finally {
      session.close();
    }
  });
});

describe("pre-send draft / mode / completion-menu check (a) across backends and image paste", () => {
  it.each([
    ["herdr-core", "hc:t1"],
    ["rex", "rex:p1"],
    ["tmux", "tmux:%1"],
  ] as const)("rejects leftover Claude draft on %s before writing anything", async (_label, paneId) => {
    const calls: string[] = [];
    const result = await claudeAdapter.submitPrompt(
      makeTarget({ paneId, terminalId: paneId }),
      "Fix the tests",
      {
        signal: new AbortController().signal,
        promptSettleMs: 0,
        request: mockBackendRequest(async (method) => {
          calls.push(method);
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: paneId, text: CLAUDE_DRAFT_SCREEN } };
          throw new Error(`unexpected write call: ${method}`);
        }),
      },
    );

    expect(result.type).toBe("rejected");
    if (result.type === "rejected") {
      expect(result.message).toContain("Terminal input already has a draft");
      expect(result.message).toContain("half-typed terminal note");
    }
    expect(calls).toEqual(["pane.read"]);
  });

  it("rejects bash mode and open completion menu on pre-send check without writing", async () => {
    for (const [screen, expectedFragment] of [
      [CLAUDE_BASH_SCREEN, "shell/bash mode"],
      [CLAUDE_COMPLETION_SCREEN, "open completion menu"],
    ] as const) {
      const calls: string[] = [];
      const result = await claudeAdapter.submitPrompt(makeTarget(), "normal prompt", {
        signal: new AbortController().signal,
        promptSettleMs: 0,
        request: mockBackendRequest(async (method) => {
          calls.push(method);
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: screen } };
          throw new Error(`unexpected call: ${method}`);
        }),
      });
      expect(result.type).toBe("rejected");
      if (result.type === "rejected") expect(result.message).toContain(expectedFragment);
      expect(calls).toEqual(["pane.read"]);
    }
  });

  it("rejects leftover drafts on Codex and Antigravity adapters without writing", async () => {
    const codexCalls: string[] = [];
    const codexRes = await codexAdapter.submitPrompt(
      makeTarget({ paneId: "hc:codex-1", terminalId: "hc:codex-1", agentKind: "codex" }),
      "hello",
      {
        signal: new AbortController().signal,
        request: mockBackendRequest(async (method) => {
          codexCalls.push(method);
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:codex-1", text: CODEX_DRAFT_SCREEN } };
          throw new Error(`unexpected call: ${method}`);
        }),
      },
    );
    expect(codexRes.type).toBe("rejected");
    if (codexRes.type === "rejected") expect(codexRes.message).toContain("finish refactor");
    expect(codexCalls).toEqual(["pane.read"]);

    const agyCalls: string[] = [];
    const agyRes = await agyAdapter.submitPrompt(
      makeTarget({ paneId: "rex:agy-1", terminalId: "rex:agy-1", agentKind: "agy" }),
      "hello",
      {
        signal: new AbortController().signal,
        request: mockBackendRequest(async (method) => {
          agyCalls.push(method);
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: "rex:agy-1", text: AGY_DRAFT_SCREEN } };
          throw new Error(`unexpected call: ${method}`);
        }),
      },
    );
    expect(agyRes.type).toBe("rejected");
    if (agyRes.type === "rejected") expect(agyRes.message).toContain("draft in progress");
    expect(agyCalls).toEqual(["pane.read"]);
  });

  it("blocks image paste in MuxHarnessSession when checkPromptInput detects a leftover terminal draft", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-guards-img-"));
    tempDirs.push(stateDir);
    process.env.XDG_STATE_HOME = stateDir;

    const transcript = new FakeTranscript();
    const agent = makeAgent({ pane_id: "tmux:%5", terminal_id: "tmux:%5", agent: "claude" });
    const calls: string[] = [];

    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(transcript),
      id: "claude",
      label: "Claude Code",
      nativeKinds: ["claude"],
      imagePasteMode: "bracketed-each",
      checkPromptInput: claudeAdapter.checkPromptInput,
      submitPrompt: claudeAdapter.submitPrompt,
    };

    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("sess-img-draft", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      imagePasteSettleMs: 0,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        calls.push(method);
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "tmux:%5",
              foreground_process_group_id: 77,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 77, name: "fake" }],
            },
          };
        }
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: "tmux:%5", text: CLAUDE_DRAFT_SCREEN } };
        }
        throw new Error(`unexpected write method: ${method}`);
      }),
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (e) => events.push(e),
    });

    try {
      await session.open(BASE_CONFIG, "skip");
      await session.prompt({
        clientMessageId: "img-draft-1",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
            { type: "text", text: "What is in this screenshot?" },
          ],
        },
      });

      expect(calls.includes("pane.send_text")).toBe(false);
      expect(calls.includes("pane.guarded_send_keys")).toBe(false);
      expect(calls.includes("agent.prompt")).toBe(false);
      const res = events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "img-draft-1");
      expect(res).toMatchObject({
        result: { type: "failed", error: { message: expect.stringContaining("half-typed terminal note") } },
      });
      expect(session.state.tracker.activeTurn).toBeNull();
    } finally {
      session.close();
    }
  });

  it("allows mixed image + text follow-up on tmux after checkPromptInput passes (hasPastedAttachments skips pre-send draft rejection and allows leading attachment chip)", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-guards-mixed-"));
    tempDirs.push(stateDir);
    process.env.XDG_STATE_HOME = stateDir;

    const transcript = new FakeTranscript();
    const agent = makeAgent({ pane_id: "tmux:%6", terminal_id: "tmux:%6", agent: "claude" });
    let screen = CLAUDE_EMPTY_SCREEN;
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];

    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(transcript),
      id: "claude",
      label: "Claude Code",
      nativeKinds: ["claude"],
      imagePasteMode: "bracketed-each",
      checkPromptInput: claudeAdapter.checkPromptInput,
      submitPrompt: claudeAdapter.submitPrompt,
    };

    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("sess-img-mixed", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      capabilities: tmuxCaps,
      imagePasteSettleMs: 0,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method, params) => {
        calls.push({ method, params });
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "tmux:%6",
              foreground_process_group_id: 77,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 77, name: "fake" }],
            },
          };
        }
        if (method === "agent.get") return { type: "agent_info", agent };
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: "tmux:%6", text: screen } };
        }
        if (method === "pane.send_text") {
          const text = String(params?.text ?? "");
          if (params?.bracketed === true) {
            screen = claudeScreenWith("❯ [Image #1] ");
          } else {
            screen = claudeScreenWith(`❯ [Image #1] ${text}`);
          }
          return { type: "ok" };
        }
        if (method === "pane.guarded_send_keys") {
          expect(params?.expected_screen_hash).toBe(hashGuardedScreen(screen));
          expect(params?.expected_pid).toBe(77);
          expect(params?.keys).toEqual(["enter"]);
          return { type: "ok", mode: "best-effort" };
        }
        throw new Error(`unexpected call: ${method}`);
      }),
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (e) => events.push(e),
    });

    try {
      await session.open(BASE_CONFIG, "skip");
      await session.prompt({
        clientMessageId: "img-mixed-1",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
            { type: "text", text: "Explain this error" },
          ],
        },
      });

      expect(
        events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "img-mixed-1"),
      ).toMatchObject({ result: { type: "turn" } });
      expect(calls.filter((c) => c.method === "pane.send_text")).toHaveLength(2);
      // The follow-up text is written only after the live occupant check.
      const textWrite = calls.findIndex((c) => c.method === "pane.send_text" && c.params?.bracketed !== true);
      expect(calls.slice(textWrite - 2, textWrite).map((c) => c.method)).toEqual(["agent.get", "pane.process_info"]);
      expect(calls.filter((c) => c.method === "pane.guarded_send_keys")).toHaveLength(1);
      expect(calls.some((c) => c.method === "agent.prompt")).toBe(false);
    } finally {
      session.close();
    }
  });
});

describe("lexical pre-check (c) fallback and non-tmux backends", () => {
  it("refuses trailing @word and leading ! when input box is unrecognisable on any backend (including tmux), while allowing /command and emails", async () => {
    const unrecognisedScreen = "random terminal output without any input chrome";

    for (const paneId of ["tmux:%1", "hc:t1", "rex:p1"]) {
      const target = makeTarget({ paneId, terminalId: paneId });

      // Trailing @word -> rejected, nothing written
      const mentionCalls: string[] = [];
      const mentionRes = await claudeAdapter.submitPrompt(target, "check @foo", {
        signal: new AbortController().signal,
        request: mockBackendRequest(async (method) => {
          mentionCalls.push(method);
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: paneId, text: unrecognisedScreen } };
          throw new Error(`unexpected write: ${method}`);
        }),
      });
      expect(mentionRes.type).toBe("rejected");
      if (mentionRes.type === "rejected") expect(mentionRes.message).toContain("@foo");
      expect(mentionCalls).toEqual(["pane.read"]);

      // Leading ! -> rejected, nothing written
      const bangCalls: string[] = [];
      const bangRes = await claudeAdapter.submitPrompt(target, "!ls -la", {
        signal: new AbortController().signal,
        request: mockBackendRequest(async (method) => {
          bangCalls.push(method);
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: paneId, text: unrecognisedScreen } };
          throw new Error(`unexpected write: ${method}`);
        }),
      });
      expect(bangRes.type).toBe("rejected");
      if (bangRes.type === "rejected") expect(bangRes.message).toContain('starts with "!"');
      expect(bangCalls).toEqual(["pane.read"]);

      // /command -> allowed on backends without requireRecognisedInputBox (ANSI backends still run live occupant check);
      // refused pre-write on herdr-core (requireRecognisedInputBox: true).
      const paneCaps = capabilitiesForPane(paneId);
      const hasSplitCaps = paneCaps.ansiScreenRead;
      const requiresBox = paneCaps.requireRecognisedInputBox === true;
      const cmdCalls: string[] = [];
      const cmdRes = await claudeAdapter.submitPrompt(target, "/compact", {
        signal: new AbortController().signal,
        capabilities: capabilitiesForPane,
        request: mockBackendRequest(async (method) => {
          cmdCalls.push(method);
          if (hasSplitCaps) {
            const occupant = occupantReply(method, { agent: { pane_id: paneId, terminal_id: paneId } });
            if (occupant !== undefined) return occupant;
          }
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: paneId, text: unrecognisedScreen } };
          if (method === "agent.prompt") {
            return {
              type: "agent_prompted",
              agent: makeAgent({
                pane_id: paneId,
                terminal_id: paneId,
                agent: "claude",
                agent_session: {
                  source: "herdr:claude",
                  agent: "claude",
                  kind: "id",
                  value: "12345678-1234-1234-1234-1234567890ab",
                },
              }),
            };
          }
          throw new Error(`unexpected call: ${method}`);
        }),
      });
      if (requiresBox) {
        expect(cmdRes).toMatchObject({ type: "rejected", reason: "terminal_screen_unrecognised" });
        expect(cmdCalls).toEqual(["pane.read"]);
      } else {
        expect(cmdRes).toEqual({ type: "accepted" });
        expect(cmdCalls).toEqual(
          hasSplitCaps ? ["pane.read", "agent.get", "agent.prompt"] : ["pane.read", "agent.prompt"],
        );
      }

      // Email -> allowed on backends without requireRecognisedInputBox; refused pre-write on herdr-core.
      const emailCalls: string[] = [];
      const emailRes = await claudeAdapter.submitPrompt(target, "contact dev@example.com", {
        signal: new AbortController().signal,
        capabilities: capabilitiesForPane,
        request: mockBackendRequest(async (method) => {
          emailCalls.push(method);
          if (hasSplitCaps) {
            const occupant = occupantReply(method, { agent: { pane_id: paneId, terminal_id: paneId } });
            if (occupant !== undefined) return occupant;
          }
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: paneId, text: unrecognisedScreen } };
          return {
            type: "agent_prompted",
            agent: makeAgent({
              pane_id: paneId,
              terminal_id: paneId,
              agent: "claude",
              agent_session: {
                source: "herdr:claude",
                agent: "claude",
                kind: "id",
                value: "12345678-1234-1234-1234-1234567890ab",
              },
            }),
          };
        }),
      });
      if (requiresBox) {
        expect(emailRes).toMatchObject({ type: "rejected", reason: "terminal_screen_unrecognised" });
        expect(emailCalls).toEqual(["pane.read"]);
      } else {
        expect(emailRes).toEqual({ type: "accepted" });
      }
    }

    // Hypothetical non-ANSI backend without `requireRecognisedInputBox` still lets /command and emails through
    // to `agent.prompt` without an ANSI occupant check.
    const nonAnsiLegacyCaps: BackendCapabilities = { ...HC_CAPABILITIES, requireRecognisedInputBox: false };
    const legacyTarget = makeTarget({ paneId: "hc:t1", terminalId: "hc:t1" });
    for (const allowedText of ["/compact", "contact dev@example.com"]) {
      const legacyCalls: string[] = [];
      const legacyRes = await claudeAdapter.submitPrompt(legacyTarget, allowedText, {
        signal: new AbortController().signal,
        capabilities: () => nonAnsiLegacyCaps,
        request: mockBackendRequest(async (method) => {
          legacyCalls.push(method);
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:t1", text: unrecognisedScreen } };
          if (method === "agent.prompt") {
            return {
              type: "agent_prompted",
              agent: makeAgent({
                pane_id: "hc:t1",
                terminal_id: "hc:t1",
                agent: "claude",
                agent_session: {
                  source: "herdr:claude",
                  agent: "claude",
                  kind: "id",
                  value: "12345678-1234-1234-1234-1234567890ab",
                },
              }),
            };
          }
          throw new Error(`unexpected call: ${method}`);
        }),
      });
      expect(legacyRes).toEqual({ type: "accepted" });
      expect(legacyCalls).toEqual(["pane.read", "agent.prompt"]);
    }
  });

  it("runs lexical pre-check on herdr-core / Rex even when input box is recognised and empty", async () => {
    for (const [adapter, paneId, emptyScreen, agentKind] of [
      [claudeAdapter, "hc:t1", CLAUDE_EMPTY_SCREEN, "claude"],
      [codexAdapter, "rex:p1", CODEX_EMPTY_SCREEN, "codex"],
      [agyAdapter, "hc:agy-1", AGY_EMPTY_SCREEN, "agy"],
    ] as const) {
      const calls: string[] = [];
      const res = await adapter.submitPrompt(
        makeTarget({ paneId, terminalId: paneId, agentKind }),
        "check @src/app.ts",
        {
          signal: new AbortController().signal,
          request: mockBackendRequest(async (method) => {
            calls.push(method);
            if (method === "pane.read") return { type: "pane_read", read: { pane_id: paneId, text: emptyScreen } };
            throw new Error(`unexpected call: ${method}`);
          }),
        },
      );
      expect(res.type).toBe("rejected");
      if (res.type === "rejected") expect(res.message).toContain("@src/app.ts");
      expect(calls).toEqual(["pane.read"]);
    }
  });
});

describe("tmux split paste -> verify -> guarded Enter (b)", () => {
  it("happy path: pastes text, verifies post-paste screen, sends guarded Enter with screen hash + pid, and never calls agent.prompt", async () => {
    const promptText = "Refactor the parser cleanly";
    const postScreen = claudeScreenWith(`❯ ${promptText}`);
    let readCount = 0;
    let submitted = false;
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];

    const result = await claudeAdapter.submitPrompt(makeTarget(), promptText, {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method, params) => {
        calls.push({ method, params });
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          readCount += 1;
          return {
            type: "pane_read",
            read: { pane_id: "tmux:%1", text: readCount === 1 || submitted ? CLAUDE_EMPTY_SCREEN : postScreen },
          };
        }
        if (method === "pane.send_text") return { type: "ok" };
        if (method === "pane.guarded_send_keys") {
          submitted = true;
          return { type: "ok", mode: "best-effort" };
        }
        throw new Error(`unexpected method: ${method}`);
      }),
    });

    expect(result).toEqual({ type: "accepted" });
    expect(calls).toEqual([
      { method: "pane.read", params: { pane_id: "tmux:%1", source: "visible", strip_ansi: false } },
      { method: "agent.get", params: { target: "tmux:%1" } },
      { method: "pane.process_info", params: { pane_id: "tmux:%1" } },
      { method: "pane.send_text", params: { pane_id: "tmux:%1", text: promptText, bracketed: false, expected_pid: 4242 } },
      { method: "pane.read", params: { pane_id: "tmux:%1", source: "visible", strip_ansi: true } },
      {
        method: "pane.guarded_send_keys",
        params: {
          pane_id: "tmux:%1",
          keys: ["enter"],
          expected_screen_hash: hashGuardedScreen(postScreen),
          expected_pid: 4242,
          screen: { source: "visible", strip_ansi: true },
          mark_prompt_submitted: true,
        },
      },
      { method: "pane.read", params: { pane_id: "tmux:%1", source: "visible", strip_ansi: false } },
    ]);
  });

  it.each([
    { delivery: "auto", text: "Fix the flaky test", bracketed: true },
    { delivery: "auto", text: "/status", bracketed: false },
    { delivery: "steer", text: "Also check edge cases", bracketed: true },
    { delivery: "steer", text: "/status", bracketed: undefined },
  ] as const)("Codex gets text as a real paste but /commands typed ($delivery: $text)", async ({ delivery, text, bracketed }) => {
    // Codex takes fast typing for a paste and swallows an Enter that follows within ~120 ms.
    let wrote = false;
    const writes: Array<Record<string, unknown> | undefined> = [];
    const result = await codexAdapter.submitPrompt(makeTarget({ agentKind: "codex", ref: null }), text, {
      delivery,
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method, params) => {
        const status = delivery === "steer" ? "working" : "idle";
        const occupant = occupantReply(method, { agent: { agent: "codex", agent_status: status } });
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          const screen = wrote ? CODEX_EMPTY_SCREEN.replace("› ", `› ${text}`) : CODEX_EMPTY_SCREEN;
          return { type: "pane_read", read: { pane_id: "tmux:%1", text: screen } };
        }
        if (method === "pane.guarded_send_keys") {
          wrote = false;
          return { type: "ok", mode: "best-effort" };
        }
        writes.push(params);
        wrote = true;
        if (method === "agent.prompt") {
          return { type: "agent_prompted", agent: makeAgent({ pane_id: "tmux:%1", terminal_id: "tmux:%1", agent: "codex", agent_status: "working", agent_session: null }) };
        }
        return { type: "ok" };
      }),
    });
    expect(result).toEqual({ type: "accepted" });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ text });
    expect(writes[0]?.bracketed).toBe(bracketed);
  });

  it("uses bracketed paste for multi-line prompts on tmux", async () => {
    const promptText = "Line one\nLine two";
    const postScreen = claudeScreenWith("❯ Line one\n  Line two");
    let readCount = 0;
    let submitted = false;
    const sendTextCalls: Array<Record<string, unknown> | undefined> = [];

    const result = await claudeAdapter.submitPrompt(makeTarget(), promptText, {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method, params) => {
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          readCount += 1;
          return {
            type: "pane_read",
            read: { pane_id: "tmux:%1", text: readCount === 1 || submitted ? CLAUDE_EMPTY_SCREEN : postScreen },
          };
        }
        if (method === "pane.send_text") {
          sendTextCalls.push(params);
          return { type: "ok" };
        }
        if (method === "pane.guarded_send_keys") {
          submitted = true;
          return { type: "ok", mode: "best-effort" };
        }
        throw new Error(`unexpected method: ${method}`);
      }),
    });

    expect(result).toEqual({ type: "accepted" });
    expect(sendTextCalls).toEqual([{ pane_id: "tmux:%1", text: promptText, bracketed: true, expected_pid: 4242 }]);
  });

  it("refuses trailing @word and leading ! BEFORE writing even on tmux with an empty input box (Point 7)", async () => {
    const atCalls: string[] = [];
    const atResult = await claudeAdapter.submitPrompt(makeTarget(), "inspect @foo", {
      signal: new AbortController().signal,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        atCalls.push(method);
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: CLAUDE_EMPTY_SCREEN } };
        throw new Error(`must not write: ${method}`);
      }),
    });
    expect(atResult.type).toBe("rejected");
    if (atResult.type === "rejected") expect(atResult.message).toContain("@foo");
    expect(atCalls).toEqual(["pane.read"]);

    const bangCalls: string[] = [];
    const bangResult = await claudeAdapter.submitPrompt(makeTarget(), "!git status", {
      signal: new AbortController().signal,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        bangCalls.push(method);
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: CLAUDE_EMPTY_SCREEN } };
        throw new Error(`must not write: ${method}`);
      }),
    });
    expect(bangResult.type).toBe("rejected");
    if (bangResult.type === "rejected") expect(bangResult.message).toContain("bash/shell mode");
    expect(bangCalls).toEqual(["pane.read"]);
  });

  it("returns written_not_submitted without Enter when an unexpected completion popup or bash mode opens after paste", async () => {
    let readCount = 0;
    const popupCalls: string[] = [];
    const popupResult = await claudeAdapter.submitPrompt(makeTarget(), "open picker", {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        popupCalls.push(method);
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          readCount += 1;
          return {
            type: "pane_read",
            read: { pane_id: "tmux:%1", text: readCount === 1 ? CLAUDE_EMPTY_SCREEN : CLAUDE_COMPLETION_SCREEN },
          };
        }
        if (method === "pane.send_text") return { type: "ok" };
        throw new Error(`Enter must not be sent: ${method}`);
      }),
    });
    expect(popupResult).toEqual({
      type: "written_not_submitted",
      message:
        "Prompt text is sitting in the terminal input, unsent — a completion menu opened after pasting. Submit or clear it in the terminal.",
    });
    expectOnlyReadsAfterPaste(popupCalls);

    let bashReadCount = 0;
    const bashCalls: string[] = [];
    const bashResult = await claudeAdapter.submitPrompt(makeTarget(), "run shell", {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        bashCalls.push(method);
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          bashReadCount += 1;
          return {
            type: "pane_read",
            read: { pane_id: "tmux:%1", text: bashReadCount === 1 ? CLAUDE_EMPTY_SCREEN : CLAUDE_BASH_SCREEN },
          };
        }
        if (method === "pane.send_text") return { type: "ok" };
        throw new Error(`Enter must not be sent: ${method}`);
      }),
    });
    expect(bashResult).toEqual({
      type: "written_not_submitted",
      message:
        "Prompt text is sitting in the terminal input, unsent — the terminal switched to shell/bash mode after pasting. Submit or clear it in the terminal.",
    });
    expect(bashCalls).toEqual(["pane.read", "agent.get", "pane.process_info", "pane.send_text", "pane.read"]);
  });

  it("allows standalone /cost on tmux even when Claude's above-box slash popup opens after paste (Point 5a)", async () => {
    let readCount = 0;
    let submitted = false;
    const postScreen = [
      "▎ https://code.claude.com/docs/en/permission-modes",
      "  ❯ /usage (cost)               Show session cost, plan usage, and activity stats",
      "    /context                    Show what fills the context",
      "────────────────────────────────────────────────",
      "❯\u00a0/cost",
      "────────────────────────────────────────────────",
      "  ⏸ manual mode on",
    ].join("\n");
    const calls: string[] = [];

    const result = await claudeAdapter.submitPrompt(makeTarget(), "/cost", {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        calls.push(method);
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          readCount += 1;
          return { type: "pane_read", read: { pane_id: "tmux:%1", text: readCount === 1 || submitted ? CLAUDE_EMPTY_SCREEN : postScreen } };
        }
        if (method === "pane.send_text") return { type: "ok" };
        if (method === "pane.guarded_send_keys") {
          submitted = true;
          return { type: "ok", mode: "best-effort" };
        }
        throw new Error(`unexpected call: ${method}`);
      }),
    });

    expect(result).toEqual({ type: "accepted" });
    expect(calls).toEqual(["pane.read", "agent.get", "pane.process_info", "pane.send_text", "pane.read", "pane.guarded_send_keys", "pane.read"]);
  });

  it("returns written_not_submitted (never rejected) if follow-up send_text fails after images were pasted (Point 4) or if leftover draft precedes text (Point 2)", async () => {
    const errRes = await claudeAdapter.submitPrompt(makeTarget(), "describe image", {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      hasPastedAttachments: true,
      expectedAttachmentPaths: ["/tmp/img.png"],
      request: mockBackendRequest(async (method) => {
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: claudeScreenWith("❯ [Image #1]") } };
        if (method === "pane.send_text") throw new BackendError("pane_not_found", "pane disappeared");
        throw new Error(`unexpected call: ${method}`);
      }),
    });
    expect(errRes).toEqual({
      type: "written_not_submitted",
      message:
        "Attached images are sitting in the terminal input, unsent — the follow-up prompt could not be sent: pane disappeared. Submit or clear them in the terminal.",
    });

    // Leftover draft prefix before follow-up text MUST fail with written_not_submitted (Point 2).
    let readCount = 0;
    const leftoverRes = await claudeAdapter.submitPrompt(makeTarget(), "describe image", {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      hasPastedAttachments: true,
      expectedAttachmentPaths: ["/tmp/img.png"],
      request: mockBackendRequest(async (method) => {
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          readCount += 1;
          return {
            type: "pane_read",
            read: {
              pane_id: "tmux:%1",
              text:
                readCount === 1
                  ? claudeScreenWith("❯ [Image #1]")
                  : claudeScreenWith("❯ [Image #1] leftover draft describe image"),
            },
          };
        }
        if (method === "pane.send_text") return { type: "ok" };
        throw new Error(`Enter must not be sent: ${method}`);
      }),
    });
    expect(leftoverRes).toEqual({
      type: "written_not_submitted",
      message:
        "Attached images and prompt text are sitting in the terminal input, unsent — the input box did not match the pasted text. Submit or clear them in the terminal.",
    });

    // Fallback to agent.prompt after images were already pasted must convert backend rejection into written_not_submitted.
    const fallbackRejectedRes = await claudeAdapter.submitPrompt(
      makeTarget({ paneId: "hc:t1", terminalId: "hc:t1" }),
      "describe image",
      {
        signal: new AbortController().signal,
        hasPastedAttachments: true,
        expectedAttachmentPaths: ["/tmp/img.png"],
        request: mockBackendRequest(async (method) => {
          if (method === "agent.prompt") {
            throw new BackendError("agent_blocked", "agent hc:t1 is blocked");
          }
          throw new Error(`unexpected call: ${method}`);
        }),
      },
    );
    expect(fallbackRejectedRes).toEqual({
      type: "written_not_submitted",
      message:
        "Attached images are sitting in the terminal input, unsent — the follow-up prompt could not be sent: agent hc:t1 is blocked. Submit or clear them in the terminal.",
    });

    // `pane.send_text` enforcing `expected_pid` -> `process_changed` classifies as `rejected` (not_written)
    // without attachments, and `written_not_submitted` when images were already pasted; never presses Enter.
    const sendTextChangedPlain = await claudeAdapter.submitPrompt(makeTarget(), "hello", {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: CLAUDE_EMPTY_SCREEN } };
        if (method === "pane.send_text") {
          throw new BackendError("process_changed", "The foreground process in the terminal changed");
        }
        throw new Error(`Enter must not be sent: ${method}`);
      }),
    });
    expect(sendTextChangedPlain).toEqual({
      type: "rejected",
      message: "The foreground process in the terminal changed; input was not sent",
    });

    const sendTextChangedPostImage = await claudeAdapter.submitPrompt(makeTarget(), "describe image", {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      hasPastedAttachments: true,
      expectedAttachmentPaths: ["/tmp/img.png"],
      request: mockBackendRequest(async (method) => {
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: CLAUDE_EMPTY_SCREEN } };
        if (method === "pane.send_text") {
          throw new BackendError("process_changed", "The foreground process in the terminal changed");
        }
        throw new Error(`Enter must not be sent: ${method}`);
      }),
    });
    expect(sendTextChangedPostImage).toEqual({
      type: "written_not_submitted",
      message:
        "Attached images are sitting in the terminal input, unsent — the foreground process changed before the follow-up prompt could be sent. Submit or clear them in the terminal.",
    });
  });

  it("runs tmux split post-paste verify on unstyled (NO_COLOR) recognised boxes to catch drafts while allowing placeholders", async () => {
    const unstyledPreScreen = claudeScreenWith("❯ some unstyled text");

    // Case 1: unstyled text was a placeholder -> pasting replaces it -> exact match -> accepted!
    let readCount1 = 0;
    let submitted1 = false;
    const okRes = await claudeAdapter.submitPrompt(makeTarget(), "hello world", {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          readCount1 += 1;
          return {
            type: "pane_read",
            read: {
              pane_id: "tmux:%1",
              text: submitted1 ? CLAUDE_EMPTY_SCREEN : readCount1 === 1 ? unstyledPreScreen : claudeScreenWith("❯ hello world"),
            },
          };
        }
        if (method === "pane.send_text") return { type: "ok" };
        if (method === "pane.guarded_send_keys") {
          submitted1 = true;
          return { type: "ok", mode: "best-effort" };
        }
        throw new Error(`unexpected call: ${method}`);
      }),
    });
    expect(okRes).toEqual({ type: "accepted" });

    // Case 2: unstyled text was a real draft -> pasting appends -> mismatch -> written_not_submitted, NO Enter!
    let readCount2 = 0;
    const mismatchRes = await claudeAdapter.submitPrompt(makeTarget(), "hello world", {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          readCount2 += 1;
          return {
            type: "pane_read",
            read: {
              pane_id: "tmux:%1",
              text: readCount2 === 1 ? unstyledPreScreen : claudeScreenWith("❯ some unstyled texthello world"),
            },
          };
        }
        if (method === "pane.send_text") return { type: "ok" };
        throw new Error(`Enter must not be sent: ${method}`);
      }),
    });
    expect(mismatchRes.type).toBe("written_not_submitted");
  });

  it("returns written_not_submitted without Enter when interleaved typing causes a text mismatch", async () => {
    let readCount = 0;
    const calls: string[] = [];

    const result = await claudeAdapter.submitPrompt(makeTarget(), "Run tests", {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        calls.push(method);
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          readCount += 1;
          return {
            type: "pane_read",
            read: {
              pane_id: "tmux:%1",
              text: readCount === 1 ? CLAUDE_EMPTY_SCREEN : claudeScreenWith("❯ oops Run tests"),
            },
          };
        }
        if (method === "pane.send_text") return { type: "ok" };
        throw new Error(`Enter must not be sent: ${method}`);
      }),
    });

    expect(result).toEqual({
      type: "written_not_submitted",
      message:
        "Prompt text is sitting in the terminal input, unsent — the input box did not match the pasted text. Submit or clear it in the terminal.",
    });
    expectOnlyReadsAfterPaste(calls);
  });

  it.each([
    [
      "screen_changed",
      "The terminal screen changed before keys were sent.",
      "Prompt text is sitting in the terminal input, unsent — the terminal screen changed before Enter could be sent. Submit or clear it in the terminal.",
    ],
    [
      "process_changed",
      "The foreground process in the terminal changed before keys were sent.",
      "Prompt text is sitting in the terminal input, unsent — the foreground process changed before Enter could be sent. Submit or clear it in the terminal.",
    ],
  ] as const)(
    "returns written_not_submitted when pane.guarded_send_keys rejects with %s",
    async (code, backendMsg, expectedMsg) => {
      let readCount = 0;
      const postScreen = claudeScreenWith("❯ hello");

      const result = await claudeAdapter.submitPrompt(makeTarget(), "hello", {
        signal: new AbortController().signal,
        capabilities: tmuxCaps,
        promptSettleMs: 0,
        request: mockBackendRequest(async (method) => {
          const occupant = occupantReply(method);
          if (occupant !== undefined) return occupant;
          if (method === "pane.read") {
            readCount += 1;
            return {
              type: "pane_read",
              read: { pane_id: "tmux:%1", text: readCount === 1 ? CLAUDE_EMPTY_SCREEN : postScreen },
            };
          }
          if (method === "pane.send_text") return { type: "ok" };
          if (method === "pane.guarded_send_keys") {
            return { type: "rejected", mode: "best-effort", code, message: backendMsg };
          }
          throw new Error(`unexpected call: ${method}`);
        }),
      });

      expect(result).toEqual({ type: "written_not_submitted", message: expectedMsg });
    },
  );

  describe("when something else on the screen repaints before Enter (Claude's startup logo animation)", () => {
    /** Real screen hash check; the logo line changes on every read until `frames` reads have passed. */
    async function submitDuringRepaint(opts: {
      frames: number;
      box?: (read: number) => string;
      status?: () => string;
    }): Promise<{ result: PromptDelivery; texts: number; enters: number; attempts: number }> {
      let reads = 0;
      let texts = 0;
      let enters = 0;
      let attempts = 0;
      const screen = () => {
        reads += 1;
        if (texts === 0 || enters > 0) return CLAUDE_EMPTY_SCREEN;
        const box = opts.box?.(reads) ?? "❯ hello";
        return claudeScreenWith(box).replace("Claude Code", `${"▐▛█".repeat(1 + Math.min(reads, opts.frames))} Claude Code`);
      };
      const result = await claudeAdapter.submitPrompt(makeTarget(), "hello", {
        signal: new AbortController().signal,
        capabilities: tmuxCaps,
        promptSettleMs: 0,
        request: mockBackendRequest(async (method, params) => {
          const occupant = occupantReply(method);
          if (method === "agent.get" && attempts > 0 && opts.status) {
            const reply = structuredClone(occupant) as { agent: { agent_status: string } };
            reply.agent.agent_status = opts.status();
            return reply;
          }
          if (occupant !== undefined) return occupant;
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: screen() } };
          if (method === "pane.send_text") {
            texts += 1;
            return { type: "ok" };
          }
          if (method === "pane.guarded_send_keys") {
            attempts += 1;
            if (hashGuardedScreen(screen()) !== (params as { expected_screen_hash: string }).expected_screen_hash) {
              return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "changed" };
            }
            enters += 1;
            return { type: "ok", mode: "best-effort" };
          }
          throw new Error(`unexpected call: ${method}`);
        }),
      });
      return { result, texts, enters, attempts };
    }

    it("verifies the input box again and presses Enter once, without writing the text again", async () => {
      const { result, texts, enters, attempts } = await submitDuringRepaint({ frames: 6 });
      expect(result).toEqual({ type: "accepted" });
      expect(attempts).toBeGreaterThan(1);
      expect({ texts, enters }).toEqual({ texts: 1, enters: 1 });
    });

    it("gives up without Enter when the screen never settles", async () => {
      const { result, texts, enters } = await submitDuringRepaint({ frames: Number.POSITIVE_INFINITY });
      expect(result.type).toBe("written_not_submitted");
      expect({ texts, enters }).toEqual({ texts: 1, enters: 0 });
    });

    it("gives up without Enter when the input box no longer holds exactly the text", async () => {
      const { result, enters, attempts } = await submitDuringRepaint({
        frames: 4,
        box: (read) => (read <= 3 ? "❯ hello" : "❯ hello and more"),
      });
      expect(result).toMatchObject({ type: "written_not_submitted", message: expect.stringContaining("did not match") });
      expect({ enters, attempts }).toEqual({ enters: 0, attempts: 1 });
    });

    it.each(["working", "blocked"])("gives up without Enter when the agent has become %s", async (status) => {
      const { result, enters, attempts } = await submitDuringRepaint({ frames: 4, status: () => status });
      expect(result.type).toBe("written_not_submitted");
      expect({ enters, attempts }).toEqual({ enters: 0, attempts: 1 });
    });

    /**
     * On fake time: each guarded `Enter` compares the screen `compareMs` after it was asked for, about what one pass
     * takes on Rex under load. `refusals` are refused whatever the screen shows. `occupantLater` takes over half a second
     * after the start, and with `hang` the first read after a refusal takes 5 s.
     */
    async function submitOnClock(opts: {
      line: () => string;
      compareMs: number;
      refusals?: number;
      occupantLater?: Parameters<typeof occupantReply>[1];
      hang?: boolean;
    }) {
      vi.useFakeTimers();
      vi.setSystemTime(10_500);
      try {
        let texts = 0;
        let enters = 0;
        let attempts = 0;
        let doneAt = 0;
        let hung = false;
        const screen = () =>
          texts === 0 || enters > 0 ? CLAUDE_EMPTY_SCREEN : claudeScreenWith("❯ hello", [`  ? for shortcuts  ${opts.line()}`]);
        const pending = claudeAdapter.submitPrompt(makeTarget(), "hello", {
          signal: new AbortController().signal,
          capabilities: tmuxCaps,
          promptSettleMs: 0,
          request: mockBackendRequest(async (method, params) => {
            const occupant = occupantReply(method, Date.now() >= 11_000 ? opts.occupantLater : undefined);
            if (occupant !== undefined) return occupant;
            if (method === "pane.read" && opts.hang && attempts > 0 && !hung) {
              hung = true;
              await new Promise((resolve) => setTimeout(resolve, 5_000));
            }
            if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: screen() } };
            if (method === "pane.send_text") {
              texts += 1;
              return { type: "ok" };
            }
            if (method === "pane.guarded_send_keys") {
              attempts += 1;
              await new Promise((resolve) => setTimeout(resolve, opts.compareMs));
              const changed = hashGuardedScreen(screen()) !== (params as { expected_screen_hash: string }).expected_screen_hash;
              if (changed || attempts <= (opts.refusals ?? 0)) {
                return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "changed" };
              }
              enters += 1;
              doneAt = Date.now();
              return { type: "ok", mode: "best-effort" };
            }
            throw new Error(`unexpected call: ${method}`);
          }),
        });
        await vi.advanceTimersByTimeAsync(20_000);
        return { result: await pending, texts, enters, attempts, tookMs: doneAt - 10_500 };
      } finally {
        vi.useRealTimers();
      }
    }

    it("gets Enter in between the ticks of a once-a-second counter, when one pass takes most of a second", async () => {
      // Claude Code's `/goal` indicator during a goal's first minute.
      const line = () => `◎ /goal active (${Math.floor(Date.now() / 1_000)}s)`;
      const { result, texts, enters, attempts } = await submitOnClock({ line, compareMs: 900 });
      expect(result).toEqual({ type: "accepted" });
      expect({ texts, enters, attempts }).toEqual({ texts: 1, enters: 1, attempts: 2 });
    });

    it("goes on after about a second when the screen does not change again", async () => {
      const { result, attempts, tookMs } = await submitOnClock({ line: () => "", compareMs: 0, refusals: 1 });
      expect(result).toEqual({ type: "accepted" });
      expect(attempts).toBe(2);
      expect(tookMs).toBeGreaterThanOrEqual(1_200);
      expect(tookMs).toBeLessThan(1_400);
    });

    it("does not wait longer for a read that hangs", async () => {
      const { result, tookMs } = await submitOnClock({ line: () => "", compareMs: 0, refusals: 1, hang: true });
      expect(result).toEqual({ type: "accepted" });
      expect(tookMs).toBeLessThan(1_400);
    });

    it("keeps trying a refused Enter for three seconds", async () => {
      const { result, attempts, tookMs } = await submitOnClock({ line: () => "", compareMs: 0, refusals: 3 });
      expect(result).toEqual({ type: "accepted" });
      expect(attempts).toBe(4);
      expect(tookMs).toBeLessThan(3_200);
    });

    it.each([
      ["is blocked", { agent: { agent_status: "blocked" as const } }],
      ["is working", { agent: { agent_status: "working" as const } }],
      ["was replaced", { pid: 9_999 }],
    ])("checks the occupant after the wait: no Enter when the agent %s by then", async (_, occupantLater) => {
      const { result, enters, attempts } = await submitOnClock({ line: () => "", compareMs: 0, refusals: 1, occupantLater });
      expect(result.type).toBe("written_not_submitted");
      expect({ enters, attempts }).toEqual({ enters: 0, attempts: 1 });
    });
  });

  it("returns uncertain when pane.guarded_send_keys throws a transport error", async () => {
    let readCount = 0;
    const postScreen = claudeScreenWith("❯ hello");

    const result = await claudeAdapter.submitPrompt(makeTarget(), "hello", {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          readCount += 1;
          return {
            type: "pane_read",
            read: { pane_id: "tmux:%1", text: readCount === 1 ? CLAUDE_EMPTY_SCREEN : postScreen },
          };
        }
        if (method === "pane.send_text") return { type: "ok" };
        if (method === "pane.guarded_send_keys") {
          throw new Error("socket closed mid-write");
        }
        throw new Error(`unexpected call: ${method}`);
      }),
    });

    expect(result.type).toBe("uncertain");
    if (result.type === "uncertain") {
      expect(result.message).toContain("socket closed mid-write");
    }
  });

  it("returns rejected when pane.send_text throws a definite pre-write BackendError", async () => {
    const result = await claudeAdapter.submitPrompt(makeTarget(), "hello", {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: "tmux:%1", text: CLAUDE_EMPTY_SCREEN } };
        }
        if (method === "pane.send_text") {
          throw new BackendError("pane_not_found", "tmux pane not found: tmux:%1");
        }
        throw new Error(`unexpected call: ${method}`);
      }),
    });

    expect(result).toEqual({ type: "rejected", message: "tmux pane not found: tmux:%1" });
  });
});

describe("regression tests for review P1/P2 fixes", () => {
  it("P1 #3: rejects mixed image + trailing @word or leading ! BEFORE pasting any image, and allows clean mixed image + text", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-guards-p1-3-hc-"));
    tempDirs.push(stateDir);
    process.env.XDG_STATE_HOME = stateDir;

    const transcript = new FakeTranscript();
    const agent = makeAgent({
      pane_id: "hc:c1",
      terminal_id: "hc:c1",
      agent: "claude",
      agent_session: {
        source: "herdr:claude",
        agent: "claude",
        kind: "id",
        value: "12345678-1234-1234-1234-1234567890ab",
      },
    });
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];

    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(transcript),
      id: "claude",
      label: "Claude Code",
      nativeKinds: ["claude"],
      imagePasteMode: "bracketed-each",
      checkPromptInput: claudeAdapter.checkPromptInput,
      submitPrompt: claudeAdapter.submitPrompt,
    };

    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("sess-hc-img-lex", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      imagePasteSettleMs: 0,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method, params) => {
        calls.push({ method, params });
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "hc:c1",
              foreground_process_group_id: 77,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 77, name: "fake" }],
            },
          };
        }
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: "hc:c1", text: CLAUDE_EMPTY_SCREEN } };
        }
        if (method === "pane.send_text") return { type: "ok" };
        if (method === "agent.prompt") {
          return { type: "agent_prompted", agent };
        }
        throw new Error(`unexpected call: ${method}`);
      }),
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (e) => events.push(e),
    });

    try {
      await session.open(BASE_CONFIG, "skip");

      // 1. Trailing @word must be rejected BEFORE any image is pasted.
      await session.prompt({
        clientMessageId: "hc-img-at",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
            { type: "text", text: "inspect @foo" },
          ],
        },
      });
      expect(calls.some((c) => c.method === "pane.send_text")).toBe(false);
      expect(calls.some((c) => c.method === "agent.prompt")).toBe(false);
      expect(
        events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "hc-img-at"),
      ).toMatchObject({
        result: { type: "failed", error: { message: expect.stringContaining("@foo") } },
      });

      // 2. Leading ! is ALSO rejected BEFORE pasting any image (guards TUIs with out-of-band attachment trays).
      calls.length = 0;
      await session.prompt({
        clientMessageId: "hc-img-bang",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
            { type: "text", text: "!important note" },
          ],
        },
      });
      expect(calls.some((c) => c.method === "pane.send_text")).toBe(false);
      expect(calls.some((c) => c.method === "agent.prompt")).toBe(false);
      expect(
        events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "hc-img-bang"),
      ).toMatchObject({
        result: { type: "failed", error: { message: expect.stringContaining('starts with "!"') } },
      });

      // 3. Clean mixed image + text pastes image and delegates follow-up to agent.prompt.
      calls.length = 0;
      await session.prompt({
        clientMessageId: "hc-img-clean",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
            { type: "text", text: "explain this diagram" },
          ],
        },
      });
      expect(calls.filter((c) => c.method === "pane.send_text")).toHaveLength(1);
      expect(calls.filter((c) => c.method === "agent.prompt")).toEqual([
        { method: "agent.prompt", params: { target: "hc:c1", text: "explain this diagram", expected_pid: 77 } },
      ]);
      expect(
        events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "hc-img-clean"),
      ).toMatchObject({ result: { type: "turn" } });

      // 4. Antigravity also refuses leading ! pre-send on herdr-core/Rex without writing anything.
      const agyCalls: string[] = [];
      const agyBang = await agyAdapter.submitPrompt(
        makeTarget({ paneId: "hc:agy-1", terminalId: "hc:agy-1", agentKind: "agy" }),
        "!git status",
        {
          signal: new AbortController().signal,
          request: mockBackendRequest(async (method) => {
            agyCalls.push(method);
            if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:agy-1", text: AGY_EMPTY_SCREEN } };
            throw new Error(`must not write: ${method}`);
          }),
        },
      );
      expect(agyBang.type).toBe("rejected");
      if (agyBang.type === "rejected") expect(agyBang.message).toContain('starts with "!"');
      expect(agyCalls).toEqual(["pane.read"]);
    } finally {
      session.close();
    }
  });

  it("P1 #3: on tmux with unrecognisable screen, mixed image + @word rejects before pasting, and safe mixed image + text falls through to agent.prompt", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-guards-p1-3-tmux-"));
    tempDirs.push(stateDir);
    process.env.XDG_STATE_HOME = stateDir;

    const transcript = new FakeTranscript();
    const agent = makeAgent({
      pane_id: "tmux:%7",
      terminal_id: "tmux:%7",
      agent: "claude",
      agent_session: {
        source: "herdr:claude",
        agent: "claude",
        kind: "id",
        value: "12345678-1234-1234-1234-1234567890ab",
      },
    });
    const unrecognisedScreen = "custom wrapper screen without recognisable box chrome";
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];

    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(transcript),
      id: "claude",
      label: "Claude Code",
      nativeKinds: ["claude"],
      imagePasteMode: "bracketed-each",
      checkPromptInput: claudeAdapter.checkPromptInput,
      submitPrompt: claudeAdapter.submitPrompt,
    };

    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("sess-tmux-img-unk", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      capabilities: tmuxCaps,
      imagePasteSettleMs: 0,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method, params) => {
        calls.push({ method, params });
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "tmux:%7",
              foreground_process_group_id: 77,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 77, name: "fake" }],
            },
          };
        }
        if (method === "agent.get") return { type: "agent_info", agent };
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: "tmux:%7", text: unrecognisedScreen } };
        }
        if (method === "pane.send_text") return { type: "ok" };
        if (method === "agent.prompt") return { type: "agent_prompted", agent };
        throw new Error(`unexpected call: ${method}`);
      }),
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (e) => events.push(e),
    });

    try {
      await session.open(BASE_CONFIG, "skip");

      // 1. Trailing @word on unrecognisable tmux screen -> rejected before image paste.
      await session.prompt({
        clientMessageId: "tmux-unk-at",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
            { type: "text", text: "check @bar" },
          ],
        },
      });
      expect(calls.some((c) => c.method === "pane.send_text")).toBe(false);
      expect(
        events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "tmux-unk-at"),
      ).toMatchObject({
        result: { type: "failed", error: { message: expect.stringContaining("@bar") } },
      });

      // 2. Safe follow-up text on unrecognisable tmux screen -> pastes image, falls through to agent.prompt (not false written_not_submitted).
      calls.length = 0;
      await session.prompt({
        clientMessageId: "tmux-unk-ok",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
            { type: "text", text: "describe this screenshot" },
          ],
        },
      });
      expect(calls.filter((c) => c.method === "pane.send_text")).toHaveLength(1);
      const fallbackPromptIdx = calls.findIndex((c) => c.method === "agent.prompt");
      // Occupant check (agent.get) right before agent.prompt, which re-verifies the PID itself via expected_pid.
      expect(calls[fallbackPromptIdx - 1]?.method).toBe("agent.get");
      expect(calls.filter((c) => c.method === "agent.prompt")).toEqual([
        {
          method: "agent.prompt",
          params: { target: "tmux:%7", text: "describe this screenshot", expected_pid: expect.any(Number) },
        },
      ]);
      expect(calls.some((c) => c.method === "pane.guarded_send_keys")).toBe(false);
      expect(
        events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "tmux-unk-ok"),
      ).toMatchObject({ result: { type: "turn" } });
    } finally {
      session.close();
    }
  });

  it("P1 #3: on tmux with hasPastedAttachments, returns written_not_submitted (images-only wording) if post-image screen shows completion_menu or bash_mode", async () => {
    for (const [screen, expectedMessage] of [
      [
        CLAUDE_COMPLETION_SCREEN,
        "Attached images are sitting in the terminal input, unsent — a completion menu opened after pasting. Submit or clear them in the terminal.",
      ],
      [
        CLAUDE_BASH_SCREEN,
        "Attached images are sitting in the terminal input, unsent — the terminal switched to shell/bash mode after pasting. Submit or clear them in the terminal.",
      ],
    ] as const) {
      const calls: string[] = [];
      const res = await claudeAdapter.submitPrompt(makeTarget(), "follow up", {
        signal: new AbortController().signal,
        capabilities: tmuxCaps,
        hasPastedAttachments: true,
        promptSettleMs: 0,
        request: mockBackendRequest(async (method) => {
          calls.push(method);
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: screen } };
          throw new Error(`must not write: ${method}`);
        }),
      });
      expect(res).toEqual({ type: "written_not_submitted", message: expectedMessage });
      expect(calls).toEqual(["pane.read"]);
    }
  });

  it("P1 #5: tmux delivery='steer' runs (a) + (c) and delegates to agent.prompt({ allowWorking: true, expected_pid }) instead of full-screen-hash guarded Enter", async () => {
    const target = makeTarget({ paneId: "tmux:%1", terminalId: "tmux:%1" });

    // 1. Draft still rejected on steer.
    const draftRes = await claudeAdapter.submitPrompt(target, "focus on tests", {
      delivery: "steer",
      signal: new AbortController().signal,
      request: mockBackendRequest(async (method) => {
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: CLAUDE_DRAFT_SCREEN } };
        throw new Error(`unexpected call: ${method}`);
      }),
    });
    expect(draftRes.type).toBe("rejected");

    // 2. Lexical hazard (@word / !) rejected on tmux steer even when box is empty.
    const mentionRes = await claudeAdapter.submitPrompt(target, "also check @foo", {
      delivery: "steer",
      signal: new AbortController().signal,
      request: mockBackendRequest(async (method) => {
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: CLAUDE_EMPTY_SCREEN } };
        throw new Error(`unexpected call: ${method}`);
      }),
    });
    expect(mentionRes.type).toBe("rejected");
    if (mentionRes.type === "rejected") expect(mentionRes.message).toContain("@foo");

    // 3. Clean steer text re-verifies occupant and uses agent.prompt({ allowWorking: true }), never pane.send_text / pane.guarded_send_keys.
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const okRes = await claudeAdapter.submitPrompt(target, "focus on unit tests", {
      delivery: "steer",
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      request: mockBackendRequest(async (method, params) => {
        calls.push({ method, params });
        const occupant = occupantReply(method, { agent: { agent_status: "working" } });
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: CLAUDE_EMPTY_SCREEN } };
        if (method === "agent.prompt") {
          return {
            type: "agent_prompted",
            agent: makeAgent({
              pane_id: "tmux:%1",
              terminal_id: "tmux:%1",
              agent: "claude",
              agent_status: "working",
              agent_session: {
                source: "herdr:claude",
                agent: "claude",
                kind: "id",
                value: "12345678-1234-1234-1234-1234567890ab",
              },
            }),
          };
        }
        throw new Error(`unexpected call: ${method}`);
      }),
    });
    expect(okRes).toEqual({ type: "accepted" });
    expect(calls).toEqual([
      { method: "pane.read", params: { pane_id: "tmux:%1", source: "visible", strip_ansi: false } },
      { method: "agent.get", params: { target: "tmux:%1" } },
      { method: "agent.prompt", params: { target: "tmux:%1", text: "focus on unit tests", allowWorking: true, expected_pid: 4242 } },
    ]);
  });

  it("P2 #2: abort during pre-send pane.read stops immediately without running lexical check or making further RPCs", async () => {
    const ctrl = new AbortController();
    const calls: string[] = [];

    const submitRes = await claudeAdapter.submitPrompt(makeTarget(), "check @foo", {
      signal: ctrl.signal,
      request: mockBackendRequest(async (method) => {
        calls.push(method);
        ctrl.abort();
        throw new Error("aborted");
      }),
    });
    expect(submitRes).toEqual({
      type: "rejected",
      message: "Prompt delivery was aborted before input was sent",
    });
    expect(calls).toEqual(["pane.read"]);

    const ctrl2 = new AbortController();
    const checkCalls: string[] = [];
    const checkRes = await claudeAdapter.checkPromptInput!(makeTarget({ paneId: "hc:t1", terminalId: "hc:t1" }), "check @foo", {
      signal: ctrl2.signal,
      request: mockBackendRequest(async (method) => {
        checkCalls.push(method);
        ctrl2.abort();
        throw new Error("aborted");
      }),
    });
    expect(checkRes).toEqual({
      type: "rejected",
      message: "Prompt delivery was aborted before input was sent",
    });
    expect(checkCalls).toEqual(["pane.read"]);
  });
});

describe("tmux split path: live occupant check before writing (#86)", () => {
  it.each([
    ["the agent is blocked on approval", { agent: { agent_status: "blocked" as const } }, "Claude Code is waiting for approval in the terminal"],
    ["the agent is still launching", { agent: { launch_pending: true } }, "Claude Code is not ready for input yet"],
    ["no agent is detected", { agent: { agent: null } }, "Claude Code is not ready for input yet"],
    ["another agent kind took over", { agent: { agent: "codex" } }, "The terminal no longer runs Claude Code"],
    ["the foreground process changed", { pid: 9999 }, "The foreground process in the terminal changed"],
  ] as const)("rejects without writing when %s", async (_label, overrides, expectedMessage) => {
    const calls: string[] = [];
    const result = await claudeAdapter.submitPrompt(makeTarget(), "Run the tests", {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        calls.push(method);
        const occupant = occupantReply(method, overrides);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: CLAUDE_EMPTY_SCREEN } };
        throw new Error(`must not write: ${method}`);
      }),
    });

    expect(result).toEqual({ type: "rejected", message: `${expectedMessage}; input was not sent` });
    expect(calls).not.toContain("pane.send_text");
    expect(calls).not.toContain("pane.guarded_send_keys");
    expect(calls).not.toContain("agent.prompt");
  });

  it.each([
    [
      "agent.get fails",
      (method: string): unknown => {
        if (method === "agent.get") throw new BackendError("agent_not_found", "tmux agent not found: tmux:%1");
        return occupantReply(method);
      },
      "Could not verify Claude Code in the terminal before writing: tmux agent not found: tmux:%1; input was not sent",
    ],
    [
      "agent.get replies with something unexpected",
      (method: string): unknown => (method === "agent.get" ? { type: "ok" } : occupantReply(method)),
      "Could not verify Claude Code in the terminal before writing: unexpected agent.get reply; input was not sent",
    ],
    [
      "pane.process_info fails",
      (method: string): unknown => {
        if (method === "pane.process_info") throw new Error("ps failed");
        return occupantReply(method);
      },
      "Could not verify the terminal process before writing: ps failed; input was not sent",
    ],
  ] as const)("rejects without writing when %s", async (_label, occupant, expectedMessage) => {
    const calls: string[] = [];
    const result = await claudeAdapter.submitPrompt(makeTarget(), "Run the tests", {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        calls.push(method);
        const reply = occupant(method);
        if (reply !== undefined) return reply;
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: CLAUDE_EMPTY_SCREEN } };
        throw new Error(`must not write: ${method}`);
      }),
    });

    expect(result).toEqual({ type: "rejected", message: expectedMessage });
    expect(calls).not.toContain("pane.send_text");
  });

  it("returns written_not_submitted (never rejected) with images-only wording when the check fails after images were pasted", async () => {
    const cases: Array<[{ agent?: Partial<AgentInfo>; pid?: number }, string, string[]]> = [
      [
        { pid: 9999 },
        "Attached images are sitting in the terminal input, unsent — the foreground process changed before the follow-up prompt could be sent. Submit or clear them in the terminal.",
        ["pane.read", "agent.get", "pane.process_info"],
      ],
      [
        { agent: { agent_status: "blocked" } },
        "Attached images are sitting in the terminal input, unsent — the follow-up prompt could not be sent: Claude Code is waiting for approval in the terminal. Submit or clear them in the terminal.",
        ["pane.read", "agent.get"],
      ],
    ];
    for (const [overrides, expectedMessage, expectedCalls] of cases) {
      const calls: string[] = [];
      const result = await claudeAdapter.submitPrompt(makeTarget(), "describe image", {
        signal: new AbortController().signal,
        capabilities: tmuxCaps,
        promptSettleMs: 0,
        hasPastedAttachments: true,
        expectedAttachmentPaths: ["/tmp/img.png"],
        request: mockBackendRequest(async (method) => {
          calls.push(method);
          const occupant = occupantReply(method, overrides);
          if (occupant !== undefined) return occupant;
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: claudeScreenWith("❯ [Image #1]") } };
          throw new Error(`must not write: ${method}`);
        }),
      });

      expect(result).toEqual({ type: "written_not_submitted", message: expectedMessage });
      expect(calls).toEqual(expectedCalls);
    }
  });

  it("stops without writing when delivery is aborted during the check", async () => {
    const ctrl = new AbortController();
    const calls: string[] = [];
    const result = await claudeAdapter.submitPrompt(makeTarget(), "Run the tests", {
      signal: ctrl.signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        calls.push(method);
        if (method === "agent.get") {
          ctrl.abort();
          throw new BackendError("aborted", "request aborted");
        }
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: CLAUDE_EMPTY_SCREEN } };
        throw new Error(`must not write: ${method}`);
      }),
    });

    expect(result).toEqual({ type: "rejected", message: "Prompt delivery was aborted before input was sent" });
    expect(calls).toEqual(["pane.read", "agent.get"]);
  });

  it("checks the occupant against the adapter's own native kind (Codex)", async () => {
    let readCount = 0;
    let submitted = false;
    const calls: string[] = [];
    const result = await codexAdapter.submitPrompt(makeTarget({ agentKind: "codex" }), "Fix the build", {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        calls.push(method);
        const occupant = occupantReply(method, { agent: { agent: "codex" } });
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          readCount += 1;
          return {
            type: "pane_read",
            read: { pane_id: "tmux:%1", text: readCount === 1 || submitted ? CODEX_EMPTY_SCREEN : CODEX_EMPTY_SCREEN.replace("› ", "› Fix the build") },
          };
        }
        if (method === "pane.send_text") return { type: "ok" };
        if (method === "pane.guarded_send_keys") {
          submitted = true;
          return { type: "ok", mode: "best-effort" };
        }
        throw new Error(`unexpected call: ${method}`);
      }),
    });

    expect(result).toEqual({ type: "accepted" });
    expect(calls).toEqual(["pane.read", "agent.get", "pane.process_info", "pane.send_text", "pane.read", "pane.guarded_send_keys", "pane.read"]);
  });
});

describe("tmux fallback path (steer & unrecognised box): live occupant check before agent.prompt (#86)", () => {
  const UNRECOGNISED_SCREEN = "custom wrapper screen without recognisable box chrome";
  const FALLBACK_MODES = [
    {
      label: "tmux steer",
      delivery: "steer" as const,
      preScreen: CLAUDE_EMPTY_SCREEN,
      baseAgent: { agent_status: "working" as const },
    },
    {
      label: "tmux unrecognised-box fallback",
      delivery: undefined,
      preScreen: UNRECOGNISED_SCREEN,
      baseAgent: { agent_status: "idle" as const },
    },
  ] as const;

  for (const mode of FALLBACK_MODES) {
    describe(mode.label, () => {
      const failureCases: Array<[string, { agent?: Partial<AgentInfo>; pid?: number }, string]> = [
        ["the agent is blocked on approval", { agent: { agent_status: "blocked" } }, "Claude Code is waiting for approval in the terminal"],
        ["the agent is still launching", { agent: { launch_pending: true } }, "Claude Code is not ready for input yet"],
        ["no agent is detected", { agent: { agent: null } }, "Claude Code is not ready for input yet"],
        ["another agent kind took over", { agent: { agent: "codex" } }, "The terminal no longer runs Claude Code"],
      ];
      it.each(failureCases)("rejects without calling agent.prompt when %s", async (_reason, overrides, expectedMessage) => {
        const calls: string[] = [];
        const result = await claudeAdapter.submitPrompt(makeTarget(), "Run the tests", {
          ...(mode.delivery ? { delivery: mode.delivery } : {}),
          signal: new AbortController().signal,
          capabilities: tmuxCaps,
          promptSettleMs: 0,
          request: mockBackendRequest(async (method) => {
            calls.push(method);
            const occupant = occupantReply(method, {
              ...overrides,
              agent: { ...mode.baseAgent, ...overrides.agent },
            });
            if (occupant !== undefined) return occupant;
            if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: mode.preScreen } };
            throw new Error(`must not write: ${method}`);
          }),
        });

        expect(result).toEqual({ type: "rejected", message: `${expectedMessage}; input was not sent` });
        expect(calls).not.toContain("agent.prompt");
        expect(calls).not.toContain("pane.send_text");
        expect(calls).not.toContain("pane.guarded_send_keys");
      });

      it("verifies the PID inside agent.prompt (expected_pid) and rejects when the foreground process changed", async () => {
        const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
        const result = await claudeAdapter.submitPrompt(makeTarget(), "Run the tests", {
          ...(mode.delivery ? { delivery: mode.delivery } : {}),
          signal: new AbortController().signal,
          capabilities: tmuxCaps,
          promptSettleMs: 0,
          request: mockBackendRequest(async (method, params) => {
            calls.push({ method, params });
            const occupant = occupantReply(method, { pid: 9999, agent: mode.baseAgent }, params);
            if (occupant !== undefined) return occupant;
            if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: mode.preScreen } };
            throw new Error(`must not write: ${method}`);
          }),
        });

        expect(result).toEqual({ type: "rejected", message: "The foreground process in the terminal changed; input was not sent" });
        // One live read of the pane's process (inside agent.prompt), not a separate pane.process_info first.
        expect(calls.map((c) => c.method)).not.toContain("pane.process_info");
        expect(calls.find((c) => c.method === "agent.prompt")?.params).toMatchObject({ target: "tmux:%1", expected_pid: 4242 });
        expect(calls.map((c) => c.method)).not.toContain("pane.send_text");
        expect(calls.map((c) => c.method)).not.toContain("pane.guarded_send_keys");
      });

      it.each([
        [
          "agent.get fails",
          (method: string): unknown => {
            if (method === "agent.get") throw new BackendError("agent_not_found", "tmux agent not found: tmux:%1");
            return occupantReply(method, { agent: mode.baseAgent });
          },
          "Could not verify Claude Code in the terminal before writing: tmux agent not found: tmux:%1; input was not sent",
        ],
        [
          "agent.get replies unexpectedly",
          (method: string): unknown => (method === "agent.get" ? { type: "ok" } : occupantReply(method, { agent: mode.baseAgent })),
          "Could not verify Claude Code in the terminal before writing: unexpected agent.get reply; input was not sent",
        ],
      ] as const)("rejects without writing when %s", async (_reason, occupant, expectedMessage) => {
        const calls: string[] = [];
        const result = await claudeAdapter.submitPrompt(makeTarget(), "Run the tests", {
          ...(mode.delivery ? { delivery: mode.delivery } : {}),
          signal: new AbortController().signal,
          capabilities: tmuxCaps,
          promptSettleMs: 0,
          request: mockBackendRequest(async (method) => {
            calls.push(method);
            const reply = occupant(method);
            if (reply !== undefined) return reply;
            if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: mode.preScreen } };
            throw new Error(`must not write: ${method}`);
          }),
        });

        expect(result).toEqual({ type: "rejected", message: expectedMessage });
        expect(calls).not.toContain("agent.prompt");
        expect(calls).not.toContain("pane.send_text");
      });

      it("returns written_not_submitted (never rejected) without writing when check fails after images were pasted", async () => {
        const prefix = mode.delivery === "steer" ? [] : ["pane.read"];
        const cases: Array<[{ agent?: Partial<AgentInfo>; pid?: number }, string, string[]]> = [
          [
            { pid: 9999 },
            "Attached images are sitting in the terminal input, unsent — the foreground process changed before the follow-up prompt could be sent. Submit or clear them in the terminal.",
            // agent.prompt refuses the mismatched expected_pid before writing anything.
            [...prefix, "agent.get", "agent.prompt"],
          ],
          [
            { agent: { agent_status: "blocked" } },
            "Attached images are sitting in the terminal input, unsent — the follow-up prompt could not be sent: Claude Code is waiting for approval in the terminal. Submit or clear them in the terminal.",
            [...prefix, "agent.get"],
          ],
          [
            { agent: { launch_pending: true } },
            "Attached images are sitting in the terminal input, unsent — the follow-up prompt could not be sent: Claude Code is not ready for input yet. Submit or clear them in the terminal.",
            [...prefix, "agent.get"],
          ],
          [
            { agent: { agent: "codex" } },
            "Attached images are sitting in the terminal input, unsent — the foreground process changed before the follow-up prompt could be sent. Submit or clear them in the terminal.",
            [...prefix, "agent.get"],
          ],
        ];

        for (const [overrides, expectedMessage, expectedCalls] of cases) {
          const calls: string[] = [];
          const result = await claudeAdapter.submitPrompt(makeTarget(), "describe image", {
            ...(mode.delivery ? { delivery: mode.delivery } : {}),
            signal: new AbortController().signal,
            capabilities: tmuxCaps,
            promptSettleMs: 0,
            hasPastedAttachments: true,
            expectedAttachmentPaths: ["/tmp/img.png"],
            request: mockBackendRequest(async (method, params) => {
              calls.push(method);
              const occupant = occupantReply(
                method,
                { ...overrides, agent: { ...mode.baseAgent, ...overrides.agent } },
                params,
              );
              if (occupant !== undefined) return occupant;
              if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: mode.preScreen } };
              throw new Error(`must not write: ${method}`);
            }),
          });

          expect(result).toEqual({ type: "written_not_submitted", message: expectedMessage });
          expect(calls).toEqual(expectedCalls);
        }
      });

      it("stops without calling agent.prompt when delivery is aborted during the occupant check", async () => {
        for (const hasPastedAttachments of [false, true]) {
          const ctrl = new AbortController();
          const calls: string[] = [];
          const result = await claudeAdapter.submitPrompt(makeTarget(), "Run the tests", {
            ...(mode.delivery ? { delivery: mode.delivery } : {}),
            signal: ctrl.signal,
            capabilities: tmuxCaps,
            promptSettleMs: 0,
            hasPastedAttachments,
            request: mockBackendRequest(async (method) => {
              calls.push(method);
              if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: mode.preScreen } };
              if (method === "agent.get") {
                ctrl.abort();
                throw new BackendError("aborted", "request aborted");
              }
              throw new Error(`must not write: ${method}`);
            }),
          });

          if (hasPastedAttachments) {
            expect(result).toEqual({
              type: "written_not_submitted",
              message:
                "Attached images are sitting in the terminal input, unsent — the follow-up prompt could not be sent: delivery aborted. Submit or clear them in the terminal.",
            });
          } else {
            expect(result).toEqual({
              type: "rejected",
              message: "Prompt delivery was aborted before input was sent",
            });
          }
          expect(calls).not.toContain("agent.prompt");
        }
      });
    });
  }

  it("checks the adapter's own native kind on tmux fallback (Codex refuses Claude occupant, accepts matching Codex)", async () => {
    const rejectCalls: string[] = [];
    const rejected = await codexAdapter.submitPrompt(makeTarget({ agentKind: "codex" }), "focus on lint", {
      delivery: "steer",
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      request: mockBackendRequest(async (method) => {
        rejectCalls.push(method);
        const occupant = occupantReply(method, { agent: { agent: "claude", agent_status: "working" } });
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: CODEX_EMPTY_SCREEN } };
        throw new Error(`must not write: ${method}`);
      }),
    });
    expect(rejected).toEqual({ type: "rejected", message: "The terminal no longer runs Codex; input was not sent" });
    expect(rejectCalls).toEqual(["pane.read", "agent.get"]);

    const okCalls: string[] = [];
    const accepted = await codexAdapter.submitPrompt(makeTarget({ agentKind: "codex" }), "focus on lint", {
      delivery: "steer",
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      request: mockBackendRequest(async (method) => {
        okCalls.push(method);
        const occupant = occupantReply(method, { agent: { agent: "codex", agent_status: "working" } });
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: CODEX_EMPTY_SCREEN } };
        if (method === "agent.prompt") {
          return {
            type: "agent_prompted",
            agent: makeAgent({
              pane_id: "tmux:%1",
              terminal_id: "tmux:%1",
              agent: "codex",
              agent_status: "working",
              agent_session: {
                source: "herdr:codex",
                agent: "codex",
                kind: "id",
                value: "12345678-1234-1234-1234-1234567890ab",
              },
            }),
          };
        }
        throw new Error(`unexpected call: ${method}`);
      }),
    });
    expect(accepted).toEqual({ type: "accepted" });
    expect(okCalls).toEqual(["pane.read", "agent.get", "agent.prompt"]);
  });

  it("does not run tmux occupant checks on non-tmux steer (herdr-core)", async () => {
    const calls: string[] = [];
    const result = await claudeAdapter.submitPrompt(makeTarget({ paneId: "hc:t1", terminalId: "hc:t1" }), "focus on tests", {
      delivery: "steer",
      signal: new AbortController().signal,
      capabilities: () => HC_CAPABILITIES,
      request: mockBackendRequest(async (method) => {
        calls.push(method);
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:t1", text: CLAUDE_EMPTY_SCREEN } };
        if (method === "agent.prompt") {
          return {
            type: "agent_prompted",
            agent: makeAgent({
              pane_id: "hc:t1",
              terminal_id: "hc:t1",
              agent: "claude",
              agent_status: "working",
              agent_session: {
                source: "herdr:claude",
                agent: "claude",
                kind: "id",
                value: "12345678-1234-1234-1234-1234567890ab",
              },
            }),
          };
        }
        throw new Error(`unexpected call: ${method}`);
      }),
    });
    expect(result).toEqual({ type: "accepted" });
    expect(calls).toEqual(["pane.read", "agent.prompt"]);
  });
});

describe("tmux split path: post-paste and Enter edge cases (#86 test gaps)", () => {
  const UNRECOGNISED_AFTER_PASTE =
    "Prompt text is sitting in the terminal input, unsent — Paseo could not verify the input box after pasting. Submit or clear it in the terminal.";

  it.each([
    [
      "the post-paste read throws",
      (): unknown => {
        throw new Error("capture-pane failed");
      },
    ],
    ["the post-paste read reply is unparsable", (): unknown => ({ type: "pane_read" })],
  ] as const)("returns written_not_submitted without Enter when %s", async (_label, postRead) => {
    let readCount = 0;
    const calls: string[] = [];
    const result = await claudeAdapter.submitPrompt(makeTarget(), "Run the tests", {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        calls.push(method);
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          readCount += 1;
          return readCount === 1 ? { type: "pane_read", read: { pane_id: "tmux:%1", text: CLAUDE_EMPTY_SCREEN } } : postRead();
        }
        if (method === "pane.send_text") return { type: "ok" };
        throw new Error(`Enter must not be sent: ${method}`);
      }),
    });

    expect(result).toEqual({ type: "written_not_submitted", message: UNRECOGNISED_AFTER_PASTE });
    expectOnlyReadsAfterPaste(calls);
  });

  it("returns written_not_submitted without re-reading or Enter when delivery is aborted during the settle delay", async () => {
    const ctrl = new AbortController();
    const calls: string[] = [];
    const result = await claudeAdapter.submitPrompt(makeTarget(), "Run the tests", {
      signal: ctrl.signal,
      capabilities: tmuxCaps,
      // Far longer than the test timeout: only the abort can end the settle delay.
      promptSettleMs: 60_000,
      request: mockBackendRequest(async (method) => {
        calls.push(method);
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: CLAUDE_EMPTY_SCREEN } };
        if (method === "pane.send_text") {
          setTimeout(() => ctrl.abort(), 10);
          return { type: "ok" };
        }
        throw new Error(`must not be called after abort: ${method}`);
      }),
    });

    expect(result).toEqual({
      type: "written_not_submitted",
      message:
        "Prompt text is sitting in the terminal input, unsent — Paseo could not verify the terminal before pressing Enter: delivery aborted. Submit or clear it in the terminal.",
    });
    expect(calls).toEqual(["pane.read", "agent.get", "pane.process_info", "pane.send_text"]);
  });

  it("returns uncertain (never resent) when pane.guarded_send_keys replies with something unparsable", async () => {
    let readCount = 0;
    const calls: string[] = [];
    const result = await claudeAdapter.submitPrompt(makeTarget(), "Run the tests", {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        calls.push(method);
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          readCount += 1;
          return {
            type: "pane_read",
            read: { pane_id: "tmux:%1", text: readCount === 1 ? CLAUDE_EMPTY_SCREEN : claudeScreenWith("❯ Run the tests") },
          };
        }
        if (method === "pane.send_text") return { type: "ok" };
        if (method === "pane.guarded_send_keys") return { type: "sent?", mode: "best-effort" };
        throw new Error(`unexpected call: ${method}`);
      }),
    });

    expect(result).toEqual({
      type: "uncertain",
      message: "Prompt text was pasted but submitting Enter could not be confirmed: unexpected pane.guarded_send_keys reply",
    });
    expect(calls.filter((method) => method === "pane.send_text")).toHaveLength(1);
    expect(calls.filter((method) => method === "pane.guarded_send_keys")).toHaveLength(1);
  });

  it("wraps a fallback agent.prompt rejection as written_not_submitted after images were pasted (tmux steer and unrecognised box)", async () => {
    // tmux steer never runs the split path: it runs the live occupant check, then delegates to agent.prompt({ allowWorking: true }).
    const steerCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const steerRes = await claudeAdapter.submitPrompt(makeTarget(), "describe image", {
      delivery: "steer",
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      hasPastedAttachments: true,
      expectedAttachmentPaths: ["/tmp/img.png"],
      request: mockBackendRequest(async (method, params) => {
        steerCalls.push({ method, params });
        const occupant = occupantReply(method, { agent: { agent_status: "working" } });
        if (occupant !== undefined) return occupant;
        if (method === "agent.prompt") throw new BackendError("agent_blocked", "agent tmux:%1 is blocked");
        throw new Error(`unexpected call: ${method}`);
      }),
    });
    expect(steerRes).toEqual({
      type: "written_not_submitted",
      message:
        "Attached images are sitting in the terminal input, unsent — the follow-up prompt could not be sent: agent tmux:%1 is blocked. Submit or clear them in the terminal.",
    });
    expect(steerCalls).toEqual([
      { method: "agent.get", params: { target: "tmux:%1" } },
      { method: "agent.prompt", params: { target: "tmux:%1", text: "describe image", allowWorking: true, expected_pid: 4242 } },
    ]);

    // tmux auto with an unrecognised input box runs the live occupant check, then falls back to agent.prompt as well.
    const unknownCalls: string[] = [];
    const unknownRes = await claudeAdapter.submitPrompt(makeTarget(), "describe image", {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      hasPastedAttachments: true,
      expectedAttachmentPaths: ["/tmp/img.png"],
      request: mockBackendRequest(async (method) => {
        unknownCalls.push(method);
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: "tmux:%1", text: "custom wrapper screen without recognisable box chrome" } };
        }
        if (method === "agent.prompt") throw new BackendError("agent_blocked", "agent tmux:%1 is blocked");
        throw new Error(`unexpected call: ${method}`);
      }),
    });
    expect(unknownRes.type).toBe("written_not_submitted");
    if (unknownRes.type === "written_not_submitted") expect(unknownRes.message).toContain("agent tmux:%1 is blocked");
    expect(unknownCalls).toEqual(["pane.read", "agent.get", "agent.prompt"]);

    // An uncertain fallback outcome is never downgraded, and without attachments a rejection stays a rejection.
    const uncertainRes = await claudeAdapter.submitPrompt(makeTarget(), "describe image", {
      delivery: "steer",
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      hasPastedAttachments: true,
      request: mockBackendRequest(async (method) => {
        const occupant = occupantReply(method, { agent: { agent_status: "working" } });
        if (occupant !== undefined) return occupant;
        if (method === "agent.prompt") throw new Error("socket closed mid-write");
        throw new Error(`unexpected call: ${method}`);
      }),
    });
    expect(uncertainRes).toEqual({ type: "uncertain", message: "socket closed mid-write" });

    const plainRes = await claudeAdapter.submitPrompt(makeTarget(), "focus on tests", {
      delivery: "steer",
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      request: mockBackendRequest(async (method) => {
        const occupant = occupantReply(method, { agent: { agent_status: "working" } });
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: CLAUDE_EMPTY_SCREEN } };
        if (method === "agent.prompt") throw new BackendError("agent_blocked", "agent tmux:%1 is blocked");
        throw new Error(`unexpected call: ${method}`);
      }),
    });
    expect(plainRes).toEqual({ type: "rejected", message: "agent tmux:%1 is blocked" });
  });

  it("verifies a long single-line Claude prompt that wraps across input-box rows, or collapses into a paste badge", async () => {
    const promptText = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
    expect(promptText.length).toBeGreaterThanOrEqual(200);
    const rows: string[] = [];
    let row = "";
    for (const word of promptText.split(" ")) {
      if (row && row.length + 1 + word.length > 44) {
        rows.push(row);
        row = word;
      } else {
        row = row ? `${row} ${word}` : word;
      }
    }
    rows.push(row);
    expect(rows.length).toBeGreaterThan(3);
    const wrappedBox = [`❯ ${rows[0]}`, ...rows.slice(1).map((r) => `  ${r}`)].join("\n");

    for (const postScreen of [claudeScreenWith(wrappedBox), claudeScreenWith("❯ [Pasted text #1]")]) {
      let readCount = 0;
      let submitted = false;
      const sendTextCalls: Array<Record<string, unknown> | undefined> = [];
      const guardedCalls: Array<Record<string, unknown> | undefined> = [];
      const result = await claudeAdapter.submitPrompt(makeTarget(), promptText, {
        signal: new AbortController().signal,
        capabilities: tmuxCaps,
        promptSettleMs: 0,
        request: mockBackendRequest(async (method, params) => {
          const occupant = occupantReply(method);
          if (occupant !== undefined) return occupant;
          if (method === "pane.read") {
            readCount += 1;
            return { type: "pane_read", read: { pane_id: "tmux:%1", text: readCount === 1 || submitted ? CLAUDE_EMPTY_SCREEN : postScreen } };
          }
          if (method === "pane.send_text") {
            sendTextCalls.push(params);
            return { type: "ok" };
          }
          if (method === "pane.guarded_send_keys") {
            submitted = true;
            guardedCalls.push(params);
            return { type: "ok", mode: "best-effort" };
          }
          throw new Error(`unexpected call: ${method}`);
        }),
      });

      expect(result).toEqual({ type: "accepted" });
      expect(sendTextCalls).toEqual([{ pane_id: "tmux:%1", text: promptText, bracketed: false, expected_pid: 4242 }]);
      expect(guardedCalls).toHaveLength(1);
      expect(guardedCalls[0]?.expected_screen_hash).toBe(hashGuardedScreen(postScreen));
    }

    // A wrapped box that lost a word (e.g. interleaved editing) is a mismatch: no Enter.
    let readCount = 0;
    const brokenBox = wrappedBox.replace("word17 ", "");
    expect(brokenBox).not.toBe(wrappedBox);
    const mismatch = await claudeAdapter.submitPrompt(makeTarget(), promptText, {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          readCount += 1;
          return {
            type: "pane_read",
            read: { pane_id: "tmux:%1", text: readCount === 1 ? CLAUDE_EMPTY_SCREEN : claudeScreenWith(brokenBox) },
          };
        }
        if (method === "pane.send_text") return { type: "ok" };
        throw new Error(`Enter must not be sent: ${method}`);
      }),
    });
    expect(mismatch.type).toBe("written_not_submitted");
  });

  it("never presses Enter when a prompt taller than the screen pushes the input box's top edge off screen, but accepts Claude's collapsed paste badge", async () => {
    const promptLines = Array.from({ length: 60 }, (_, i) => `step ${i + 1}: check the parser`);
    const promptText = promptLines.join("\n");
    // A 24-row screen: the last 22 prompt rows, the box's bottom rule and the footer; the top rule scrolled away.
    const overflowScreen = [
      ...promptLines.slice(-22).map((line) => `  ${line}`),
      "────────────────────────────────────────────────",
      "  ? for shortcuts",
    ].join("\n");
    const badgeScreen = claudeScreenWith("❯ [Pasted text #1 +59 lines]");

    const run = async (postScreen: string) => {
      let readCount = 0;
      let submitted = false;
      const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const result = await claudeAdapter.submitPrompt(makeTarget(), promptText, {
        signal: new AbortController().signal,
        capabilities: tmuxCaps,
        promptSettleMs: 0,
        request: mockBackendRequest(async (method, params) => {
          calls.push({ method, params });
          const occupant = occupantReply(method);
          if (occupant !== undefined) return occupant;
          if (method === "pane.read") {
            readCount += 1;
            return { type: "pane_read", read: { pane_id: "tmux:%1", text: readCount === 1 || submitted ? CLAUDE_EMPTY_SCREEN : postScreen } };
          }
          if (method === "pane.send_text") return { type: "ok" };
          if (method === "pane.guarded_send_keys") {
            submitted = true;
            return { type: "ok", mode: "best-effort" };
          }
          throw new Error(`unexpected call: ${method}`);
        }),
      });
      return { result, calls };
    };

    const overflow = await run(overflowScreen);
    expect(overflow.result).toEqual({ type: "written_not_submitted", message: UNRECOGNISED_AFTER_PASTE });
    expect(overflow.calls.find((c) => c.method === "pane.send_text")?.params).toEqual({
      pane_id: "tmux:%1",
      text: promptText,
      bracketed: true,
      expected_pid: 4242,
    });
    expect(overflow.calls.some((c) => c.method === "pane.guarded_send_keys")).toBe(false);

    const badge = await run(badgeScreen);
    expect(badge.result).toEqual({ type: "accepted" });
    expect(badge.calls.filter((c) => c.method === "pane.guarded_send_keys")).toHaveLength(1);

    // Mismatched badge line count (+58 instead of +59) MUST withhold Enter (`written_not_submitted`).
    const wrongBadge = await run(claudeScreenWith("❯ [Pasted text #1 +58 lines]"));
    expect(wrongBadge.result).toEqual({
      type: "written_not_submitted",
      message:
        "Prompt text is sitting in the terminal input, unsent — the input box did not match the pasted text. Submit or clear it in the terminal.",
    });
    expect(wrongBadge.calls.some((c) => c.method === "pane.guarded_send_keys")).toBe(false);
  });

  it("withholds Enter when a Codex paste badge char count mismatches the pasted prompt", async () => {
    const promptText = "x".repeat(1234);
    const wrongCodexBadge = [
      "────────────────────────────────────────────────",
      "› [Pasted Content 999 chars]",
      "────────────────────────────────────────────────",
      "  ? for shortcuts · 95% context left",
    ].join("\n");
    let readCount = 0;
    const calls: string[] = [];

    const result = await codexAdapter.submitPrompt(makeTarget({ agentKind: "codex" }), promptText, {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        calls.push(method);
        const occupant = occupantReply(method, { agent: { agent: "codex" } });
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          readCount += 1;
          return {
            type: "pane_read",
            read: { pane_id: "tmux:%1", text: readCount === 1 ? CODEX_EMPTY_SCREEN : wrongCodexBadge },
          };
        }
        if (method === "pane.send_text") return { type: "ok" };
        throw new Error(`Enter must not be sent: ${method}`);
      }),
    });

    expect(result).toEqual({
      type: "written_not_submitted",
      message:
        "Prompt text is sitting in the terminal input, unsent — the input box did not match the pasted text. Submit or clear it in the terminal.",
    });
    expectOnlyReadsAfterPaste(calls);
  });

  it("uses bracketed paste for prompts containing Tab (\\t) on tmux and verifies expanded spaces cleanly", async () => {
    const promptText = "col1\tcol2";
    const postScreen = claudeScreenWith("❯ col1    col2");
    let readCount = 0;
    let submitted = false;
    const sendTextCalls: Array<Record<string, unknown> | undefined> = [];

    const result = await claudeAdapter.submitPrompt(makeTarget(), promptText, {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method, params) => {
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          readCount += 1;
          return {
            type: "pane_read",
            read: { pane_id: "tmux:%1", text: readCount === 1 || submitted ? CLAUDE_EMPTY_SCREEN : postScreen },
          };
        }
        if (method === "pane.send_text") {
          sendTextCalls.push(params);
          return { type: "ok" };
        }
        if (method === "pane.guarded_send_keys") {
          submitted = true;
          return { type: "ok", mode: "best-effort" };
        }
        throw new Error(`unexpected method: ${method}`);
      }),
    });

    expect(result).toEqual({ type: "accepted" });
    expect(sendTextCalls).toEqual([{ pane_id: "tmux:%1", text: promptText, bracketed: true, expected_pid: 4242 }]);
  });

  it("rejects non-whitespace C0/DEL control characters before writing on all paths and uses images-only wording when images are already pasted", async () => {
    for (const [paneId, delivery] of [
      ["tmux:%1", undefined],
      ["tmux:%1", "steer"],
      ["hc:t1", undefined],
      ["rex:p1", undefined],
    ] as const) {
      for (const [text, hex] of [
        ["cancel\x03now", "0x03"],
        ["esc\x1b[31mred", "0x1B"],
        ["null\x00byte", "0x00"],
        ["\x0c", "0x0C"],
        ["del\x7f", "0x7F"],
      ] as const) {
        const calls: string[] = [];
        const res = await claudeAdapter.submitPrompt(makeTarget({ paneId, terminalId: paneId }), text, {
          ...(delivery ? { delivery } : {}),
          signal: new AbortController().signal,
          promptSettleMs: 0,
          request: mockBackendRequest(async (method) => {
            calls.push(method);
            throw new Error(`must not make RPC calls for control char input: ${method}`);
          }),
        });
        expect(res).toEqual({
          type: "rejected",
          message: `Prompt contains a control character (${hex}), which cannot be safely sent to Claude Code; remove it or send it directly in the terminal.`,
        });
        expect(calls).toEqual([]);
      }
    }

    // checkPromptInput rejects control chars before pasting any image attachment.
    const preCalls: string[] = [];
    const preRes = await claudeAdapter.checkPromptInput!(makeTarget(), "bad\x03caption", {
      signal: new AbortController().signal,
      request: mockBackendRequest(async (method) => {
        preCalls.push(method);
        throw new Error(`must not call ${method}`);
      }),
    });
    expect(preRes).toEqual({
      type: "rejected",
      message:
        "Prompt contains a control character (0x03), which cannot be safely sent to Claude Code; remove it or send it directly in the terminal.",
    });
    expect(preCalls).toEqual([]);

    // If images were already pasted, a control-char follow-up writes nothing and reports images-only written_not_submitted.
    for (const delivery of [undefined, "steer"] as const) {
      const calls: string[] = [];
      const res = await claudeAdapter.submitPrompt(makeTarget(), "bad\x1btext", {
        ...(delivery ? { delivery } : {}),
        signal: new AbortController().signal,
        hasPastedAttachments: true,
        expectedAttachmentPaths: ["/tmp/img.png"],
        request: mockBackendRequest(async (method) => {
          calls.push(method);
          throw new Error(`must not write: ${method}`);
        }),
      });
      expect(res).toEqual({
        type: "written_not_submitted",
        message:
          "Attached images are sitting in the terminal input, unsent — the follow-up prompt could not be sent: Prompt contains a control character (0x1B), which cannot be safely sent to Claude Code; remove it or send it directly in the terminal. Submit or clear them in the terminal.",
      });
      expect(calls).toEqual([]);
    }
  });

  it("uses images-and-text wording when guarded Enter is rejected or uncertain after both images and follow-up text were pasted", async () => {
    let readCount = 0;
    const screenChangedRes = await claudeAdapter.submitPrompt(makeTarget(), "describe image", {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      hasPastedAttachments: true,
      expectedAttachmentPaths: ["/tmp/img.png"],
      request: mockBackendRequest(async (method) => {
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          readCount += 1;
          return {
            type: "pane_read",
            read: {
              pane_id: "tmux:%1",
              text: readCount === 1 ? claudeScreenWith("❯ [Image #1]") : claudeScreenWith("❯ [Image #1] describe image"),
            },
          };
        }
        if (method === "pane.send_text") return { type: "ok" };
        if (method === "pane.guarded_send_keys") {
          return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "screen changed" };
        }
        throw new Error(`unexpected call: ${method}`);
      }),
    });
    expect(screenChangedRes).toEqual({
      type: "written_not_submitted",
      message:
        "Attached images and prompt text are sitting in the terminal input, unsent — the terminal screen changed before Enter could be sent. Submit or clear them in the terminal.",
    });

    let readCount2 = 0;
    const uncertainRes = await claudeAdapter.submitPrompt(makeTarget(), "describe image", {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      hasPastedAttachments: true,
      expectedAttachmentPaths: ["/tmp/img.png"],
      request: mockBackendRequest(async (method) => {
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          readCount2 += 1;
          return {
            type: "pane_read",
            read: {
              pane_id: "tmux:%1",
              text: readCount2 === 1 ? claudeScreenWith("❯ [Image #1]") : claudeScreenWith("❯ [Image #1] describe image"),
            },
          };
        }
        if (method === "pane.send_text") return { type: "ok" };
        if (method === "pane.guarded_send_keys") throw new Error("socket closed");
        throw new Error(`unexpected call: ${method}`);
      }),
    });
    expect(uncertainRes).toEqual({
      type: "uncertain",
      message: "Images and prompt text were pasted but submitting Enter could not be confirmed: socket closed",
    });
  });

  it("passes expected_pid on non-tmux backends (herdr-core / Rex) and handles process_changed as a definite pre-write refusal (#154)", async () => {
    for (const paneId of ["hc:c9", "rex:block:b-claude"]) {
      const seen: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const req = mockBackendRequest(async (method, params) => {
        seen.push({ method, params });
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: paneId, text: CLAUDE_EMPTY_SCREEN } };
        if (method === "agent.prompt") {
          throw new BackendError("process_changed", "The foreground process in the terminal changed");
        }
        throw new Error(`unexpected call: ${method}`);
      });

      const rejected = await claudeAdapter.submitPrompt(
        makeTarget({ paneId, terminalId: paneId, pid: 8888 }),
        "run checks",
        { signal: new AbortController().signal, request: req },
      );
      expect(rejected).toEqual({
        type: "rejected",
        message: "The foreground process in the terminal changed; input was not sent",
      });

      const withImages = await claudeAdapter.submitPrompt(
        makeTarget({ paneId, terminalId: paneId, pid: 8888 }),
        "describe image",
        { signal: new AbortController().signal, request: req, hasPastedAttachments: true },
      );
      expect(withImages).toEqual({
        type: "written_not_submitted",
        message:
          "Attached images are sitting in the terminal input, unsent — the foreground process changed before the follow-up prompt could be sent. Submit or clear them in the terminal.",
      });

      expect(seen.filter((entry) => entry.method === "agent.prompt").map((entry) => entry.params)).toEqual([
        { target: paneId, text: "run checks", expected_pid: 8888 },
        { target: paneId, text: "describe image", expected_pid: 8888 },
      ]);
    }
  });
});

describe("capabilities-driven post-paste verification across tmux, Rex, and herdr-core (#154)", () => {
  it("runs split paste -> verify -> guarded Enter on tmux and Rex using real backend capabilities, and keeps herdr-core on agent.prompt", async () => {
    const hcClient = createHerdrCoreClient({ socketPath: "/tmp/unused-hc.sock", home: "/tmp", env: {} });
    const rexClient = createRexClient({ execRex: async () => ({ stdout: "", stderr: "" }) });
    const tmuxClient = createTmuxClient({ execTmux: async () => ({ stdout: "", stderr: "" }) });
    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: hcClient,
      rex: rexClient,
      tmux: tmuxClient,
    });

    expect(composite.capabilities("tmux:%1").ansiScreenRead).toBe(true);
    expect(composite.capabilities("rex:block:b1").ansiScreenRead).toBe(true);
    expect(composite.capabilities("hc:t1").ansiScreenRead).toBe(false);
    expect(TMUX_CAPABILITIES).toEqual(composite.capabilities("tmux:%1"));
    expect(REX_CAPABILITIES).toEqual(composite.capabilities("rex:block:b1"));
    expect(HC_CAPABILITIES).toEqual(composite.capabilities("hc:t1"));
    expect(capabilitiesForPane("hc:remote-box/t1")).toEqual(composite.capabilities("hc:remote-box/t1"));
    expect(capabilitiesForPane("hc:remote-box/t1")).toMatchObject({
      processIdentity: { local: true, remote: false },
      styledObservation: true,
      liveSessionRef: false,
      requireRecognisedInputBox: true,
    });

    const promptText = "Verify capabilities-driven prompt delivery";
    const postScreen = claudeScreenWith(`❯ ${promptText}`);

    // Both tmux and Rex have ansiScreenRead: true -> run full split paste -> verify -> guarded Enter with expected_pid.
    for (const paneId of ["tmux:%1", "rex:block:b1"] as const) {
      let readCount = 0;
      let submitted = false;
      const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const result = await claudeAdapter.submitPrompt(
        makeTarget({ paneId, terminalId: paneId, pid: 5555 }),
        promptText,
        {
          signal: new AbortController().signal,
          capabilities: (id) => composite.capabilities(id),
          promptSettleMs: 0,
          request: mockBackendRequest(async (method, params) => {
            calls.push({ method, params });
            const occupant = occupantReply(method, {
              pid: 5555,
              agent: { pane_id: paneId, terminal_id: paneId, agent: "claude" },
            });
            if (occupant !== undefined) return occupant;
            if (method === "pane.read") {
              readCount += 1;
              return {
                type: "pane_read",
                read: { pane_id: paneId, text: readCount === 1 || submitted ? CLAUDE_EMPTY_SCREEN : postScreen },
              };
            }
            if (method === "pane.send_text") return { type: "ok" };
            if (method === "pane.guarded_send_keys") {
              submitted = true;
              return { type: "ok", mode: "best-effort" };
            }
            throw new Error(`unexpected ${paneId} call: ${method}`);
          }),
        },
      );

      expect(result).toEqual({ type: "accepted" });
      expect(calls).toEqual([
        { method: "pane.read", params: { pane_id: paneId, source: "visible", strip_ansi: false } },
        { method: "agent.get", params: { target: paneId } },
        { method: "pane.process_info", params: { pane_id: paneId } },
        { method: "pane.send_text", params: { pane_id: paneId, text: promptText, bracketed: false, expected_pid: 5555 } },
        { method: "pane.read", params: { pane_id: paneId, source: "visible", strip_ansi: true } },
        {
          method: "pane.guarded_send_keys",
          params: {
            pane_id: paneId,
            keys: ["enter"],
            expected_screen_hash: hashGuardedScreen(postScreen),
            expected_pid: 5555,
            screen: { source: "visible", strip_ansi: true },
            mark_prompt_submitted: true,
          },
        },
        { method: "pane.read", params: { pane_id: paneId, source: "visible", strip_ansi: false } },
      ]);
    }

    // Rex withholds Enter (`written_not_submitted`) when post-paste screen opens a completion popup.
    {
      let readCount = 0;
      const calls: string[] = [];
      const result = await claudeAdapter.submitPrompt(
        makeTarget({ paneId: "rex:block:b1", terminalId: "rex:block:b1", pid: 5555 }),
        "open picker",
        {
          signal: new AbortController().signal,
          capabilities: (id) => composite.capabilities(id),
          promptSettleMs: 0,
          request: mockBackendRequest(async (method) => {
            calls.push(method);
            const occupant = occupantReply(method, {
              pid: 5555,
              agent: { pane_id: "rex:block:b1", terminal_id: "rex:block:b1", agent: "claude" },
            });
            if (occupant !== undefined) return occupant;
            if (method === "pane.read") {
              readCount += 1;
              return {
                type: "pane_read",
                read: { pane_id: "rex:block:b1", text: readCount === 1 ? CLAUDE_EMPTY_SCREEN : CLAUDE_COMPLETION_SCREEN },
              };
            }
            if (method === "pane.send_text") return { type: "ok" };
            throw new Error(`Enter must not be sent on Rex popup: ${method}`);
          }),
        },
      );
      expect(result).toEqual({
        type: "written_not_submitted",
        message:
          "Prompt text is sitting in the terminal input, unsent — a completion menu opened after pasting. Submit or clear it in the terminal.",
      });
      expectOnlyReadsAfterPaste(calls);
    }

    // herdr-core declares ansiScreenRead: false -> skips split verify and uses agent.prompt with expected_pid.
    {
      const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const result = await claudeAdapter.submitPrompt(
        makeTarget({ paneId: "hc:t1", terminalId: "hc:t1", pid: 5555 }),
        promptText,
        {
          signal: new AbortController().signal,
          capabilities: (id) => composite.capabilities(id),
          promptSettleMs: 0,
          request: mockBackendRequest(async (method, params) => {
            calls.push({ method, params });
            if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:t1", text: CLAUDE_EMPTY_SCREEN } };
            if (method === "agent.prompt") {
              return {
                type: "agent_prompted",
                agent: makeAgent({
                  pane_id: "hc:t1",
                  terminal_id: "hc:t1",
                  agent: "claude",
                  agent_session: {
                    source: "herdr:claude",
                    agent: "claude",
                    kind: "id",
                    value: "12345678-1234-1234-1234-1234567890ab",
                  },
                }),
              };
            }
            throw new Error(`unexpected hc call: ${method}`);
          }),
        },
      );

      expect(result).toEqual({ type: "accepted" });
      expect(calls).toEqual([
        { method: "pane.read", params: { pane_id: "hc:t1", source: "visible", strip_ansi: false } },
        { method: "agent.prompt", params: { target: "hc:t1", text: promptText, expected_pid: 5555 } },
      ]);
    }
  });

  it("drives split verification strictly from capabilities rather than paneId prefixes", async () => {
    const promptText = "Capability check";
    const postScreen = claudeScreenWith(`❯ ${promptText}`);

    // A tmux: pane whose capabilities disable ansiScreenRead skips split verify and uses agent.prompt.
    const tmuxDisabledCalls: string[] = [];
    const tmuxDisabled = await claudeAdapter.submitPrompt(
      makeTarget({ paneId: "tmux:%9", terminalId: "tmux:%9", pid: 7001 }),
      promptText,
      {
        signal: new AbortController().signal,
        capabilities: () => ({ ...TMUX_CAPABILITIES, ansiScreenRead: false }),
        promptSettleMs: 0,
        request: mockBackendRequest(async (method) => {
          tmuxDisabledCalls.push(method);
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%9", text: CLAUDE_EMPTY_SCREEN } };
          if (method === "agent.prompt") {
            return {
              type: "agent_prompted",
              agent: makeAgent({
                pane_id: "tmux:%9",
                terminal_id: "tmux:%9",
                agent: "claude",
                agent_session: {
                  source: "herdr:claude",
                  agent: "claude",
                  kind: "id",
                  value: "12345678-1234-1234-1234-1234567890ab",
                },
              }),
            };
          }
          throw new Error(`unexpected call: ${method}`);
        }),
      },
    );
    expect(tmuxDisabled).toEqual({ type: "accepted" });
    expect(tmuxDisabledCalls).toEqual(["pane.read", "agent.prompt"]);

    // An hc: pane whose capabilities declare ansiScreenRead: true DOES run split paste -> verify -> guarded Enter.
    let readCount = 0;
    let submitted = false;
    const hcEnabledCalls: string[] = [];
    const hcEnabled = await claudeAdapter.submitPrompt(
      makeTarget({ paneId: "hc:custom", terminalId: "hc:custom", pid: 7002 }),
      promptText,
      {
        signal: new AbortController().signal,
        capabilities: () => ({ ...HC_CAPABILITIES, ansiScreenRead: true }),
        promptSettleMs: 0,
        request: mockBackendRequest(async (method) => {
          hcEnabledCalls.push(method);
          const occupant = occupantReply(method, {
            pid: 7002,
            agent: { pane_id: "hc:custom", terminal_id: "hc:custom", agent: "claude" },
          });
          if (occupant !== undefined) return occupant;
          if (method === "pane.read") {
            readCount += 1;
            return {
              type: "pane_read",
              read: { pane_id: "hc:custom", text: readCount === 1 || submitted ? CLAUDE_EMPTY_SCREEN : postScreen },
            };
          }
          if (method === "pane.send_text") return { type: "ok" };
          if (method === "pane.guarded_send_keys") {
            submitted = true;
            return { type: "ok", mode: "best-effort" };
          }
          throw new Error(`unexpected call: ${method}`);
        }),
      },
    );
    expect(hcEnabled).toEqual({ type: "accepted" });
    expect(hcEnabledCalls).toEqual([
      "pane.read",
      "agent.get",
      "pane.process_info",
      "pane.send_text",
      "pane.read",
      "pane.guarded_send_keys",
      "pane.read",
    ]);
  });

  it("forwards SessionDeps.capabilities into submitPrompt so Rex panes get split verify in MuxHarnessSession", async () => {
    const transcript = new FakeTranscript();
    const agent = makeAgent({
      pane_id: "rex:block:b42",
      terminal_id: "rex:block:b42",
      workspace_id: "rex:session:s1",
      tab_id: "rex:window:w1",
      agent: "claude",
      agent_session: {
        source: "rex:claude",
        agent: "claude",
        kind: "id",
        value: "12345678-1234-1234-1234-1234567890ab",
      },
    });
    const promptText = "Check rex session wiring";
    let screen = CLAUDE_EMPTY_SCREEN;
    const calls: string[] = [];
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(transcript),
      id: "claude",
      label: "Claude Code",
      nativeKinds: ["claude"],
      checkPromptInput: claudeAdapter.checkPromptInput,
      submitPrompt: claudeAdapter.submitPrompt,
    };
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("sess-rex-split", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      capabilities: () => REX_CAPABILITIES,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method, params) => {
        calls.push(method);
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "rex:block:b42",
              foreground_process_group_id: 77,
              tty: "/dev/pts/4",
              foreground_processes: [{ pid: 77, name: "fake" }],
            },
          };
        }
        if (method === "agent.get") return { type: "agent_info", agent };
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "rex:block:b42", text: screen } };
        if (method === "pane.send_text") {
          screen = claudeScreenWith(`❯ ${String(params?.text ?? "")}`);
          return { type: "ok" };
        }
        if (method === "pane.guarded_send_keys") {
          expect(params?.expected_pid).toBe(77);
          expect(params?.mark_prompt_submitted).toBe(true);
          screen = CLAUDE_EMPTY_SCREEN;
          return { type: "ok", mode: "best-effort" };
        }
        throw new Error(`unexpected call: ${method}`);
      }),
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (e) => events.push(e),
    });

    try {
      await session.open(BASE_CONFIG, "skip");
      calls.length = 0;
      await session.prompt({
        clientMessageId: "rex-split-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: promptText }] },
      });

      expect(
        events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "rex-split-1"),
      ).toMatchObject({ result: { type: "turn" } });
      expect(calls).toContain("pane.send_text");
      expect(calls).toContain("pane.guarded_send_keys");
      expect(calls).not.toContain("agent.prompt");
    } finally {
      session.close();
    }
  });
});

describe("herdr-core slash autocomplete substitution guard (Item 4c) and detectPanelMarker", () => {
  const TUI_FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tui");
  const HC_PLAIN_CAPS: BackendCapabilities = HC_CAPABILITIES;
  const NO_GUARDED_WRITE_CAPS: BackendCapabilities = {
    ...HC_PLAIN_CAPS,
    guardedWrite: "none",
  };
  const ADAPTER_BY_KIND = {
    claude: claudeAdapter,
    codex: codexAdapter,
    agy: agyAdapter,
  } as const;

  async function loadPlainFixture(agent: keyof typeof ADAPTER_BY_KIND, scenario: string): Promise<string> {
    const raw = await fs.readFile(path.join(TUI_FIXTURES_DIR, agent, `${scenario}.screen.txt`), "utf8");
    return stripAnsi(raw);
  }

  it.each([
    {
      harness: "agy" as const,
      preScenario: "idle-ansi",
      postScenario: "slash-popup-ansi",
      text: "/co",
      label: "agy /co highlighting /config",
    },
    {
      harness: "claude" as const,
      preScenario: "input-placeholder",
      postScenario: "input-slash-filtered",
      text: "/eff",
      label: "claude /eff highlighting /effort",
    },
    {
      harness: "codex" as const,
      preScenario: "input-placeholder",
      postScenario: "input-slash-filtered",
      text: "/mo",
      label: "codex /mo highlighting /model",
    },
  ])(
    "refuses Enter (written_not_submitted) on herdr-core plain-text screens when highlighted slash completion != typed command: $label",
    async ({ harness, preScenario, postScenario, text }) => {
      const preScreen = await loadPlainFixture(harness, preScenario);
      const postScreen = await loadPlainFixture(harness, postScenario);
      const paneId = `hc:${harness}-1`;
      let readCount = 0;
      const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];

      const result = await ADAPTER_BY_KIND[harness].submitPrompt(
        makeTarget({ paneId, terminalId: paneId, agentKind: harness, pid: 5151 }),
        text,
        {
          signal: new AbortController().signal,
          capabilities: () => HC_PLAIN_CAPS,
          promptSettleMs: 0,
          request: mockBackendRequest(async (method, params) => {
            calls.push({ method, params });
            if (method === "agent.get") {
              return { type: "agent_info", agent: makeAgent({ pane_id: paneId, terminal_id: paneId, agent: harness }) };
            }
            if (method === "pane.process_info") {
              return {
                type: "pane_process_info",
                process_info: {
                  pane_id: paneId,
                  foreground_process_group_id: 5151,
                  tty: "/dev/pts/1",
                  foreground_processes: [{ pid: 5151, name: harness }],
                },
              };
            }
            if (method === "pane.read") {
              readCount += 1;
              return { type: "pane_read", read: { pane_id: paneId, text: readCount === 1 ? preScreen : postScreen } };
            }
            if (method === "pane.send_text") return { type: "ok" };
            throw new Error(`Enter must not be sent on non-exact slash completion: ${method}`);
          }),
        },
      );

      expect(result).toEqual({
        type: "written_not_submitted",
        message:
          "Prompt text is sitting in the terminal input, unsent — a completion menu opened after pasting. Submit or clear it in the terminal.",
      });
      expectOnlyReadsAfterPaste(calls.map((c) => c.method));
      expect(calls.some((c) => c.method === "pane.guarded_send_keys" || c.method === "agent.prompt")).toBe(false);
    },
  );

  it.each([
    {
      harness: "agy" as const,
      preScenario: "idle-ansi",
      postScenario: "slash-bare-ansi",
      text: "/compact",
      label: "agy /compact highlighting /compact",
    },
    {
      harness: "codex" as const,
      preScenario: "idle",
      postScenario: "new-worktree-picker-keep.01-after-type-new",
      text: "/new",
      label: "codex /new highlighting /new",
    },
  ])(
    "submits guarded Enter on herdr-core plain-text screens when highlighted slash completion matches exactly: $label",
    async ({ harness, preScenario, postScenario, text }) => {
      const preScreen = await loadPlainFixture(harness, preScenario);
      const postScreen = await loadPlainFixture(harness, postScenario);
      const paneId = `hc:${harness}-2`;
      let readCount = 0;
      let submitted = false;
      const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];

      const result = await ADAPTER_BY_KIND[harness].submitPrompt(
        makeTarget({ paneId, terminalId: paneId, agentKind: harness, pid: 5252 }),
        text,
        {
          signal: new AbortController().signal,
          capabilities: () => HC_PLAIN_CAPS,
          promptSettleMs: 0,
          request: mockBackendRequest(async (method, params) => {
            calls.push({ method, params });
            if (method === "agent.get") {
              return { type: "agent_info", agent: makeAgent({ pane_id: paneId, terminal_id: paneId, agent: harness }) };
            }
            if (method === "pane.process_info") {
              return {
                type: "pane_process_info",
                process_info: {
                  pane_id: paneId,
                  foreground_process_group_id: 5252,
                  tty: "/dev/pts/1",
                  foreground_processes: [{ pid: 5252, name: harness }],
                },
              };
            }
            if (method === "pane.read") {
              readCount += 1;
              return { type: "pane_read", read: { pane_id: paneId, text: readCount === 1 || submitted ? preScreen : postScreen } };
            }
            if (method === "pane.send_text") return { type: "ok" };
            if (method === "pane.guarded_send_keys") {
              submitted = true;
              return { type: "ok", mode: "best-effort" };
            }
            throw new Error(`unexpected call: ${method}`);
          }),
        },
      );

      expect(result).toEqual({ type: "accepted" });
      expect(calls).toEqual([
        { method: "pane.read", params: { pane_id: paneId, source: "visible", strip_ansi: false } },
        { method: "agent.get", params: { target: paneId } },
        { method: "pane.process_info", params: { pane_id: paneId } },
        { method: "pane.send_text", params: { pane_id: paneId, text, bracketed: false, expected_pid: 5252 } },
        { method: "pane.read", params: { pane_id: paneId, source: "visible", strip_ansi: true } },
        {
          method: "pane.guarded_send_keys",
          params: {
            pane_id: paneId,
            keys: ["enter"],
            expected_screen_hash: hashGuardedScreen(postScreen),
            expected_pid: 5252,
            screen: { source: "visible", strip_ansi: true },
            mark_prompt_submitted: true,
          },
        },
        { method: "pane.read", params: { pane_id: paneId, source: "visible", strip_ansi: false } },
      ]);
    },
  );

  it("keeps agent.prompt for non-slash prompts on herdr-core and for slash commands when guardedWrite is none", async () => {
    const agyIdle = await loadPlainFixture("agy", "idle-ansi");

    // 1. Non-slash prompt on herdr-core (ansiScreenRead: false) still uses agent.prompt.
    const nonSlashCalls: string[] = [];
    const nonSlashRes = await agyAdapter.submitPrompt(
      makeTarget({ paneId: "hc:agy-3", terminalId: "hc:agy-3", agentKind: "agy", pid: 5353 }),
      "summarize the diff",
      {
        signal: new AbortController().signal,
        capabilities: () => HC_PLAIN_CAPS,
        promptSettleMs: 0,
        request: mockBackendRequest(async (method) => {
          nonSlashCalls.push(method);
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:agy-3", text: agyIdle } };
          if (method === "agent.prompt") {
            return {
              type: "agent_prompted",
              agent: makeAgent({
                pane_id: "hc:agy-3",
                terminal_id: "hc:agy-3",
                agent: "agy",
                agent_session: {
                  source: "herdr:agy",
                  agent: "agy",
                  kind: "id",
                  value: "12345678-1234-1234-1234-1234567890ab",
                },
              }),
            };
          }
          throw new Error(`unexpected non-slash hc call: ${method}`);
        }),
      },
    );
    expect(nonSlashRes).toEqual({ type: "accepted" });
    // `agent.get`: is an artifact waiting for review (#761)? An unanswered question counts as no.
    expect(nonSlashCalls).toEqual(["agent.get", "pane.read", "agent.prompt"]);

    // 2. Slash command when guardedWrite === "none" falls back to agent.prompt.
    const noGuardCalls: string[] = [];
    const noGuardRes = await agyAdapter.submitPrompt(
      makeTarget({ paneId: "hc:agy-4", terminalId: "hc:agy-4", agentKind: "agy", pid: 5454 }),
      "/compact",
      {
        signal: new AbortController().signal,
        capabilities: () => NO_GUARDED_WRITE_CAPS,
        promptSettleMs: 0,
        request: mockBackendRequest(async (method) => {
          noGuardCalls.push(method);
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:agy-4", text: agyIdle } };
          if (method === "agent.prompt") {
            return {
              type: "agent_prompted",
              agent: makeAgent({
                pane_id: "hc:agy-4",
                terminal_id: "hc:agy-4",
                agent: "agy",
                agent_session: {
                  source: "herdr:agy",
                  agent: "agy",
                  kind: "id",
                  value: "12345678-1234-1234-1234-1234567890ab",
                },
              }),
            };
          }
          throw new Error(`unexpected guardedWrite=none call: ${method}`);
        }),
      },
    );
    expect(noGuardRes).toEqual({ type: "accepted" });
    expect(noGuardCalls).toEqual(["pane.read", "agent.prompt"]);
  });

  it("refuses checkPromptInput and submitPrompt with zero writes (and flags inspectTerminalOverlay open) when detectPanelMarker matches", async () => {
    const panelScreen = `${CLAUDE_EMPTY_SCREEN}\n  PANEL_OPEN_MARKER`;
    const support = createTuiPromptSupport({
      harness: "claude",
      label: "Claude Code",
      nativeKind: "claude",
      detectPanelMarker: (screen) => screen.includes("PANEL_OPEN_MARKER"),
    });
    const target = makeTarget({ paneId: "tmux:%8", terminalId: "tmux:%8", agentKind: "claude", pid: 6161 });
    const expectedMsg = "A panel or dialog is open in the terminal; close it there, then send again.";

    expect(support.detectTerminalPanelMarker?.(panelScreen)).toBe(true);
    expect(support.detectTerminalPanelMarker?.(CLAUDE_EMPTY_SCREEN)).toBe(false);

    const makePanelRequest = (calls: string[]) =>
      mockBackendRequest(async (method) => {
        calls.push(method);
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%8", text: panelScreen } };
        throw new Error(`must not write when panel marker matches: ${method}`);
      });

    // inspectTerminalOverlay returns "open" even though the composer box is recognised as empty.
    const overlayCalls: string[] = [];
    expect(
      await support.inspectTerminalOverlay!(
        { paneId: "tmux:%8", terminalId: "tmux:%8" },
        { request: makePanelRequest(overlayCalls), signal: new AbortController().signal, capabilities: tmuxCaps },
      ),
    ).toBe("open");
    expect(overlayCalls).toEqual(["pane.read"]);

    // checkPromptInput refuses with zero writes.
    const checkCalls: string[] = [];
    expect(
      await support.checkPromptInput!(target, "hello", {
        request: makePanelRequest(checkCalls),
        signal: new AbortController().signal,
        capabilities: tmuxCaps,
      }),
    ).toEqual({ type: "rejected", message: expectedMsg, reason: "terminal_panel_open" });
    expect(checkCalls).toEqual(["pane.read"]);

    // submitPrompt (!hasAttachments) refuses with zero writes on both tmux and herdr-core.
    for (const caps of [TMUX_CAPABILITIES, HC_PLAIN_CAPS]) {
      const submitCalls: string[] = [];
      expect(
        await support.submitPrompt(target, "hello", {
          request: makePanelRequest(submitCalls),
          signal: new AbortController().signal,
          capabilities: () => caps,
        }),
      ).toEqual({ type: "rejected", message: expectedMsg, reason: "terminal_panel_open" });
      expect(submitCalls).toEqual(["pane.read"]);
    }

    // submitPrompt (hasAttachments) returns written_not_submitted with zero writes.
    const attachCalls: string[] = [];
    expect(
      await support.submitPrompt(target, "describe image", {
        request: makePanelRequest(attachCalls),
        signal: new AbortController().signal,
        capabilities: tmuxCaps,
        hasPastedAttachments: true,
      }),
    ).toEqual({
      type: "written_not_submitted",
      message:
        "Attached images are sitting in the terminal input, unsent — Paseo could not verify the input box after pasting. Submit or clear them in the terminal.",
      reason: "terminal_panel_open",
    });
    expect(attachCalls).toEqual(["pane.read"]);
  });
});

describe("scrolled composer end-to-end delivery guards (#583)", () => {
  const RULE80 = "─".repeat(80);
  const TOP_OVERFLOW_7 = `─── ↑ 7 more ${"─".repeat(80 - "─── ↑ 7 more ".length)}`;
  const ASCII_700 = `${Array.from(
    { length: 14 },
    (_, i) => `seg${String(i + 1).padStart(2, "0")}_abcdefghijklmnopqrstuvwxyz_0123456789_abcd`,
  ).join(" ")} _END700`;
  const SCROLLED_POST_SCREEN = [
    "Claude Code v2.1",
    "",
    TOP_OVERFLOW_7,
    "  seg08_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
    "  seg09_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
    "  seg10_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
    "  seg11_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
    "  seg12_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
    "  seg13_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
    "  seg14_abcdefghijklmnopqrstuvwxyz_0123456789_abcd _END700",
    RULE80,
    "  ⏸ manual mode on",
  ].join("\n");

  it("refuses a pre-existing scrolled draft with zero writes on tmux (no fallback to agent.prompt) and as draft on herdr-core (not terminal_screen_unrecognised)", async () => {
    const blankVisibleScrolled = [
      "Claude Code v2.1",
      "",
      TOP_OVERFLOW_7,
      "  ",
      "  ",
      "  ",
      RULE80,
      "  ⏸ manual mode on",
    ].join("\n");
    for (const [screenLabel, screen] of [
      ["scrolled draft", SCROLLED_POST_SCREEN],
      ["blank-visible scrolled draft", blankVisibleScrolled],
    ] as const) {
      for (const [label, caps] of [
        ["tmux", TMUX_CAPABILITIES],
        ["herdr-core", HC_CAPABILITIES],
      ] as const) {
        const calls: string[] = [];
        const result = await claudeAdapter.submitPrompt(makeTarget(), "hello", {
          signal: new AbortController().signal,
          capabilities: () => caps,
          promptSettleMs: 0,
          request: mockBackendRequest(async (method) => {
            calls.push(method);
            if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: screen } };
            throw new Error(`${label} (${screenLabel}) must not write when scrolled draft exists: ${method}`);
          }),
        });
        expect(result.type, `${label}/${screenLabel}`).toBe("rejected");
        if (result.type === "rejected") {
          expect(result.reason, `${label}/${screenLabel}`).toBeUndefined();
          expect(result.message, `${label}/${screenLabel}`).toContain("Terminal input already has a draft");
        }
        expect(calls, `${label}/${screenLabel}`).toEqual(["pane.read"]);
      }
    }
  });

  it("accepts a scrolled post-paste composer when pre-send verified the box empty", async () => {
    let readCount = 0;
    let submitted = false;
    const calls: string[] = [];
    const result = await claudeAdapter.submitPrompt(makeTarget(), ASCII_700, {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        calls.push(method);
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          readCount += 1;
          return {
            type: "pane_read",
            read: { pane_id: "tmux:%1", text: readCount === 1 || submitted ? CLAUDE_EMPTY_SCREEN : SCROLLED_POST_SCREEN },
          };
        }
        if (method === "pane.send_text") return { type: "ok" };
        if (method === "pane.guarded_send_keys") {
          submitted = true;
          return { type: "ok", mode: "best-effort" };
        }
        throw new Error(`unexpected call: ${method}`);
      }),
    });
    expect(result).toEqual({ type: "accepted" });
    expect(calls).toEqual(["pane.read", "agent.get", "pane.process_info", "pane.send_text", "pane.read", "pane.guarded_send_keys", "pane.read"]);
  });

  it("refuses scrolled post-paste verification (written_not_submitted, zero Enter) when NO_COLOR unstyled single-line text preceded paste", async () => {
    // Plain unstyled single-line box -> parseInputBox returns { kind: "unknown", boxRecognised: true } -> what the box held is unknown
    const noColorUnstyledPre = ["Claude Code v2.1", "", RULE80, "❯ DRAFT_PREFIX", RULE80, "  ⏸ manual mode on"].join("\n");
    let readCount = 0;
    const calls: string[] = [];
    const result = await claudeAdapter.submitPrompt(makeTarget(), ASCII_700, {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      request: mockBackendRequest(async (method) => {
        calls.push(method);
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          readCount += 1;
          return {
            type: "pane_read",
            read: { pane_id: "tmux:%1", text: readCount === 1 ? noColorUnstyledPre : SCROLLED_POST_SCREEN },
          };
        }
        if (method === "pane.send_text") return { type: "ok" };
        throw new Error(`Enter must not be sent when pre-box was not proven empty: ${method}`);
      }),
    });
    expect(result).toEqual({
      type: "written_not_submitted",
      message: "Prompt text is sitting in the terminal input, unsent — the input box did not match the pasted text. Submit or clear it in the terminal.",
    });
    expect(calls).not.toContain("pane.guarded_send_keys");
  });

  it("allows attachments + scrolled paste ONLY when pre-send box held solely the attachment prefix (refusing `olddraft [Image #1]`)", async () => {
    const cleanAttachPre = ["Claude Code v2.1", "", RULE80, "❯ [Image #1]", RULE80, "  ⏸ manual mode on"].join("\n");
    const dirtyAttachPre = ["Claude Code v2.1", "", RULE80, "❯ olddraft [Image #1]", RULE80, "  ⏸ manual mode on"].join("\n");

    // 1. Clean `[Image #1]` pre-send is known -> scrolled paste submits
    let readCount = 0;
    let submitted = false;
    const okRes = await claudeAdapter.submitPrompt(makeTarget(), ASCII_700, {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      hasPastedAttachments: true,
      expectedAttachmentPaths: ["/tmp/img.png"],
      request: mockBackendRequest(async (method) => {
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          readCount += 1;
          return {
            type: "pane_read",
            read: { pane_id: "tmux:%1", text: readCount === 1 ? cleanAttachPre : submitted ? CLAUDE_EMPTY_SCREEN : SCROLLED_POST_SCREEN },
          };
        }
        if (method === "pane.send_text") return { type: "ok" };
        if (method === "pane.guarded_send_keys") {
          submitted = true;
          return { type: "ok", mode: "best-effort" };
        }
        throw new Error(`unexpected call: ${method}`);
      }),
    });
    expect(okRes).toEqual({ type: "accepted" });

    // 2. Dirty `olddraft [Image #1]` pre-send is not ours -> written_not_submitted, zero Enter
    let dirtyReadCount = 0;
    const dirtyCalls: string[] = [];
    const badRes = await claudeAdapter.submitPrompt(makeTarget(), ASCII_700, {
      signal: new AbortController().signal,
      capabilities: tmuxCaps,
      promptSettleMs: 0,
      hasPastedAttachments: true,
      expectedAttachmentPaths: ["/tmp/img.png"],
      request: mockBackendRequest(async (method) => {
        dirtyCalls.push(method);
        const occupant = occupantReply(method);
        if (occupant !== undefined) return occupant;
        if (method === "pane.read") {
          dirtyReadCount += 1;
          return {
            type: "pane_read",
            read: { pane_id: "tmux:%1", text: dirtyReadCount === 1 ? dirtyAttachPre : SCROLLED_POST_SCREEN },
          };
        }
        if (method === "pane.send_text") return { type: "ok" };
        throw new Error(`Enter must not be sent after dirty attachment prefix: ${method}`);
      }),
    });
    expect(badRes.type).toBe("written_not_submitted");
    expect(dirtyCalls).not.toContain("pane.guarded_send_keys");
  });
});
