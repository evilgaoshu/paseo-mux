/**
 * End-to-end gate (issue #180, stage 1.2): cold-start model & thinking-level catalog discovery over a real,
 * isolated `paseo daemon` with zero active sessions.
 *
 * Pre-seeds minimal, sanitized real-structure config files in the sandbox HOME (Codex `models_cache.json` +
 * `config.toml`, Claude `settings.json`, Antigravity `settings.json` + stubbed `agy` binary on sandbox PATH),
 * starts an isolated daemon with zero LLM calls and zero active sessions, and asserts `mux-codex`, `mux-claude`,
 * and `mux-agy` all expose non-empty models and thinking options through the real Paseo daemon protocol.
 *
 * Skips when `paseo` or `tmux` is missing, unless `PASEO_MUX_E2E_REQUIRED=1` (CI), which turns a skip into a failure.
 */
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createHostClient } from "@getpaseo/client/node";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { AgentModelDefinition } from "@getpaseo/protocol/agent-types";
import type { z, ZodType } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { muxOverviewRpc } from "../shared/rpc.js";
import {
  assertDaemonLogClean,
  assertPluginLogsClean,
  auditDaemonLogFiles,
  formatLogViolations,
} from "./support/e2e-log-gate.js";
import {
  writeIsolatedDaemonConfig,
  writeRexUnreachableStub,
  writeUnavailableAgentCliStubs,
} from "./support/e2e-sandbox.js";

const execFileAsync = promisify(execFile);

type DaemonClient = ReturnType<typeof createHostClient>;

const PLUGIN_ID = "paseo-mux";
const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SETTINGS_ID = "mux-connection";

function hasBinary(bin: string, args: string[]): boolean {
  const res = spawnSync(bin, args, { stdio: "ignore", timeout: 10_000 });
  return res.error === undefined && res.status === 0;
}

const hasPaseo = hasBinary("paseo", ["--version"]);
const hasTmux = hasBinary("tmux", ["-V"]);
const required = process.env.PASEO_MUX_E2E_REQUIRED === "1";
const runnable = hasPaseo && hasTmux;

if (!runnable && required) {
  throw new Error(`PASEO_MUX_E2E_REQUIRED=1 but ${hasPaseo ? "" : "paseo "}${hasTmux ? "" : "tmux "}is missing from PATH`);
}

/** Env prefixes and names that could point the daemon or plugin at the user's real state or override sandboxed models. */
const LEAKY_ENV_PREFIXES = ["PASEO_", "HC_", "HERDR_", "REX_", "TMUX", "ANTIGRAVITY_", "CLAUDE_CODE_"];
const LEAKY_ENV_NAMES = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "PI_CODING_AGENT_DIR",
  "AGY_DATA_DIR",
  "ANTHROPIC_MODEL",
];

function sandboxEnv(root: string, paseoHome: string, socket: string, binDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (LEAKY_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)) || LEAKY_ENV_NAMES.includes(key)) continue;
    if (key === "VITEST" || key.startsWith("VITEST_") || key === "NODE_ENV") continue;
    env[key] = value;
  }
  const currentPath = env.PATH ?? "";
  return {
    ...env,
    // Prepend the sandbox bin dir so the stubbed `agy` CLI always wins over any host install and works on Linux CI.
    PATH: currentPath ? `${binDir}${delimiter}${currentPath}` : binDir,
    PASEO_HOME: paseoHome,
    PASEO_LISTEN: socket,
    PASEO_RELAY_ENABLED: "false",
    HOME: join(root, "home"),
    XDG_RUNTIME_DIR: join(root, "xdg", "run"),
    XDG_STATE_HOME: join(root, "xdg", "state"),
    XDG_CONFIG_HOME: join(root, "xdg", "config"),
    XDG_DATA_HOME: join(root, "xdg", "data"),
    XDG_CACHE_HOME: join(root, "xdg", "cache"),
    // tmux puts its socket at $TMUX_TMPDIR/tmux-<uid>/default; the root is short so it stays under macOS's 104-byte cap.
    TMUX_TMPDIR: root,
    HC_SOCKET: join(root, "xdg", "run", "herdr-core", "e2e.sock"),
  };
}

