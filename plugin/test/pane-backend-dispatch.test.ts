import { describe, expect, it, vi } from "vitest";
import { dispatchBackendRequest, type BackendMethod, type PaneBackend } from "../server/backend/pane-backend.js";

function backend(overrides: Partial<PaneBackend> = {}): PaneBackend {
  const ok = vi.fn(async () => ({ ok: true }));
  return {
    capabilities: () => ({ closePane: false, processIdentity: { local: true, remote: false }, guardedWrite: "best-effort" }),
    ping: ok, integrationList: ok, listWorkspaces: ok, createWorkspace: ok, closeWorkspace: ok, listTabs: ok,
    createTab: ok, closeTab: ok, listPanes: ok, paneProcessInfo: ok, inspectProcessIdentity: ok, readPane: ok, paneSendKeys: ok, sendText: ok,
    agentList: ok, agentGet: ok, renameAgent: ok, startAgent: ok, agentPrompt: ok,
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

  it("rejects unknown methods and pane.close on backends without it", async () => {
    await expect(dispatchBackendRequest(backend(), "tmux", "pane.zoom" as BackendMethod)).rejects.toMatchObject({
      name: "BackendError",
      code: "unknown_method",
      message: "tmux backend does not implement method: pane.zoom",
    });
    await expect(dispatchBackendRequest(backend(), "tmux", "pane.close", { pane_id: "x" })).rejects.toMatchObject({ code: "unknown_method" });
    const closable = backend({ closePane: vi.fn(async () => ({ type: "ok" as const })) });
    await dispatchBackendRequest(closable, "Rex", "pane.close", { pane_id: "rex:b1" });
    expect(closable.closePane).toHaveBeenCalledWith("rex:b1", {});
  });
});
