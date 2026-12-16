import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { BackendError } from "../server/backend/types.js";
import { inspectPiTerminalOverlay, piAdapter } from "../server/harness/pi/adapter.js";
import { checkPiResetInput, reloadPiCompanion, submitPiPrompt } from "../server/harness/pi/input-routing.js";
import { mockBackendRequest } from "./fake-backend.js";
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

afterEach(cleanupPi);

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
      });

      const resetNullRefRes = await checkPiResetInput(
        { ...target, ref: null },
        { signal: new AbortController().signal, request },
        { inputDeps: started.deps },
      );
      expect(resetNullRefRes, `${label} checkPiResetInput(null)`).toEqual({
        type: "rejected",
        message: expect.stringMatching(/panel|dialog/i),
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
});
