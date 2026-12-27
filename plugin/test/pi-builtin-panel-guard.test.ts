import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { BackendError } from "../server/backend/types.js";
import { bindingOf } from "../server/binding.js";
import { inspectPiTerminalOverlay, piAdapter } from "../server/harness/pi/adapter.js";
import { steerPiInput, submitPiInput } from "../server/harness/pi/input.js";
import { checkPiResetInput, reloadPiCompanion, submitPiPrompt } from "../server/harness/pi/input-routing.js";
import { hasPiPanelMarker } from "../server/harness/pi/panel-markers.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { cleanupPi, REF, startPi } from "./pi-fake.js";

const FIXTURES_DIR = fileURLToPath(new URL("./fixtures/tui/pi", import.meta.url));
const readPiFixture = (name: string): string => readFileSync(join(FIXTURES_DIR, name), "utf8");

const IDLE_SCREEN = readPiFixture("idle.screen.txt");
const WORKING_SCREEN = readPiFixture("working.screen.txt");
const SLASH_MODEL_PANEL_SCREEN = readPiFixture("slash-model-1.5s.screen.txt");
const SLASH_THINKING_PANEL_SCREEN = readPiFixture("slash-thinking-1.5s.screen.txt");

const GUARDED_CAPS: BackendCapabilities = {
  closePane: true,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: true,
  ansiScreenRead: false,
  nativeInterrupt: true,
  liveSessionRef: true,
  requireRecognisedInputBox: false,
};

const openSessions: MuxHarnessSession[] = [];

afterEach(() => {
  for (const session of openSessions.splice(0)) session.close();
  cleanupPi();
});

