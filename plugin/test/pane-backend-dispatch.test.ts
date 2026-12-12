import { describe, expect, it, vi } from "vitest";
import { dispatchBackendRequest, type BackendMethod, type PaneBackend } from "../server/backend/pane-backend.js";

function backend(overrides: Partial<PaneBackend> = {}): PaneBackend {
  const ok = vi.fn(async () => ({ ok: true }));
  return {
    capabilities: vi.fn(() => ({
      closePane: false,
      processIdentity: { local: true, remote: false },
      guardedWrite: "best-effort" as const,
      terminalAttach: false,
      ansiScreenRead: false,
    })),
    ping: ok, integrationList: ok, listWorkspaces: ok, createWorkspace: ok, closeWorkspace: ok, listTabs: ok,
    createTab: ok, closeTab: ok, listPanes: ok, paneProcessInfo: ok, inspectProcessIdentity: ok, readPane: ok, paneSendKeys: ok,
    guardedSendKeys: vi.fn(async () => ({ type: "ok" as const, mode: "best-effort" as const })),
    sendText: ok, agentList: ok, agentGet: ok, renameAgent: ok, startAgent: ok, agentPrompt: ok,
    ...overrides,
  } as unknown as PaneBackend;
}

describe("dispatchBackendRequest", () => {
  it("maps wire params onto typed operations, coercing defensively", async () => {
    const b = backend();
    await dispatchBackendRequest(b, "test", "pane.read", { pane_id: "tmux:%1", source: "visible", lines: 40 });
    expect(b.readPane).toHaveBeenCalledWith("tmux:%1", { source: "visible", lines: 40, stripAnsi: true }, {});
    await dispatchBackendRequest(b, "test", "pane.send_keys", { pane_id: "tmux:%1", keys: ["esc", 5] as unknown as string[] });
    expect(b.paneSendKeys).toHaveBeenCalledWith("tmux:%1", ["esc", "5"], {});
    await dispatchBackendRequest(b, "test", "pane.guarded_send_keys", {
      pane_id: "tmux:%1",
      expected_screen_hash: "abc123",
      keys: ["enter", 2] as unknown as string[],
      expected_pid: 4242,
      screen: { source: "visible", lines: 25, strip_ansi: false },
    });
    expect(b.guardedSendKeys).toHaveBeenCalledWith(
      "tmux:%1",
      "abc123",
      ["enter", "2"],
      { expectedPid: 4242, screen: { source: "visible", lines: 25, stripAnsi: false } },
    );
    await dispatchBackendRequest(b, "test", "agent.prompt", { target: "t", text: "hi", allowWorking: "yes" as unknown as boolean });
    expect(b.agentPrompt).toHaveBeenCalledWith({ target: "t", text: "hi" }, {});
    await dispatchBackendRequest(b, "test", "agent.prompt", { target: "t", text: "hi", allowWorking: true });
    expect(b.agentPrompt).toHaveBeenLastCalledWith({ target: "t", text: "hi", allowWorking: true }, {});
    await dispatchBackendRequest(b, "test", "agent.rename", { target: "t", name: 7 as unknown as string });
    expect(b.renameAgent).toHaveBeenCalledWith("t", null, {});
    await dispatchBackendRequest(b, "test", "pane.process_identity", { pane_id: "tmux:%1" });
    expect(b.inspectProcessIdentity).toHaveBeenCalledWith("tmux:%1", {}, false);
    await dispatchBackendRequest(b, "test", "pane.process_identity", { pane_id: "tmux:%1", cached: true });
    expect(b.inspectProcessIdentity).toHaveBeenLastCalledWith("tmux:%1", {}, true);
  });

  it("rejects unknown methods and optional pane.close / pane.interrupt on backends without them", async () => {
    await expect(dispatchBackendRequest(backend(), "tmux", "pane.zoom" as BackendMethod)).rejects.toMatchObject({
      name: "BackendError",
      code: "unknown_method",
      message: "tmux backend does not implement method: pane.zoom",
    });
    await expect(dispatchBackendRequest(backend(), "tmux", "pane.close", { pane_id: "x" })).rejects.toMatchObject({ code: "unknown_method" });
    await expect(dispatchBackendRequest(backend(), "tmux", "pane.interrupt", { pane_id: "x" })).rejects.toMatchObject({ code: "unknown_method" });
    const closable = backend({ closePane: vi.fn(async () => ({ type: "ok" as const })) });
    await dispatchBackendRequest(closable, "Rex", "pane.close", { pane_id: "rex:b1" });
    expect(closable.closePane).toHaveBeenCalledWith("rex:b1", {});
    const interruptible = backend({
      interruptPane: vi.fn(async () => ({ type: "pane_interrupted" as const, key: "esc", outcome: "stopped" as const })),
    });
    await expect(
      dispatchBackendRequest(interruptible, "herdr-core", "pane.interrupt", {
        pane_id: "hc:t7",
        expected_pid: 4242,
        timeout_ms: 2500,
      }),
    ).resolves.toEqual({ type: "pane_interrupted", key: "esc", outcome: "stopped" });
    expect(interruptible.interruptPane).toHaveBeenCalledWith("hc:t7", { expectedPid: 4242, timeoutMs: 2500 });
  });
});
