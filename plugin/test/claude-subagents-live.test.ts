import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderEventSchema, type ProviderEvent, type ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import type { PaneBackendClient } from "../server/backend/composite.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { encodeClaudeCwd } from "../server/harness/claude/paths.js";
import { createMuxProvider } from "../server/provider.js";
import { MuxHarnessSession } from "../server/session.js";
import { capabilitiesFor } from "../server/session-types.js";
import { mockBackendRequest } from "./fake-backend.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function j(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  if (!predicate()) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

async function makeTempClaudeEnv(sessionId: string, cwd = "/work/live-repo") {
  const root = await mkdtemp(join(tmpdir(), "pmx-claude-live-"));
  tempDirs.push(root);
  const configDir = join(root, "claude-config");
  const projectDir = join(configDir, "projects", encodeClaudeCwd(cwd));
  const sessionPath = join(projectDir, `${sessionId}.jsonl`);
  const sessionDir = join(projectDir, sessionId);
  const subagentsDir = join(sessionDir, "subagents");
  await mkdir(projectDir, { recursive: true });
  return { root, configDir, projectDir, sessionPath, sessionDir, subagentsDir, cwd };
}

function makeClaudeAgent(sessionId: string, cwd: string, overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "tmux:%1",
    name: "claude",
    agent: "claude",
    title: "Claude",
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "claude",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: "tmux:claude", agent: "claude", kind: "id", value: sessionId },
    workspace_id: "w1",
    tab_id: "t1",
    pane_id: "tmux:%1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 1,
    cwd,
    foreground_cwd: cwd,
    revision: 1,
    ...overrides,
  };
}

function makeConfig(cwd: string): ProviderSessionConfig {
  return { cwd, env: {}, mcpServers: {}, settings: {}, persist: true };
}

async function openLiveClaudeSession(params: {
  sessionId: string;
  cwd: string;
  configDir: string;
  agentOverrides?: Partial<AgentInfo>;
  subsessionMaxCount?: number;
  subsessionMaxItems?: number;
  subsessionMaxBytes?: number;
}) {
  const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = params.configDir;
  const agent = makeClaudeAgent(params.sessionId, params.cwd, params.agentOverrides);
  const events: ProviderEvent[] = [];
  const session = new MuxHarnessSession("claude-live", bindingOf(agent, claudeAdapter), {
    adapter: claudeAdapter,
    host: { home: params.configDir, env: { CLAUDE_CONFIG_DIR: params.configDir } },
    subsessionMaxCount: params.subsessionMaxCount,
    subsessionMaxItems: params.subsessionMaxItems,
    subsessionMaxBytes: params.subsessionMaxBytes,
    listAgents: async () => [agent],
    request: mockBackendRequest(async () => ({
      type: "pane_process_info",
      process_info: {
        pane_id: agent.pane_id,
        foreground_process_group_id: process.pid,
        tty: "/dev/pts/1",
        foreground_processes: [{ pid: process.pid, name: "claude", argv: ["claude"] }],
      },
    })),
    readProcessInstanceId: async () => `pid:${process.pid}:1000`,
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (ev) => events.push(ev),
  });
  try {
    await session.open(makeConfig(params.cwd), "replay");
  } finally {
    if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
  }
  const pushParentUpdate = async () => {
    if (!session.state.reader) return;
    const snap = await session.state.reader.snapshot();
    const prev = session.state.snapshot;
    session.state.snapshot = snap;
    session.refreshParentSubagentItems();
    session.onSnapshot(prev, snap);
  };
  return { session, events, pushParentUpdate };
}