async function waitFor<T>(label: string, probe: () => Promise<T | undefined> | T | undefined, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ""}`);
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Pre-seed minimal, sanitized real-structure model catalogs for Codex, Claude Code, and Antigravity inside the sandbox. */
async function seedSandboxCatalogs(homeDir: string, binDir: string): Promise<void> {
  // 1. Codex: `~/.codex/config.toml` + `~/.codex/models_cache.json`
  const codexDir = join(homeDir, ".codex");
  await mkdir(codexDir, { recursive: true });
  await writeFile(
    join(codexDir, "config.toml"),
    [
      "# Sanitized E2E fixture (no credentials or user info)",
      'model = "gpt-5.4-codex"',
      'model_reasoning_effort = "high"',
      "",
      "[profiles.fast]",
      'model = "gpt-5-mini"',
      'model_reasoning_effort = "low"',
      "",
    ].join("\n"),
  );
  await writeFile(
    join(codexDir, "models_cache.json"),
    `${JSON.stringify(
      {
        models: [
          {
            slug: "gpt-5.3-codex",
            display_name: "GPT-5.3 Codex",
            description: "Balanced coding model",
            visibility: "list",
            priority: 2,
            context_window: 400_000,
            default_reasoning_level: "medium",
            supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }],
          },
          {
            slug: "gpt-hidden-internal",
            display_name: "Hidden Internal",
            visibility: "hide",
            priority: 0,
            supported_reasoning_levels: [{ effort: "low" }],
          },
          {
            slug: "gpt-5.4-codex",
            display_name: "GPT-5.4 Codex",
            description: "Flagship coding model",
            visibility: "list",
            priority: 1,
            context_window: 272_000,
            default_reasoning_level: "medium",
            supported_reasoning_levels: [
              { effort: "low" },
              { effort: "medium" },
              { effort: "high" },
              { effort: "xhigh" },
            ],
          },
        ],
      },
      null,
      2,
    )}\n`,
  );

  // 2. Claude Code: `~/.claude/settings.json`
  const claudeDir = join(homeDir, ".claude");
  await mkdir(claudeDir, { recursive: true });
  await writeFile(
    join(claudeDir, "settings.json"),
    `${JSON.stringify(
      {
        model: "claude-custom-e2e[1m]",
        effortLevel: "xhigh",
        availableModels: ["sonnet", "opus[1m]", "haiku"],
      },
      null,
      2,
    )}\n`,
  );

  // 3. Antigravity (`agy`): `~/.gemini/antigravity-cli/settings.json` + stubbed `agy` CLI on sandbox PATH
  const agyDir = join(homeDir, ".gemini", "antigravity-cli");
  await mkdir(agyDir, { recursive: true });
  await writeFile(
    join(agyDir, "settings.json"),
    `${JSON.stringify({ model: "claude-opus-5-5-medium" }, null, 2)}\n`,
  );

  const agyStubPath = join(binDir, "agy");
  await writeFile(
    agyStubPath,
    [
      "#!/bin/sh",
      'if [ "$1" = "models" ]; then',
      "  printf '\\rFetching available models...\\rgemini-4-neon-high\\tGemini 4 Neon (High)\\n'",
      "  printf 'gemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)\\n'",
      "  printf 'gemini-4-neon-medium\\tGemini 4 Neon (Medium)\\n'",
      "  printf 'gemini-4-neon-low\\tGemini 4 Neon (Low)\\n'",
      "  printf 'gemini-pro-orchestrator\\tOrchestrator (Carbon)\\n'",
      "  printf 'claude-opus-5-5-low\\tClaude Opus 5.5 (Low)\\n'",
      "  printf 'claude-opus-5-5-medium\\tClaude Opus 5.5 (Medium)\\n'",
      "  printf 'claude-opus-5-5-high\\tClaude Opus 5.5 (High)\\n'",
      "  exit 0",
      "fi",
      'if [ "$1" = "--version" ]; then',
      "  printf '0.0.0-e2e-stub\\n'",
      "  exit 0",
      "fi",
      "exit 1",
      "",
    ].join("\n"),
  );
  await chmod(agyStubPath, 0o755);
}

function thinkingPairs(model: AgentModelDefinition | undefined): Array<{ id: string; label: string }> {
  return (model?.thinkingOptions ?? []).map((opt) => ({ id: opt.id, label: opt.label }));
}

describe.skipIf(!runnable)("paseo daemon cold-start model & thinking catalog E2E (issue #180, stage 1.2)", () => {
  let root: string;
  let paseoHome: string;
  let socket: string;
  let workDir: string;
  let env: NodeJS.ProcessEnv;
  let daemon: ChildProcess | undefined;
  let daemonLog: string;
  let client: DaemonClient;

  const invoke = (method: string, input: unknown) => client.invokePluginRpc(PLUGIN_ID, method, input);
  const call = async <I extends ZodType, O extends ZodType>(contract: PluginRpcContract<I, O>, input: z.input<I>): Promise<z.output<O>> =>
    contract.output.parse(await invoke(contract.name, contract.input.parse(input))) as z.output<O>;
  const tmux = (args: string[]) => execFileAsync("tmux", args, { env, timeout: 10_000 });

  beforeAll(async () => {
    root = await realpath(await mkdtemp("/tmp/pmx-cat-"));
    paseoHome = join(root, "paseo");
    socket = join(root, "d.sock");
    workDir = join(root, "work");
    const homeDir = join(root, "home");
    const binDir = join(root, "bin");
    daemonLog = join(root, "daemon.out");
    for (const dir of [
      paseoHome,
      workDir,
      homeDir,
      binDir,
      join(root, "xdg", "run"),
      join(root, "xdg", "state"),
      join(root, "xdg", "config"),
      join(root, "xdg", "data"),
      join(root, "xdg", "cache"),
    ]) {
      await mkdir(dir, { recursive: true });
    }
    await seedSandboxCatalogs(homeDir, binDir);
    await writeRexUnreachableStub(binDir);
    await writeUnavailableAgentCliStubs(binDir, { exclude: ["agy"] });
    // Plugins are off by default; disable relay, usage, dictation, and voiceMode so no external network calls run.
    await writeIsolatedDaemonConfig(paseoHome);
    env = sandboxEnv(root, paseoHome, socket, binDir);

    const out = openSync(daemonLog, "a");
    daemon = spawn("paseo", ["daemon", "run", "--home", paseoHome], { env, cwd: root, stdio: ["ignore", out, out], detached: true });
    closeSync(out);
    let exited: string | null = null;
    daemon.once("exit", (code, signal) => {
      exited = `code=${code} signal=${signal}`;
    });
    await waitFor("daemon socket", () => {
      if (exited) throw new Error(`paseo daemon exited early (${exited})`);
      return existsSync(socket) ? true : undefined;
    }, 60_000).catch(async (error) => {
      throw new Error(`${(error as Error).message}\n${await readFile(daemonLog, "utf8").catch(() => "")}`);
    });

    client = createHostClient(`unix://${socket}`, { clientId: "paseo-mux-e2e-catalog", clientType: "cli" });
    await waitFor("daemon connection", async () => {
      await client.connect();
      return true;
    });

    // Stage a clean copy without node_modules, matching a real `git:` install.
    const staged = join(root, "plugin-src");
    await cp(PLUGIN_DIR, staged, { recursive: true, filter: (src) => basename(src) !== "node_modules" });
    const installed = await client.installDirectoryPlugin(staged);
    expect(installed).toMatchObject({ id: PLUGIN_ID, enabled: true, status: "running" });
    expect(installed.error ?? null).toBeNull();

    // Pin tmux backend so only the isolated sandbox backend is active.
    const read = (await invoke(`settings.${SETTINGS_ID}.read`, {})) as { revision: string; values: Record<string, unknown> };
    const saved = (await invoke(`settings.${SETTINGS_ID}.write`, { revision: read.revision, values: { ...read.values, backendMode: "tmux" } })) as { status: string };
    expect(saved.status).toBe("saved");

    // Wait for mux-claude, mux-codex, and mux-agy providers to be registered in the daemon.
    await waitFor("mux catalog providers registered", async () => {
      const snapshot = await client.getProvidersSnapshot({ cwd: workDir });
      const byId = new Map(snapshot.entries.map((entry) => [String(entry.provider), entry]));
      const ready = ["mux-claude", "mux-codex", "mux-agy"].every((id) => byId.has(id));
      return ready ? true : undefined;
    });
  }, 120_000);

  afterAll(async () => {
    const problems: string[] = [];
    await client?.close().catch(() => {});
    const pgid = daemon?.pid;
    if (pgid && groupAlive(pgid)) {
      process.kill(-pgid, "SIGTERM");
      const deadline = Date.now() + 15_000;
      while (groupAlive(pgid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      if (groupAlive(pgid)) {
        problems.push("paseo daemon ignored SIGTERM for 15s");
        process.kill(-pgid, "SIGKILL");
        await new Promise((r) => setTimeout(r, 500));
        if (groupAlive(pgid)) problems.push("paseo daemon process group survived SIGKILL");
      }
    }
    if (env) await tmux(["kill-server"]).catch(() => {});
    if (paseoHome) {
      const logViolations = await auditDaemonLogFiles({ paseoHome, daemonOutPath: daemonLog });
      if (logViolations.length > 0) problems.push(formatLogViolations(logViolations));
    }
    if (root) {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      if (existsSync(root)) problems.push(`sandbox ${root} was not removed`);
    }
    if (problems.length) throw new Error(problems.join("; "));
  }, 60_000);

  it("starts with zero active sessions and zero workspaces in the isolated daemon", async () => {
    const overview = await call(muxOverviewRpc, {});
    expect(overview.backends?.mode).toBe("tmux");
    expect(overview.backends?.tmux).toMatchObject({ enabled: true, available: true, sessions: 0 });
    expect(overview.workspaces).toEqual([]);
    expect(overview.companion?.path?.startsWith(join(root, "home"))).toBe(true);
    expect(overview.paseoUsageGuard?.configPath).toBe(join(paseoHome, "config.json"));

    const agents = await client.fetchAgents();
    expect(agents.entries).toEqual([]);
  }, 30_000);

  it("discovers mux-codex models and thinking levels on cold start from sandbox models_cache.json + config.toml", async () => {
    const response = await client.listProviderModels("mux-codex", { cwd: workDir });
    expect(response.error ?? null).toBeNull();
    const models = response.models ?? [];
    expect(models.length).toBeGreaterThan(0);
    expect(models.map((m) => m.id)).toEqual(["gpt-5.4-codex", "gpt-5.3-codex"]);
    expect(models.some((m) => m.id === NATIVE_DEFAULT_MODEL || m.id === "gpt-hidden-internal")).toBe(false);

    const flagship = models.find((m) => m.id === "gpt-5.4-codex");
    expect(flagship).toMatchObject({
      id: "gpt-5.4-codex",
      label: "GPT-5.4 Codex",
      description: "Flagship coding model",
      isDefault: true,
      contextWindowMaxTokens: 272_000,
      defaultThinkingOptionId: "high",
    });
    expect(thinkingPairs(flagship)).toEqual([
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
      { id: "xhigh", label: "Extra" },
    ]);

    const balanced = models.find((m) => m.id === "gpt-5.3-codex");
    expect(balanced).toMatchObject({
      id: "gpt-5.3-codex",
      label: "GPT-5.3 Codex",
      description: "Balanced coding model",
      contextWindowMaxTokens: 400_000,
      defaultThinkingOptionId: "medium",
    });
    expect(thinkingPairs(balanced)).toEqual([
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
    ]);

    // The providers snapshot also surfaces the discovered catalog without any open session.
    const refreshed = await client.refreshProvidersSnapshot({ cwd: workDir, providers: ["mux-codex"] });
    expect(refreshed.acknowledged).toBe(true);
    const entry = await waitFor("mux-codex snapshot models", async () => {
      const snapshot = await client.getProvidersSnapshot({ cwd: workDir });
      const found = snapshot.entries.find((item) => item.provider === "mux-codex");
      return found?.status === "ready" && (found.models?.length ?? 0) >= 2 ? found : undefined;
    });
    expect(entry.models?.map((m) => m.id)).toEqual(["gpt-5.4-codex", "gpt-5.3-codex"]);
    expect(entry.modes?.map((m) => m.id)).toEqual(["read-only", "auto", "auto-review", "full-access"]);
    expect(entry.defaultModeId).toBe("auto");
    expect(thinkingPairs(entry.models?.find((m) => m.id === "gpt-5.4-codex"))).toEqual([
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
      { id: "xhigh", label: "Extra" },
    ]);
  }, 60_000);

  it("discovers mux-claude models and effort levels on cold start from sandbox settings.json", async () => {
    const response = await client.listProviderModels("mux-claude", { cwd: workDir });
    expect(response.error ?? null).toBeNull();
    const models = response.models ?? [];
    expect(models.length).toBeGreaterThan(0);
    expect(models.map((m) => m.id)).toEqual([
      "claude-custom-e2e[1m]",
      "sonnet",
      "opus[1m]",
      "haiku",
    ]);
    expect(models.some((m) => m.id === NATIVE_DEFAULT_MODEL)).toBe(false);

    const custom = models.find((m) => m.id === "claude-custom-e2e[1m]");
    expect(custom).toMatchObject({
      id: "claude-custom-e2e[1m]",
      label: "claude-custom-e2e[1m]",
      isDefault: true,
      contextWindowMaxTokens: 1_000_000,
      defaultThinkingOptionId: "xhigh",
    });
    expect(thinkingPairs(custom)).toEqual([
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
      { id: "xhigh", label: "Extra" },
      { id: "max", label: "Max" },
    ]);

    const opus1m = models.find((m) => m.id === "opus[1m]");
    expect(opus1m).toMatchObject({
      id: "opus[1m]",
      label: "Claude Opus (1M)",
      contextWindowMaxTokens: 1_000_000,
      defaultThinkingOptionId: "xhigh",
    });

    const haiku = models.find((m) => m.id === "haiku");
    expect(haiku).toMatchObject({
      id: "haiku",
      label: "Claude Haiku",
      contextWindowMaxTokens: 1_000_000,
      defaultThinkingOptionId: "high",
    });
    expect(thinkingPairs(haiku)).toEqual([
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
    ]);

    const refreshed = await client.refreshProvidersSnapshot({ cwd: workDir, providers: ["mux-claude"] });
    expect(refreshed.acknowledged).toBe(true);
    const entry = await waitFor("mux-claude snapshot models", async () => {
      const snapshot = await client.getProvidersSnapshot({ cwd: workDir });
      const found = snapshot.entries.find((item) => item.provider === "mux-claude");
      return found?.status === "ready" && (found.models?.length ?? 0) >= 4 ? found : undefined;
    });
    expect(entry.models?.map((m) => m.id)).toEqual([
      "claude-custom-e2e[1m]",
      "sonnet",
      "opus[1m]",
      "haiku",
    ]);
    expect(entry.modes?.map((m) => m.id)).toEqual([
      "plan",
      "default",
      "acceptEdits",
      "auto",
      "bypassPermissions",
    ]);
    expect(entry.defaultModeId).toBe("default");
    expect(thinkingPairs(entry.models?.find((m) => m.id === "claude-custom-e2e[1m]"))).toEqual([
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
      { id: "xhigh", label: "Extra" },
      { id: "max", label: "Max" },
    ]);
  }, 60_000);

  it("discovers mux-agy grouped models and thinking levels on cold start via sandboxed agy CLI + settings.json", async () => {
    const response = await client.listProviderModels("mux-agy", { cwd: workDir });
    expect(response.error ?? null).toBeNull();
    const models = response.models ?? [];
    expect(models.length).toBeGreaterThan(0);
    expect(models.map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "gemini-pro-orchestrator",
      "claude-opus-5-5",
    ]);
    expect(models.some((m) => m.id === NATIVE_DEFAULT_MODEL)).toBe(false);

    const neon = models.find((m) => m.id === "gemini-4-neon");
    expect(neon).toMatchObject({
      id: "gemini-4-neon",
      label: "Gemini 4 Neon",
      contextWindowMaxTokens: 1_000_000,
      defaultThinkingOptionId: "high",
    });
    expect(thinkingPairs(neon)).toEqual([
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
      { id: "xhigh", label: "Extra" },
    ]);

    const orchestrator = models.find((m) => m.id === "gemini-pro-orchestrator");
    expect(orchestrator).toMatchObject({
      id: "gemini-pro-orchestrator",
      label: "Orchestrator (Carbon)",
      contextWindowMaxTokens: 1_000_000,
    });
    expect(thinkingPairs(orchestrator)).toEqual([]);

    const opus = models.find((m) => m.id === "claude-opus-5-5");
    expect(opus).toMatchObject({
      id: "claude-opus-5-5",
      label: "Claude Opus 5.5",
      isDefault: true,
      contextWindowMaxTokens: 200_000,
      defaultThinkingOptionId: "medium",
    });
    expect(thinkingPairs(opus)).toEqual([
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
    ]);

    const refreshed = await client.refreshProvidersSnapshot({ cwd: workDir, providers: ["mux-agy"] });
    expect(refreshed.acknowledged).toBe(true);
    const entry = await waitFor("mux-agy snapshot models", async () => {
      const snapshot = await client.getProvidersSnapshot({ cwd: workDir });
      const found = snapshot.entries.find((item) => item.provider === "mux-agy");
      return found?.status === "ready" && (found.models?.length ?? 0) >= 3 ? found : undefined;
    });
    expect(entry.models?.map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "gemini-pro-orchestrator",
      "claude-opus-5-5",
    ]);
    expect(entry.modes?.map((m) => m.id)).toEqual(["plan", "accept-edits", "auto", "full-access"]);
    expect(entry.defaultModeId).toBe("auto");
    expect(thinkingPairs(entry.models?.find((m) => m.id === "claude-opus-5-5"))).toEqual([
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
    ]);
  }, 60_000);

  it("logged no uncaught errors or schema failures", async () => {
    assertPluginLogsClean(await client.getPluginLogs(PLUGIN_ID));
    await assertDaemonLogClean({ paseoHome, daemonOutPath: daemonLog });
  }, 30_000);
});
