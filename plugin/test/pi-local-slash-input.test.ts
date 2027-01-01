import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { hashGuardedScreen } from "../server/backend/guarded-write.js";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import { BackendError } from "../server/backend/types.js";
import { checkPiResetInput, submitPiPrompt } from "../server/harness/pi/input-routing.js";
import { cleanupPi, MODELS, REF, startPi } from "./pi-fake.js";
import { mockBackendRequest } from "./fake-backend.js";

const FIXTURES_DIR = fileURLToPath(new URL("./fixtures/tui/pi", import.meta.url));
const readPiFixture = (name: string): string => readFileSync(join(FIXTURES_DIR, name), "utf8");

const IDLE_SCREEN = readPiFixture("idle.screen.txt");
const SLASH_SESSION_SCREEN = readPiFixture("slash-session-1.5s.screen.txt");
const WORKING_DRAFT_SCREEN = readPiFixture("working-draft.screen.txt");
const WORKING_DRAFT_HC_SCREEN = readPiFixture("working-draft-hc.screen.txt");
const SLASH_MODEL_ARG_SCREEN = readPiFixture("slash-model-arg-1.5s.screen.txt");
const SLASH_MODEL_PANEL_SCREEN = readPiFixture("slash-model-1.5s.screen.txt");
const SLASH_THINKING_PANEL_SCREEN = readPiFixture("slash-thinking-1.5s.screen.txt");
const TRUST_PROMPT_SCREEN = readPiFixture("trust-prompt.screen.txt");

const GUARDED_CAPS: BackendCapabilities = {
  closePane: true,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: true,
  ansiScreenRead: true,
  nativeInterrupt: false,
  liveSessionRef: false,
  requireRecognisedInputBox: false,
};

const NO_GUARDED_WRITE_CAPS: BackendCapabilities = {
  ...GUARDED_CAPS,
  guardedWrite: "none",
};

function makePiAgentPrompted(paneId = "tmux:%1", terminalId = paneId, sessionPath: string | null = REF.value) {
  return {
    type: "agent_prompted" as const,
    agent: {
      terminal_id: terminalId,
      pane_id: paneId,
      workspace_id: "tmux:0",
      tab_id: "tmux:@1",
      name: "pi-test",
      agent: "pi",
      agent_status: "idle" as const,
      agent_session: sessionPath
        ? { source: "tmux:pi", agent: "pi", kind: "path" as const, value: sessionPath }
        : null,
      focused: true,
      interactive_ready: true,
      revision: 1,
    },
  };
}

function makeThinkingAfterFirstEnterScreen(commandLine = "/thinking low"): string {
  return [
    "────────────────────────────────────────────────────────────────────────────────",
    `${commandLine} `,
    "────────────────────────────────────────────────────────────────────────────────",
    "/tmp/pmx-workspace (master)",
    "$0.000 (sub) 0.0%/1.0M (auto)                     gemini-3.5-flash-lite • minimal",
  ].join("\n");
}

function makeThinkingPopupStillOpenScreen(commandLine = "/thinking low"): string {
  return [
    "────────────────────────────────────────────────────────────────────────────────",
    commandLine,
    "────────────────────────────────────────────────────────────────────────────────",
    "  → low        Light reasoning (~2k tokens)",
    "/tmp/pmx-workspace (master)",
    "$0.000 (sub) 0.0%/1.0M (auto)                     gemini-3.5-flash-lite • minimal",
  ].join("\n");
}

afterEach(cleanupPi);

