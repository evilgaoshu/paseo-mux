import { createSocketProvider } from "./support/socket-backend.js";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderConnection, ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { bindingOf, persistenceOf } from "../server/binding.js";
import { MuxHarnessSession } from "../server/session.js";
import { capabilitiesFor } from "../server/session-types.js";
import { ModelCache } from "../server/config.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import type { HarnessAdapter, HarnessHostContext, TranscriptUsage } from "../server/harness/types.js";
import { observePiBranch, parsePiTranscript, piModelContextWindow } from "../server/harness/pi/transcript.js";
import { listPiCommands } from "../server/harness/pi/commands.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { FakeTranscript, makeFakeAdapter, FAKE_HARNESS_ID } from "./fake-harness.js";
import { FakeBackend, mockBackendRequest } from "./fake-backend.js";

const baseConfig: ProviderSessionConfig = {
  cwd: "/work",
  env: { PASEO_AGENT_ID: "agent-1" },
  mcpServers: {},
  settings: {},
  persist: true,
};

const connections: ProviderConnection[] = [];
const servers: FakeBackend[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const connection of connections.splice(0)) await connection.close();
  for (const server of servers.splice(0)) await server.close();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "term-1",
    pane_id: "pane-1",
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
    workspace_id: "w1",
    tab_id: "t1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 0,
    completion_seq: null,
    revision: 0,
    ...overrides,
  };
}

function withUsage(adapter: HarnessAdapter, getUsage: () => TranscriptUsage | undefined): HarnessAdapter {
  return {
    ...adapter,
    openTranscript(locator) {
      const reader = adapter.openTranscript(locator);
      return {
        ...reader,
        async snapshot(signal) {
          const snap = await reader.snapshot(signal);
          const usage = getUsage();
          return usage ? { ...snap, usage } : snap;
        },
      };
    },
  };
}