describe("Bug C: Pi companion built-in panel detection and send guards", () => {
  it("piAdapter.inspectTerminalOverlay delegates to inspectPiTerminalOverlay and keeps fallback read failure as unknown", async () => {
    expect(piAdapter.inspectTerminalOverlay).toBe(inspectPiTerminalOverlay);
    const failingRead = mockBackendRequest(async () => {
      throw new BackendError("unavailable", "pane.read timed out");
    });
    expect(
      await inspectPiTerminalOverlay(
        { paneId: "hc:remote-host/t1", terminalId: "hc:remote-host/t1", pid: process.pid },
        { request: failingRead, signal: new AbortController().signal },
      ),
    ).toBe("unknown");
  });

  it("inspectPiTerminalOverlay returns open when companion says dialogActive:false but a real Pi built-in panel fixture is visible", async () => {
    const started = await startPi();
    await started.connect();

    for (const [label, screen] of [
      ["/model panel (raw ANSI)", SLASH_MODEL_PANEL_SCREEN],
      ["/model panel (plain)", stripAnsi(SLASH_MODEL_PANEL_SCREEN)],
      ["/thinking panel (raw ANSI)", SLASH_THINKING_PANEL_SCREEN],
      ["/thinking panel (plain)", stripAnsi(SLASH_THINKING_PANEL_SCREEN)],
    ] as const) {
      const reads: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const request = mockBackendRequest(async (method, params) => {
        reads.push({ method, params });
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: "hc:t1", text: screen } };
        }
        throw new Error(`unexpected ${method}`);
      });

      const state = await inspectPiTerminalOverlay(
        { paneId: "hc:t1", terminalId: "hc:t1", pid: process.pid },
        { request, signal: new AbortController().signal },
        { inputDeps: started.deps },
      );

      expect(state, label).toBe("open");
      expect(reads, label).toEqual([
        { method: "pane.read", params: { pane_id: "hc:t1", source: "visible", lines: 25, strip_ansi: true } },
      ]);
    }
  });

  it("inspectPiTerminalOverlay keeps companion closed when dialogActive:false and pane.read fails or returns malformed/non-panel output", async () => {
    const started = await startPi();
    await started.connect();

    const failingRead = mockBackendRequest(async () => {
      throw new BackendError("unavailable", "pane.read timed out");
    });
    expect(
      await inspectPiTerminalOverlay(
        { paneId: "hc:t1", terminalId: "hc:t1", pid: process.pid },
        { request: failingRead, signal: new AbortController().signal },
        { inputDeps: started.deps },
      ),
    ).toBe("closed");

    const malformedRead = mockBackendRequest(async () => ({ type: "unexpected" }));
    expect(
      await inspectPiTerminalOverlay(
        { paneId: "hc:t1", terminalId: "hc:t1", pid: process.pid },
        { request: malformedRead, signal: new AbortController().signal },
        { inputDeps: started.deps },
      ),
    ).toBe("closed");

    for (const [label, screen] of [
      ["idle fixture", IDLE_SCREEN],
      ["working fixture", WORKING_SCREEN],
      ["unrecognised non-panel screen", "arbitrary terminal lines without borders"],
    ] as const) {
      const request = mockBackendRequest(async (method) => {
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: "hc:t1", text: screen } };
        }
        throw new Error(`unexpected ${method}`);
      });
      expect(
        await inspectPiTerminalOverlay(
          { paneId: "hc:t1", terminalId: "hc:t1", pid: process.pid },
          { request, signal: new AbortController().signal },
          { inputDeps: started.deps },
        ),
        label,
      ).toBe("closed");
    }

    // Companion dialogActive:true stays authoritative and returns "open" without needing pane.read.
    const noReadCalls: string[] = [];
    const noRead = mockBackendRequest(async (method) => {
      noReadCalls.push(method);
      throw new Error(`unexpected ${method}`);
    });
    started.pi.emit("ui_prompt_start");
    expect(
      await inspectPiTerminalOverlay(
        { paneId: "hc:t1", terminalId: "hc:t1", pid: process.pid },
        { request: noRead, signal: new AbortController().signal },
        { inputDeps: started.deps },
      ),
    ).toBe("open");
    expect(noReadCalls).toEqual([]);
    started.pi.emit("ui_prompt_end");
  });

  it("submitPiPrompt and checkPiResetInput refuse with rejected and zero writes when companion dialogActive:false and a built-in panel is open", async () => {
    const started = await startPi();
    const live = await started.connect();
    const target = {
      pid: process.pid,
      ref: REF,
      instanceId: live.instanceId,
      paneId: "hc:t1",
      terminalId: "hc:t1",
    };

    for (const [label, screen] of [
      ["/model panel", SLASH_MODEL_PANEL_SCREEN],
      ["/thinking panel", SLASH_THINKING_PANEL_SCREEN],
    ] as const) {
      const calls: string[] = [];
      const request = mockBackendRequest(async (method) => {
        calls.push(method);
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: "hc:t1", text: screen } };
        }
        throw new Error(`unexpected write ${method}`);
      });

      // 1. Normal companion prompt refused before calling companion socket.
      const promptRes = await submitPiPrompt(
        target,
        "Reply with exactly OK.",
        { signal: new AbortController().signal, request, capabilities: () => GUARDED_CAPS },
        { inputDeps: started.deps },
      );
      expect(promptRes, `${label} prompt`).toEqual({
        type: "rejected",
        message: expect.stringMatching(/panel|dialog/i),
        reason: "terminal_panel_open",
      });
      expect(started.pi.sent, `${label} prompt companion untouched`).toEqual([]);

      // 2. Mid-turn steer refused before calling companion socket.
      started.pi.idle = false;
      const steerRes = await submitPiPrompt(
        target,
        "Adjust plan",
        { signal: new AbortController().signal, request, delivery: "steer", capabilities: () => GUARDED_CAPS },
        { inputDeps: started.deps },
      );
      expect(steerRes, `${label} steer`).toEqual({
        type: "rejected",
        message: expect.stringMatching(/panel|dialog/i),
        reason: "terminal_panel_open",
      });
      expect(started.pi.sent, `${label} steer companion untouched`).toEqual([]);
      started.pi.idle = true;

      // 3. checkPiResetInput (both with ref and with ref: null) refuses before reset.
      const resetRefRes = await checkPiResetInput(
        target,
        { signal: new AbortController().signal, request },
        { inputDeps: started.deps },
      );
      expect(resetRefRes, `${label} checkPiResetInput(ref)`).toEqual({
        type: "rejected",
        message: expect.stringMatching(/panel|dialog/i),
        reason: "terminal_panel_open",
      });

      const resetNullRefRes = await checkPiResetInput(
        { ...target, ref: null },
        { signal: new AbortController().signal, request },
        { inputDeps: started.deps },
      );
      expect(resetNullRefRes, `${label} checkPiResetInput(null)`).toEqual({
        type: "rejected",
        message: expect.stringMatching(/panel|dialog/i),
        reason: "terminal_panel_open",
      });

      // 4. Local slash /model <arg> refused before companion configurePi runs.
      const setModelBefore = started.pi.setModelCalls;
      const slashModelRes = await submitPiPrompt(
        target,
        "/model openai/gpt-x",
        { signal: new AbortController().signal, request, capabilities: () => GUARDED_CAPS },
        { inputDeps: started.deps },
      );
      expect(slashModelRes, `${label} /model <arg>`).toEqual({
        type: "rejected",
        message: expect.stringMatching(/panel|dialog/i),
        reason: "terminal_panel_open",
      });
      expect(started.pi.setModelCalls, `${label} setModel untouched`).toBe(setModelBefore);

      // 5. Degraded backend fallback normal prompt also refuses with zero writes.
      const fallbackRes = await submitPiPrompt(
        { ...target, instanceId: "backend:local-1" },
        "hello pi",
        { signal: new AbortController().signal, request, capabilities: () => GUARDED_CAPS },
        { inputDeps: started.deps },
      );
      expect(fallbackRes, `${label} fallback prompt`).toEqual({
        type: "rejected",
        message: expect.stringMatching(/panel|dialog/i),
        reason: "terminal_panel_open",
      });

      // Zero terminal write RPCs across all 6 checks — only read-only pane.read.
      expect(calls.every((method) => method === "pane.read"), `${label} read-only calls`).toBe(true);
    }
  });

  it("companion submits and checkPiResetInput work normally when no panel is open or when pane.read fails", async () => {
    const started = await startPi();
    const live = await started.connect();
    const target = {
      pid: process.pid,
      ref: REF,
      instanceId: live.instanceId,
      paneId: "hc:t1",
      terminalId: "hc:t1",
    };

    const idleRequest = mockBackendRequest(async (method) => {
      if (method === "pane.read") {
        return { type: "pane_read", read: { pane_id: "hc:t1", text: IDLE_SCREEN } };
      }
      throw new Error(`unexpected ${method}`);
    });

    expect(
      await checkPiResetInput(
        target,
        { signal: new AbortController().signal, request: idleRequest },
        { inputDeps: started.deps },
      ),
    ).toBeNull();

    const acceptedIdle = await submitPiPrompt(
      target,
      "hello with idle screen",
      { signal: new AbortController().signal, request: idleRequest, capabilities: () => GUARDED_CAPS },
      { inputDeps: started.deps },
    );
    expect(acceptedIdle).toEqual({ type: "accepted" });
    expect(started.pi.sent).toEqual([{ text: "hello with idle screen", options: { expandPromptTemplates: false } }]);

    // Failed pane.read does not break companion submission or checkPiResetInput.
    const failingRequest = mockBackendRequest(async () => {
      throw new BackendError("unavailable", "pane read failed");
    });

    expect(
      await checkPiResetInput(
        target,
        { signal: new AbortController().signal, request: failingRequest },
        { inputDeps: started.deps },
      ),
    ).toBeNull();

    const acceptedOnReadError = await submitPiPrompt(
      target,
      "hello despite read failure",
      { signal: new AbortController().signal, request: failingRequest, capabilities: () => GUARDED_CAPS },
      { inputDeps: started.deps },
    );
    expect(acceptedOnReadError).toEqual({ type: "accepted" });
    expect(started.pi.sent.at(-1)).toEqual({
      text: "hello despite read failure",
      options: { expandPromptTemplates: false },
    });
  });

  it("reloadPiCompanion skips with zero writes when outdated companion reports dialogActive:false but a built-in panel is open", async () => {
    const calls: string[] = [];
    const request = mockBackendRequest(async (method) => {
      calls.push(method);
      if (method === "pane.read") {
        return { type: "pane_read", read: { pane_id: "hc:t1", text: SLASH_MODEL_PANEL_SCREEN } };
      }
      throw new Error(`unexpected write ${method}`);
    });

    const result = await reloadPiCompanion(
      { terminalId: "hc:t1", paneId: "hc:t1", pid: process.pid, ref: REF },
      { signal: new AbortController().signal, capabilities: () => GUARDED_CAPS, request },
      {
        probe: async () => ({
          reachable: true,
          current: false,
          idle: true,
          hasDraft: false,
          dialogActive: false,
          hasPendingMessages: false,
        }),
        pollMs: 5,
        timeoutMs: 50,
      },
    );

    expect(result).toEqual({ status: "skipped", reason: "Pi is showing a panel in its terminal." });
    expect(calls).toEqual(["pane.read"]);
  });

  it("submitPiInput and steerPiInput attach reason='terminal_panel_open' when companion refuses with dialog_active", async () => {
    const started = await startPi();
    const live = await started.connect();

    started.pi.emit("ui_prompt_start");
    const submitRes = await submitPiInput(process.pid, REF, live.instanceId, "hello", undefined, started.deps);
    expect(submitRes).toEqual({
      type: "rejected",
      message: expect.stringMatching(/dialog/i),
      reason: "terminal_panel_open",
    });

    started.pi.idle = false;
    const steerRes = await steerPiInput(process.pid, REF, live.instanceId, "adjust", undefined, started.deps);
    expect(steerRes).toEqual({
      type: "rejected",
      message: expect.stringMatching(/dialog/i),
      reason: "terminal_panel_open",
    });
    started.pi.idle = true;
    started.pi.emit("ui_prompt_end");
  });

  it("Bug B + C integration: Pi companion built-in panel refusal sets terminalOverlay='open' via PromptController so immediate Stop sends Esc", async () => {
    const started = await startPi();
    const live = await started.connect();

    let currentScreen = IDLE_SCREEN;
    const sentReqs: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const events: ProviderEvent[] = [];

    const agent: AgentInfo = {
      terminal_id: "hc:pi-1",
      pane_id: "hc:pi-1",
      agent: FAKE_HARNESS_ID,
      name: "pi",
      cwd: "/work",
      foreground_cwd: "/work",
      title: null,
      terminal_title: null,
      terminal_title_stripped: null,
      display_agent: "pi",
      agent_status: "idle",
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: REF.kind, value: REF.value },
      workspace_id: "hc:ws:1",
      tab_id: "hc:tab:1",
      focused: true,
      launch_pending: false,
      interactive_ready: true,
      state_change_seq: 1,
      completion_seq: 0,
      revision: 1,
    };

    const transcript = new FakeTranscript();
    transcript.set([
      { id: "u0", kind: "user", text: "init" },
      { id: "a0", kind: "assistant", text: "ready" },
    ]);
    const base = makeFakeAdapter(transcript);
    const adapter: HarnessAdapter = {
      ...base,
      supportsSteer: true,
      resolveTranscript: async () => ({
        path: REF.value,
        nativeSessionKey: transcript.nativeSessionKey,
      }),
      detectTerminalPanelMarker: hasPiPanelMarker,
      inspectInput: async () => ({ pid: process.pid, instanceId: live.instanceId }),
      inspectTerminalOverlay: (
        target: Parameters<typeof inspectPiTerminalOverlay>[0],
        ctx: Parameters<typeof inspectPiTerminalOverlay>[1],
      ) => inspectPiTerminalOverlay(target, ctx, { inputDeps: started.deps }),
      submitPrompt: (
        target: Parameters<typeof submitPiPrompt>[0],
        text: string,
        ctx: Parameters<typeof submitPiPrompt>[2],
      ) => submitPiPrompt(target, text, ctx, { inputDeps: started.deps }),
      checkResetInput: (
        target: Parameters<typeof checkPiResetInput>[0],
        ctx: Parameters<typeof checkPiResetInput>[1],
      ) => checkPiResetInput(target, ctx, { inputDeps: started.deps }),
    };

    const request = mockBackendRequest(async (method, params) => {
      sentReqs.push({ method, params });
      if (method === "pane.read") {
        return { type: "pane_read", read: { pane_id: "hc:pi-1", text: currentScreen } };
      }
      if (method === "pane.send_keys") {
        currentScreen = IDLE_SCREEN;
        return { type: "pane_keys_sent", pane_id: "hc:pi-1" };
      }
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: "hc:pi-1",
            foreground_process_group_id: process.pid,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: process.pid, name: "pi", argv: ["pi"] }],
          },
        };
      }
      if (method === "agent.get") {
        return { type: "agent_info", agent: structuredClone(agent) };
      }
      throw new Error(`unexpected ${method}`);
    });

    const config: ProviderSessionConfig = {
      cwd: "/work",
      env: { PASEO_AGENT_ID: "agent-pi-panel" },
      mcpServers: {},
      settings: {},
      persist: true,
    };

    const session = new MuxHarnessSession(
      "s-pi-panel",
      bindingOf(agent, adapter),
      {
        adapter,
        capabilities: () => GUARDED_CAPS,
        listAgents: async () => [structuredClone(agent)],
        request,
        subscribe: async (_subs, subOpts) => {
          let closed = Boolean(subOpts?.signal?.aborted);
          let wake: (() => void) | null = null;
          const close = () => {
            closed = true;
            wake?.();
            wake = null;
          };
          subOpts?.signal?.addEventListener("abort", close, { once: true });
          return {
            async *[Symbol.asyncIterator]() {
              while (!closed) {
                await new Promise<void>((resolve) => {
                  wake = resolve;
                });
              }
            },
            close,
          };
        },
        emit: (e) => events.push(e),
        readProcessInstanceId: started.deps.processIdentity,
      },
    );
    openSessions.push(session);
    await session.open(config, "skip");
    await session.live.reconcile();
    events.length = 0;
    sentReqs.length = 0;
    expect(session.state.outcome).toBe("active");
    expect(session.state.terminalOverlay).toBe("closed");

    // Companion still reports dialogActive:false, while a built-in /model panel is open on screen.
    currentScreen = SLASH_MODEL_PANEL_SCREEN;
    await session.prompt({
      clientMessageId: "pi-panel-prompt",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "hello pi" }] },
    });

    const promptRes = events.find(
      (e) => e.type === "session.prompt_result" && e.clientMessageId === "pi-panel-prompt",
    );
    expect(promptRes).toMatchObject({
      type: "session.prompt_result",
      result: { type: "failed", error: { code: "not_written" } },
    });
    expect(started.pi.sent).toEqual([]);
    expect(session.state.terminalOverlay).toBe("open");

    // Immediate Stop sends Esc to close the built-in panel (never pane.interrupt) and clears overlay to "closed".
    sentReqs.length = 0;
    await session.interrupt("stop-pi-panel");
    expect(sentReqs.some((r) => r.method === "pane.interrupt")).toBe(false);
    expect(sentReqs.find((r) => r.method === "pane.send_keys")?.params).toMatchObject({
      pane_id: "hc:pi-1",
      keys: ["escape"],
      check_writable: true,
      expected_pid: process.pid,
    });
    expect(session.state.outcome).toBe("active");
    expect(session.state.terminalOverlay).toBe("closed");
  });

  it("degraded Pi submitPiPrompt and reloadPiCompanion fail closed with zero writes when pane.read fails, while keeping readable unrecognised screens passing through", async () => {
    const degradedTarget = {
      pid: process.pid,
      ref: REF,
      instanceId: `backend:${process.pid}:1`,
      paneId: "tmux:%9",
      terminalId: "tmux:%9",
      agentKind: "pi",
    };

    // 1. Degraded submitPiPrompt rejects with zero writes when pane.read throws or returns invalid schema.
    for (const readReply of [
      () => Promise.reject(new Error("pane.read failed")),
      () => Promise.resolve({ type: "ok" }),
    ]) {
      const calls: string[] = [];
      const request = mockBackendRequest(async (method) => {
        calls.push(method);
        if (method === "pane.read") return readReply();
        throw new Error(`unexpected write ${method}`);
      });
      const res = await submitPiPrompt(degradedTarget, "hello degraded pi", {
        signal: new AbortController().signal,
        request,
        capabilities: () => GUARDED_CAPS,
      });
      expect(res).toEqual({
        type: "rejected",
        message: "Could not read Pi's terminal screen; input was not sent.",
      });
      expect(calls).toEqual(["pane.read"]);
    }

    // 2. Degraded submitPiPrompt still passes through when pane.read succeeds with an unrecognised screen.
    const passCalls: string[] = [];
    const passRequest = mockBackendRequest(async (method) => {
      passCalls.push(method);
      if (method === "pane.read") {
        return { type: "pane_read", read: { pane_id: "tmux:%9", text: "custom screen without editor borders" } };
      }
      if (method === "agent.prompt") {
        return {
          type: "agent_prompted",
          agent: {
            terminal_id: "tmux:%9",
            pane_id: "tmux:%9",
            workspace_id: "tmux:ws:$1",
            tab_id: "tmux:tab:@1",
            name: "pi-1",
            agent: "pi",
            agent_status: "working",
            focused: true,
            revision: 1,
            agent_session: { source: "tmux:pi", agent: "pi", kind: "path", value: REF.value },
          },
        };
      }
      throw new Error(`unexpected method ${method}`);
    });
    const passRes = await submitPiPrompt(degradedTarget, "hello degraded pi", {
      signal: new AbortController().signal,
      request: passRequest,
      capabilities: () => GUARDED_CAPS,
    });
    expect(passRes).toEqual({ type: "accepted" });
    expect(passCalls).toEqual(["pane.read", "agent.prompt"]);

    // 3. reloadPiCompanion without companion skips /reload with zero writes when pane.read fails.
    const reloadFailCalls: string[] = [];
    const reloadFailRes = await reloadPiCompanion(
      { terminalId: "tmux:%9", paneId: "tmux:%9", pid: process.pid, ref: REF },
      {
        signal: new AbortController().signal,
        capabilities: () => GUARDED_CAPS,
        request: mockBackendRequest(async (method) => {
          reloadFailCalls.push(method);
          if (method === "pane.read") throw new Error("pane.read timeout");
          throw new Error(`unexpected write ${method}`);
        }),
      },
      {
        probe: async () => ({ reachable: false, current: false }),
        pollMs: 5,
        timeoutMs: 30,
      },
    );
    expect(reloadFailRes).toEqual({ status: "skipped", reason: "Could not read Pi's terminal screen." });
    expect(reloadFailCalls).toEqual(["pane.read"]);

    // 4. reloadPiCompanion without companion still sends /reload on a readable-but-unrecognised screen.
    const reloadPassCalls: string[] = [];
    let probed = 0;
    const reloadPassRes = await reloadPiCompanion(
      { terminalId: "tmux:%9", paneId: "tmux:%9", pid: process.pid, ref: REF },
      {
        signal: new AbortController().signal,
        capabilities: () => GUARDED_CAPS,
        request: mockBackendRequest(async (method) => {
          reloadPassCalls.push(method);
          if (method === "pane.read") {
            return { type: "pane_read", read: { pane_id: "tmux:%9", text: "custom screen without editor borders" } };
          }
          if (method === "agent.prompt") {
            return {
              type: "agent_prompted",
              agent: {
                terminal_id: "tmux:%9",
                pane_id: "tmux:%9",
                workspace_id: "tmux:ws:$1",
                tab_id: "tmux:tab:@1",
                name: "pi-1",
                agent: "pi",
                agent_status: "idle",
                focused: true,
                revision: 1,
                agent_session: null,
              },
            };
          }
          throw new Error(`unexpected method ${method}`);
        }),
      },
      {
        probe: async () => (probed++ === 0 ? { reachable: false, current: false } : { reachable: true, current: true }),
        pollMs: 5,
        timeoutMs: 100,
      },
    );
    expect(reloadPassRes).toEqual({ status: "reloaded" });
    expect(reloadPassCalls).toEqual(["pane.read", "agent.prompt"]);
  });
});