describe("Item 2: Pi local & session slash command draft/dialog/unknown guards", () => {
  it("refuses /session on real Pi draft fixtures with rejected (zero bytes written)", async () => {
    for (const [label, screen] of [
      ["working-draft (tmux ANSI)", WORKING_DRAFT_SCREEN],
      ["working-draft-hc (herdr-core plain)", WORKING_DRAFT_HC_SCREEN],
      ["slash-model-arg-1.5s (leftover command in editor)", SLASH_MODEL_ARG_SCREEN],
    ] as const) {
      const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const request = mockBackendRequest(async (method, params) => {
        calls.push({ method, params });
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: "tmux:%1", text: screen } };
        }
        throw new Error(`unexpected write ${method}`);
      });

      const result = await submitPiPrompt(
        {
          pid: 4242,
          ref: REF,
          instanceId: "backend:4242@1",
          paneId: "tmux:%1",
          terminalId: "tmux:%1",
        },
        "/session",
        {
          signal: new AbortController().signal,
          request,
          capabilities: () => GUARDED_CAPS,
        },
      );

      expect(result, label).toEqual({
        type: "rejected",
        message: expect.stringMatching(/unsent draft/i),
      });
      expect(calls.map((c) => c.method), label).toEqual(["pane.read"]);
    }
  });

  it("refuses /session on real Pi panel/dialog/unrecognised screens (zero bytes written)", async () => {
    for (const [label, screen, expectedMessage, expectedReason] of [
      ["slash-model-1.5s panel", SLASH_MODEL_PANEL_SCREEN, /panel or dialog is open/i, "terminal_panel_open"],
      ["slash-thinking-1.5s panel", SLASH_THINKING_PANEL_SCREEN, /panel or dialog is open/i, "terminal_panel_open"],
      ["trust-prompt dialog", TRUST_PROMPT_SCREEN, /could not verify.*empty/i, undefined],
      ["blank screen", "\n\n", /could not verify.*empty/i, undefined],
      ["shell prompt / unknown text", "some random terminal output", /could not verify.*empty/i, undefined],
    ] as const) {
      const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const request = mockBackendRequest(async (method, params) => {
        calls.push({ method, params });
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: "tmux:%1", text: screen } };
        }
        throw new Error(`unexpected write ${method}`);
      });

      const result = await submitPiPrompt(
        {
          pid: 4242,
          ref: REF,
          instanceId: "backend:4242@1",
          paneId: "tmux:%1",
          terminalId: "tmux:%1",
        },
        "/session",
        {
          signal: new AbortController().signal,
          request,
          capabilities: () => GUARDED_CAPS,
        },
      );

      expect(result, label).toEqual({
        type: "rejected",
        message: expect.stringMatching(expectedMessage),
        ...(expectedReason ? { reason: expectedReason } : {}),
      });
      expect(calls.map((c) => c.method), label).toEqual(["pane.read"]);
    }
  });

  it("refuses /session when pane.read fails (unknown editor state, zero bytes written)", async () => {
    const calls: string[] = [];
    const request = mockBackendRequest(async (method) => {
      calls.push(method);
      if (method === "pane.read") throw new BackendError("unavailable", "pane read timed out");
      throw new Error(`unexpected ${method}`);
    });

    const result = await submitPiPrompt(
      {
        pid: 4242,
        ref: REF,
        instanceId: "backend:4242@1",
        paneId: "tmux:%1",
        terminalId: "tmux:%1",
      },
      "/session",
      {
        signal: new AbortController().signal,
        request,
        capabilities: () => GUARDED_CAPS,
      },
    );

    expect(result).toEqual({
      type: "rejected",
      message: expect.stringMatching(/could not verify.*empty/i),
    });
    expect(calls).toEqual(["pane.read"]);
  });

  it("allows /session and /clone on real Pi empty-editor fixtures and refuses /clone on draft", async () => {
    for (const [label, screen] of [
      ["idle.screen.txt", IDLE_SCREEN],
      ["slash-session-1.5s.screen.txt", SLASH_SESSION_SCREEN],
    ] as const) {
      const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const request = mockBackendRequest(async (method, params) => {
        calls.push({ method, params });
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: "tmux:%1", text: screen } };
        }
        if (method === "agent.prompt") {
          return makePiAgentPrompted("tmux:%1", "tmux:%1", REF.value);
        }
        throw new Error(`unexpected ${method}`);
      });

      const reloadRes = await submitPiPrompt(
        {
          pid: 4242,
          ref: REF,
          instanceId: "backend:4242@1",
          paneId: "tmux:%1",
          terminalId: "tmux:%1",
        },
        "/session",
        {
          signal: new AbortController().signal,
          request,
          capabilities: () => GUARDED_CAPS,
        },
      );
      expect(reloadRes, label).toEqual({ type: "accepted" });
      expect(calls, label).toEqual([
        { method: "pane.read", params: { pane_id: "tmux:%1", source: "visible", lines: 25, strip_ansi: true } },
        { method: "agent.prompt", params: { target: "tmux:%1", text: "/session", expected_pid: 4242 } },
      ]);
    }

    // Session command `/clone`: refused on draft (zero writes), allowed on empty screen.
    const cloneDraftCalls: string[] = [];
    const cloneDraftReq = mockBackendRequest(async (method) => {
      cloneDraftCalls.push(method);
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: WORKING_DRAFT_SCREEN } };
      throw new Error(`unexpected ${method}`);
    });
    const cloneDraftRes = await submitPiPrompt(
      { pid: 4242, ref: null, instanceId: "backend:4242@1", paneId: "tmux:%1", terminalId: "tmux:%1" },
      "/clone",
      { signal: new AbortController().signal, request: cloneDraftReq, capabilities: () => GUARDED_CAPS },
    );
    expect(cloneDraftRes).toEqual({ type: "rejected", message: expect.stringMatching(/unsent draft/i) });
    expect(cloneDraftCalls).toEqual(["pane.read"]);

    const cloneEmptyReq = mockBackendRequest(async (method) => {
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: IDLE_SCREEN } };
      if (method === "agent.prompt") return makePiAgentPrompted("tmux:%1", "tmux:%1", "/tmp/cloned.jsonl");
      throw new Error(`unexpected ${method}`);
    });
    const cloneEmptyRes = await submitPiPrompt(
      { pid: 4242, ref: null, instanceId: "backend:4242@1", paneId: "tmux:%1", terminalId: "tmux:%1" },
      "/clone",
      { signal: new AbortController().signal, request: cloneEmptyReq, capabilities: () => GUARDED_CAPS },
    );
    expect(cloneEmptyRes).toEqual({ type: "accepted" });
  });

  it("checks the Pi companion BEFORE falling back to screen read (draft, dialog, busy, editor_unknown, clean, and null-ref)", async () => {
    const started = await startPi();
    const live = await started.connect();
    const target = {
      pid: process.pid,
      ref: REF,
      instanceId: live.instanceId,
      paneId: "hc:t1",
      terminalId: "hc:t1",
    };

    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const request = mockBackendRequest(async (method, params) => {
      calls.push({ method, params });
      if (method === "pane.read") {
        // Deliberately empty screen to prove companion check takes precedence over screen read!
        return { type: "pane_read", read: { pane_id: "hc:t1", text: IDLE_SCREEN } };
      }
      if (method === "agent.prompt") {
        return makePiAgentPrompted("hc:t1", "hc:t1", REF.value);
      }
      throw new Error(`unexpected ${method}`);
    });

    // 1. Companion reports draft even though screen fixture would look empty -> refused, zero backend calls.
    started.pi.draft = "half-written prompt";
    const draftRes = await submitPiPrompt(
      target,
      "/session",
      { signal: new AbortController().signal, request, capabilities: () => GUARDED_CAPS },
      { inputDeps: started.deps },
    );
    expect(draftRes).toEqual({
      type: "rejected",
      message: "Pi has a terminal draft. Send or remove it in the terminal first; it has not been changed.",
    });
    expect(calls).toEqual([]);

    // 2. Null ref (e.g. deliverSessionSlashCommand resetTarget) still probes live companion and refuses draft.
    const nullRefDraftRes = await checkPiResetInput(
      { ...target, ref: null },
      { signal: new AbortController().signal, request },
      { inputDeps: started.deps },
    );
    expect(nullRefDraftRes).toEqual({
      type: "rejected",
      message: "Pi has a terminal draft. Send or remove it in the terminal first; it has not been changed.",
    });
    expect(calls).toEqual([]);
    started.pi.draft = "";

    // 3. Companion reports active dialog -> refused, zero backend calls.
    started.pi.emit("ui_prompt_start");
    const dialogRes = await submitPiPrompt(
      target,
      "/session",
      { signal: new AbortController().signal, request, capabilities: () => GUARDED_CAPS },
      { inputDeps: started.deps },
    );
    expect(dialogRes).toEqual({
      type: "rejected",
      message: "Pi is showing a dialog; answer it in the terminal first.",
      reason: "terminal_panel_open",
    });
    expect(calls).toEqual([]);
    started.pi.emit("ui_prompt_end");

    // 4. Companion reports working -> refused, zero backend calls.
    started.pi.idle = false;
    const busyRes = await submitPiPrompt(
      target,
      "/session",
      { signal: new AbortController().signal, request, capabilities: () => GUARDED_CAPS },
      { inputDeps: started.deps },
    );
    expect(busyRes).toEqual({
      type: "rejected",
      message: "Pi is working; wait until it is idle.",
    });
    expect(calls).toEqual([]);
    started.pi.idle = true;

    // 5. Companion editor state unavailable (`getEditorText` throws -> `hasDraft: null`) -> refused, zero backend calls.
    const origGetEditorText = started.pi.context.ui.getEditorText;
    started.pi.context.ui.getEditorText = () => {
      throw new Error("editor not mounted");
    };
    const unknownEditorRes = await submitPiPrompt(
      target,
      "/session",
      { signal: new AbortController().signal, request, capabilities: () => GUARDED_CAPS },
      { inputDeps: started.deps },
    );
    expect(unknownEditorRes).toEqual({
      type: "rejected",
      message: "Pi's editor state is unavailable; the terminal draft has not been changed.",
    });
    expect(calls).toEqual([]);
    started.pi.context.ui.getEditorText = origGetEditorText;

    // 6. Companion clean & idle -> checks screen for built-in panels, then delivers `/session` via agent.prompt.
    const okRes = await submitPiPrompt(
      target,
      "/session",
      { signal: new AbortController().signal, request, capabilities: () => GUARDED_CAPS },
      { inputDeps: started.deps },
    );
    expect(okRes).toEqual({ type: "accepted" });
    expect(calls).toEqual([
      { method: "pane.read", params: { pane_id: "hc:t1", source: "visible", lines: 25, strip_ansi: true } },
      { method: "agent.prompt", params: { target: "hc:t1", text: "/session", expected_pid: process.pid } },
    ]);
  });
});

