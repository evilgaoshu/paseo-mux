/**
 * End-to-end gate (issue #180, stage 1.1): a real, isolated `paseo daemon` paired with BOTH a real isolated
 * `herdr-core` daemon and a real isolated `tmux` server. Covers dual-backend routing, unique herdr-core tab IDs
 * across consecutive provider & RPC creations, real `mux.pane.close`, and `backendMode: "auto"` / `"herdr-core"`.
 *
 * Zero LLM tokens: installs a deterministic local `claude` stub binary in the sandbox `PATH` (and shell rc files)
 * that emits OSC 7501 idle status for `herdr-core` and an idle prompt for `tmux`, then stays alive until killed.
 * Strict isolation: every path (PASEO_HOME, HOME, XDG_*, TMUX_TMPDIR, HC_SOCKET, HC_SESSION, agent config dirs)
 * points into one short `/tmp/pmx-hce2e-*` directory that teardown removes after stopping all sandbox processes.
 *
 * Skips when `paseo`, `tmux`, or `herdr-core` is missing, unless `PASEO_MUX_E2E_REQUIRED=1` (CI), which fails.
 */
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createHostClient } from "@getpaseo/client/node";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { z, ZodType } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MUX_BACKEND_OPTION, MUX_WORKSPACE_OPTION } from "../shared/model.js";
import {
  type MuxOverview,
  muxOverviewRpc,
  muxPaneCloseRpc,
  muxPaneCreateRpc,
  muxWorkspaceCreateRpc,
  type OverviewAgent,
  type OverviewTab,
  type OverviewWorkspace,
} from "../shared/rpc.js";
import {
  assertDaemonLogClean,
  assertPluginLogsClean,
  auditDaemonLogFiles,
  type DaemonLogGateOptions,
  formatLogViolations,
} from "./support/e2e-log-gate.js";
import {
  writeIsolatedDaemonConfig,
  writeRexUnreachableStub,
  writeUnavailableAgentCliStubs,
} from "./support/e2e-sandbox.js";
import {
  collectHerdrCoreOverviewTimeoutDiagnostics,
  type WaitForOptions,
  waitForWithDiagnostics,
} from "./support/e2e-timeout-diagnostics.js";

const DAEMON_LOG_GATE_OPTIONS: DaemonLogGateOptions = {
  allowlist: [
    {
      id: "intentional_negative_routing_errors",
      pattern:
        /^(?=.*Error handling message)(?=.*(?:backend is disabled under backendMode=|conflicts with requested backend)).*$/,
      reason:
        "Tests intentionally exercise conflicting backend options and disabled-backend creation requests and assert rejection.",
    },
  ],
};

const execFileAsync = promisify(execFile);

type DaemonClient = ReturnType<typeof createHostClient>;

const PLUGIN_ID = "paseo-mux";
const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SETTINGS_ID = "mux-connection";
const HC_BIN = "herdr-core";
const HC_SESSION = "s";

function hasBinary(bin: string, args: string[]): boolean {
  const res = spawnSync(bin, args, { stdio: "ignore", timeout: 10_000 });
  return res.error === undefined && res.status === 0;
}

const hasPaseo = hasBinary("paseo", ["--version"]);
const hasTmux = hasBinary("tmux", ["-V"]);
const hasHerdrCore = hasBinary(HC_BIN, ["--version"]);
const required = process.env.PASEO_MUX_E2E_REQUIRED === "1";
const runnable = hasPaseo && hasTmux && hasHerdrCore;

if (!runnable && required) {
  const missing = [
    hasPaseo ? null : "paseo",
    hasTmux ? null : "tmux",
    hasHerdrCore ? null : "herdr-core",
  ].filter(Boolean);
  throw new Error(`PASEO_MUX_E2E_REQUIRED=1 but ${missing.join(", ")} is missing from PATH`);
}

/** Env prefixes and names that could point the daemon, plugin, or backends at the user's real state. */
const LEAKY_ENV_PREFIXES = ["PASEO_", "HC_", "HERDR_", "REX_", "TMUX"];
const LEAKY_ENV_NAMES = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "PI_CODING_AGENT_DIR",
  "ANTIGRAVITY_CLI_CONFIG_DIR",
  "ANTIGRAVITY_AGENTAPI_EXE",
  "AGY_DATA_DIR",
];

