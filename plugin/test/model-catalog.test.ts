import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { ModelCache } from "../server/config.js";
import { stripSessionArgsFromArgv } from "../server/backend/session-ref.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { agyLaunchArgs, normalizeAgyModelConfig, parseAgyModelsOutput, readAgyCatalog } from "../server/harness/agy/models.js";
import { observeAgyEntries, parseAgyEntries } from "../server/harness/agy/transcript.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { buildClaudeCatalog, claudeLaunchArgs, readClaudeCatalog } from "../server/harness/claude/models.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { codexLaunchArgs, parseCodexConfigToml, parseCodexModelsCache, readCodexCatalog } from "../server/harness/codex/models.js";
import { parsePiLocalCatalog, piCatalogCacheKey, piLaunchArgs, readPiCatalog } from "../server/harness/pi/models.js";
import { createMuxProvider } from "../server/provider.js";
import { NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { makeFakeAdapter } from "./fake-harness.js";

const BASE_CONFIG: ProviderSessionConfig = {
  cwd: "/work",
  env: {},
  mcpServers: {},
  settings: {},
  persist: true,
};

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Antigravity model catalog & launch args", () => {
  const SAMPLE_AGY_MODELS = [
    "\r⠋ Fetching available models...\rgemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
    "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
    "gemini-4-neon-low\tGemini 4 Neon (Low)",
    "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
    "gemini-pro-orchestrator\tOrchestrator (Carbon)",
    "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
    "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
    "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
  ].join("\n");

  it("groups effort variants into base models with per-model thinking levels and preserves non-effort variants", () => {
    const parsed = parseAgyModelsOutput(SAMPLE_AGY_MODELS, { configuredModel: "Gemini 4 Neon (XHigh)" });
    expect(parsed).not.toBeNull();
    expect(parsed!.model).toBe("gemini-4-neon");
    expect(parsed!.thinkingLevel).toBe("xhigh");
    expect(parsed!.models).toEqual([
      expect.objectContaining({
        id: "gemini-4-neon",
        label: "Gemini 4 Neon",
        thinkingLevels: ["low", "medium", "high", "xhigh"],
        allowThinkingOff: false,
        defaultThinkingLevel: "xhigh",
        contextWindow: 1_000_000,
      }),
      expect.objectContaining({
        id: "gemini-pro-orchestrator-neon",
        label: "Orchestrator (Neon)",
        thinkingLevels: [],
        allowThinkingOff: false,
        contextWindow: 1_000_000,
      }),
      expect.objectContaining({
        id: "gemini-pro-orchestrator",
        label: "Orchestrator (Carbon)",
        thinkingLevels: [],
        allowThinkingOff: false,
        contextWindow: 1_000_000,
      }),
      expect.objectContaining({
        id: "claude-opus-5-5",
        label: "Claude Opus 5.5",
        thinkingLevels: ["low", "medium", "high"],
        allowThinkingOff: false,
        defaultThinkingLevel: "high",
        contextWindow: 200_000,
      }),
    ]);
  });

  it("reads settings.json default model and runs `agy models` via readAgyCatalog", async () => {
    const home = await makeTempDir("agy-models-");
    const agyDir = join(home, ".gemini", "antigravity-cli");
    await mkdir(agyDir, { recursive: true });
    await writeFile(join(agyDir, "settings.json"), JSON.stringify({ model: "claude-opus-5-5-medium" }));

    const config = await readAgyCatalog({
      host: { home, env: {} },
      execAgy: async (args) => {
        expect(args).toEqual(["models"]);
        return { stdout: SAMPLE_AGY_MODELS, stderr: "" };
      },
    });
    expect(config?.model).toBe("claude-opus-5-5");
    expect(config?.thinkingLevel).toBe("medium");
    expect(config?.models.find((m) => m.id === "claude-opus-5-5")?.defaultThinkingLevel).toBe("medium");
  });

  it("returns null gracefully when `agy models` fails or outputs nothing", async () => {
    const failed = await readAgyCatalog({
      execAgy: async () => {
        throw new Error("not signed in");
      },
    });
    expect(failed).toBeNull();
    expect(parseAgyModelsOutput("   \n\n")).toBeNull();
  });

  it("builds safe --model / --effort launch args and wires catalogRefresh on agyAdapter", () => {
    expect(agyLaunchArgs({ model: "gemini-4-neon", thinkingOption: "xhigh" })).toEqual([
      "--model",
      "gemini-4-neon",
      "--effort",
      "xhigh",
    ]);
    expect(agyLaunchArgs({ model: NATIVE_DEFAULT_MODEL, thinkingOption: "off" })).toEqual(["--effort", "none"]);
    expect(agyLaunchArgs({ model: "gemini-4-neon-high" })).toEqual(["--model", "gemini-4-neon", "--effort", "high"]);
    expect(agyLaunchArgs({ model: "gemini-4-neon-high", thinkingOption: "low" })).toEqual([
      "--model",
      "gemini-4-neon",
      "--effort",
      "low",
    ]);
    expect(agyLaunchArgs({ model: "--dangerously-skip-permissions", thinkingOption: "bogus" })).toEqual([]);
    expect(agyAdapter.catalogRefresh).toBe("on_demand");
    expect(agyAdapter.normalizeModelConfig).toBe(normalizeAgyModelConfig);
    expect(agyAdapter.launch!.args({ ...BASE_CONFIG, model: "gemini-4-neon", thinkingOption: "high" })).toEqual([
      "--model",
      "gemini-4-neon",
      "--effort",
      "high",
    ]);
  });

  it("matches normalized agy transcript observations to the grouped ModelCache entry without creating an ad-hoc duplicate (#438)", () => {
    const parsed = parseAgyModelsOutput(SAMPLE_AGY_MODELS);
    expect(parsed).not.toBeNull();
    const cache = new ModelCache();
    expect(cache.hasNativeDefaultModel()).toBe(true);
    cache.update(parsed!);
    expect(cache.hasNativeDefaultModel()).toBe(false);

    const observed = observeAgyEntries(
      parseAgyEntries([
        JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "hi" }),
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-high", content: "ok" }),
      ]),
    );
    expect(observed.model).toBe("gemini-4-neon");
    expect(observed.thinkingLevel).toBe("high");

    cache.observeRuntime(observed.model, observed.thinkingLevel);
    const catalog = cache.catalog();
    expect(catalog.models.some((m) => m.id === "gemini-4-neon-high")).toBe(false);
    const neon = catalog.models.find((m) => m.id === "gemini-4-neon");
    expect(neon?.thinkingOptions?.map((o) => o.id)).toEqual(["low", "medium", "high", "xhigh"]);
  });

  it("reports hasNativeDefaultModel() accurately for Claude default vs configured catalogs", () => {
    const defaultCache = new ModelCache();
    defaultCache.update(buildClaudeCatalog({}));
    expect(defaultCache.hasNativeDefaultModel()).toBe(true);

    const configuredCache = new ModelCache();
    configuredCache.update(buildClaudeCatalog({ configuredModel: "opus" }));
    expect(configuredCache.hasNativeDefaultModel()).toBe(false);
  });
});

