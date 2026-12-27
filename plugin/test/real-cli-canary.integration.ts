/**
 * Local / scheduled real-CLI canary gate (issue #180, stage 2.3): exercises real locally installed
 * `claude`, `codex`, `pi`, and `agy` CLIs through a real, fully isolated `paseo daemon` + real `tmux`
 * server, plus live upstream TUI drift detection (`capture-tui-fixtures.mjs --diff`).
 *
 * Hard constraints:
 * - ZERO LLM token consumption: placeholder API keys + startup handshake / control plane only (never
 *   submits a real LLM prompt).
 * - Strict isolation under one short `/tmp/pmx-canary-*` root (for macOS's 104-byte Unix socket cap):
 *   isolated `PASEO_HOME`, `HOME`, `XDG_*`, `TMUX_TMPDIR`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
 *   `PI_CODING_AGENT_DIR`, non-existent `HC_SOCKET`, and stubbed `rex` (never touches `~/.paseo`,
 *   the user's tmux server, or mutates host CLI settings such as `~/.gemini/antigravity-cli/settings.json`).
 * - Teardown kills the daemon process group + isolated tmux server and removes `/tmp/pmx-canary-*`
 *   even on failure.
 *
 * Intentionally NOT wired into per-PR `.github/workflows/ci.yml`; run locally via `npm run test:e2e:real-cli`.
 */
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, statSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createHostClient } from "@getpaseo/client/node";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { z, ZodType } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  muxCompanionRpc,
  muxOverviewRpc,
  muxPaneCloseRpc,
} from "../shared/rpc.js";
import { writeIsolatedDaemonConfig, writeIsolatedShellProfiles, writeRexUnreachableStub } from "./support/e2e-sandbox.js";

const execFileAsync = promisify(execFile);

type DaemonClient = ReturnType<typeof createHostClient>;

const PLUGIN_ID = "paseo-mux";
const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CAPTURE_SCRIPT = join(PLUGIN_DIR, "..", "scripts", "capture-tui-fixtures.mjs");
const TUI_FIXTURES_DIR = join(PLUGIN_DIR, "test", "fixtures", "tui");
const SETTINGS_ID = "mux-connection";

const PLACEHOLDER_ANTHROPIC_KEY = "sk-ant-api03-canary-placeholder-00000000000000000000";
const PLACEHOLDER_OPENAI_KEY = "sk-canary-placeholder-not-real-00000000000000000000";

function hasBinary(bin: string, args: string[]): boolean {
  const res = spawnSync(bin, args, { stdio: "ignore", timeout: 10_000 });
  return res.error === undefined && res.status === 0;
}

const hasPaseo = hasBinary("paseo", ["--version"]);
const hasTmux = hasBinary("tmux", ["-V"]);
const hasClaude = hasBinary("claude", ["--version"]);
const hasCodex = hasBinary("codex", ["--version"]);
const hasPi = hasBinary("pi", ["--version"]);
const hasAgy = hasBinary("agy", ["--version"]);
const required = process.env.PASEO_MUX_E2E_REQUIRED === "1";
const skipTextDiff = process.env.PASEO_MUX_REAL_CLI_SKIP_TEXT_DIFF === "1";
const runnable = hasPaseo && hasTmux;

if (!runnable && required) {
  throw new Error(`PASEO_MUX_E2E_REQUIRED=1 but ${hasPaseo ? "" : "paseo "}${hasTmux ? "" : "tmux "}is missing from PATH`);
}

/** Env prefixes and names that could leak user daemon, backend, or real CLI credentials into the sandbox. */
const LEAKY_ENV_PREFIXES = [
  "PASEO_",
  "HC_",
  "HERDR_",
  "REX_",
  "TMUX",
  "CLAUDE",
  "CODEX_",
  "PI_",
  "ANTIGRAVITY_",
  "AGY_",
  "ANTHROPIC_",
  "OPENAI_",
  "GEMINI_",
];