describe("Item 4: Pi /model <arg> and /thinking <arg> (companion configure + guarded 2-Enter backend fallback)", () => {
  it("companion path: /model <provider/id>, unique bare /model <id>, and /thinking <level> configure Pi with zero terminal writes", async () => {
    const started = await startPi();
    const live = await started.connect();
    const target = {
      pid: process.pid,
      ref: REF,
      instanceId: live.instanceId,
      paneId: "hc:t1",
      terminalId: "hc:t1",
    };
    const backendWrites: string[] = [];
    const request = mockBackendRequest(async (method) => {
      if (method === "pane.read") {
        return { type: "pane_read", read: { pane_id: "hc:t1", text: IDLE_SCREEN } };
      }
      backendWrites.push(method);
      throw new Error(`unexpected backend write ${method}`);
    });

    // Exact provider/id switch
    const modelRes = await submitPiPrompt(
      target,
      "/model openai/gpt-x",
      { signal: new AbortController().signal, request, capabilities: () => GUARDED_CAPS },
      { inputDeps: started.deps },
    );
    expect(modelRes).toEqual({ type: "accepted" });
    expect(started.pi.model?.id).toBe("gpt-x");
    expect(started.pi.model?.provider).toBe("openai");
    expect(backendWrites).toEqual([]);

    // Unique bare model id switch (resolved via readPiConfig)
    const bareModelRes = await submitPiPrompt(
      target,
      "/model claude-x",
      { signal: new AbortController().signal, request, capabilities: () => GUARDED_CAPS },
      { inputDeps: started.deps },
    );
    expect(bareModelRes).toEqual({ type: "accepted" });
    expect(started.pi.model?.id).toBe("claude-x");
    expect(started.pi.model?.provider).toBe("anthropic");
    expect(backendWrites).toEqual([]);

    // Thinking level switch (case-insensitive)
    const thinkingRes = await submitPiPrompt(
      target,
      "/thinking HIGH",
      { signal: new AbortController().signal, request, capabilities: () => GUARDED_CAPS },
      { inputDeps: started.deps },
    );
    expect(thinkingRes).toEqual({ type: "accepted" });
    expect(started.pi.thinking).toBe("high");
    expect(backendWrites).toEqual([]);

    // Unknown model & invalid thinking level reject cleanly without touching Pi or terminal
    const badModel = await submitPiPrompt(
      target,
      "/model nonexistent-model",
      { signal: new AbortController().signal, request, capabilities: () => GUARDED_CAPS },
      { inputDeps: started.deps },
    );
    expect(badModel).toEqual({ type: "rejected", message: "Pi has no available model nonexistent-model." });

    const badThinking = await submitPiPrompt(
      target,
      "/thinking turbo",
      { signal: new AbortController().signal, request, capabilities: () => GUARDED_CAPS },
      { inputDeps: started.deps },
    );
    expect(badThinking).toEqual({
      type: "rejected",
      message: expect.stringMatching(/does not support thinking level turbo/i),
    });

    // Draft in terminal still refuses /model <arg> and /thinking <arg> before configure
    const callsBeforeDraft = started.pi.setModelCalls;
    started.pi.draft = "unsent draft";
    const draftModel = await submitPiPrompt(
      target,
      "/model openai/gpt-x",
      { signal: new AbortController().signal, request, capabilities: () => GUARDED_CAPS },
      { inputDeps: started.deps },
    );
    expect(draftModel).toEqual({
      type: "rejected",
      message: "Pi has a terminal draft. Send or remove it in the terminal first; it has not been changed.",
    });
    expect(started.pi.setModelCalls).toBe(callsBeforeDraft);
    started.pi.draft = "";

    // Post-handoff setModel error reports uncertain (never not_written)
    started.pi.setModelImpl = async () => {
      throw new Error("boom during switch");
    };
    const uncertainModel = await submitPiPrompt(
      target,
      "/model openai/gpt-x",
      { signal: new AbortController().signal, request, capabilities: () => GUARDED_CAPS },
      { inputDeps: started.deps },
    );
    expect(uncertainModel).toEqual({
      type: "uncertain",
      message: expect.stringMatching(/partly applied|failed/i),
    });
    expect(backendWrites).toEqual([]);
  });

  it("companion path: refuses ambiguous bare /model <id> when multiple providers match", async () => {
    const started = await startPi({}, (pi) => {
      const origGetAvailable = pi.context.modelRegistry.getAvailable;
      pi.context.modelRegistry.getAvailable = () => [
        ...origGetAvailable(),
        { ...MODELS[0]!, provider: "bedrock", id: "claude-x", name: "Claude X" },
      ];
    });
    const live = await started.connect();
    const request = mockBackendRequest(async (method) => {
      throw new Error(`unexpected ${method}`);
    });

    const result = await submitPiPrompt(
      { pid: process.pid, ref: REF, instanceId: live.instanceId, paneId: "hc:t1", terminalId: "hc:t1" },
      "/model claude-x",
      { signal: new AbortController().signal, request, capabilities: () => GUARDED_CAPS },
      { inputDeps: started.deps },
    );

    expect(result).toEqual({
      type: "rejected",
      message: expect.stringMatching(/Multiple providers offer "claude-x"/),
    });
    expect(started.pi.setModelCalls).toBe(0);
  });

  it("degraded fallback: /model <arg> sends guarded Enter #2 when real fixture proves exact command sits unsubmitted", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let readCount = 0;
    const request = mockBackendRequest(async (method, params) => {
      calls.push({ method, params });
      if (method === "pane.read") {
        readCount += 1;
        // 1st read = pre-check (empty), 2nd read = post-Enter-#1 (real fixture with exact command sitting in editor)
        return {
          type: "pane_read",
          read: { pane_id: "tmux:%1", text: readCount === 1 ? IDLE_SCREEN : SLASH_MODEL_ARG_SCREEN },
        };
      }
      if (method === "agent.prompt") {
        return makePiAgentPrompted("tmux:%1", "tmux:%1", REF.value);
      }
      if (method === "pane.guarded_send_keys") {
        return { type: "ok", mode: "best-effort" };
      }
      throw new Error(`unexpected ${method}`);
    });

    const result = await submitPiPrompt(
      { pid: 4242, ref: REF, instanceId: "backend:4242@1", paneId: "tmux:%1", terminalId: "tmux:%1" },
      "/model google-ai-ultra/gemini-4-carbon",
      {
        signal: new AbortController().signal,
        request,
        capabilities: () => GUARDED_CAPS,
        promptSettleMs: 0,
      },
    );

    expect(result).toEqual({ type: "accepted" });
    expect(calls).toEqual([
      { method: "pane.read", params: { pane_id: "tmux:%1", source: "visible", lines: 25, strip_ansi: true } },
      { method: "agent.prompt", params: { target: "tmux:%1", text: "/model google-ai-ultra/gemini-4-carbon", expected_pid: 4242 } },
      { method: "pane.read", params: { pane_id: "tmux:%1", source: "visible", strip_ansi: true } },
      {
        method: "pane.guarded_send_keys",
        params: {
          pane_id: "tmux:%1",
          keys: ["enter"],
          expected_screen_hash: hashGuardedScreen(SLASH_MODEL_ARG_SCREEN),
          expected_pid: 4242,
          screen: { source: "visible", strip_ansi: true },
        },
      },
    ]);
  });

  it("degraded/remote fallback: /thinking <arg> sends guarded Enter #2 when exact command sits unsubmitted and never probes local companion for remote panes", async () => {
    // Even with a live local companion on the same PID, a remote pane must never touch the local socket.
    const started = await startPi();
    await started.connect();
    started.pi.draft = "unrelated local pi draft";

    const postThinkingScreen = makeThinkingAfterFirstEnterScreen("/thinking low");
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let readCount = 0;
    const request = mockBackendRequest(async (method, params) => {
      calls.push({ method, params });
      if (method === "pane.read") {
        readCount += 1;
        return {
          type: "pane_read",
          read: { pane_id: "hc:remote-box/t1", text: readCount === 1 ? IDLE_SCREEN : postThinkingScreen },
        };
      }
      if (method === "agent.prompt") {
        return makePiAgentPrompted("hc:remote-box/t1", "hc:remote-box/t1", REF.value);
      }
      if (method === "pane.guarded_send_keys") {
        return { type: "ok", mode: "best-effort" };
      }
      throw new Error(`unexpected ${method}`);
    });

    const result = await submitPiPrompt(
      {
        pid: process.pid,
        ref: REF,
        instanceId: `backend:remote:remote-box:${process.pid}`,
        paneId: "hc:remote-box/t1",
        terminalId: "hc:remote-box/t1",
      },
      "/thinking low",
      {
        signal: new AbortController().signal,
        request,
        capabilities: () => GUARDED_CAPS,
        promptSettleMs: 0,
      },
      { inputDeps: started.deps },
    );

    expect(result).toEqual({ type: "accepted" });
    expect(calls.map((c) => c.method)).toEqual(["pane.read", "agent.prompt", "pane.read", "pane.guarded_send_keys"]);
    expect(calls[3]!.params).toEqual({
      pane_id: "hc:remote-box/t1",
      keys: ["enter"],
      expected_screen_hash: hashGuardedScreen(postThinkingScreen),
      expected_pid: process.pid,
      screen: { source: "visible", strip_ansi: true },
    });
  });

  it("degraded fallback: skips Enter #2 when Enter #1 already cleared the editor (no blind second Enter)", async () => {
    const calls: string[] = [];
    const request = mockBackendRequest(async (method) => {
      calls.push(method);
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: IDLE_SCREEN } };
      if (method === "agent.prompt") return makePiAgentPrompted("tmux:%1", "tmux:%1", REF.value);
      throw new Error(`unexpected ${method}`);
    });

    const result = await submitPiPrompt(
      { pid: 4242, ref: REF, instanceId: "backend:4242@1", paneId: "tmux:%1", terminalId: "tmux:%1" },
      "/thinking low",
      { signal: new AbortController().signal, request, capabilities: () => GUARDED_CAPS, promptSettleMs: 0 },
    );

    expect(result).toEqual({ type: "accepted" });
    expect(calls).toEqual(["pane.read", "agent.prompt", "pane.read"]);
  });

  it("degraded fallback: refuses Enter #2 with written_not_submitted when autocomplete changed the typed text or left popup open", async () => {
    // Case 1: User typed `/model gemini-4-carbon`, autocomplete expanded to `/model google-ai-ultra/gemini-4-carbon`
    const mismatchCalls: string[] = [];
    let mismatchReads = 0;
    const mismatchReq = mockBackendRequest(async (method) => {
      mismatchCalls.push(method);
      if (method === "pane.read") {
        mismatchReads += 1;
        return {
          type: "pane_read",
          read: { pane_id: "tmux:%1", text: mismatchReads === 1 ? IDLE_SCREEN : SLASH_MODEL_ARG_SCREEN },
        };
      }
      if (method === "agent.prompt") return makePiAgentPrompted("tmux:%1", "tmux:%1", REF.value);
      throw new Error(`unexpected ${method}`);
    });
    const mismatchRes = await submitPiPrompt(
      { pid: 4242, ref: REF, instanceId: "backend:4242@1", paneId: "tmux:%1", terminalId: "tmux:%1" },
      "/model gemini-4-carbon",
      { signal: new AbortController().signal, request: mismatchReq, capabilities: () => GUARDED_CAPS, promptSettleMs: 0 },
    );
    expect(mismatchRes).toEqual({
      type: "written_not_submitted",
      message: expect.stringMatching(/autocomplete did not match/i),
    });
    expect(mismatchCalls).toEqual(["pane.read", "agent.prompt", "pane.read"]);

    // Case 2: Autocomplete popup still open below the editor
    const popupCalls: string[] = [];
    let popupReads = 0;
    const popupReq = mockBackendRequest(async (method) => {
      popupCalls.push(method);
      if (method === "pane.read") {
        popupReads += 1;
        return {
          type: "pane_read",
          read: { pane_id: "tmux:%1", text: popupReads === 1 ? IDLE_SCREEN : makeThinkingPopupStillOpenScreen("/thinking low") },
        };
      }
      if (method === "agent.prompt") return makePiAgentPrompted("tmux:%1", "tmux:%1", REF.value);
      throw new Error(`unexpected ${method}`);
    });
    const popupRes = await submitPiPrompt(
      { pid: 4242, ref: REF, instanceId: "backend:4242@1", paneId: "tmux:%1", terminalId: "tmux:%1" },
      "/thinking low",
      { signal: new AbortController().signal, request: popupReq, capabilities: () => GUARDED_CAPS, promptSettleMs: 0 },
    );
    expect(popupRes).toEqual({
      type: "written_not_submitted",
      message: expect.stringMatching(/autocomplete did not match/i),
    });
    expect(popupCalls).toEqual(["pane.read", "agent.prompt", "pane.read"]);
  });

  it("degraded fallback: never turns post-first-write errors/refusals into rejected (not_written)", async () => {
    const runWithSecondEnterOutcome = async (
      caps: BackendCapabilities,
      onPostRead: () => { type: "pane_read"; read: { pane_id: string; text: string } } | never,
      onGuardedKeys: () => unknown,
    ) => {
      let reads = 0;
      const calls: string[] = [];
      const request = mockBackendRequest(async (method) => {
        calls.push(method);
        if (method === "pane.read") {
          reads += 1;
          return reads === 1
            ? { type: "pane_read", read: { pane_id: "tmux:%1", text: IDLE_SCREEN } }
            : onPostRead();
        }
        if (method === "agent.prompt") return makePiAgentPrompted("tmux:%1", "tmux:%1", REF.value);
        if (method === "pane.guarded_send_keys") return onGuardedKeys();
        throw new Error(`unexpected ${method}`);
      });
      const result = await submitPiPrompt(
        { pid: 4242, ref: REF, instanceId: "backend:4242@1", paneId: "tmux:%1", terminalId: "tmux:%1" },
        "/model google-ai-ultra/gemini-4-carbon",
        { signal: new AbortController().signal, request, capabilities: () => caps, promptSettleMs: 0 },
      );
      return { result, calls };
    };

    // 1. Backend has guardedWrite: "none" -> written_not_submitted, zero guarded_send_keys
    const noGuard = await runWithSecondEnterOutcome(
      NO_GUARDED_WRITE_CAPS,
      () => ({ type: "pane_read", read: { pane_id: "tmux:%1", text: SLASH_MODEL_ARG_SCREEN } }),
      () => { throw new Error("must not call guarded_send_keys"); },
    );
    expect(noGuard.result).toEqual({
      type: "written_not_submitted",
      message: expect.stringMatching(/guarded second Enter/i),
    });
    expect(noGuard.calls).toEqual(["pane.read", "agent.prompt", "pane.read"]);

    // 2. pane.guarded_send_keys returns { type: "rejected", mode: "best-effort", code: "screen_changed" } -> written_not_submitted
    const screenChanged = await runWithSecondEnterOutcome(
      GUARDED_CAPS,
      () => ({ type: "pane_read", read: { pane_id: "tmux:%1", text: SLASH_MODEL_ARG_SCREEN } }),
      () => ({ type: "rejected", mode: "best-effort", code: "screen_changed", message: "Screen changed before Enter" }),
    );
    expect(screenChanged.result).toEqual({
      type: "written_not_submitted",
      message: expect.stringMatching(/Screen changed before Enter/),
    });

    // 2b. pane.guarded_send_keys returns malformed reply -> uncertain
    const malformedReply = await runWithSecondEnterOutcome(
      GUARDED_CAPS,
      () => ({ type: "pane_read", read: { pane_id: "tmux:%1", text: SLASH_MODEL_ARG_SCREEN } }),
      () => ({ type: "ok" }),
    );
    expect(malformedReply.result).toEqual({
      type: "uncertain",
      message: expect.stringMatching(/unexpected pane\.guarded_send_keys reply/i),
    });

    // 3. pane.guarded_send_keys throws definite pre-write error (process_changed) -> written_not_submitted (NEVER rejected!)
    const procChanged = await runWithSecondEnterOutcome(
      GUARDED_CAPS,
      () => ({ type: "pane_read", read: { pane_id: "tmux:%1", text: SLASH_MODEL_ARG_SCREEN } }),
      () => { throw new BackendError("process_changed", "The foreground process changed"); },
    );
    expect(procChanged.result).toEqual({
      type: "written_not_submitted",
      message: expect.stringMatching(/foreground process changed/i),
    });

    // 4. pane.guarded_send_keys throws non-definite transport error -> uncertain (NEVER rejected!)
    const transportErr = await runWithSecondEnterOutcome(
      GUARDED_CAPS,
      () => ({ type: "pane_read", read: { pane_id: "tmux:%1", text: SLASH_MODEL_ARG_SCREEN } }),
      () => { throw new Error("socket closed mid-write"); },
    );
    expect(transportErr.result).toEqual({
      type: "uncertain",
      message: expect.stringMatching(/socket closed mid-write/),
    });

    // 5. Post-Enter-#1 pane.read fails -> uncertain, zero guarded_send_keys
    const readFailed = await runWithSecondEnterOutcome(
      GUARDED_CAPS,
      () => { throw new Error("pane.read timeout"); },
      () => { throw new Error("must not call guarded_send_keys"); },
    );
    expect(readFailed.result).toEqual({
      type: "uncertain",
      message: expect.stringMatching(/could not read the terminal screen/i),
    });
    expect(readFailed.calls).toEqual(["pane.read", "agent.prompt", "pane.read"]);

    // 6. Post-Enter-#1 screen shows a panel/overlay (unknown) -> uncertain, zero guarded_send_keys
    const panelOpened = await runWithSecondEnterOutcome(
      GUARDED_CAPS,
      () => ({ type: "pane_read", read: { pane_id: "tmux:%1", text: SLASH_MODEL_PANEL_SCREEN } }),
      () => { throw new Error("must not call guarded_send_keys"); },
    );
    expect(panelOpened.result).toEqual({
      type: "uncertain",
      message: expect.stringMatching(/could not verify whether it executed/i),
    });
    expect(panelOpened.calls).toEqual(["pane.read", "agent.prompt", "pane.read"]);
  });
});
