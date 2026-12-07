import { registerSocketRpcs } from "./support/socket-backend.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { harnesses, getHarness } from "../server/harness/registry.js";
import { createResolver } from "../server/harness/resolve.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { genericAdapter } from "../server/harness/generic/adapter.js";
import { type ManagementDeps } from "../server/rpc.js";
import { diagnosticsSchema, herdrDiagnosticsRpc, herdrOverviewRpc, type HerdrTarget } from "../shared/rpc.js";
import { herdrSettings, isHarnessEnabled, type HarnessSettingKey } from "../shared/settings.js";
import { encodeClaudeCwd } from "../server/harness/claude/paths.js";
import { FakeHerdr } from "./fake-herdr.js";

let fake: FakeHerdr;
let dir: string;
const stops: (() => void)[] = [];

beforeEach(async () => {
  fake = await FakeHerdr.create();
  dir = await mkdtemp(join(tmpdir(), "multi-agent-test-"));
});
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  await fake.close();
  await rm(dir, { recursive: true, force: true });
});

const noChats = {
  agents: {
    list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }),
  },
};

function makePane(id: string, cwd: string) {
  return {
    pane_id: id,
    terminal_id: `t-${id}`,
    workspace_id: "w1",
    tab_id: "tab1",
    focused: false,
    cwd,
    agent_status: "idle" as const,
    revision: 1,
  };
}

function makeAgent(id: string, kind: string | null, cwd: string, session: { source: string; agent: string; kind: "path" | "id"; value: string } | null) {
  return {
    terminal_id: `t-${id}`,
    name: null,
    agent: kind,
    agent_status: "idle" as const,
    workspace_id: "w1",
    tab_id: "tab1",
    pane_id: id,
    focused: false,
    cwd,
    agent_session: session,
    state_change_seq: 1,
    completion_seq: 0,
    revision: 1,
  };
}

describe("multi-agent registry & routing", () => {
  it("registers all 4 dedicated adapters ahead of genericAdapter", () => {
    expect(harnesses.map((adapter) => adapter.id)).toEqual(["pi", "claude", "codex", "agy", "generic"]);
    expect(getHarness("pi")).toBe(piAdapter);
    expect(getHarness("claude")).toBe(claudeAdapter);
    expect(getHarness("codex")).toBe(codexAdapter);
    expect(getHarness("agy")).toBe(agyAdapter);
    expect(getHarness("generic")).toBe(genericAdapter);
  });

  it("routes pi, claude, codex, agy to their dedicated adapters and unknown kinds to genericAdapter", () => {
    const resolver = createResolver(harnesses);
    expect(resolver.select("pi")).toBe(piAdapter);
    expect(resolver.select("claude")).toBe(claudeAdapter);
    expect(resolver.select("codex")).toBe(codexAdapter);
    expect(resolver.select("agy")).toBe(agyAdapter);
    expect(resolver.select("opencode")).toBe(genericAdapter);
    expect(resolver.select("aider")).toBe(genericAdapter);
    expect(resolver.select(null)).toBe(genericAdapter);
  });

  it.each([
    ["enablePi", "pi", piAdapter],
    ["enableClaude", "claude", claudeAdapter],
    ["enableCodex", "codex", codexAdapter],
    ["enableAgy", "agy", agyAdapter],
  ] as const)("falls back to genericAdapter when %s is false in a filtered resolver", (key: HarnessSettingKey, kind, dedicated) => {
    const settings = herdrSettings.schema.parse({ [key]: false });
    const enabled = harnesses.filter((adapter) => isHarnessEnabled(settings, adapter.settingKey));
    const resolver = createResolver(enabled);
    expect(resolver.select(kind)).toBe(genericAdapter);
    // Other dedicated adapters remain routed normally.
    for (const other of [piAdapter, claudeAdapter, codexAdapter, agyAdapter]) {
      if (other !== dedicated) {
        expect(resolver.select((other.nativeKinds as readonly string[])[0])).toBe(other);
      }
    }
  });
});