describe("session.usage, session.metrics, read-only session.config, and prompt.command", () => {
  it("emits deduped session.usage, negotiated session.metrics, read-only session.config, and session.commands on open and updates", async () => {
    const fake = await FakeBackend.create();
    servers.push(fake);
    const agent = makeAgent();
    fake.reply("agent.list", { type: "agent_list", agents: [agent] });
    fake.reply("pane.process_info", {
      type: "pane_process_info",
      process_info: {
        pane_id: "pane-1",
        foreground_process_group_id: 77,
        tty: "/dev/pts/fake",
        foreground_processes: [{ pid: 77, name: "fake" }],
      },
    });

    const transcript = new FakeTranscript();
    transcript.model = "google/gemini-4-neon-high";
    transcript.thinkingLevel = "high";
    const currentUsage: TranscriptUsage | undefined = {
      inputTokens: 5865,
      cachedInputTokens: 114633,
      outputTokens: 1200,
      contextWindowUsedTokens: 120498,
      contextWindowMaxTokens: 1_000_000,
    };
    transcript.set([{ id: "a1", kind: "assistant", text: "Hello" }]);

    const submitted: string[] = [];
    const baseAdapter = withUsage(makeFakeAdapter(transcript), () => currentUsage);
    const adapter: HarnessAdapter = {
      ...baseAdapter,
      listCommands: async () => [
        { name: "/plan", description: "Enter planning mode", argumentHint: "[topic]", kind: "command" },
        { name: "compact", description: "Compact context", kind: "command" },
        { name: "plan", description: "Duplicate ignored", kind: "command" },
      ],
      submitPrompt: async (_target, text) => {
        submitted.push(text);
        return { type: "accepted" };
      },
    };

    expect(capabilitiesFor(adapter)).toEqual(
      expect.arrayContaining(["session.metrics", "prompt.command"]),
    );

    const provider = createSocketProvider(adapter, async () => fake.socketPath);
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["session.list", "session.persistence", "prompt.message", "prompt.command", "session.metrics"],
    });
    connections.push(connection);
    expect(connection.capabilities).toEqual(expect.arrayContaining(["prompt.command", "session.metrics"]));

    const rawEvents: Array<Record<string, unknown>> = [];
    connection.onEvent((event: ProviderEvent) => rawEvents.push(event as unknown as Record<string, unknown>));

    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "s1",
      history: "replay",
      config: baseConfig,
      persistence: persistenceOf(bindingOf(agent, adapter)),
    });
    await vi.waitFor(() => {
      expect(rawEvents.some((e) => e.type === "session.ready")).toBe(true);
      expect(rawEvents.some((e) => e.type === "session.usage")).toBe(true);
      expect(rawEvents.some((e) => e.type === "session.metrics")).toBe(true);
    });

    // Verify session.usage
    const usageEvents = rawEvents.filter((e) => e.type === "session.usage");
    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0]).toMatchObject({
      type: "session.usage",
      sessionId: "s1",
      usage: {
        inputTokens: 5865,
        cachedInputTokens: 114633,
        outputTokens: 1200,
        contextWindowUsedTokens: 120498,
        contextWindowMaxTokens: 1_000_000,
      },
    });

    // Verify session.metrics (Model, Thinking, Context)
    const metricsEvents = rawEvents.filter((e) => e.type === "session.metrics");
    expect(metricsEvents).toHaveLength(1);
    expect(metricsEvents[0]).toMatchObject({
      type: "session.metrics",
      sessionId: "s1",
      metrics: [
        { label: "Model", value: "gemini-4-neon-high" },
        { label: "Thinking", value: "high" },
        { label: "Context", value: "120k / 1M (12%)", tone: "default" },
      ],
    });

    // Verify read-only session.config populated for runtimeInfo
    const configEvents = rawEvents.filter((e) => e.type === "session.config");
    expect(configEvents).toHaveLength(1);
    expect(configEvents[0]).toMatchObject({
      type: "session.config",
      config: { model: "google/gemini-4-neon-high", thinkingOption: "high" },
    });

    // Verify session.commands (deduped, stripped leading slash)
    const cmdEvents = rawEvents.filter((e) => e.type === "session.commands");
    expect(cmdEvents).toHaveLength(1);
    expect(cmdEvents[0]).toMatchObject({
      type: "session.commands",
      commands: [
        { name: "plan", description: "Enter planning mode", argumentHint: "[topic]", kind: "command" },
        { name: "compact", description: "Compact context", kind: "command" },
      ],
    });

    // Submit a slash command prompt (`prompt.input.type === "command"`)
    await connection.send({
      type: "session.prompt",
      sessionId: "s1",
      prompt: {
        clientMessageId: "cmd-1",
        delivery: "auto",
        input: { type: "command", name: "plan", arguments: "add tests" },
      },
    });
    await vi.waitFor(() => expect(submitted).toEqual(["/plan add tests"]));
  });

  it("omits session.metrics when host does not negotiate session.metrics and falls back to ModelCache contextWindow", async () => {
    const transcript = new FakeTranscript();
    transcript.model = "custom/big-model";
    const usage: TranscriptUsage = { inputTokens: 1000, outputTokens: 200, contextWindowUsedTokens: 50_000 };
    transcript.set([{ id: "a1", kind: "assistant", text: "Hi" }]);

    const modelCache = new ModelCache();
    modelCache.update({
      model: "custom/big-model",
      thinkingLevel: null,
      models: [{ id: "custom/big-model", label: "Big", provider: "custom", thinkingLevels: [], contextWindow: 256_000 }],
    });

    const events: ProviderEvent[] = [];
    const adapter = withUsage(makeFakeAdapter(transcript), () => usage);
    const agent = makeAgent();
    const session = new MuxHarnessSession("s-cache", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: { pane_id: "pane-1", foreground_process_group_id: 77, tty: "/dev/pts/fake", foreground_processes: [{ pid: 77, name: "fake" }] },
          };
        }
        return {};
      }),
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (e) => events.push(e),
      modelCache,
      negotiatedCapabilities: ["prompt.message", "session.list", "session.persistence"],
    });
    try {
      await session.open(baseConfig, "skip");
      await vi.waitFor(() => expect(events.some((e) => e.type === "session.usage")).toBe(true));
      const usageEvent = events.find((e) => e.type === "session.usage");
      expect(usageEvent).toMatchObject({
        type: "session.usage",
        usage: { inputTokens: 1000, outputTokens: 200, contextWindowUsedTokens: 50_000, contextWindowMaxTokens: 256_000 },
      });
      expect(events.some((e) => (e as { type: string }).type === "session.metrics")).toBe(false);
    } finally {
      session.close();
    }
  });

  it("forwards injected deps.host to adapter.listCommands instead of os.homedir()/process.env", async () => {
    const customHost: HarnessHostContext = {
      home: "/sandbox/custom-commands-home",
      env: { CLAUDE_CONFIG_DIR: "/sandbox/custom-claude", PASEO_TEST_HOST: "commands-injected" },
    };
    const listCommands = vi.fn(async ({ cwd, host }: { cwd: string; host?: HarnessHostContext }) => [
      { name: "deploy", description: `Deploy from ${host?.home ?? "missing"} (${cwd})`, kind: "command" as const },
    ]);
    const transcript = new FakeTranscript();
    const adapter: HarnessAdapter = { ...makeFakeAdapter(transcript), listCommands };
    const agent = makeAgent();
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s-cmd-host", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: { pane_id: "pane-1", foreground_process_group_id: 77, tty: "/dev/pts/fake", foreground_processes: [{ pid: 77, name: "fake" }] },
          };
        }
        return {};
      }),
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (e) => events.push(e),
      host: customHost,
    });
    try {
      await session.open(baseConfig, "skip");
      expect(listCommands).toHaveBeenCalledTimes(1);
      const callArg = listCommands.mock.calls[0]?.[0];
      expect(callArg?.cwd).toBe("/work");
      expect(callArg?.host).toBe(customHost);
      expect(callArg?.host?.home).not.toBe(homedir());
      expect(callArg?.host?.env).not.toBe(process.env);
      expect(events.find((e) => e.type === "session.commands")).toMatchObject({
        type: "session.commands",
        commands: [{ name: "deploy", description: "Deploy from /sandbox/custom-commands-home (/work)", kind: "command" }],
      });
    } finally {
      session.close();
    }
  });

  it("falls back to os.homedir() and process.env for adapter.listCommands when deps.host is omitted", async () => {
    const listCommands = vi.fn(async (_ctx: { cwd: string; host?: HarnessHostContext }) => [
      { name: "compact", description: "Compact context", kind: "command" as const },
    ]);
    const transcript = new FakeTranscript();
    const adapter: HarnessAdapter = { ...makeFakeAdapter(transcript), listCommands };
    const agent = makeAgent();
    const session = new MuxHarnessSession("s-cmd-default-host", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: { pane_id: "pane-1", foreground_process_group_id: 77, tty: "/dev/pts/fake", foreground_processes: [{ pid: 77, name: "fake" }] },
          };
        }
        return {};
      }),
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: () => {},
    });
    try {
      await session.open(baseConfig, "skip");
      expect(listCommands).toHaveBeenCalledTimes(1);
      expect(listCommands.mock.calls[0]?.[0]).toEqual({
        cwd: "/work",
        host: { home: homedir(), env: process.env },
      });
    } finally {
      session.close();
    }
  });
});