describe("Codex model catalog & launch args", () => {
  it("parses root config.toml keys without picking up profile sections", () => {
    const toml = [
      '# root settings',
      'model = "gpt-6-astra"',
      'model_reasoning_effort = "high"',
      "",
      "[profiles.fast]",
      'model = "gpt-mini"',
      'model_reasoning_effort = "low"',
    ].join("\n");
    expect(parseCodexConfigToml(toml)).toEqual({ model: "gpt-6-astra", reasoningEffort: "high" });
  });

  it("parses models_cache.json, respects visibility/priority, and preserves a configured model missing from cache", async () => {
    const home = await makeTempDir("codex-models-");
    const codexDir = join(home, ".codex");
    await mkdir(codexDir, { recursive: true });
    await writeFile(
      join(codexDir, "config.toml"),
      'model = "gpt-6-astra"\nmodel_reasoning_effort = "high"\n',
    );
    await writeFile(
      join(codexDir, "models_cache.json"),
      JSON.stringify({
        models: [
          {
            slug: "gpt-6.1-terra",
            display_name: "GPT-6.1 Terra",
            description: "Visual model",
            visibility: "list",
            priority: 2,
            context_window: 500000,
            default_reasoning_level: "medium",
            supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }],
          },
          {
            slug: "gpt-hidden",
            display_name: "Hidden",
            visibility: "hide",
            priority: 0,
            supported_reasoning_levels: [{ effort: "low" }],
          },
          {
            slug: "gpt-6.2-sol",
            display_name: "GPT-6.2-Sol",
            description: "Fast coding model",
            visibility: "list",
            priority: 1,
            context_window: 272000,
            default_reasoning_level: "low",
            supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "xhigh" }, { effort: "ultra" }],
          },
        ],
      }),
    );

    const config = await readCodexCatalog({ host: { home, env: {} } });
    expect(config).not.toBeNull();
    expect(config!.model).toBe("gpt-6-astra");
    expect(config!.thinkingLevel).toBe("high");
    expect(config!.models.map((m) => m.id)).toEqual(["gpt-6-astra", "gpt-6.2-sol", "gpt-6.1-terra"]);
    expect(config!.models[1]).toMatchObject({
      id: "gpt-6.2-sol",
      label: "GPT-6.2-Sol",
      description: "Fast coding model",
      contextWindow: 272000,
      thinkingLevels: ["low", "medium", "xhigh", "ultra"],
      defaultThinkingLevel: "low",
      allowThinkingOff: false,
    });
  });

  it("ignores symlinked models_cache.json and returns null when empty", async () => {
    const home = await makeTempDir("codex-symlink-");
    const codexDir = join(home, ".codex");
    await mkdir(codexDir, { recursive: true });
    const target = join(home, "outside.json");
    await writeFile(target, JSON.stringify({ models: [{ slug: "gpt-evil", visibility: "list" }] }));
    await symlink(target, join(codexDir, "models_cache.json"));

    expect(await readCodexCatalog({ host: { home, env: {} } })).toBeNull();
    expect(parseCodexModelsCache("not json")).toBeNull();
  });

  it("builds safe --model / -c model_reasoning_effort launch args on codexAdapter", () => {
    expect(codexLaunchArgs({ model: "gpt-6.2-sol", thinkingOption: "xhigh" })).toEqual([
      "--model",
      "gpt-6.2-sol",
      "-c",
      "model_reasoning_effort=xhigh",
    ]);
    expect(codexLaunchArgs({ model: NATIVE_DEFAULT_MODEL, thinkingOption: "off" })).toEqual([
      "-c",
      "model_reasoning_effort=none",
    ]);
    expect(codexLaunchArgs({ model: "-evil", thinkingOption: "bad;rm" })).toEqual([]);
    expect(codexAdapter.launch!.args({ ...BASE_CONFIG, model: "gpt-6.2-sol", thinkingOption: "high" })).toEqual([
      "--model",
      "gpt-6.2-sol",
      "-c",
      "model_reasoning_effort=high",
    ]);
  });
});