function sandboxEnv(root: string, paseoHome: string, socket: string, binDir: string, hcSocket: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (LEAKY_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)) || LEAKY_ENV_NAMES.includes(key)) continue;
    if (key === "VITEST" || key.startsWith("VITEST_") || key === "NODE_ENV") continue;
    env[key] = value;
  }
  const nodeDir = dirname(process.execPath);
  const basePath = env.PATH ?? "/usr/bin:/bin";
  return {
    ...env,
    PATH: `${binDir}:${nodeDir}:${basePath}`,
    SHELL: "/bin/sh",
    PASEO_HOME: paseoHome,
    PASEO_LISTEN: socket,
    PASEO_RELAY_ENABLED: "false",
    HOME: join(root, "h"),
    XDG_RUNTIME_DIR: join(root, "r"),
    XDG_STATE_HOME: join(root, "s"),
    XDG_CONFIG_HOME: join(root, "c"),
    XDG_DATA_HOME: join(root, "d"),
    XDG_CACHE_HOME: join(root, "k"),
    TMUX_TMPDIR: root,
    HC_SESSION,
    HC_SOCKET: hcSocket,
  };
}

function waitFor<T>(
  label: string,
  probe: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 30_000,
  options?: WaitForOptions,
): Promise<T> {
  return waitForWithDiagnostics(label, probe, timeoutMs, options);
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface HcListedTerminal {
  address: string;
  state?: string;
  cwd?: string;
  labels?: Record<string, string>;
}

function findAgentInOverview(
  workspaces: readonly OverviewWorkspace[],
  predicate: (agent: OverviewAgent, tab: OverviewTab, workspace: OverviewWorkspace) => boolean,
): { workspace: OverviewWorkspace; tab: OverviewTab; agent: OverviewAgent } | undefined {
  for (const workspace of workspaces) {
    for (const tab of workspace.tabs) {
      for (const agent of tab.agents) {
        if (predicate(agent, tab, workspace)) return { workspace, tab, agent };
      }
    }
  }
  return undefined;
}

describe.skipIf(!runnable)("paseo daemon + real herdr-core & tmux dual-backend end-to-end (test:e2e:daemon)", () => {
  let root: string;
  let paseoHome: string;
  let socket: string;
  let hcSocket: string;
  let workDir: string;
  let workDir2: string;
  let workDirTmuxOnly: string;
  let env: NodeJS.ProcessEnv;
  let daemon: ChildProcess | undefined;
  let daemonLog: string;
  let client: DaemonClient;
  const trackedHcPids = new Set<number>();

  // Shared state across ordered cases against one isolated daemon + herdr-core + tmux sandbox.
  let hcPrimaryWsId: string;
  let hcPlainPane: { workspaceId: string; tabId: string; paneId: string; terminalId: string };
  let hcSession1: { agentId: string; terminalId: string; paneId: string; tabId: string };
  let hcSession2: { agentId: string; terminalId: string; paneId: string; tabId: string };
  let hcSecondWsId: string;

  const invoke = (method: string, input: unknown) => client.invokePluginRpc(PLUGIN_ID, method, input);
  const call = async <I extends ZodType, O extends ZodType>(contract: PluginRpcContract<I, O>, input: z.input<I>): Promise<z.output<O>> =>
    contract.output.parse(await invoke(contract.name, contract.input.parse(input))) as z.output<O>;

  const hc = (args: string[]) => execFileAsync(HC_BIN, args, { env, timeout: 10_000 });
  const tmux = (args: string[]) => execFileAsync("tmux", args, { env, timeout: 10_000 });

  async function listHcTerminals(): Promise<HcListedTerminal[]> {
    const { stdout } = await hc(["ls", "--json"]);
    const parsed = JSON.parse(stdout) as { terminals?: HcListedTerminal[] } | HcListedTerminal[];
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.terminals) ? parsed.terminals : [];
    return list.filter((t) => t && t.state !== "finished");
  }

  async function getHcTerminal(address: string): Promise<HcListedTerminal> {
    const { stdout } = await hc(["get", address, "--json"]);
    return JSON.parse(stdout) as HcListedTerminal;
  }

  async function listTmuxPaneIds(): Promise<string[]> {
    try {
      const { stdout } = await tmux(["list-panes", "-a", "-F", "#{pane_id}"]);
      return stdout.trim().split("\n").filter(Boolean);
    } catch {
      return [];
    }
  }

  async function recordHcPids(): Promise<void> {
    try {
      const { stdout } = await hc(["server", "status", "--json"]);
      const parsed = JSON.parse(stdout) as { pid?: number; holders?: Array<{ pid?: number }> };
      if (typeof parsed.pid === "number" && parsed.pid > 0) trackedHcPids.add(parsed.pid);
      for (const h of parsed.holders ?? []) {
        if (typeof h?.pid === "number" && h.pid > 0) trackedHcPids.add(h.pid);
      }
    } catch {
      // Server may already be stopped.
    }
  }

  async function writeSettings(patch: Record<string, unknown>): Promise<void> {
    const read = (await invoke(`settings.${SETTINGS_ID}.read`, {})) as { revision: string; values: Record<string, unknown> };
    const saved = (await invoke(`settings.${SETTINGS_ID}.write`, {
      revision: read.revision,
      values: { ...read.values, ...patch },
    })) as { status: string };
    expect(saved.status).toBe("saved");
  }

  async function waitForOverview<T>(
    label: string,
    match: (overview: MuxOverview) => T | undefined,
    context: { expectedAgentIds: readonly string[]; expectedWorkspaceId?: string },
    timeoutMs = 30_000,
  ): Promise<T> {
    let lastOverview: MuxOverview | undefined;
    return waitFor(
      label,
      async () => {
        const overview = await call(muxOverviewRpc, {});
        lastOverview = overview;
        return match(overview);
      },
      timeoutMs,
      {
        onTimeout: (info) =>
          collectHerdrCoreOverviewTimeoutDiagnostics({
            info,
            expectedAgentIds: context.expectedAgentIds,
            expectedWorkspaceId: context.expectedWorkspaceId,
            lastOverview,
            fetchOverview: () => call(muxOverviewRpc, {}),
            hc,
            client,
            pluginId: PLUGIN_ID,
            paseoHome,
            daemonLogPath: daemonLog,
            sandboxRoot: root,
          }),
      },
    );
  }

  beforeAll(async () => {
    // Keep root short under `/tmp` so macOS `sun_path` (104-byte cap) fits paseo, tmux, herdr-core & holder sockets.
    root = await realpath(await mkdtemp("/tmp/pmx-hce2e-"));
    paseoHome = join(root, "p");
    socket = join(root, "d.sock");
    hcSocket = join(root, "r", "herdr-core", `${HC_SESSION}.sock`);
    const binDir = join(root, "bin");
    workDir = join(root, "w");
    workDir2 = join(root, "w2");
    workDirTmuxOnly = join(root, "wt");
    daemonLog = join(root, "daemon.out");

    for (const dir of [
      paseoHome,
      binDir,
      workDir,
      workDir2,
      workDirTmuxOnly,
      join(root, "h"),
      join(root, "r", "herdr-core"),
      join(root, "s"),
      join(root, "c", "herdr-core"),
      join(root, "d"),
      join(root, "k"),
    ]) {
      await mkdir(dir, { recursive: true });
    }

    // Deterministic POSIX shell and no unsolicited agent notes in the isolated herdr-core daemon.
    await writeFile(join(root, "c", "herdr-core", "config.toml"), 'notes = false\nshell = ["/bin/sh"]\n', "utf8");

    // Zero-token stub `claude` binary: emits OSC 7501 idle status for herdr-core and an idle prompt for tmux.
    const claudeStub = join(binDir, "claude");
    await writeFile(
      claudeStub,
      [
        "#!/usr/bin/env node",
        'if (process.argv.includes("--version")) {',
        '  process.stdout.write("claude 0.0.0-e2e-stub\\n");',
        "  process.exit(0);",
        "}",
        'const exitClean = () => process.exit(0);',
        'process.on("SIGTERM", exitClean);',
        'process.on("SIGINT", exitClean);',
        'process.on("SIGHUP", exitClean);',
        'process.stdout.write("\\x1b]7501;app=claude:state=idle\\x1b\\\\");',
        'process.stdout.write("\\x1b]0;claude-e2e-stub\\x07");',
        'process.stdout.write("\\n❯ \\n? for shortcuts\\n");',
        // Like the real CLI, read keys in raw mode: a launch on tmux is not ready before that.
        "process.stdin.setRawMode?.(true);",
        'process.stdin.on("data", (keys) => keys.includes(3) && exitClean());',
        "setInterval(() => {}, 60_000);",
        "",
      ].join("\n"),
      "utf8",
    );
    await chmod(claudeStub, 0o755);

    // Stub `rex` and unstubbed agent CLIs on sandbox PATH so macOS hosts with `/Applications/Rex.app`
    // or local agent CLIs never leak into startup/probes.
    await writeRexUnreachableStub(binDir);
    await writeUnavailableAgentCliStubs(binDir, { exclude: ["claude"] });

    // Ensure login shells (e.g. tmux default shells on macOS running /etc/profile + path_helper) still resolve our stub first.
    const pathLine = `export PATH=${JSON.stringify(`${binDir}:${dirname(process.execPath)}`)}:"$PATH"\n`;
    for (const rc of [".profile", ".bash_profile", ".zprofile", ".zshrc"]) {
      await writeFile(join(root, "h", rc), pathLine, "utf8");
    }

    await writeIsolatedDaemonConfig(paseoHome);

    env = sandboxEnv(root, paseoHome, socket, binDir, hcSocket);

    // 1. Start isolated herdr-core inside sandbox (`HC_SOCKET` inside sandbox).
    const { stdout: hcStartOut } = await hc(["server", "start", "--json"]);
    const started = JSON.parse(hcStartOut) as { pid?: number };
    if (typeof started.pid === "number" && started.pid > 0) trackedHcPids.add(started.pid);
    expect(existsSync(hcSocket)).toBe(true);

    // 2. Start isolated paseo daemon in its own process group.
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

    client = createHostClient(`unix://${socket}`, { clientId: "paseo-mux-hc-e2e", clientType: "cli" });
    await waitFor("daemon connection", async () => {
      await client.connect();
      return true;
    });

    // 3. Stage plugin without node_modules (matching `git:` installs) and install into daemon.
    const staged = join(root, "plugin-src");
    await cp(PLUGIN_DIR, staged, { recursive: true, filter: (src) => basename(src) !== "node_modules" });
    const installed = await client.installDirectoryPlugin(staged);
    expect(installed).toMatchObject({ id: PLUGIN_ID, enabled: true, status: "running" });
    expect(installed.error ?? null).toBeNull();

    // Wait for mux-claude provider registration before running provider-launch tests.
    await waitFor("mux-claude provider", async () => {
      const snapshot = await client.getProvidersSnapshot();
      return snapshot.entries.some((entry) => String(entry.provider) === "mux-claude") ? true : undefined;
    });
  }, 180_000);

  afterAll(async () => {
    const problems: string[] = [];
    await client?.close().catch(() => {});

    // 1. Terminate paseo daemon process group.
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

    // 2. Stop isolated tmux server and confirm it is gone.
    if (env) {
      await tmux(["kill-server"]).catch(() => {});
      const remainingTmux = await listTmuxPaneIds();
      if (remainingTmux.length > 0) {
        problems.push(`sandbox tmux still has live panes after kill-server: ${remainingTmux.join(", ")}`);
      }
    }

    // 3. Kill remaining terminals and stop isolated herdr-core daemon + holders.
    if (env) {
      await recordHcPids();
      try {
        const terms = await listHcTerminals();
        for (const t of terms) {
          if (typeof t?.address === "string" && t.address) {
            await hc(["kill", t.address, "--json"]).catch(() => undefined);
          }
        }
      } catch {
        // Server may already be stopped.
      }

      await hc(["server", "stop", "--json"]).catch(() => undefined);

      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && [...trackedHcPids].some(isPidAlive)) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const lingering = [...trackedHcPids].filter(isPidAlive);
      if (lingering.length > 0) {
        problems.push(`herdr-core processes survived server stop: ${lingering.join(", ")}`);
        for (const pid of lingering) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }
        await new Promise((r) => setTimeout(r, 300));
        const unkillable = lingering.filter(isPidAlive);
        if (unkillable.length > 0) {
          problems.push(`herdr-core processes survived SIGKILL: ${unkillable.join(", ")}`);
        }
      }
    }

    // 4. Audit flushed daemon.log + daemon.out after daemon exit and before deleting sandbox directory.
    if (paseoHome) {
      const logViolations = await auditDaemonLogFiles(
        { paseoHome, daemonOutPath: daemonLog },
        DAEMON_LOG_GATE_OPTIONS,
      );
      if (logViolations.length > 0) problems.push(formatLogViolations(logViolations));
    }

    // 5. Delete sandbox directory and confirm removal.
    if (root) {
      await rm(root, { recursive: true, force: true });
      if (existsSync(root)) problems.push(`sandbox ${root} was not removed`);
    }

    if (problems.length > 0) throw new Error(problems.join("; "));
  }, 60_000);

  it("sees both isolated herdr-core and tmux under backendMode auto with zero user state", async () => {
    // Point `rexBin` at an absent sandbox path so macOS hosts with `/Applications/Rex.app` stay strictly isolated.
    await writeSettings({ backendMode: "auto", defaultLaunchBackend: "auto", rexBin: join(root, "bin", "no-rex") });

    const overview = await call(muxOverviewRpc, {});
    expect(overview.connection.status).toBe("connected");
    expect(overview.backends?.mode).toBe("auto");
    expect(overview.backends?.herdrCore).toMatchObject({ enabled: true, available: true, terminals: 0 });
    expect(overview.backends?.tmux).toMatchObject({ enabled: true, available: true, sessions: 0 });
    expect(overview.workspaces).toEqual([]);
    expect(overview.companion?.path?.startsWith(join(root, "h"))).toBe(true);
    expect(overview.paseoUsageGuard?.configPath).toBe(join(paseoHome, "config.json"));
  }, 60_000);

  it("creates 2 consecutive sessions in herdr-core with 2 distinct tab IDs (not collapsed into one tab or split pane)", async () => {
    const ws = await call(muxWorkspaceCreateRpc, { cwd: workDir, label: "hc-tabs", backend: "herdr-core" });
    hcPrimaryWsId = ws.workspaceId;
    expect(ws.workspaceId).toBe("hc:ws:hc-tabs");
    expect(ws.terminalId).toMatch(/^hc:t\d+$/);
    await recordHcPids();

    // Consecutive provider sessions (`mux-claude` -> `launchAgent` -> `tab.create(..., { label: "paseo" })`)
    // previously collided on `herdr.tab = "paseo"` and collapsed into the same tab as a split pane (PR #171).
    const agent1 = await client.createAgent({
      provider: "mux-claude",
      cwd: workDir,
      providerOptions: { [MUX_WORKSPACE_OPTION]: hcPrimaryWsId },
    });
    const agent2 = await client.createAgent({
      provider: "mux-claude",
      cwd: workDir,
      providerOptions: { [MUX_WORKSPACE_OPTION]: hcPrimaryWsId },
    });
    expect(agent1.id).not.toBe(agent2.id);

    const located = await waitForOverview(
      "both herdr-core provider sessions in overview",
      (overview) => {
        const first = findAgentInOverview(overview.workspaces, (a) => a.paseoAgentId === agent1.id);
        const second = findAgentInOverview(overview.workspaces, (a) => a.paseoAgentId === agent2.id);
        return first && second ? { overview, first, second } : undefined;
      },
      { expectedAgentIds: [agent1.id, agent2.id], expectedWorkspaceId: hcPrimaryWsId },
      30_000,
    );

    hcSession1 = {
      agentId: agent1.id,
      terminalId: located.first.agent.terminalId,
      paneId: located.first.agent.paneId,
      tabId: located.first.tab.tabId,
    };
    hcSession2 = {
      agentId: agent2.id,
      terminalId: located.second.agent.terminalId,
      paneId: located.second.agent.paneId,
      tabId: located.second.tab.tabId,
    };

    expect(located.first.workspace.backend).toBe("herdr-core");
    expect(located.first.workspace.workspaceId).toBe(hcPrimaryWsId);
    expect(located.second.workspace.backend).toBe("herdr-core");
    expect(located.second.workspace.workspaceId).toBe(hcPrimaryWsId);
    expect(located.first.agent).toMatchObject({ backend: "herdr-core", kind: "claude", plain: false });
    expect(located.second.agent).toMatchObject({ backend: "herdr-core", kind: "claude", plain: false });

    // 2 distinct tab IDs and 1 pane per tab (NOT collapsed into one tab, NOT split pane).
    expect(hcSession1.tabId).not.toBe(hcSession2.tabId);
    expect(located.first.tab.agents).toHaveLength(1);
    expect(located.second.tab.agents).toHaveLength(1);
    expect(hcSession1.tabId).toMatch(/^hc:tab:hc-tabs:tb[0-9a-f]{32}$/);
    expect(hcSession2.tabId).toMatch(/^hc:tab:hc-tabs:tb[0-9a-f]{32}$/);

    // Verify directly against real `herdr-core ls --json` + `herdr-core get <addr> --json` labels.
    const liveTerms = await listHcTerminals();
    const addr1 = hcSession1.terminalId.slice("hc:".length);
    const addr2 = hcSession2.terminalId.slice("hc:".length);
    expect(liveTerms.some((t) => t.address === addr1)).toBe(true);
    expect(liveTerms.some((t) => t.address === addr2)).toBe(true);
    const [term1, term2] = await Promise.all([getHcTerminal(addr1), getHcTerminal(addr2)]);
    expect(term1.labels?.["herdr.space"]).toBe("hc-tabs");
    expect(term2.labels?.["herdr.space"]).toBe("hc-tabs");
    expect(term1.labels?.["herdr.tab"]).not.toBe(term2.labels?.["herdr.tab"]);
    expect(term1.labels?.["herdr.tab"]).toMatch(/^tb[0-9a-f]{32}$/);
    expect(term2.labels?.["herdr.tab"]).toMatch(/^tb[0-9a-f]{32}$/);

    // Consecutive `mux.pane.create` calls must also allocate distinct `tb<32hex>` tab IDs.
    const plain1 = await call(muxPaneCreateRpc, { workspaceId: hcPrimaryWsId });
    const plain2 = await call(muxPaneCreateRpc, { workspaceId: hcPrimaryWsId });
    hcPlainPane = {
      workspaceId: plain1.workspaceId,
      tabId: plain1.tabId,
      paneId: plain1.paneId,
      terminalId: plain1.terminalId,
    };
    expect(plain1.tabId).not.toBe(plain2.tabId);
    expect(plain1.terminalId).not.toBe(plain2.terminalId);
    expect(plain1.tabId).toMatch(/^hc:tab:hc-tabs:tb[0-9a-f]{32}$/);
    expect(plain2.tabId).toMatch(/^hc:tab:hc-tabs:tb[0-9a-f]{32}$/);
  }, 120_000);

  it("closes a herdr-core terminal via mux.pane.close and updates both herdr-core and mux.overview", async () => {
    const closeAgent = await call(muxPaneCloseRpc, {
      terminalId: hcSession1.terminalId,
      paneId: hcSession1.paneId,
      archiveChat: true,
    });
    expect(closeAgent).toEqual({
      closed: true,
      archived: [hcSession1.agentId],
      archiveFailures: [],
    });

    // Terminal is truly terminated in herdr-core while session 2 remains live.
    const termsAfterAgentClose = await listHcTerminals();
    expect(termsAfterAgentClose.some((t) => `hc:${t.address}` === hcSession1.terminalId)).toBe(false);
    expect(termsAfterAgentClose.some((t) => `hc:${t.address}` === hcSession2.terminalId)).toBe(true);

    // `mux.overview` removes the closed pane and its tab while preserving session 2.
    const overviewAfterAgentClose = await call(muxOverviewRpc, {});
    expect(findAgentInOverview(overviewAfterAgentClose.workspaces, (a) => a.terminalId === hcSession1.terminalId)).toBeUndefined();
    expect(
      overviewAfterAgentClose.workspaces.some((w) => w.tabs.some((t) => t.tabId === hcSession1.tabId)),
    ).toBe(false);
    expect(findAgentInOverview(overviewAfterAgentClose.workspaces, (a) => a.terminalId === hcSession2.terminalId)).toBeDefined();

    // Closing a plain herdr-core shell pane also terminates it cleanly.
    const plainTarget = hcPlainPane ?? (await call(muxPaneCreateRpc, { workspaceId: hcPrimaryWsId }));
    const closePlain = await call(muxPaneCloseRpc, {
      terminalId: plainTarget.terminalId,
      paneId: plainTarget.paneId,
    });
    expect(closePlain).toEqual({ closed: true, archived: [], archiveFailures: [] });

    const termsAfterPlainClose = await listHcTerminals();
    expect(termsAfterPlainClose.some((t) => `hc:${t.address}` === plainTarget.terminalId)).toBe(false);

    const overviewAfterPlainClose = await call(muxOverviewRpc, {});
    expect(findAgentInOverview(overviewAfterPlainClose.workspaces, (a) => a.terminalId === plainTarget.terminalId)).toBeUndefined();
  }, 60_000);

  it("routes explicit backend and workspaceId strictly to herdr-core or tmux without silent fallback", async () => {
    // 1. Explicit `backend` on `mux.workspace.create` under `auto` mode.
    const hcCountBeforeTmuxWs = (await listHcTerminals()).length;
    const tmuxWs = await call(muxWorkspaceCreateRpc, { cwd: workDir2, label: "explicit-tmux", backend: "tmux" });
    expect(tmuxWs.workspaceId).toMatch(/^tmux:/);
    expect(tmuxWs.terminalId).toMatch(/^tmux:%\d+$/);
    expect(await listTmuxPaneIds()).toContain(tmuxWs.terminalId!.slice("tmux:".length));
    expect((await listHcTerminals()).length).toBe(hcCountBeforeTmuxWs);

    const tmuxCountBeforeHcWs = (await listTmuxPaneIds()).length;
    const hcWs2 = await call(muxWorkspaceCreateRpc, { cwd: workDir2, label: "explicit-hc", backend: "herdr-core" });
    hcSecondWsId = hcWs2.workspaceId;
    expect(hcWs2.workspaceId).toBe("hc:ws:explicit-hc");
    expect(hcWs2.terminalId).toMatch(/^hc:t\d+$/);
    expect((await listHcTerminals()).some((t) => `hc:${t.address}` === hcWs2.terminalId)).toBe(true);
    expect((await listTmuxPaneIds()).length).toBe(tmuxCountBeforeHcWs);

    // 2. Explicit `muxBackend: "tmux"` on provider launch in `workDir` (where `herdr-core` already has a workspace
    //    and outranks `tmux` in `auto` mode) must NEVER silently route to `herdr-core`.
    const hcCountBeforeTmuxAgent = (await listHcTerminals()).length;
    const tmuxExplicitAgent = await client.createAgent({
      provider: "mux-claude",
      cwd: workDir,
      providerOptions: { [MUX_BACKEND_OPTION]: "tmux" },
    });
    const tmuxExplicitRow = await waitForOverview(
      "explicit tmux provider session in overview",
      (overview) => findAgentInOverview(overview.workspaces, (a) => a.paseoAgentId === tmuxExplicitAgent.id),
      { expectedAgentIds: [tmuxExplicitAgent.id] },
      30_000,
    );
    expect(tmuxExplicitRow.workspace.backend).toBe("tmux");
    expect(tmuxExplicitRow.agent.backend).toBe("tmux");
    expect(tmuxExplicitRow.agent.terminalId).toMatch(/^tmux:%\d+$/);
    expect(await listTmuxPaneIds()).toContain(tmuxExplicitRow.agent.terminalId.slice("tmux:".length));
    expect((await listHcTerminals()).length).toBe(hcCountBeforeTmuxAgent);

    // 3. Explicit `muxWorkspaceId` targeting the `tmux` workspace at `workDir2` (where `herdr-core` ALSO has
    //    a workspace at `workDir2`) must create a tab inside that `tmux` workspace, never `herdr-core`.
    const hcCountBeforeTmuxWsAgent = (await listHcTerminals()).length;
    const tmuxWsAgent = await client.createAgent({
      provider: "mux-claude",
      cwd: workDir2,
      providerOptions: { [MUX_WORKSPACE_OPTION]: tmuxWs.workspaceId },
    });
    const tmuxWsRow = await waitForOverview(
      "explicit tmux workspaceId provider session in overview",
      (overview) => findAgentInOverview(overview.workspaces, (a) => a.paseoAgentId === tmuxWsAgent.id),
      { expectedAgentIds: [tmuxWsAgent.id], expectedWorkspaceId: tmuxWs.workspaceId },
      30_000,
    );
    expect(tmuxWsRow.workspace.backend).toBe("tmux");
    expect(tmuxWsRow.workspace.workspaceId).toBe(tmuxWs.workspaceId);
    expect(tmuxWsRow.agent.terminalId).toMatch(/^tmux:%\d+$/);
    expect((await listHcTerminals()).length).toBe(hcCountBeforeTmuxWsAgent);

    // 4. Explicit `muxBackend: "herdr-core"` on provider launch in `workDirTmuxOnly` (where ONLY `tmux` has a
    //    workspace at that cwd) must create on `herdr-core`, never reusing the `tmux` workspace.
    const tmuxOnlyWs = await call(muxWorkspaceCreateRpc, { cwd: workDirTmuxOnly, label: "tmux-only", backend: "tmux" });
    expect(tmuxOnlyWs.workspaceId).toMatch(/^tmux:/);
    const tmuxCountBeforeHcAgent = (await listTmuxPaneIds()).length;
    const hcExplicitAgent = await client.createAgent({
      provider: "mux-claude",
      cwd: workDirTmuxOnly,
      providerOptions: { [MUX_BACKEND_OPTION]: "herdr-core" },
    });
    const hcExplicitRow = await waitForOverview(
      "explicit herdr-core provider session in overview",
      (overview) => findAgentInOverview(overview.workspaces, (a) => a.paseoAgentId === hcExplicitAgent.id),
      { expectedAgentIds: [hcExplicitAgent.id] },
      30_000,
    );
    expect(hcExplicitRow.workspace.backend).toBe("herdr-core");
    expect(hcExplicitRow.agent.backend).toBe("herdr-core");
    expect(hcExplicitRow.agent.terminalId).toMatch(/^hc:t\d+$/);
    expect((await listHcTerminals()).some((t) => `hc:${t.address}` === hcExplicitRow.agent.terminalId)).toBe(true);
    expect((await listTmuxPaneIds()).length).toBe(tmuxCountBeforeHcAgent);

    // 5. Explicit `muxWorkspaceId` targeting the `herdr-core` workspace at `workDir2` must stay on `herdr-core`.
    const tmuxCountBeforeHcWsAgent = (await listTmuxPaneIds()).length;
    const hcWsAgent = await client.createAgent({
      provider: "mux-claude",
      cwd: workDir2,
      providerOptions: { [MUX_WORKSPACE_OPTION]: hcSecondWsId },
    });
    const hcWsRow = await waitForOverview(
      "explicit herdr-core workspaceId provider session in overview",
      (overview) => findAgentInOverview(overview.workspaces, (a) => a.paseoAgentId === hcWsAgent.id),
      { expectedAgentIds: [hcWsAgent.id], expectedWorkspaceId: hcSecondWsId },
      30_000,
    );
    expect(hcWsRow.workspace.backend).toBe("herdr-core");
    expect(hcWsRow.workspace.workspaceId).toBe(hcSecondWsId);
    expect(hcWsRow.agent.terminalId).toMatch(/^hc:t\d+$/);
    expect((await listTmuxPaneIds()).length).toBe(tmuxCountBeforeHcWsAgent);

    // 6. Conflicting `muxWorkspaceId` (herdr-core) + `muxBackend` (tmux) fails cleanly without touching either backend.
    const hcCountBeforeConflict = (await listHcTerminals()).length;
    const tmuxCountBeforeConflict = (await listTmuxPaneIds()).length;
    await expect(
      client.createAgent({
        provider: "mux-claude",
        cwd: workDir2,
        providerOptions: {
          [MUX_WORKSPACE_OPTION]: hcSecondWsId,
          [MUX_BACKEND_OPTION]: "tmux",
        },
      }),
    ).rejects.toThrow(/conflicts with requested backend tmux/);
    expect((await listHcTerminals()).length).toBe(hcCountBeforeConflict);
    expect((await listTmuxPaneIds()).length).toBe(tmuxCountBeforeConflict);
  }, 180_000);

  it("supports backendMode herdr-core exclusively and rejects explicit tmux workspace creation without fallback", async () => {
    await writeSettings({ backendMode: "herdr-core" });

    const overview = await call(muxOverviewRpc, {});
    expect(overview.connection.status).toBe("connected");
    expect(overview.backends?.mode).toBe("herdr-core");
    expect(overview.backends?.herdrCore).toMatchObject({ enabled: true, available: true });
    expect(overview.backends?.tmux).toMatchObject({ enabled: false, available: false });
    expect(overview.workspaces.length).toBeGreaterThanOrEqual(2);
    expect(overview.workspaces.every((ws) => ws.backend === "herdr-core")).toBe(true);

    // Explicit tmux request must fail cleanly rather than falling back to herdr-core.
    const hcCountBefore = (await listHcTerminals()).length;
    await expect(
      call(muxWorkspaceCreateRpc, { cwd: workDir, label: "tmux-disabled", backend: "tmux" }),
    ).rejects.toThrow(/tmux backend is disabled/);
    expect((await listHcTerminals()).length).toBe(hcCountBefore);

    // Creating and closing a tab directly under `backendMode: "herdr-core"` still works end-to-end.
    const tab = await call(muxPaneCreateRpc, { workspaceId: hcSecondWsId });
    expect(tab.tabId).toMatch(/^hc:tab:explicit-hc:tb[0-9a-f]{32}$/);
    expect((await listHcTerminals()).some((t) => `hc:${t.address}` === tab.terminalId)).toBe(true);

    const closed = await call(muxPaneCloseRpc, { terminalId: tab.terminalId, paneId: tab.paneId });
    expect(closed).toEqual({ closed: true, archived: [], archiveFailures: [] });
    expect((await listHcTerminals()).some((t) => `hc:${t.address}` === tab.terminalId)).toBe(false);
  }, 60_000);

  it("logged no uncaught errors or schema failures", async () => {
    assertPluginLogsClean(await client.getPluginLogs(PLUGIN_ID));
    await assertDaemonLogClean({ paseoHome, daemonOutPath: daemonLog }, DAEMON_LOG_GATE_OPTIONS);
  }, 30_000);
});