describe("multi-agent overview & diagnostics integration", () => {
  async function seedMixedFixtures() {
    const cwd = join(dir, "project");
    await mkdir(cwd, { recursive: true });

    // Pi fixture (kind: "path")
    const piDir = join(dir, "pi-agent");
    const piSessions = join(piDir, "sessions", "proj");
    await mkdir(piSessions, { recursive: true });
    const piFile = join(piSessions, "pi-1.jsonl");
    await writeFile(piFile, [
      JSON.stringify({ type: "session", version: 3, id: "pi-1", cwd, timestamp: "2026-11-12T10:00:00.000Z" }),
      JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-11-12T10:05:00.000Z", message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4" } }),
    ].join("\n") + "\n");

    // Claude fixture (kind: "id")
    const claudeDir = join(dir, "claude-config");
    const claudeProj = join(claudeDir, "projects", encodeClaudeCwd(cwd));
    await mkdir(claudeProj, { recursive: true });
    const claudeId = "11111111-1111-4111-8111-111111111111";
    await writeFile(join(claudeProj, `${claudeId}.jsonl`), [
      JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-11-12T10:10:00.000Z", sessionId: claudeId, cwd, message: { role: "user", content: "hi" } }),
      JSON.stringify({ type: "assistant", uuid: "a1", parentUuid: "u1", timestamp: "2026-11-12T10:11:00.000Z", sessionId: claudeId, cwd, message: { id: "msg_1", role: "assistant", model: "claude-opus-4-6", content: [{ type: "text", text: "ok" }] } }),
    ].join("\n") + "\n");

    // Codex fixture (kind: "id")
    const codexDir = join(dir, "codex-home");
    const codexDay = join(codexDir, "sessions", "2026", "11", "12");
    await mkdir(codexDay, { recursive: true });
    const codexId = "22222222-2222-4222-8222-222222222222";
    await writeFile(join(codexDay, `rollout-2026-11-12T10-20-00-${codexId}.jsonl`), [
      JSON.stringify({ timestamp: "2026-11-12T10:20:00.000Z", type: "session_meta", payload: { id: codexId, cwd } }),
      JSON.stringify({ timestamp: "2026-11-12T10:20:01.000Z", type: "turn_context", payload: { model: "gpt-5.3-codex" } }),
      JSON.stringify({ timestamp: "2026-11-12T10:21:00.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] } }),
    ].join("\n") + "\n");

    // Agy fixture (kind: "id")
    const agyDir = join(dir, "agy-data");
    const agyId = "33333333-3333-4333-8333-333333333333";
    const agyLogs = join(agyDir, "brain", agyId, ".system_generated", "logs");
    await mkdir(agyLogs, { recursive: true });
    await writeFile(join(agyLogs, "transcript_full.jsonl"), [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", source: "USER", timestamp: "2026-11-12T10:30:00.000Z", content: "hello agy" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", source: "MODEL", timestamp: "2026-11-12T10:31:00.000Z", model: "gemini-2.5-pro", status: "DONE", content: "hi" }),
    ].join("\n") + "\n");

    const env = {
      PATH: "/nonexistent",
      PI_CODING_AGENT_DIR: piDir,
      CLAUDE_CONFIG_DIR: claudeDir,
      CODEX_HOME: codexDir,
      AGY_DATA_DIR: agyDir,
      PASEO_HOME: join(dir, "paseo-home"),
    };

    fake.reply("workspace.list", { type: "workspace_list", workspaces: [{ workspace_id: "w1", number: 1, label: "proj", focused: true, agent_status: "idle" }] });
    fake.reply("tab.list", { type: "tab_list", tabs: [{ tab_id: "tab1", workspace_id: "w1", number: 1, label: "one", focused: true, agent_status: "idle" }] });
    fake.reply("pane.list", { type: "pane_list", panes: [
      makePane("p-pi", cwd),
      makePane("p-claude", cwd),
      makePane("p-codex", cwd),
      makePane("p-agy", cwd),
      makePane("p-unknown", cwd),
    ] });
    fake.reply("agent.list", { type: "agent_list", agents: [
      makeAgent("p-pi", "pi", cwd, { source: "herdr:pi", agent: "pi", kind: "path", value: piFile }),
      makeAgent("p-claude", "claude", cwd, { source: "herdr:claude", agent: "claude", kind: "id", value: claudeId }),
      makeAgent("p-codex", "codex", cwd, { source: "herdr:codex", agent: "codex", kind: "id", value: codexId }),
      makeAgent("p-agy", "agy", cwd, { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: agyId }),
      makeAgent("p-unknown", "opencode", cwd, null),
    ] });
    fake.handle("pane.process_info", (req, stream) => {
      const paneId = (req.params as { pane_id?: string }).pane_id ?? "p-pi";
      stream.end(JSON.stringify({
        id: req.id,
        result: { type: "pane_process_info", process_info: { pane_id: paneId, foreground_process_group_id: null, foreground_processes: [] } },
      }) + "\n");
    });

    return { env };
  }

  function setupRpcs(overrides: Partial<ManagementDeps> = {}) {
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const target: HerdrTarget = { socketPath: fake.socketPath, herdrSession: null, source: "default", autoStart: false, autoStartDisabledReason: null };
    const stop = registerSocketRpcs(
      { handle: ((contract: { name: string }, handler: (i: unknown, x: unknown) => Promise<unknown>) => { handlers.set(contract.name, handler); }) as never },
      {
        readTarget: async () => ({ target, piEnabled: true }),
        ensureReady: async (t) => ({ target: t, version: "0.9.5", autoStarted: false }),
        harnesses,
        homedir: () => dir,
        companionStatus: async () => ({ state: "current", path: join(dir, "pi-agent", "extensions", "paseo4herdr-pi-input.ts") }),
        ...overrides,
      },
    );
    stops.push(stop);
    return {
      overview: async () => herdrOverviewRpc.output.parse(await handlers.get("herdr.overview")!({}, { paseo: noChats })),
      diagnostics: async () => diagnosticsSchema.parse(await handlers.get("herdr.diagnostics")!({}, { paseo: noChats })),
    };
  }

  it("summarizes mixed pi/claude/codex/agy/unknown panes and reports unsafe paseoUsageGuard when config.json is absent", async () => {
    const { env } = await seedMixedFixtures();
    const { overview, diagnostics } = setupRpcs({ env });

    const ov = await overview();
    const rows = ov.workspaces[0]!.tabs[0]!.agents;
    const byPane = new Map(rows.map((r) => [r.paneId, r]));

    expect(byPane.get("p-pi")).toMatchObject({ kind: "pi", harness: "Pi", provider: "herdr-pi", canRestart: true, model: "anthropic/claude-sonnet-4" });
    expect(byPane.get("p-claude")).toMatchObject({ kind: "claude", harness: "Claude Code", provider: "herdr-claude", canRestart: true, model: "claude-opus-4-6" });
    expect(byPane.get("p-codex")).toMatchObject({ kind: "codex", harness: "Codex", provider: "herdr-codex", canRestart: true, model: "gpt-5.3-codex" });
    expect(byPane.get("p-agy")).toMatchObject({ kind: "agy", harness: "Antigravity", provider: "herdr-agy", canRestart: true, model: "gemini-2.5-pro" });
    expect(byPane.get("p-unknown")).toMatchObject({ kind: "opencode", harness: "Generic", provider: "herdr-generic", canRestart: false, model: null });

    expect(ov.enabledHarnesses).toEqual({ pi: true, claude: true, codex: true, agy: true, generic: true });
    expect(ov.paseoUsageGuard).toMatchObject({ usageEnabled: "default", safe: false });
    expect(ov.paseoUsageGuard?.warning).toContain('"enabled": false');

    const diag = await diagnostics();
    expect(diag.enabledHarnesses).toEqual({ pi: true, claude: true, codex: true, agy: true, generic: true });
    expect(diag.paseoUsageGuard).toMatchObject({
      configPath: "~/paseo-home/config.json",
      usageEnabled: "default",
      safe: false,
    });
    expect(diag.agents).toHaveLength(5);
  });

  it("reports safe paseoUsageGuard when daemon.usage.enabled is false and respects per-adapter enable toggles", async () => {
    const { env } = await seedMixedFixtures();
    await mkdir(env.PASEO_HOME, { recursive: true });
    await writeFile(join(env.PASEO_HOME, "config.json"), JSON.stringify({ daemon: { usage: { enabled: false } } }));

    const settings = herdrSettings.schema.parse({ enableClaude: false, enableAgy: false });
    const target: HerdrTarget = { socketPath: fake.socketPath, herdrSession: null, source: "default", autoStart: false, autoStartDisabledReason: null };
    const resolver = createResolver(harnesses);
    const { overview, diagnostics } = setupRpcs({
      env,
      resolver,
      readTarget: async () => ({
        target,
        piEnabled: settings.enablePi,
        enabled: (adapterId: string) => isHarnessEnabled(settings, resolver.byId(adapterId)?.settingKey),
      }),
    });

    const ov = await overview();
    const byPane = new Map(ov.workspaces[0]!.tabs[0]!.agents.map((r) => [r.paneId, r]));
    expect(byPane.get("p-pi")).toMatchObject({ provider: "herdr-pi", harness: "Pi" });
    expect(byPane.get("p-claude")).toMatchObject({ provider: null, harness: null, canRestart: false });
    expect(byPane.get("p-codex")).toMatchObject({ provider: "herdr-codex", harness: "Codex" });
    expect(byPane.get("p-agy")).toMatchObject({ provider: null, harness: null, canRestart: false });
    expect(byPane.get("p-unknown")).toMatchObject({ provider: "herdr-generic", harness: "Generic" });

    expect(ov.enabledHarnesses).toEqual({ pi: true, claude: false, codex: true, agy: false, generic: true });
    expect(ov.paseoUsageGuard).toEqual({ configPath: join(env.PASEO_HOME, "config.json"), usageEnabled: false, safe: true, warning: null });

    const diag = await diagnostics();
    expect(diag.paseoUsageGuard).toEqual({ configPath: "~/paseo-home/config.json", usageEnabled: false, safe: true, warning: null });
    expect(diag.enabledHarnesses).toEqual({ pi: true, claude: false, codex: true, agy: false, generic: true });
  });
});