describe("Pi adapter usage & commands", () => {
  it("computes latest-turn contextWindowUsedTokens, model contextWindowMaxTokens, and totalCostUsd without breaking PiUsageEstimate", () => {
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "s-pi-1", timestamp: "2026-12-06T00:00:00.000Z", cwd: "/work" }),
      JSON.stringify({ type: "model_change", id: "e1", parentId: null, timestamp: "2026-12-06T00:00:01.000Z", provider: "anthropic", modelId: "claude-opus-4-6" }),
      JSON.stringify({
        type: "message", id: "e2", parentId: "e1", timestamp: "2026-12-06T00:00:02.000Z",
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Turn 1" }], usage: { input: 1000, output: 100, cacheRead: 2000, cacheWrite: 500, cost: { total: 0.05 } } },
      }),
      JSON.stringify({
        type: "message", id: "e3", parentId: "e2", timestamp: "2026-12-06T00:00:05.000Z",
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Turn 2" }], usage: { input: 1500, output: 200, cacheRead: 10000, cacheWrite: 1000, cost: { total: 0.12 } } },
      }),
    ];
    const parsed = parsePiTranscript(lines)!;
    const obs = observePiBranch(parsed.entries);
    expect(obs.usage).toEqual({
      input: 2500, output: 300, cacheRead: 12000, cacheWrite: 1500, lastCacheWriteAt: "2026-12-06T00:00:05.000Z",
    });
    expect(obs.transcriptUsage).toEqual({
      inputTokens: 4000,
      cachedInputTokens: 12000,
      outputTokens: 300,
      totalCostUsd: 0.17,
      contextWindowUsedTokens: 12500,
      contextWindowMaxTokens: 200_000,
      contextWindowMaxInferred: true,
    });

    // A compaction makes the last reply's size stale; Pi itself reports it as unknown until the next reply.
    const compacted = [
      ...lines,
      JSON.stringify({ type: "compaction", id: "e4", parentId: "e3", timestamp: "2026-12-06T00:00:06.000Z", summary: "s", firstKeptEntryId: "e3", tokensBefore: 12700 }),
    ];
    const afterCompaction = observePiBranch(parsePiTranscript(compacted)!.entries).transcriptUsage;
    expect(afterCompaction).toMatchObject({ inputTokens: 4000, contextWindowMaxTokens: 200_000 });
    expect(afterCompaction).not.toHaveProperty("contextWindowUsedTokens");
    expect(piModelContextWindow("anthropic/claude-opus-4-6[1m]")).toBe(1_000_000);
    expect(piModelContextWindow("anthropic/claude-opus-5-5")).toBe(1_000_000);
    expect(piModelContextWindow("google/gemini-2.5-pro")).toBe(1_000_000);
    expect(piModelContextWindow("openai/gpt-5.4")).toBe(400_000);
  });

  it("discovers Pi built-in commands, local prompts, and skills while ignoring symlinks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-cmds-"));
    tempDirs.push(dir);
    const agentDir = join(dir, "agent");
    const cwd = join(dir, "project");
    await mkdir(join(agentDir, "prompts", "ops"), { recursive: true });
    await mkdir(join(agentDir, "skills", "global-skill"), { recursive: true });
    await mkdir(join(cwd, ".pi", "skills", "local-skill"), { recursive: true });
    await writeFile(join(agentDir, "prompts", "ops", "deploy.md"), "---\ndescription: Deploy service\nargument-hint: <env>\n---\nBody");
    await writeFile(join(agentDir, "skills", "global-skill", "SKILL.md"), "---\nname: global-skill\ndescription: Global helper\n---\nInstructions");
    await writeFile(join(cwd, ".pi", "skills", "local-skill", "SKILL.md"), "---\nname: local-skill\ndescription: Project helper\n---\nInstructions");
    await writeFile(join(dir, "secret.md"), "---\ndescription: Should be skipped\n---\nSecret");
    await symlink(join(dir, "secret.md"), join(agentDir, "prompts", "leak.md"));

    expect(typeof piAdapter.listCommands).toBe("function");
    const commands = await listPiCommands({ cwd, host: { home: dir, env: { PI_CODING_AGENT_DIR: agentDir } } });
    const byName = new Map(commands.map((c) => [c.name, c]));
    expect(byName.get("compact")).toMatchObject({ kind: "command" });
    expect(byName.get("ops:deploy")).toEqual({ name: "ops:deploy", description: "Deploy service", argumentHint: "<env>", kind: "command", effect: "turn" });
    expect(byName.get("skill:global-skill")).toEqual({ name: "skill:global-skill", description: "Global helper", kind: "skill", effect: "turn" });
    expect(byName.get("skill:local-skill")).toEqual({ name: "skill:local-skill", description: "Project helper", kind: "skill", effect: "turn" });
    expect(byName.has("leak")).toBe(false);
  });
});