function buildCanaryEnv(root: string, paseoHome: string, socket: string, binDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (LEAKY_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    if (key === "VITEST" || key.startsWith("VITEST_") || key === "NODE_ENV") continue;
    env[key] = value;
  }
  const homeDir = join(root, "home");
  const currentPath = env.PATH ?? "/usr/bin:/bin";
  return {
    ...env,
    // Prepend `binDir` (which only holds the `rex` stub) so `resolveRexBin` never falls back to host Rex.app,
    // while real agent CLIs (`claude`, `codex`, `pi`, `agy`) continue resolving from host PATH.
    PATH: currentPath ? `${binDir}${delimiter}${currentPath}` : binDir,
    SHELL: "/bin/sh",
    TERM: "xterm-256color",
    PASEO_HOME: paseoHome,
    PASEO_LISTEN: socket,
    PASEO_RELAY_ENABLED: "false",
    HOME: homeDir,
    XDG_RUNTIME_DIR: join(root, "xdg", "run"),
    XDG_STATE_HOME: join(root, "xdg", "state"),
    XDG_CONFIG_HOME: join(root, "xdg", "config"),
    XDG_DATA_HOME: join(root, "xdg", "data"),
    XDG_CACHE_HOME: join(root, "xdg", "cache"),
    // Keep TMUX_TMPDIR short under /tmp so macOS's 104-byte Unix socket limit is never exceeded.
    TMUX_TMPDIR: root,
    HC_SOCKET: join(root, "xdg", "run", "herdr-core", "canary.sock"),
    // Isolated CLI config dirs + placeholder API keys so zero real LLM calls can occur.
    CLAUDE_CONFIG_DIR: join(homeDir, ".claude"),
    ANTHROPIC_API_KEY: PLACEHOLDER_ANTHROPIC_KEY,
    CODEX_HOME: join(homeDir, ".codex"),
    OPENAI_API_KEY: PLACEHOLDER_OPENAI_KEY,
    PI_CODING_AGENT_DIR: join(homeDir, ".pi", "agent"),
  };
}