describe("Claude live sub-agent streaming, Stop/freeze semantics, and caps", () => {
  it("streams live parallel & nested depth-2 sub-agents, upserts parent childSessionId, handles late/corrupt meta & half-line JSON, and supports multi-turn resume", async () => {
    const sid = "sess-live-parallel";
    const env = await makeTempClaudeEnv(sid);
    await writeFile(
      env.sessionPath,
      `${j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Run parallel and nested" } })}\n`,
    );

    const { session, events, pushParentUpdate } = await openLiveClaudeSession({
      sessionId: sid,
      cwd: env.cwd,
      configDir: env.configDir,
    });

    try {
      // Zero sub-agents initially.
      expect(events.filter((e) => e.type === "session.opened" && e.sessionId !== "claude-live")).toEqual([]);

      // 1. Parent appends two parallel Agent tool_use calls BEFORE subagents/ dir exists.
      await appendFile(
        env.sessionPath,
        `${[
          j({
            type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false,
            message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu-p1", name: "Agent", input: { subagent_type: "Explore", description: "Worker 1" } }] },
          }),
          j({
            type: "assistant", uuid: "a2", parentUuid: "a1", isSidechain: false,
            message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu-p2", name: "Agent", input: { subagent_type: "general-purpose", description: "Worker 2" } }] },
          }),
        ].join("\n")}\n`,
      );
      await pushParentUpdate();

      // 2. Dynamically create subagents/ dir. Write corrupt meta for p1 first (must NOT link!), valid meta + partial half-line JSON for p2.
      await mkdir(env.subagentsDir, { recursive: true });
      await writeFile(join(env.subagentsDir, "agent-ap1.meta.json"), "{corrupt");
      await writeFile(
        join(env.subagentsDir, "agent-ap1.jsonl"),
        `${j({ type: "user", uuid: "p1-u1", parentUuid: null, isSidechain: true, message: { role: "user", content: "task 1" } })}\n`,
      );
      await writeFile(
        join(env.subagentsDir, "agent-ap2.meta.json"),
        j({ agentType: "general-purpose", description: "Worker 2", toolUseId: "tu-p2", spawnDepth: 1, requestShape: "background" }),
      );
      await writeFile(
        join(env.subagentsDir, "agent-ap2.jsonl"),
        `${j({ type: "user", uuid: "p2-u1", parentUuid: null, isSidechain: true, message: { role: "user", content: "task 2" } })}\n{"type":"assistant","uuid":"p2-a1","parentUuid":"p2-u1","isSidechain":true`,
      );

      // Worker 2 opens live; Worker 1 stays unlinked while meta is corrupt.
      await waitFor(() => events.some((e) => e.type === "session.opened" && e.sessionId === "tu-p2"));
      expect(events.some((e) => e.type === "session.opened" && e.sessionId === "tu-p1")).toBe(false);
      // Parent's sub_agent card for tu-p2 was upserted live with childSessionId AFTER child session.opened & session.ready!
      const p2ReadyIdx = events.findIndex((e) => e.type === "session.ready" && e.sessionId === "tu-p2");
      const p2UpsertIdx = events.findIndex(
        (e) =>
          e.type === "timeline.item" &&
          e.sessionId === "claude-live" &&
          e.item.type === "tool_call" &&
          e.item.callId === "tu-p2" &&
          e.item.detail.type === "sub_agent" &&
          e.item.detail.childSessionId === "tu-p2",
      );
      expect(p2ReadyIdx).toBeGreaterThan(-1);
      expect(p2UpsertIdx).toBeGreaterThan(p2ReadyIdx);

      // 3. Atomically replace Worker 1's corrupt meta with valid meta -> watcher discovers & opens Worker 1!
      const tmpMeta = join(env.subagentsDir, "agent-ap1.meta.json.tmp.abc");
      await writeFile(tmpMeta, j({ agentType: "Explore", description: "Worker 1", toolUseId: "tu-p1", spawnDepth: 1, requestShape: "background" }));
      await rename(tmpMeta, join(env.subagentsDir, "agent-ap1.meta.json"));

      await waitFor(() => events.some((e) => e.type === "session.opened" && e.sessionId === "tu-p1"));

      // 4. Finish half-line JSON on Worker 2 (spawning nested depth-2 child!) and complete Worker 1.
      await appendFile(
        join(env.subagentsDir, "agent-ap2.jsonl"),
        `,"message":{"id":"p2m1","role":"assistant","stop_reason":"tool_use","content":[{"type":"tool_use","id":"tu-d2","name":"Agent","input":{"subagent_type":"Explore","description":"Nested Worker"}}]}}\n`,
      );
      await writeFile(
        join(env.subagentsDir, "agent-ad2.meta.json"),
        j({ agentType: "Explore", description: "Nested Worker", toolUseId: "tu-d2", parentAgentId: "ap2", spawnDepth: 2, finished: true }),
      );
      await writeFile(
        join(env.subagentsDir, "agent-ad2.jsonl"),
        `${[
          j({ type: "user", uuid: "d2-u1", parentUuid: null, isSidechain: true, message: { role: "user", content: "nested go" } }),
          j({ type: "assistant", uuid: "d2-a1", parentUuid: "d2-u1", isSidechain: true, message: { id: "d2m1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "nested result" }] } }),
        ].join("\n")}\n`,
      );

      // Depth-2 opens under tu-p2 and completes; depth-1's tool_call gets upserted with childSessionId: "tu-d2".
      await waitFor(() => events.some((e) => e.type === "session.turn" && e.sessionId === "tu-d2" && e.state === "completed"));
      const d2Open = events.find((e): e is Extract<ProviderEvent, { type: "session.opened" }> => e.type === "session.opened" && e.sessionId === "tu-d2");
      expect(d2Open?.parentSessionId).toBe("tu-p2");
      expect(events.some((e) => e.type === "timeline.item" && e.sessionId === "tu-p2" && e.item.type === "tool_call" && e.item.detail.type === "sub_agent" && e.item.detail.childSessionId === "tu-d2")).toBe(true);

      // 5. Complete Worker 1 turn 1.
      await appendFile(
        join(env.subagentsDir, "agent-ap1.jsonl"),
        `${j({ type: "assistant", uuid: "p1-a1", parentUuid: "p1-u1", isSidechain: true, message: { id: "p1m1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "turn 1 answer" }] } })}\n`,
      );
      await waitFor(() => events.some((e) => e.type === "session.turn" && e.sessionId === "tu-p1" && e.turnId === "tu-p1:turn:1" && e.state === "completed"));

      // 6. Multi-turn resume (SendMessage) wakes settled Worker 1 for turn 2!
      await appendFile(
        join(env.subagentsDir, "agent-ap1.jsonl"),
        `${[
          j({ type: "user", uuid: "p1-u2", parentUuid: "p1-a1", isSidechain: true, message: { role: "user", content: "follow-up question" } }),
          j({ type: "assistant", uuid: "p1-a2", parentUuid: "p1-u2", isSidechain: true, message: { id: "p1m2", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "turn 2 answer" }] } }),
        ].join("\n")}\n`,
      );
      // Touch meta to trigger dir watcher immediately.
      await writeFile(
        join(env.subagentsDir, "agent-ap1.meta.json"),
        j({ agentType: "Explore", description: "Worker 1", toolUseId: "tu-p1", spawnDepth: 1, requestShape: "background", finished: true }),
      );
      await waitFor(() => events.some((e) => e.type === "session.turn" && e.sessionId === "tu-p1" && e.turnId === "tu-p1:turn:2" && e.state === "completed"));
      expect(events.some((e) => e.type === "timeline.item" && e.sessionId === "tu-p1" && e.item.type === "assistant_message" && e.item.text === "turn 2 answer")).toBe(true);

      for (const ev of events) expect(() => ProviderEventSchema.parse(ev)).not.toThrow();
    } finally {
      session.close();
    }
  });

  it("cancels ONLY foreground children on parent Stop while background/async children stay running, and flushes finished children before canceling still-running ones on freeze", async () => {
    const sid = "sess-live-stop-freeze";
    const env = await makeTempClaudeEnv(sid);
    await mkdir(env.subagentsDir, { recursive: true });
    await writeFile(
      env.sessionPath,
      `${[
        j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Start fg, bg, and failing" } }),
        j({ type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu-fg", name: "Agent", input: { description: "FG child" } }] } }),
        j({ type: "assistant", uuid: "a2", parentUuid: "a1", isSidechain: false, message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu-bg", name: "Agent", input: { description: "BG child" } }] } }),
        j({ type: "assistant", uuid: "a3", parentUuid: "a2", isSidechain: false, message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu-bg-still", name: "Agent", input: { description: "BG still running" } }] } }),
        j({ type: "user", uuid: "r2", parentUuid: "a2", isSidechain: false, toolUseResult: { isAsync: true, status: "async_launched", agentId: "abg" }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-bg", content: "launched" }] } }),
        j({ type: "user", uuid: "r3", parentUuid: "a3", isSidechain: false, toolUseResult: { isAsync: true, status: "async_launched", agentId: "abgstill" }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-bg-still", content: "launched" }] } }),
      ].join("\n")}\n`,
    );
    await writeFile(join(env.subagentsDir, "agent-afg.meta.json"), j({ toolUseId: "tu-fg", requestShape: "foreground" }));
    await writeFile(join(env.subagentsDir, "agent-afg.jsonl"), `${j({ type: "user", uuid: "fg-u1", parentUuid: null, isSidechain: true, message: { role: "user", content: "fg work" } })}\n`);
    await writeFile(join(env.subagentsDir, "agent-abg.meta.json"), j({ toolUseId: "tu-bg", requestShape: "background" }));
    await writeFile(join(env.subagentsDir, "agent-abg.jsonl"), `${j({ type: "user", uuid: "bg-u1", parentUuid: null, isSidechain: true, message: { role: "user", content: "bg work" } })}\n`);
    await writeFile(join(env.subagentsDir, "agent-abgstill.meta.json"), j({ toolUseId: "tu-bg-still", requestShape: "background" }));
    await writeFile(join(env.subagentsDir, "agent-abgstill.jsonl"), `${j({ type: "user", uuid: "bgs-u1", parentUuid: null, isSidechain: true, message: { role: "user", content: "bg slow" } })}\n`);

    const { session, events } = await openLiveClaudeSession({ sessionId: sid, cwd: env.cwd, configDir: env.configDir });
    try {
      // All 3 started running.
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "tu-fg", state: "started" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "tu-bg", state: "started" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "tu-bg-still", state: "started" }));

      // 1. Parent Stop (`canceled`): FG child cancels, BG children MUST stay running!
      session.subsessions.onParentTurnCanceled();
      await waitFor(() => events.some((e) => e.type === "session.turn" && e.sessionId === "tu-fg" && e.state === "canceled"));
      expect(events.some((e) => e.type === "session.turn" && e.sessionId === "tu-bg" && e.state === "canceled")).toBe(false);
      expect(events.some((e) => e.type === "session.turn" && e.sessionId === "tu-bg-still" && e.state === "canceled")).toBe(false);

      // 2. Right before parent process exits (`freeze`), tu-bg writes its final completion line, while tu-bg-still is still unfinished.
      await appendFile(
        join(env.subagentsDir, "agent-abg.jsonl"),
        `${j({ type: "assistant", uuid: "bg-a1", parentUuid: "bg-u1", isSidechain: true, message: { id: "bgm1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "finished just before exit" }] } })}\n`,
      );
      session.freeze("Agent exited", "Parent Claude process exited.");

      // Final flush emits true `completed` for tu-bg, `canceled` (NEVER completed!) for tu-bg-still, and `session.closed` for all!
      await waitFor(() => events.some((e) => e.type === "session.closed" && e.sessionId === "tu-bg-still"));
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "tu-bg", state: "completed" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "tu-bg-still", state: "canceled" }));
      expect(events.some((e) => e.type === "session.turn" && e.sessionId === "tu-bg-still" && e.state === "completed")).toBe(false);
      expect(events).toContainEqual(expect.objectContaining({ type: "session.closed", sessionId: "tu-bg" }));
    } finally {
      session.close();
    }
  });

  it("enforces live caps, remote pane no-op, zero-write routing on live subsessions, and reopen dedup", async () => {
    const sid = "sess-live-caps";
    const env = await makeTempClaudeEnv(sid);
    await mkdir(env.subagentsDir, { recursive: true });
    await writeFile(
      env.sessionPath,
      `${j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Caps" } })}\n`,
    );

    // 1. Remote pane stays a strict no-op even on live parent updates.
    const remote = await openLiveClaudeSession({
      sessionId: sid,
      cwd: env.cwd,
      configDir: env.configDir,
      agentOverrides: { terminal_id: "hc:remote-host/t1", pane_id: "hc:remote-host/p1" },
    });
    try {
      await appendFile(
        env.sessionPath,
        `${[
          j({ type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu-c1", name: "Agent", input: { description: "C1" } }] } }),
          j({ type: "assistant", uuid: "a2", parentUuid: "a1", isSidechain: false, message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu-c2", name: "Agent", input: { description: "C2" } }] } }),
        ].join("\n")}\n`,
      );
      await writeFile(join(env.subagentsDir, "agent-ac1.meta.json"), j({ toolUseId: "tu-c1" }));
      await writeFile(
        join(env.subagentsDir, "agent-ac1.jsonl"),
        `${[
          j({ type: "user", uuid: "c1-u1", parentUuid: null, isSidechain: true, message: { role: "user", content: "one" } }),
          j({ type: "assistant", uuid: "c1-a1", parentUuid: "c1-u1", isSidechain: true, message: { id: "c1m1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "two" }] } }),
        ].join("\n")}\n`,
      );
      await writeFile(join(env.subagentsDir, "agent-ac2.meta.json"), j({ toolUseId: "tu-c2", finished: true }));
      await writeFile(
        join(env.subagentsDir, "agent-ac2.jsonl"),
        `${[
          j({ type: "user", uuid: "c2-u1", parentUuid: null, isSidechain: true, message: { role: "user", content: "recent task" } }),
          j({ type: "assistant", uuid: "c2-a1", parentUuid: "c2-u1", isSidechain: true, message: { id: "c2m1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "recent final conclusion" }] } }),
        ].join("\n")}\n`,
      );
      await remote.pushParentUpdate();
      await new Promise((r) => setTimeout(r, 80));
      expect(remote.events.filter((e) => e.type === "session.opened" && e.sessionId !== "claude-live")).toEqual([]);
    } finally {
      remote.session.close();
    }

    // 2. Local live caps: maxCount=1 keeps MOST RECENT (tu-c2) & omits earlier (tu-c1) with notice; maxItems=1 keeps final conclusion of tu-c2 with notice.
    const local = await openLiveClaudeSession({
      sessionId: sid,
      cwd: env.cwd,
      configDir: env.configDir,
      subsessionMaxCount: 1,
      subsessionMaxItems: 1,
    });
    try {
      expect(local.events.filter((e) => e.type === "session.opened" && e.sessionId !== "claude-live").map((e) => (e.type === "session.opened" ? e.sessionId : ""))).toEqual(["tu-c2"]);
      expect(local.events).toContainEqual(
        expect.objectContaining({
          type: "session.notice",
          notice: expect.objectContaining({
            id: "subagent-count-capped",
            description: expect.stringMatching(/most recent 1 sub-agents.*earlier sub-agents are omitted/i),
          }),
        }),
      );
      const c2Items = local.events.filter((e) => e.type === "timeline.item" && e.sessionId === "tu-c2");
      expect(c2Items.map((e) => (e.type === "timeline.item" ? e.item.type : ""))).toEqual(["notification", "assistant_message"]);
      expect(c2Items[0]?.type === "timeline.item" ? c2Items[0].item.id : "").toBe("tu-c2:truncated");
      expect(c2Items[1]?.type === "timeline.item" && c2Items[1].item.type === "assistant_message" ? c2Items[1].item.text : "").toBe("recent final conclusion");
    } finally {
      local.session.close();
    }

    // 3. Live provider routing writes ZERO bytes on a live-discovered subsession, and reopen preserves deterministic ID.
    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = env.configDir;
    const requests: Array<{ method: string }> = [];
    const agent = makeClaudeAgent(sid, env.cwd);
    const client: PaneBackendClient = {
      ping: async () => ({ type: "pong", version: "0.1.0", protocol: 1 }),
      integrationList: async () => ({ type: "integration_list", integrations: [] }),
      request: mockBackendRequest(async (method) => {
        requests.push({ method });
        if (method === "agent.list") return { type: "agents", agents: [agent] };
        if (method === "pane.list") return { type: "panes", panes: [] };
        if (method === "pane.process_info") {
          return { type: "pane_process_info", process_info: { pane_id: agent.pane_id, foreground_process_group_id: process.pid, tty: "/dev/pts/1", foreground_processes: [{ pid: process.pid, name: "claude", argv: ["claude"] }] } };
        }
        return { type: "ok" };
      }),
      subscribe: () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      dispose: () => {},
    };
    const provider = createMuxProvider(claudeAdapter, async () => "/tmp/live-sub.sock", { createClient: async () => client });
    const conn = await provider.connect({ versions: [1], capabilities: [...capabilitiesFor(claudeAdapter)] });
    const evs: ProviderEvent[] = [];
    conn.onEvent((e) => evs.push(e));
    try {
      const binding = bindingOf(agent, claudeAdapter);
      await conn.send({
        type: "session.open",
        requestId: "open-live-1",
        sessionId: "main-live",
        config: makeConfig(env.cwd),
        persistence: { version: 1, data: binding as unknown as Record<string, never> },
        history: "replay",
      });
      await waitFor(() => evs.some((e) => e.type === "session.opened" && e.sessionId === "tu-c1"));
      requests.length = 0;
      await conn.send({
        type: "session.prompt",
        sessionId: "tu-c1",
        prompt: { clientMessageId: "live-cm-1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "nope" }] } },
      });
      await conn.send({ type: "session.interrupt", requestId: "live-int-1", sessionId: "tu-c1" });
      await new Promise((r) => setTimeout(r, 30));
      expect(requests.filter((r) => ["pane.send_text", "pane.send_keys", "pane.guarded_send_keys", "pane.interrupt", "agent.prompt", "agent.start"].includes(r.method))).toEqual([]);
      expect(evs).toContainEqual(expect.objectContaining({ type: "session.prompt_result", sessionId: "tu-c1", clientMessageId: "live-cm-1" }));
      expect(evs).toContainEqual(expect.objectContaining({ type: "request.failed", requestId: "live-int-1" }));

      // Close & reopen main session: same deterministic IDs, no duplicates.
      await conn.send({ type: "session.close", requestId: "close-main-1", sessionId: "main-live" });
      await new Promise((r) => setTimeout(r, 20));
      evs.length = 0;
      await conn.send({
        type: "session.open",
        requestId: "open-live-2",
        sessionId: "main-live",
        config: makeConfig(env.cwd),
        persistence: { version: 1, data: binding as unknown as Record<string, never> },
        history: "replay",
      });
      await waitFor(() => evs.some((e) => e.type === "session.ready" && e.sessionId === "main-live"));
      const reopenedIds = evs.filter((e) => e.type === "session.opened" && e.sessionId !== "main-live").map((e) => (e.type === "session.opened" ? e.sessionId : ""));
      expect(reopenedIds).toEqual(["tu-c1", "tu-c2"]);
    } finally {
      await conn.close();
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
    }
  });

  it("never opens a nested grandchild under a resumed capabilities:[] leaf child, and isolates rebind final-flush from the new conversation", async () => {
    // 1. Leaf child completed Turn 1 (opened with capabilities: []). Resuming it in Turn 2 with a nested Agent spawn
    //    MUST NOT emit a grandchild session.opened with parentSessionId pointing to the capabilities:[] leaf!
    const sid1 = "sess-leaf-resume";
    const env1 = await makeTempClaudeEnv(sid1);
    await mkdir(env1.subagentsDir, { recursive: true });
    await writeFile(
      env1.sessionPath,
      `${[
        j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Run leaf" } }),
        j({ type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu-leaf", name: "Agent", input: { description: "Leaf" } }] } }),
        j({ type: "user", uuid: "r1", parentUuid: "a1", isSidechain: false, toolUseResult: { status: "completed", agentId: "aleaf" }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-leaf", content: "done" }] } }),
      ].join("\n")}\n`,
    );
    await writeFile(join(env1.subagentsDir, "agent-aleaf.meta.json"), j({ toolUseId: "tu-leaf", finished: true }));
    await writeFile(
      join(env1.subagentsDir, "agent-aleaf.jsonl"),
      `${[
        j({ type: "user", uuid: "l-u1", parentUuid: null, isSidechain: true, message: { role: "user", content: "leaf t1" } }),
        j({ type: "assistant", uuid: "l-a1", parentUuid: "l-u1", isSidechain: true, message: { id: "lm1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "leaf done" }] } }),
      ].join("\n")}\n`,
    );

    const { session, events, pushParentUpdate } = await openLiveClaudeSession({ sessionId: sid1, cwd: env1.cwd, configDir: env1.configDir });
    try {
      const leafOpen = events.find((e): e is Extract<ProviderEvent, { type: "session.opened" }> => e.type === "session.opened" && e.sessionId === "tu-leaf");
      expect(leafOpen?.capabilities).toEqual([]);

      // Trigger active parent turn so watcher arms, then resume leaf with a nested Agent spawn + depth-2 files.
      await appendFile(env1.sessionPath, `${j({ type: "user", uuid: "u2", parentUuid: "r1", isSidechain: false, message: { role: "user", content: "follow up" } })}\n`);
      await pushParentUpdate();

      await appendFile(
        join(env1.subagentsDir, "agent-aleaf.jsonl"),
        `${[
          j({ type: "user", uuid: "l-u2", parentUuid: "l-a1", isSidechain: true, message: { role: "user", content: "now spawn" } }),
          j({ type: "assistant", uuid: "l-a2", parentUuid: "l-u2", isSidechain: true, message: { id: "lm2", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu-bad-d2", name: "Agent", input: { description: "illegal nested" } }] } }),
        ].join("\n")}\n`,
      );
      await writeFile(join(env1.subagentsDir, "agent-abadd2.meta.json"), j({ toolUseId: "tu-bad-d2", parentAgentId: "aleaf", finished: true }));
      await writeFile(join(env1.subagentsDir, "agent-abadd2.jsonl"), `${j({ type: "user", uuid: "b-u1", parentUuid: null, isSidechain: true, message: { role: "user", content: "bad" } })}\n`);
      await writeFile(join(env1.subagentsDir, "agent-aleaf.meta.json"), j({ toolUseId: "tu-leaf", finished: false }));

      await waitFor(() => events.some((e) => e.type === "session.turn" && e.sessionId === "tu-leaf" && e.turnId === "tu-leaf:turn:2"));
      await new Promise((r) => setTimeout(r, 150));
      expect(events.some((e) => e.type === "session.opened" && e.sessionId === "tu-bad-d2")).toBe(false);

      // 2. Rebind race: trigger onParentRebind() while `tu-leaf` turn 2 is running, immediately feed a NEW conversation
      //    snapshot with its own child `tu-new`, and verify the old conversation's flush closes ONLY `tu-leaf` and leaves `tu-new` open!
      const sid2 = "sess-rebind-new";
      const env2 = await makeTempClaudeEnv(sid2, env1.cwd);
      await mkdir(env2.subagentsDir, { recursive: true });
      await writeFile(
        env2.sessionPath,
        `${[
          j({ type: "user", uuid: "n-u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "new conv" } }),
          j({ type: "assistant", uuid: "n-a1", parentUuid: "n-u1", isSidechain: false, message: { id: "nm1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu-new", name: "Agent", input: { description: "New conv child" } }] } }),
        ].join("\n")}\n`,
      );
      await writeFile(join(env2.subagentsDir, "agent-anew.meta.json"), j({ toolUseId: "tu-new", requestShape: "background" }));
      await writeFile(join(env2.subagentsDir, "agent-anew.jsonl"), `${j({ type: "user", uuid: "nc-u1", parentUuid: null, isSidechain: true, message: { role: "user", content: "new child task" } })}\n`);

      const newLocator = { path: env2.sessionPath, nativeSessionKey: sid2, pathContext: { home: env2.configDir, env: { CLAUDE_CONFIG_DIR: env2.configDir } } };
      const newReader = claudeAdapter.openTranscript(newLocator);
      const newSnap = await newReader.snapshot();
      newReader.close();

      session.subsessions.onParentRebind();
      // Immediately switch host/locator and push new conversation snapshot before old 250ms flush finishes.
      session.deps.host = { home: env2.configDir, env: { CLAUDE_CONFIG_DIR: env2.configDir } };
      session.state.locator = newLocator;
      session.state.snapshot = newSnap;
      session.subsessions.onParentSnapshot(newLocator, newSnap);

      await waitFor(() => events.some((e) => e.type === "session.opened" && e.sessionId === "tu-new"));
      await waitFor(() => events.some((e) => e.type === "session.closed" && e.sessionId === "tu-leaf"));
      await new Promise((r) => setTimeout(r, 320));
      // Old child closed, new conversation child MUST STILL BE OPEN (never closed by old flush)!
      expect(events.some((e) => e.type === "session.closed" && e.sessionId === "tu-new")).toBe(false);
    } finally {
      session.close();
    }
  });

  it("streams SubagentHandback full reply to completed without trailing end_turn, bounds live initial/oversized timelines, and cancels live running children on close (both orders)", async () => {
    // 1. Live SubagentHandback completion without trailing end_turn + live bounded initial timeline (head + middle notice + tail).
    const sid = "sess-live-handback-p12";
    const env = await makeTempClaudeEnv(sid);
    await writeFile(
      env.sessionPath,
      `${j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Delegate handback" } })}\n`,
    );

    const { session, events, pushParentUpdate } = await openLiveClaudeSession({
      sessionId: sid,
      cwd: env.cwd,
      configDir: env.configDir,
      subsessionMaxItems: 2,
      subsessionMaxBytes: 16_384,
    });

    try {
      const fullReport = `FULL HANDBACK CONCLUSION:\n${"R".repeat(5200)}`;
      await appendFile(
        env.sessionPath,
        `${[
          j({
            type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false,
            message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu-hb", name: "Agent", input: { subagent_type: "Explore", description: "Handback worker" } }] },
          }),
          j({
            type: "user", uuid: "r1", parentUuid: "a1", isSidechain: false,
            toolUseResult: { isAsync: true, status: "async_launched", agentId: "ahb1" },
            message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-hb", content: "Async launched" }] },
          }),
        ].join("\n")}\n`,
      );
      await pushParentUpdate();

      // Create subagent with 4 items ending in SubagentHandback (tool_use + tool_result, NO trailing end_turn assistant line!).
      await mkdir(env.subagentsDir, { recursive: true });
      await writeFile(
        join(env.subagentsDir, "agent-ahb1.meta.json"),
        j({ agentType: "Explore", description: "Handback worker", toolUseId: "tu-hb", spawnDepth: 1, requestShape: "background", finished: true }),
      );
      await writeFile(
        join(env.subagentsDir, "agent-ahb1.jsonl"),
        `${[
          j({ type: "user", uuid: "hb-u1", parentUuid: null, isSidechain: true, message: { role: "user", content: "Do full audit" } }),
          j({ type: "assistant", uuid: "hb-a1", parentUuid: "hb-u1", isSidechain: true, message: { id: "hbm1", role: "assistant", stop_reason: "tool_use", content: [{ type: "text", text: "middle 1" }] } }),
          j({ type: "assistant", uuid: "hb-a2", parentUuid: "hb-a1", isSidechain: true, message: { id: "hbm2", role: "assistant", stop_reason: "tool_use", content: [{ type: "text", text: "middle 2" }] } }),
          j({ type: "assistant", uuid: "hb-a3", parentUuid: "hb-a2", isSidechain: true, message: { id: "hbm3", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "hb-call-1", name: "SubagentHandback", input: { message: fullReport } }] } }),
          j({ type: "user", uuid: "hb-r3", parentUuid: "hb-a3", isSidechain: true, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "hb-call-1", content: "Your report is noted. It goes out unless you are told that it was not sent." }] } }),
        ].join("\n")}\n`,
      );
      await appendFile(
        env.sessionPath,
        `${j({ type: "user", uuid: "tn1", parentUuid: "r1", isSidechain: false, origin: { kind: "task-notification" }, turnOrigin: "task_notification", message: { role: "user", content: "<task-notification><task-id>ahb1</task-id><tool-use-id>tu-hb</tool-use-id><status>completed</status></task-notification>" } })}\n`,
      );
      await pushParentUpdate();

      // Must settle as "completed" (NOT stuck in "running" despite no trailing end_turn!), keeping head + middle notice + full 5200+ char handback conclusion.
      await waitFor(() => events.some((e) => e.type === "session.turn" && e.sessionId === "tu-hb" && e.state === "completed"));
      const hbItems = events
        .filter((e): e is Extract<ProviderEvent, { type: "timeline.item" }> => e.type === "timeline.item" && e.sessionId === "tu-hb")
        .map((e) => e.item);
      expect(hbItems.map((i) => i.type)).toEqual(["user_message", "notification", "assistant_message"]);
      expect(hbItems[0]?.type === "user_message" ? hbItems[0].text : "").toBe("Do full audit");
      expect(hbItems[1]?.id).toBe("tu-hb:truncated");
      expect(hbItems[2]?.type === "assistant_message" ? hbItems[2].text : "").toBe(fullReport);
      expect(hbItems.some((i) => i.type === "tool_call")).toBe(false);
    } finally {
      session.close();
    }

    // 2. P2-1 in LiveSubsessionRunner: BOTH close orders (child-first via provider session.close AND parent-first via session.close()).
    const sidClose = "sess-live-close-orders";
    const envClose = await makeTempClaudeEnv(sidClose);
    await mkdir(envClose.subagentsDir, { recursive: true });
    await writeFile(
      envClose.sessionPath,
      `${[
        j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Run two" } }),
        j({ type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu-live-run", name: "Agent", input: { description: "Still running" } }] } }),
        j({ type: "assistant", uuid: "a2", parentUuid: "a1", isSidechain: false, message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu-live-done", name: "Agent", input: { description: "Already done" } }] } }),
      ].join("\n")}\n`,
    );
    await writeFile(join(envClose.subagentsDir, "agent-alrun.meta.json"), j({ toolUseId: "tu-live-run", requestShape: "background" }));
    await writeFile(join(envClose.subagentsDir, "agent-alrun.jsonl"), `${j({ type: "user", uuid: "lr-u1", parentUuid: null, isSidechain: true, message: { role: "user", content: "working" } })}\n`);
    await writeFile(join(envClose.subagentsDir, "agent-aldone.meta.json"), j({ toolUseId: "tu-live-done", requestShape: "background", finished: true }));
    await writeFile(
      join(envClose.subagentsDir, "agent-aldone.jsonl"),
      `${[
        j({ type: "user", uuid: "ld-u1", parentUuid: null, isSidechain: true, message: { role: "user", content: "quick" } }),
        j({ type: "assistant", uuid: "ld-a1", parentUuid: "ld-u1", isSidechain: true, message: { id: "ldm1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } }),
      ].join("\n")}\n`,
    );

    // Order A: Child closed before parent via provider session.close (handleExternalClose).
    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = envClose.configDir;
    const agent = makeClaudeAgent(sidClose, envClose.cwd);
    const client: PaneBackendClient = {
      ping: async () => ({ type: "pong", version: "0.1.0", protocol: 1 }),
      integrationList: async () => ({ type: "integration_list", integrations: [] }),
      request: mockBackendRequest(async (method) => {
        if (method === "agent.list") return { type: "agents", agents: [agent] };
        if (method === "pane.list") return { type: "panes", panes: [] };
        if (method === "pane.process_info") {
          return { type: "pane_process_info", process_info: { pane_id: agent.pane_id, foreground_process_group_id: process.pid, tty: "/dev/pts/1", foreground_processes: [{ pid: process.pid, name: "claude", argv: ["claude"] }] } };
        }
        return { type: "ok" };
      }),
      subscribe: () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      dispose: () => {},
    };
    const provider = createMuxProvider(claudeAdapter, async () => "/tmp/live-close-a.sock", { createClient: async () => client });
    const conn = await provider.connect({ versions: [1], capabilities: [...capabilitiesFor(claudeAdapter)] });
    const evA: ProviderEvent[] = [];
    conn.onEvent((e) => evA.push(e));
    try {
      const binding = bindingOf(agent, claudeAdapter);
      await conn.send({
        type: "session.open",
        requestId: "open-ca",
        sessionId: "main-ca",
        config: makeConfig(envClose.cwd),
        persistence: { version: 1, data: binding as unknown as Record<string, never> },
        history: "replay",
      });
      await waitFor(() => evA.some((e) => e.type === "session.ready" && e.sessionId === "main-ca"));
      evA.length = 0;

      await conn.send({ type: "session.close", requestId: "close-r", sessionId: "tu-live-run" });
      await conn.send({ type: "session.close", requestId: "close-d", sessionId: "tu-live-done" });
      await waitFor(() => evA.some((e) => e.type === "request.completed" && e.requestId === "close-d"));

      const cancelIdx = evA.findIndex((e) => e.type === "session.turn" && e.sessionId === "tu-live-run" && e.state === "canceled");
      const closedIdx = evA.findIndex((e) => e.type === "session.closed" && e.sessionId === "tu-live-run");
      expect(cancelIdx).toBeGreaterThan(-1);
      expect(closedIdx).toBeGreaterThan(cancelIdx);
      expect(evA.filter((e) => e.type === "session.turn" && e.sessionId === "tu-live-done")).toEqual([]);
      expect(evA).toContainEqual(expect.objectContaining({ type: "session.closed", sessionId: "tu-live-done" }));
    } finally {
      await conn.close();
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
    }

    // Order B: Parent closed before child via MuxHarnessSession.close() -> LiveSubsessionRunner.close().
    const { session: sessB, events: evB } = await openLiveClaudeSession({
      sessionId: sidClose,
      cwd: envClose.cwd,
      configDir: envClose.configDir,
    });
    evB.length = 0;
    sessB.close();
    const cancelIdxB = evB.findIndex((e) => e.type === "session.turn" && e.sessionId === "tu-live-run" && e.state === "canceled");
    const closedIdxB = evB.findIndex((e) => e.type === "session.closed" && e.sessionId === "tu-live-run");
    expect(cancelIdxB).toBeGreaterThan(-1);
    expect(closedIdxB).toBeGreaterThan(cancelIdxB);
    expect(evB.filter((e) => e.type === "session.turn" && e.sessionId === "tu-live-done")).toEqual([]);
    expect(evB).toContainEqual(expect.objectContaining({ type: "session.closed", sessionId: "tu-live-done" }));
    for (const ev of evB) expect(() => ProviderEventSchema.parse(ev)).not.toThrow();
  });
});
