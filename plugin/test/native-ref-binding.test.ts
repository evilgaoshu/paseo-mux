import { expect, it } from "vitest";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { bindingOf } from "../server/binding.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

it("a chat with no native session ref opens read-only as history unavailable and sends nothing", async () => {
  const agent: AgentInfo = {
    terminal_id: "t1", pane_id: "pane-1", agent: "fake", name: null, agent_status: "idle", agent_session: null,
    workspace_id: "w", tab_id: "t", focused: true, screen_detection_skipped: false, state_labels: {}, tokens: {},
    launch_pending: false, interactive_ready: true, state_change_seq: 0, completion_seq: null, cwd: "/work", revision: 0,
  };
  const adapter = makeFakeAdapter(new FakeTranscript(), { nativeKinds: ["fake"] });
  const events: ProviderEvent[] = [];
  const sent: string[] = [];
  const session = new MuxHarnessSession("s-1", bindingOf(agent, adapter), {
    adapter,
    listAgents: async () => [structuredClone(agent)],
    request: mockBackendRequest(async (method: string) => {
      if (method !== "pane.process_info") sent.push(method);
      return { type: "pane_process_info", process_info: { pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }] } };
    }),
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => events.push(event),
  });
  try {
    await session.open({ cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
    await session.live.reconcile();
    expect(session.state.outcome).toBe("readonly");
    const notices = events.flatMap((e) => (e.type === "session.notice" ? [e.notice] : []));
    expect(notices.map((notice) => notice.title)).toEqual(["History unavailable"]);
    expect(notices[0]!.description).toContain("native session reference");
    await session.prompt({ clientMessageId: "p1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "hello" }] } });
    expect(sent).toEqual([]);
    const failed = events.find((e) => e.type === "session.prompt_result");
    expect(failed?.type === "session.prompt_result" && failed.result.type === "failed" && failed.result.error.message)
      .toContain("no native session reference was reported");
  } finally {
    session.close();
  }
});