async function waitFor<T>(
  label: string,
  probe: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 30_000,
  intervalMs = 200,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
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

/** Seed isolated, placeholder-credential CLI configs inside `<root>/home` so every real CLI stays 100% zero-token. */
async function seedIsolatedCliConfigs(homeDir: string, binDir: string): Promise<{ rexStubPath: string }> {
  // 1. Claude Code: skip onboarding wizard & pre-approve placeholder key, leaving brand-new workspaces untrusted.
  const claudeDir = join(homeDir, ".claude");
  await mkdir(claudeDir, { recursive: true });
  await writeFile(
    join(claudeDir, ".claude.json"),
    `${JSON.stringify(
      {
        hasCompletedOnboarding: true,
        customApiKeyResponses: { approved: [PLACEHOLDER_ANTHROPIC_KEY.slice(-20)], rejected: [] },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    join(claudeDir, "settings.json"),
    `${JSON.stringify(
      {
        model: "sonnet",
        effortLevel: "medium",
        availableModels: ["sonnet", "opus", "haiku"],
      },
      null,
      2,
    )}\n`,
  );

  // 2. Codex: placeholder API key, update check off, sanitized models_cache.json for cold-start catalog discovery.
  const codexDir = join(homeDir, ".codex");
  await mkdir(codexDir, { recursive: true });
  await writeFile(join(codexDir, "auth.json"), `${JSON.stringify({ OPENAI_API_KEY: PLACEHOLDER_OPENAI_KEY })}\n`);
  await writeFile(
    join(codexDir, "config.toml"),
    [
      "check_for_update_on_startup = false",
      'model = "gpt-5.4-codex"',
      'model_reasoning_effort = "medium"',
      "",
    ].join("\n"),
  );
  await writeFile(
    join(codexDir, "models_cache.json"),
    `${JSON.stringify(
      {
        models: [
          {
            slug: "gpt-5.4-codex",
            display_name: "GPT-5.4 Codex",
            visibility: "list",
            priority: 1,
            context_window: 272_000,
            default_reasoning_level: "medium",
            supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }],
          },
        ],
      },
      null,
      2,
    )}\n`,
  );

  // 3. Pi: isolated agent dir with no-op fd/rg shims so Pi never tries to fetch tools on cold start.
  const piAgentDir = join(homeDir, ".pi", "agent");
  const piBinDir = join(piAgentDir, "bin");
  await mkdir(piBinDir, { recursive: true });
  for (const tool of ["fd", "rg"]) {
    const toolPath = join(piBinDir, tool);
    await writeFile(toolPath, "#!/bin/sh\nexit 0\n");
    await chmod(toolPath, 0o755);
  }
  await writeFile(join(piAgentDir, "settings.json"), `${JSON.stringify({ quietStartup: false }, null, 2)}\n`);

  // 4. Stub `rex` binary so macOS hosts with Rex.app never touch a host Rex server during the canary.
  const rexStubPath = await writeRexUnreachableStub(binDir);

  return { rexStubPath };
}

function readHostAgySettingsFingerprint(): { exists: boolean; mtimeMs: number; size: number } {
  const settingsPath = join(homedir(), ".gemini", "antigravity-cli", "settings.json");
  try {
    const st = statSync(settingsPath);
    return { exists: true, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return { exists: false, mtimeMs: 0, size: 0 };
  }
}

describe.skipIf(!runnable)("real-CLI canary E2E (issue #180, stage 2.3 — zero LLM tokens)", () => {
  let root: string;
  let paseoHome: string;
  let socket: string;
  let daemonLog: string;
  let env: NodeJS.ProcessEnv;
  let daemon: ChildProcess | undefined;
  let client: DaemonClient;
  let hostAgyBefore: { exists: boolean; mtimeMs: number; size: number };

  const invoke = (method: string, input: unknown) => client.invokePluginRpc(PLUGIN_ID, method, input);
  const call = async <I extends ZodType, O extends ZodType>(
    contract: PluginRpcContract<I, O>,
    input: z.input<I>,
  ): Promise<z.output<O>> =>
    contract.output.parse(await invoke(contract.name, contract.input.parse(input))) as z.output<O>;

  const tmux = (args: string[]) => execFileAsync("tmux", ["-f", "/dev/null", ...args], { env, timeout: 10_000 });

  const captureTmuxPane = async (namespacedPaneId: string): Promise<string> => {
    const rawPane = namespacedPaneId.replace(/^tmux:/, "");
    const { stdout } = await tmux(["capture-pane", "-p", "-t", rawPane]);
    return stdout;
  };

  beforeAll(async () => {
    hostAgyBefore = readHostAgySettingsFingerprint();

    root = await realpath(await mkdtemp("/tmp/pmx-canary-"));
    paseoHome = join(root, "paseo");
    socket = join(root, "d.sock");
    daemonLog = join(root, "daemon.out");
    const homeDir = join(root, "home");
    const binDir = join(root, "bin");
    for (const dir of [
      paseoHome,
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

    const { rexStubPath } = await seedIsolatedCliConfigs(homeDir, binDir);

    await writeIsolatedDaemonConfig(paseoHome);

    env = buildCanaryEnv(root, paseoHome, socket, binDir);
    // Preserve sandbox `binDir` and host user tool dirs (e.g. `~/.local/bin`) across tmux login `/etc/profile` resets.
    await writeIsolatedShellProfiles({
      homeDir,
      baseEnv: env,
      pathPrefixDirs: [binDir],
    });

    const out = openSync(daemonLog, "a");
    daemon = spawn("paseo", ["daemon", "run", "--home", paseoHome], {
      env,
      cwd: root,
      stdio: ["ignore", out, out],
      detached: true,
    });
    closeSync(out);
    let exited: string | null = null;
    daemon.once("exit", (code, signal) => {
      exited = `code=${code} signal=${signal}`;
    });
    await waitFor(
      "canary daemon socket",
      () => {
        if (exited) throw new Error(`paseo daemon exited early (${exited})`);
        return existsSync(socket) ? true : undefined;
      },
      60_000,
    ).catch(async (error) => {
      throw new Error(`${(error as Error).message}\n${await readFile(daemonLog, "utf8").catch(() => "")}`);
    });

    client = createHostClient(`unix://${socket}`, { clientId: "paseo-mux-real-cli-canary", clientType: "cli" });
    await waitFor("canary daemon connection", async () => {
      await client.connect();
      return true;
    });

    // Stage plugin source WITHOUT node_modules so the daemon bundles it identically to a real install.
    const staged = join(root, "plugin-src");
    await cp(PLUGIN_DIR, staged, { recursive: true, filter: (src) => basename(src) !== "node_modules" });
    const installed = await client.installDirectoryPlugin(staged);
    expect(installed).toMatchObject({ id: PLUGIN_ID, enabled: true, status: "running" });
    expect(installed.error ?? null).toBeNull();

    // Pin tmux backend and point rexBin at our isolated no-op stub so host Rex / herdr-core are never touched.
    const read = (await invoke(`settings.${SETTINGS_ID}.read`, {})) as {
      revision: string;
      values: Record<string, unknown>;
    };
    const saved = (await invoke(`settings.${SETTINGS_ID}.write`, {
      revision: read.revision,
      values: { ...read.values, backendMode: "tmux", rexBin: rexStubPath },
    })) as { status: string };
    expect(saved.status).toBe("saved");

    await waitFor("mux providers registered", async () => {
      const snap = await client.getProvidersSnapshot();
      const ids = snap.entries.map((e) => String(e.provider));
      return ["mux-claude", "mux-codex", "mux-pi", "mux-agy"].every((id) => ids.includes(id)) ? ids : undefined;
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
        problems.push("canary paseo daemon ignored SIGTERM for 15s");
        process.kill(-pgid, "SIGKILL");
        await new Promise((r) => setTimeout(r, 500));
        if (groupAlive(pgid)) problems.push("canary paseo daemon process group survived SIGKILL");
      }
    }
    if (env) {
      await tmux(["kill-server"]).catch(() => {});
      await new Promise((r) => setTimeout(r, 200));
    }
    if (root) {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      if (existsSync(root)) problems.push(`canary sandbox ${root} was not removed`);
    }
    const hostAgyAfter = readHostAgySettingsFingerprint();
    if (
      hostAgyBefore.exists !== hostAgyAfter.exists ||
      hostAgyBefore.mtimeMs !== hostAgyAfter.mtimeMs ||
      hostAgyBefore.size !== hostAgyAfter.size
    ) {
      problems.push("host ~/.gemini/antigravity-cli/settings.json was mutated during canary");
    }
    if (problems.length) throw new Error(problems.join("; "));
  }, 60_000);

  it.skipIf(!hasClaude)(
    "Claude Code canary: detects workspace-trust approval in a brand-new folder, Allow advances to input-ready within 5s, and interrupt works with zero LLM tokens",
    async () => {
      const claudeDir = join(root, "work-claude-untrusted");
      await mkdir(claudeDir, { recursive: true });

      const models = await client.listProviderModels("mux-claude");
      expect((models.models ?? []).length).toBeGreaterThan(0);

      const created = await client.createAgent({
        provider: "mux-claude",
        cwd: claudeDir,
        title: "canary-claude-trust",
      });
      const agentId = created.id;

      let terminalId = "";
      try {
        // Wait for mux.overview to identify the live real Claude process and its tmux pane.
        const paneInfo = await waitFor(
          "Claude pane in mux.overview",
          async () => {
            const ov = await call(muxOverviewRpc, {});
            for (const ws of ov.workspaces) {
              for (const tab of ws.tabs) {
                for (const agent of tab.agents) {
                  if (agent.paseoAgentId === agentId && agent.kind === "claude") {
                    return agent;
                  }
                }
              }
            }
            return undefined;
          },
          30_000,
        );
        terminalId = paneInfo.terminalId;

        // Wait for the real Claude workspace-trust permission request to surface on the Paseo agent.
        const permission = await waitFor(
          "Claude workspace-trust permission card",
          async () => {
            const fetched = await client.fetchAgent(agentId);
            const list = fetched?.agent.pendingPermissions ?? [];
            return list.find((p) => /trust/i.test(p.title ?? p.description ?? ""));
          },
          20_000,
        );
        expect(permission.title).toContain("Claude Code:");

        // Invoke Allow via the real daemon permission API and assert it passes trust -> idle within 5s (PR #181).
        const allowStartedAt = Date.now();
        await client.respondToPermission(agentId, permission.id, {
          behavior: "allow",
          selectedActionId: "allow",
        });

        const settledScreen = await waitFor(
          "Claude past trust prompt into idle input-ready state (<= 5s)",
          async () => {
            const screen = await captureTmuxPane(terminalId);
            if (/Is this a project you created or one you trust\?|Trust this folder\?/i.test(screen)) return undefined;
            if (!/^❯/m.test(screen)) return undefined;
            const ov = await call(muxOverviewRpc, {});
            const live = ov.workspaces
              .flatMap((w) => w.tabs.flatMap((t) => t.agents))
              .find((a) => a.terminalId === terminalId);
            if (live?.status !== "idle") return undefined;
            return screen;
          },
          5_000,
          150,
        );
        const elapsedMs = Date.now() - allowStartedAt;
        expect(elapsedMs).toBeLessThanOrEqual(5_000);
        expect(settledScreen).toMatch(/^❯/m);
        expect(settledScreen).not.toMatch(/Is this a project you created or one you trust\?|Trust this folder\?/i);

        // Confirm zero duplicate permission cards re-emitted after resolution.
        const afterAgent = await client.fetchAgent(agentId);
        expect(afterAgent?.agent.pendingPermissions ?? []).toEqual([]);

        // Zero-token control plane: cancelAgent sends Esc cleanly without spending any LLM tokens.
        await client.cancelAgent(agentId);
      } finally {
        if (terminalId) {
          await call(muxPaneCloseRpc, { terminalId, paneId: terminalId, archiveChat: true }).catch(() => {});
        }
        await client.deleteAgent(agentId).catch(() => {});
      }
    },
    90_000,
  );

  it.skipIf(!hasCodex)(
    "Codex canary: cold-start process identification, catalog discovery, and zero-token interrupt/control plane",
    async () => {
      const codexDir = join(root, "work-codex-clean");
      await mkdir(codexDir, { recursive: true });

      const catalog = await client.listProviderModels("mux-codex");
      expect((catalog.models ?? []).map((m) => m.id)).toContain("gpt-5.4-codex");

      const created = await client.createAgent({
        provider: "mux-codex",
        cwd: codexDir,
        title: "canary-codex",
      });
      const agentId = created.id;
      let terminalId = "";

      try {
        const live = await waitFor(
          "Codex cold-start idle identification",
          async () => {
            const ov = await call(muxOverviewRpc, {});
            const found = ov.workspaces
              .flatMap((w) => w.tabs.flatMap((t) => t.agents))
              .find((a) => a.paseoAgentId === agentId && a.kind === "codex" && a.provider === "mux-codex");
            return found?.status === "idle" ? found : undefined;
          },
          30_000,
        );
        terminalId = live.terminalId;
        expect(live.status).toBe("idle");

        const screen = await waitFor(
          "Codex prompt glyph render",
          async () => {
            const captured = await captureTmuxPane(terminalId);
            return /^›/m.test(captured) ? captured : undefined;
          },
          15_000,
        );
        expect(screen).toMatch(/^›/m);

        // Zero-token control plane: cancelAgent (Esc) succeeds without calling any model.
        await client.cancelAgent(agentId);
      } finally {
        if (terminalId) {
          await call(muxPaneCloseRpc, { terminalId, paneId: terminalId, archiveChat: true }).catch(() => {});
        }
        await client.deleteAgent(agentId).catch(() => {});
      }
    },
    90_000,
  );

  it.skipIf(!hasPi)(
    "Pi canary: installs companion into isolated sandbox, verifies real Pi companion socket handshake, and zero-token interrupt",
    async () => {
      const piDir = join(root, "work-pi-clean");
      await mkdir(piDir, { recursive: true });

      // Install the Pi input companion into sandbox $PI_CODING_AGENT_DIR via mux.companion RPC (never host ~/.pi).
      const installed = await call(muxCompanionRpc, { action: "install" });
      expect(installed.state).toBe("current");
      expect(installed.path?.startsWith(join(root, "home"))).toBe(true);

      const created = await client.createAgent({
        provider: "mux-pi",
        cwd: piDir,
        title: "canary-pi",
      });
      const agentId = created.id;
      let terminalId = "";

      try {
        const live = await waitFor(
          "Pi process identification + live companion handshake + idle",
          async () => {
            const ov = await call(muxOverviewRpc, {});
            const found = ov.workspaces
              .flatMap((w) => w.tabs.flatMap((t) => t.agents))
              .find((a) => a.paseoAgentId === agentId && a.kind === "pi" && a.provider === "mux-pi");
            // tmux reports one `screen_changed` "working" sample while Pi re-renders as its companion connects (Pi's
            // footer never looks like an idle prompt), so wait for idle instead of sampling the first match; a Pi
            // stuck in "working" still times out here.
            return found && found.inputMode === "companion" && found.inputReady === true && found.status === "idle"
              ? found
              : undefined;
          },
          35_000,
        );
        terminalId = live.terminalId;
        expect(live.inputMode).toBe("companion");
        expect(live.inputReady).toBe(true);
        expect(live.status).toBe("idle");

        // Zero-token control plane: abort via Pi companion socket succeeds cleanly.
        await client.cancelAgent(agentId);
      } finally {
        if (terminalId) {
          await call(muxPaneCloseRpc, { terminalId, paneId: terminalId, archiveChat: true }).catch(() => {});
        }
        await client.deleteAgent(agentId).catch(() => {});
      }
    },
    90_000,
  );

  it.skipIf(!hasAgy)(
    "Antigravity (agy) canary: cold-start process identification in isolated HOME without mutating host settings",
    async () => {
      // In isolated HOME (zero host auth), agy stops at `Select login method` (status: "blocked") without
      // touching host `~/.gemini/antigravity-cli/settings.json` or spending any LLM tokens.
      const agyDir = join(root, "work-agy-isolated");
      await mkdir(agyDir, { recursive: true });

      const catalog = await client.listProviderModels("mux-agy");
      expect((catalog.models ?? []).length).toBeGreaterThan(0);

      const created = await client.createAgent({
        provider: "mux-agy",
        cwd: agyDir,
        title: "canary-agy",
      });
      const agentId = created.id;
      let terminalId = "";

      try {
        const live = await waitFor(
          "Antigravity process identification",
          async () => {
            const ov = await call(muxOverviewRpc, {});
            return ov.workspaces
              .flatMap((w) => w.tabs.flatMap((t) => t.agents))
              .find((a) => a.paseoAgentId === agentId && a.kind === "agy" && a.provider === "mux-agy");
          },
          30_000,
        );
        terminalId = live.terminalId;
        expect(live.kind).toBe("agy");
        expect(live.provider).toBe("mux-agy");

        const screen = await waitFor(
          "Antigravity startup screen render",
          async () => {
            const captured = await captureTmuxPane(terminalId);
            return /Select login method|Antigravity/i.test(captured) ? captured : undefined;
          },
          15_000,
        );
        expect(screen).toMatch(/Select login method|Antigravity/i);

        // Zero-token interrupt succeeds cleanly.
        await client.cancelAgent(agentId);
      } finally {
        if (terminalId) {
          await call(muxPaneCloseRpc, { terminalId, paneId: terminalId, archiveChat: true }).catch(() => {});
        }
        await client.deleteAgent(agentId).catch(() => {});
      }
    },
    90_000,
  );

  it.skipIf(skipTextDiff)(
    "TUI fixture drift check: capture-tui-fixtures.mjs --diff passes on checked-in fixtures and exits non-zero with diff on simulated drift",
    async () => {
    const installedAgents = [
      ...(hasClaude ? ["claude"] : []),
      ...(hasCodex ? ["codex"] : []),
      ...(hasPi ? ["pi"] : []),
      ...(hasAgy ? ["agy"] : []),
    ];
    expect(installedAgents.length).toBeGreaterThan(0);

    // 1. Clean --diff over checked-in static trust-prompt + interactive sequences must exit 0.
    // Note: capture-tui-fixtures manages its own isolated tmux server and per-CLI config dirs.
    const cleanRun = await execFileAsync(
      process.execPath,
      [
        CAPTURE_SCRIPT,
        "--agents",
        installedAgents.join(","),
        "--scenarios",
        "trust-prompt,trust-prompt-allow,trust-prompt-deny,trust-prompt-nav-deny",
        "--diff",
      ],
      { cwd: PLUGIN_DIR, timeout: 90_000, maxBuffer: 4 * 1024 * 1024 },
    );
    expect(cleanRun.stdout).toMatch(/All \d+ TUI fixture\(s\) match checked-in screens\./);

    // 2. Simulated screen drift: perturb a copied fixture and assert --diff exits non-zero and prints the diff.
    if (hasClaude) {
      const perturbedDir = join(root, "drift-perturbed");
      await cp(TUI_FIXTURES_DIR, perturbedDir, { recursive: true });
      const target = join(perturbedDir, "claude", "trust-prompt-allow.01-after-down.screen.txt");
      const original = await readFile(target, "utf8");
      await writeFile(target, original.replace("Yes, I trust this folder", "Yes, SIMULATED DRIFT"), "utf8");

      const perturbed = spawnSync(
        process.execPath,
        [
          CAPTURE_SCRIPT,
          "--out",
          perturbedDir,
          "--agents",
          "claude",
          "--scenarios",
          "trust-prompt-allow",
          "--diff",
        ],
        { cwd: PLUGIN_DIR, encoding: "utf8", timeout: 60_000 },
      );
      expect(perturbed.status).toBe(1);
      expect(perturbed.stderr).toContain("[drift] claude/trust-prompt-allow");
      expect(perturbed.stderr).toContain("- ❯ Yes, SIMULATED DRIFT");
      expect(perturbed.stderr).toContain("+ ❯ Yes, I trust this folder");
    }
  }, 120_000);

  it("reports zero uncaught plugin errors in canary daemon logs", async () => {
    const logs = await client.getPluginLogs(PLUGIN_ID);
    const errors = logs.filter((entry) => entry.stream === "stderr" || /uncaught|unhandled|schema/i.test(entry.message));
    expect(errors).toEqual([]);
  }, 30_000);
});