describe("Claude Code model catalog & launch args", () => {
  it("provides Configured default + standard aliases with effort levels when no custom model is set", () => {
    const config = buildClaudeCatalog({});
    expect(config.model).toBe(NATIVE_DEFAULT_MODEL);
    expect(config.thinkingLevel).toBe("high");
    expect(config.models.map((m) => m.id)).toEqual([
      NATIVE_DEFAULT_MODEL,
      "sonnet",
      "opus",
      "haiku",
      "sonnet[1m]",
      "opus[1m]",
      "opusplan",
    ]);
    expect(config.models.find((m) => m.id === "haiku")?.thinkingLevels).toEqual(["low", "medium", "high"]);
    expect(config.models.find((m) => m.id === "opus[1m]")?.contextWindow).toBe(1_000_000);
  });

  it("reads custom model, effortLevel, and availableModels from ~/.claude/settings.json and env overrides", async () => {
    const home = await makeTempDir("claude-models-");
    const claudeDir = join(home, ".claude");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "settings.json"),
      JSON.stringify({
        model: "auto/minimax-m3.1-flash[1m]",
        effortLevel: "xhigh",
      }),
    );

    const fromSettings = await readClaudeCatalog({ host: { home, env: {} } });
    expect(fromSettings.model).toBe("auto/minimax-m3.1-flash[1m]");
    expect(fromSettings.thinkingLevel).toBe("xhigh");
    expect(fromSettings.models[0]).toMatchObject({
      id: "auto/minimax-m3.1-flash[1m]",
      contextWindow: 1_000_000,
      defaultThinkingLevel: "xhigh",
      allowThinkingOff: false,
    });

    const fromEnv = await readClaudeCatalog({
      host: { home, env: { ANTHROPIC_MODEL: "opus", CLAUDE_CODE_EFFORT_LEVEL: "max" } },
    });
    expect(fromEnv.model).toBe("opus");
    expect(fromEnv.thinkingLevel).toBe("max");
  });

  it("builds safe --model / --effort launch args including [1m] and slash model IDs", () => {
    expect(claudeLaunchArgs({ model: "auto/minimax-m3.1-flash[1m]", thinkingOption: "high" })).toEqual([
      "--model",
      "auto/minimax-m3.1-flash[1m]",
      "--effort",
      "high",
    ]);
    expect(claudeLaunchArgs({ model: NATIVE_DEFAULT_MODEL, thinkingOption: "medium" })).toEqual(["--effort", "medium"]);
    expect(claudeLaunchArgs({ model: "--bad", thinkingOption: "off" })).toEqual([]);
    expect(claudeAdapter.launch!.args({ ...BASE_CONFIG, model: "opus", thinkingOption: "max" })).toEqual([
      "--model",
      "opus",
      "--effort",
      "max",
    ]);
  });
});

