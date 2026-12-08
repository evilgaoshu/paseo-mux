import { describe, expect, it } from "vitest";
import { listPaneTargets, mergePlainPanes, PLAIN_PANE_LABEL } from "../server/backend/targets.js";
import type { BackendRequestFn } from "../server/harness/types.js";
import type { PaneInfo } from "../server/backend/protocol.js";
import { mockBackendRequest } from "./fake-backend.js";

function agent(over: Record<string, unknown> = {}) {
  return {
    terminal_id: "t1",
    agent: "pi",
    agent_status: "idle",
    agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/s/a.jsonl" },
    workspace_id: "w1",
    tab_id: "w1:t1",
    pane_id: "w1:p1",
    focused: false,
    revision: 1,
    ...over,
  };
}

function rig(agents: unknown[] = [agent()]) {
  const calls: Array<{ method: string; params?: Record<string, unknown>; options?: { signal?: AbortSignal } }> = [];
  const request: BackendRequestFn = mockBackendRequest(async (method: string, params: Record<string, unknown> = {}, options?: { signal?: AbortSignal }) => {
    calls.push({ method, params, options });
    return { type: "agent_list", agents };
  });
  return { request, calls };
}

describe("listPaneTargets", () => {
  it("returns today's agent.list entries, including kinds with no adapter and unknown status", async () => {
    const { request } = rig([
      agent(),
      agent({ terminal_id: "t2", agent: null, agent_status: "unknown", agent_session: null, pane_id: "w1:p2" }),
    ]);
    await expect(listPaneTargets(request)).resolves.toMatchObject([
      { terminal_id: "t1", agent: "pi", agent_status: "idle", pane_id: "w1:p1", agent_session: { kind: "path", value: "/s/a.jsonl" } },
      { terminal_id: "t2", agent: null, agent_status: "unknown", pane_id: "w1:p2", agent_session: null },
    ]);
  });

  it("asks on the pinned request function and forwards the abort signal", async () => {
    const { request, calls } = rig();
    const controller = new AbortController();
    await listPaneTargets(request, { signal: controller.signal });
    expect(calls).toEqual([{ method: "agent.list", params: {}, options: { signal: controller.signal } }]);
  });

  it("rejects a reply that is not an agent_list", async () => {
    const request: BackendRequestFn = mockBackendRequest(async () => ({ type: "pong" }));
    await expect(listPaneTargets(request)).rejects.toThrow();
  });

  it("reuses pre-fetched panes when includePlain is set instead of issuing a second pane.list", async () => {
    const { request, calls } = rig([agent()]);
    const preFetchedPanes: PaneInfo[] = [
      {
        pane_id: "w1:p1",
        terminal_id: "t1",
        workspace_id: "w1",
        tab_id: "w1:t1",
        focused: true,
        agent: "pi",
        agent_status: "idle",
        state_labels: {},
        tokens: {},
        revision: 1,
      },
      {
        pane_id: "w1:p2",
        terminal_id: "t2",
        workspace_id: "w1",
        tab_id: "w1:t1",
        focused: false,
        title: "zsh",
        cwd: "/work",
        agent: null,
        agent_status: "unknown",
        state_labels: {},
        tokens: {},
        revision: 2,
      },
    ];

    const targets = await listPaneTargets(request, { includePlain: true, panes: preFetchedPanes });
    expect(calls.map((c) => c.method)).toEqual(["agent.list"]);
    expect(targets).toMatchObject([
      { terminal_id: "t1", agent: "pi" },
      { terminal_id: "t2", agent: null, display_agent: PLAIN_PANE_LABEL, agent_status: "unknown", title: "zsh" },
    ]);

    const direct = mergePlainPanes([targets[0]!], preFetchedPanes);
    expect(direct.map((item) => item.terminal_id)).toEqual(["t1", "t2"]);
  });
});