describe("Provider catalog discovery, ModelCache formatting, and argv stripping", () => {
  it("formats allowThinkingOff=false models without an Off option and uses custom thinking labels", () => {
    const cache = new ModelCache();
    cache.update({
      model: "gemini-4-neon",
      thinkingLevel: "high",
      models: [
        {
          id: "gemini-4-neon",
          label: "Gemini 4 Neon",
          thinkingLevels: ["low", "medium", "high", "xhigh"],
          allowThinkingOff: false,
          thinkingLevelLabels: { low: "Low", medium: "Medium", high: "High", xhigh: "Extra" },
          defaultThinkingLevel: "high",
          contextWindow: 1_000_000,
        },
        {
          id: "gemini-pro-orchestrator",
          label: "Orchestrator",
          thinkingLevels: [],
          allowThinkingOff: false,
        },
      ],
    });
    expect(cache.catalog()).toEqual({
      modes: [],
      models: [
        {
          id: "gemini-4-neon",
          label: "Gemini 4 Neon",
          contextWindowMaxTokens: 1_000_000,
          isDefault: true,
          defaultThinkingOptionId: "high",
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra" },
          ],
        },
        {
          id: "gemini-pro-orchestrator",
          label: "Orchestrator",
        },
      ],
    });
  });

  it("populates provider catalog via adapter.readCatalog without any open session and deduplicates concurrent requests", async () => {
    let calls = 0;
    let resolveRead: ((value: ReturnType<typeof buildClaudeCatalog>) => void) | undefined;
    const adapter = {
      ...makeFakeAdapter(),
      catalogRefresh: "on_demand" as const,
      readCatalog: async () => {
        calls += 1;
        return new Promise<ReturnType<typeof buildClaudeCatalog>>((resolve) => {
          resolveRead = resolve;
        });
      },
    };
    const provider = createMuxProvider(adapter, async () => "/tmp/unused.sock");
    expect(provider.catalogRefresh).toBe("on_demand");

    const conn = await provider.connect({ versions: [1], capabilities: ["session.list", "session.persistence", "prompt.message"] });
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));

    await conn.send({ type: "catalog", requestId: "c1" });
    await conn.send({ type: "catalog", requestId: "c2" });
    await vi.waitFor(() => expect(calls).toBe(1));

    resolveRead!(buildClaudeCatalog({ configuredModel: "opus", configuredEffort: "high" }));
    await vi.waitFor(() =>
      expect(events.filter((e) => e.type === "catalog").length).toBe(2),
    );
    expect(calls).toBe(1);
    const cat = events.find((e) => e.type === "catalog" && e.requestId === "c1");
    expect(cat && cat.type === "catalog" ? cat.catalog.models.find((m) => m.id === "opus") : null).toMatchObject({
      id: "opus",
      isDefault: true,
      defaultThinkingOptionId: "high",
      thinkingOptions: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
        { id: "xhigh", label: "Extra" },
        { id: "max", label: "Max" },
      ],
    });
    await conn.close();
  });

  it("keys catalogInFlight by cwd so concurrent /a and /b requests run separately while same-cwd and undefined-cwd requests still coalesce", async () => {
    const calls: Array<{
      cwd: string | undefined;
      signal: AbortSignal | undefined;
      resolve: (value: ReturnType<typeof buildClaudeCatalog> | null) => void;
      reject: (reason?: unknown) => void;
    }> = [];
    const adapter = {
      ...makeFakeAdapter(),
      readCatalog: async (ctx?: { cwd?: string; signal?: AbortSignal }) =>
        new Promise<ReturnType<typeof buildClaudeCatalog> | null>((resolve, reject) => {
          calls.push({ cwd: ctx?.cwd, signal: ctx?.signal, resolve, reject });
        }),
    };
    const provider = createMuxProvider(adapter, async () => "/tmp/unused.sock");
    const conn = await provider.connect({
      versions: [1],
      capabilities: ["request.cancel", "session.list", "session.persistence", "prompt.message"],
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));

    // Concurrent requests: two for "/a", one for "/b", two with undefined cwd, and one with "".
    await conn.send({ type: "catalog", requestId: "a1", cwd: "/a" });
    await conn.send({ type: "catalog", requestId: "a2", cwd: "/a" });
    await conn.send({ type: "catalog", requestId: "b1", cwd: "/b" });
    await conn.send({ type: "catalog", requestId: "u1" });
    await conn.send({ type: "catalog", requestId: "u2" });
    await conn.send({ type: "catalog", requestId: "e1", cwd: "" });

    await vi.waitFor(() => expect(calls).toHaveLength(4));
    expect(calls.map((call) => call.cwd)).toEqual(["/a", "/b", undefined, ""]);

    // Canceling the empty-cwd flight aborts only that flight and leaves "/a", "/b", and undefined intact.
    await conn.send({ type: "request.cancel", requestId: "e1" });
    expect(calls[3]!.signal?.aborted).toBe(true);
    expect(calls[0]!.signal?.aborted).toBe(false);
    expect(calls[1]!.signal?.aborted).toBe(false);
    expect(calls[2]!.signal?.aborted).toBe(false);

    // Resolve each flight with its own distinct catalog; every caller must receive its own cwd's catalog.
    calls[0]!.resolve(buildClaudeCatalog({ configuredModel: "model-for-a", configuredEffort: "low" }));
    calls[1]!.resolve(buildClaudeCatalog({ configuredModel: "model-for-b", configuredEffort: "max" }));
    calls[2]!.resolve(buildClaudeCatalog({ configuredModel: "model-for-default", configuredEffort: "medium" }));

    await vi.waitFor(() => expect(events.filter((e) => e.type === "catalog")).toHaveLength(5));
    const defaultModelOf = (requestId: string) => {
      const event = events.find((e) => e.type === "catalog" && e.requestId === requestId);
      return event && event.type === "catalog" ? event.catalog.models.find((m) => m.isDefault)?.id : undefined;
    };
    expect(defaultModelOf("a1")).toBe("model-for-a");
    expect(defaultModelOf("a2")).toBe("model-for-a");
    expect(defaultModelOf("b1")).toBe("model-for-b");
    expect(defaultModelOf("u1")).toBe("model-for-default");
    expect(defaultModelOf("u2")).toBe("model-for-default");
    expect(events.some((e) => "requestId" in e && e.requestId === "e1")).toBe(false);

    await conn.close();
  });

  it("cleans up catalogInFlight map entry on readCatalog rejection so a subsequent request retries", async () => {
    let attempt = 0;
    const adapter = {
      ...makeFakeAdapter(),
      readCatalog: async (ctx?: { cwd?: string }) => {
        attempt += 1;
        if (attempt === 1) throw new Error(`transient read failure for ${ctx?.cwd}`);
        return buildClaudeCatalog({ configuredModel: "recovered-model", configuredEffort: "high" });
      },
    };
    const provider = createMuxProvider(adapter, async () => "/tmp/unused.sock");
    const conn = await provider.connect({
      versions: [1],
      capabilities: ["session.list", "session.persistence", "prompt.message"],
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));

    await conn.send({ type: "catalog", requestId: "fail-1", cwd: "/retry-dir" });
    await vi.waitFor(() => expect(events.some((e) => e.type === "catalog" && e.requestId === "fail-1")).toBe(true));
    expect(attempt).toBe(1);

    // Cache is still stale because the first read failed, so a second request for the same cwd must invoke readCatalog again.
    await conn.send({ type: "catalog", requestId: "ok-2", cwd: "/retry-dir" });
    await vi.waitFor(() => expect(events.some((e) => e.type === "catalog" && e.requestId === "ok-2")).toBe(true));
    expect(attempt).toBe(2);
    const second = events.find((e) => e.type === "catalog" && e.requestId === "ok-2");
    expect(second && second.type === "catalog" ? second.catalog.models.find((m) => m.isDefault)?.id : undefined).toBe(
      "recovered-model",
    );

    await conn.close();
  });

  it("strips overridden model/effort args on in-place reset without corrupting codex -c flags", () => {
    expect(
      stripSessionArgsFromArgv(
        "agy",
        ["agy", "--conversation", "abc", "--model", "gemini-4-neon", "--effort", "low", "--sandbox"],
        ["--model", "claude-opus-5-5", "--effort", "high"],
      ),
    ).toEqual(["--sandbox", "--model", "claude-opus-5-5", "--effort", "high"]);

    expect(
      stripSessionArgsFromArgv(
        "claude",
        ["claude", "--resume", "abc", "--model", "sonnet", "--effort", "low", "--dangerously-skip-permissions"],
        ["--model", "opus", "--effort", "max"],
      ),
    ).toEqual(["--dangerously-skip-permissions", "--model", "opus", "--effort", "max"]);

    expect(
      stripSessionArgsFromArgv(
        "codex",
        ["codex", "--model", "gpt-6-astra", "-c", "model_reasoning_effort=low", "-c", "sandbox_mode=workspace-write"],
        ["--model", "gpt-6.2-sol", "-c", "model_reasoning_effort=xhigh"],
      ),
    ).toEqual(["-c", "sandbox_mode=workspace-write", "--model", "gpt-6.2-sol", "-c", "model_reasoning_effort=xhigh"]);
  });

  it("discovers local Pi models and thinking levels from models.json, models-store.json, and settings.json", async () => {
    const parsed = parsePiLocalCatalog({
      settingsJson: { defaultProvider: "newapi", defaultModel: "deepseek-v4.1-flash", defaultThinkingLevel: "medium" },
      modelsJson: {
        providers: {
          newapi: {
            models: [
              {
                id: "deepseek-v4.1-flash",
                name: "DeepSeek V4.1 Flash",
                reasoning: true,
                contextWindow: 1_000_000,
              },
              {
                id: "plain-chat",
                name: "Plain Chat",
                reasoning: false,
              },
            ],
          },
        },
      },
      modelsStoreJson: {
        deepseek: {
          models: [
            {
              id: "deepseek-flash",
              name: "DeepSeek V4.1 Flash",
              provider: "deepseek",
              reasoning: true,
              thinkingLevelMap: { minimal: "1", low: "2", medium: "3", high: "4", xhigh: null, max: "5" },
              contextWindow: 1_000_000,
            },
          ],
        },
      },
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.model).toBe("newapi/deepseek-v4.1-flash");
    expect(parsed!.thinkingLevel).toBe("medium");
    expect(parsed!.models).toEqual([
      {
        id: "newapi/deepseek-v4.1-flash",
        label: "DeepSeek V4.1 Flash",
        provider: "newapi",
        thinkingLevels: ["minimal", "low", "medium", "high", "xhigh", "max"],
        thinkingLevelLabels: { minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra", max: "Max" },
        defaultThinkingLevel: "medium",
        contextWindow: 1_000_000,
      },
      {
        id: "newapi/plain-chat",
        label: "Plain Chat",
        provider: "newapi",
        thinkingLevels: [],
      },
      {
        id: "deepseek/deepseek-flash",
        label: "DeepSeek V4.1 Flash",
        provider: "deepseek",
        thinkingLevels: ["minimal", "low", "medium", "high", "max"],
        thinkingLevelLabels: { minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra", max: "Max" },
        defaultThinkingLevel: "medium",
        contextWindow: 1_000_000,
      },
    ]);
    expect(parsePiLocalCatalog({})).toBeNull();
    expect(piLaunchArgs({ model: "native-default", thinkingOption: "medium" })).toEqual(["--thinking", "medium"]);
    expect(piLaunchArgs({ model: "newapi/deepseek-v4.1-flash", thinkingOption: "high" })).toEqual([
      "--model",
      "newapi/deepseek-v4.1-flash",
      "--thinking",
      "high",
    ]);

    const tmp = await mkdtemp(join(tmpdir(), "paseo-mux-pi-catalog-"));
    try {
      const piDir = join(tmp, ".pi", "agent");
      await mkdir(piDir, { recursive: true });
      await writeFile(join(piDir, "settings.json"), JSON.stringify({ defaultThinkingLevel: "medium" }));
      await writeFile(
        join(piDir, "models.json"),
        JSON.stringify({
          providers: {
            newapi: { models: [{ id: "deepseek-v4.1-flash", name: "deepseek-v4.1-flash", reasoning: true }] },
          },
        }),
      );
      const keyBefore = await piCatalogCacheKey({ host: { home: tmp, env: {} } });
      const catalog = await readPiCatalog({ host: { home: tmp, env: {} } });
      expect(catalog?.models.map((m) => m.id)).toEqual(["newapi/deepseek-v4.1-flash"]);
      expect(catalog?.models[0]?.defaultThinkingLevel).toBe("medium");

      await writeFile(join(piDir, "settings.json"), JSON.stringify({ defaultThinkingLevel: "high" }));
      const keyAfter = await piCatalogCacheKey({ host: { home: tmp, env: {} } });
      expect(keyAfter).not.toBe(keyBefore);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("merges observed runtime models and thinking levels into ModelCache.catalog() without displacing default", () => {
    const cache = new ModelCache();
    expect(cache.observedKey()).toBeNull();
    expect(cache.observeRuntime("newapi/deepseek-v4.1-flash", "medium")).toBe(true);
    expect(cache.observeRuntime("newapi/deepseek-v4.1-flash", "medium")).toBe(false);
    expect(cache.observeRuntime("native-default", "high")).toBe(false);
    expect(cache.observedKey()).not.toBeNull();
    expect(cache.catalog()).toEqual({
      modes: [],
      models: [
        { id: "native-default", label: "Configured default", isDefault: true },
        {
          id: "newapi/deepseek-v4.1-flash",
          label: "deepseek-v4.1-flash",
          description: "newapi",
          thinkingOptions: [{ id: "medium", label: "Medium" }],
        },
      ],
    });

    // When a model exists in the static catalog without the observed thinking level, the level is appended without duplicating the model.
    cache.update({
      model: "newapi/deepseek-v4.1-flash",
      thinkingLevel: null,
      models: [{ id: "newapi/deepseek-v4.1-flash", label: "DeepSeek Flash", provider: "newapi", thinkingLevels: [] }],
    });
    const merged = cache.catalog();
    expect(merged.models).toHaveLength(1);
    expect(merged.models[0]).toMatchObject({
      id: "newapi/deepseek-v4.1-flash",
      label: "DeepSeek Flash",
      isDefault: true,
      thinkingOptions: [{ id: "medium", label: "Medium" }],
    });
  });
});
