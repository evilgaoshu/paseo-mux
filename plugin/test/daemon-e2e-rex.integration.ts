/**
 * End-to-end gate: a real, isolated `paseo daemon` paired with a real isolated Rex server AND real isolated
 * `herdr-core` and `tmux` servers. Covers Rex workspace/window/block creation through `mux.*` RPCs and provider
 * launches, real `mux.pane.close` on Rex blocks, launch routing across all three backends (explicit `muxBackend`,
 * explicit `muxWorkspaceId`, `defaultLaunchBackend: "rex"` under `auto`, conflicting options), and
 * `backendMode: "rex"`.
 *
 * Zero LLM tokens: a local `claude` stub on the sandbox `PATH` emits OSC 7501 idle status and an idle prompt.
 * Strict isolation: every path (PASEO_HOME, HOME, XDG_*, TMUX_TMPDIR, HC_SOCKET, REX_RUNTIME_DIR, agent config dirs)
 * points into one short `/tmp/pmx-rxe2e-*` directory that teardown removes after stopping all sandbox processes.
 * `REX_RUNTIME_DIR` matters: without it Rex keeps its socket in `/run/user/<uid>/rex` even when `XDG_RUNTIME_DIR` moves.
 *
 * Skips when `paseo`, `tmux`, `herdr-core` or Superlogical `rex` is missing, unless `PASEO_MUX_E2E_REQUIRED=1` (CI),
 * which fails.
 */
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createHostClient } from "@getpaseo/client/node";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { z, ZodType } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseRexVersionJson } from "../server/rex/parse.js";
import { MUX_BACKEND_OPTION, MUX_WORKSPACE_OPTION } from "../shared/model.js";
import {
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
  prepareIsolatedRexShellEnv,
  writeIsolatedDaemonConfig,
  writeUnavailableAgentCliStubs,
} from "./support/e2e-sandbox.js";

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
const REX_BIN = "rex";

const REX_SESSION_ID = /^rex:session:[0-9a-f-]{36}$/;
const REX_WINDOW_ID = /^rex:window:[0-9a-f-]{36}$/;
const REX_BLOCK_ID = /^rex:block:[0-9a-f-]{36}$/;

function hasBinary(bin: string, args: string[]): boolean {
  const res = spawnSync(bin, args, { stdio: "ignore", timeout: 10_000 });
  return res.error === undefined && res.status === 0;
}

/** Superlogical `rex` only: Debian/Fedora ship an unrelated Perl `rex` that has no `version --json`. */
function hasSuperlogicalRex(): boolean {
  const res = spawnSync(REX_BIN, ["--autostart=false", "version", "--json"], {
    encoding: "utf8",
    env: { ...process.env, REX_AUTOSTART: "0" },
    timeout: 10_000,
  });
  return res.error === undefined && res.status === 0 && parseRexVersionJson(res.stdout ?? "") !== null;
}

const hasPaseo = hasBinary("paseo", ["--version"]);
const hasTmux = hasBinary("tmux", ["-V"]);
const hasHerdrCore = hasBinary(HC_BIN, ["--version"]);
const hasRex = hasSuperlogicalRex();
const required = process.env.PASEO_MUX_E2E_REQUIRED === "1";
const runnable = hasPaseo && hasTmux && hasHerdrCore && hasRex;

if (!runnable && required) {
  const missing = [
    hasPaseo ? null : "paseo",
    hasTmux ? null : "tmux",
    hasHerdrCore ? null : "herdr-core",
    hasRex ? null : "Superlogical rex",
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
    REX_RUNTIME_DIR: join(root, "r"),
    REX_AUTOSTART: "0",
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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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

interface RexListedBlock {
  sessionId: string;
  sessionLabel: string;
  windowId: string;
  blockId: string;
}

describe.skipIf(!runnable)("paseo daemon + real Rex, herdr-core & tmux end-to-end (test:e2e:daemon)", () => {
  let root: string;
  let paseoHome: string;
  let socket: string;
  let hcSocket: string;
  let rexSocket: string;
  let workDir: string;
  let workDir2: string;
  let workDir3: string;
  let env: NodeJS.ProcessEnv;
  let daemon: ChildProcess | undefined;
  let daemonLog: string;
  let client: DaemonClient;
  const trackedHcPids = new Set<number>();
  const trackedRexPids = new Set<number>();

  // Shared state across ordered cases against one isolated daemon + Rex + herdr-core + tmux sandbox.
  let rexWsId: string;
  let rexSession1: { agentId: string; terminalId: string; paneId: string; tabId: string };
  let rexSession2: { agentId: string; terminalId: string; paneId: string; tabId: string };

  const invoke = (method: string, input: unknown) => client.invokePluginRpc(PLUGIN_ID, method, input);
  const call = async <I extends ZodType, O extends ZodType>(contract: PluginRpcContract<I, O>, input: z.input<I>): Promise<z.output<O>> =>
    contract.output.parse(await invoke(contract.name, contract.input.parse(input))) as z.output<O>;

  const hc = (args: string[]) => execFileAsync(HC_BIN, args, { env, timeout: 10_000 });
  const tmux = (args: string[]) => execFileAsync("tmux", args, { env, timeout: 10_000 });
  const rex = (args: string[]) => execFileAsync(REX_BIN, ["--autostart=false", ...args], { env, cwd: root, timeout: 10_000 });

  async function listHcTerminalIds(): Promise<string[]> {
    const { stdout } = await hc(["ls", "--json"]);
    const parsed = JSON.parse(stdout) as
      | { terminals?: Array<{ address?: string; state?: string }> }
      | Array<{ address?: string; state?: string }>;
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.terminals) ? parsed.terminals : [];
    return list.filter((t) => t && t.state !== "finished" && typeof t.address === "string").map((t) => `hc:${t.address}`);
  }

  async function listTmuxPaneIds(): Promise<string[]> {
    try {
      const { stdout } = await tmux(["list-panes", "-a", "-F", "#{pane_id}"]);
      return stdout.trim().split("\n").filter(Boolean).map((id) => `tmux:${id}`);
    } catch {
      return [];
    }
  }

  async function listRexBlocks(): Promise<RexListedBlock[]> {
    const { stdout } = await rex(["ls", "--json"]);
    const sessions = (JSON.parse(stdout) as { sessions?: Array<{ session_id?: string; label?: string }> }).sessions ?? [];
    const out: RexListedBlock[] = [];
    for (const session of sessions) {
      if (typeof session.session_id !== "string") continue;
      const { stdout: blocksOut } = await rex(["block", "ls", "-s", session.session_id, "--json"]);
      const blocks = (JSON.parse(blocksOut) as { blocks?: Array<{ block_id?: string; window_id?: string }> }).blocks ?? [];
      for (const block of blocks) {
        if (typeof block.block_id !== "string") continue;
        out.push({
          sessionId: session.session_id,
          sessionLabel: session.label ?? "",
          windowId: block.window_id ?? "",
          blockId: block.block_id,
        });
      }
    }
    return out;
  }

  const listRexBlockIds = async () => (await listRexBlocks()).map((b) => `rex:${b.blockId}`);

  async function backendCounts(): Promise<{ rex: number; hc: number; tmux: number }> {
    const [rexIds, hcIds, tmuxIds] = await Promise.all([listRexBlockIds(), listHcTerminalIds(), listTmuxPaneIds()]);
    return { rex: rexIds.length, hc: hcIds.length, tmux: tmuxIds.length };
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

  async function launchAndLocate(
    label: string,
    cwd: string,
    providerOptions: Record<string, unknown>,
  ): Promise<{ agentId: string; row: NonNullable<ReturnType<typeof findAgentInOverview>> }> {
    const agent = await client.createAgent({ provider: "mux-claude", cwd, providerOptions });
    const row = await waitFor(label, async () => {
      const overview = await call(muxOverviewRpc, {});
      return findAgentInOverview(overview.workspaces, (a) => a.paseoAgentId === agent.id);
    }, 30_000);
    return { agentId: agent.id, row };
  }

  beforeAll(async () => {
    // Keep root short under `/tmp` so macOS `sun_path` (104-byte cap) fits paseo, tmux, herdr-core and Rex sockets.
    root = await realpath(await mkdtemp("/tmp/pmx-rxe2e-"));
    paseoHome = join(root, "p");
    socket = join(root, "d.sock");
    hcSocket = join(root, "r", "herdr-core", `${HC_SESSION}.sock`);
    rexSocket = join(root, "r", "server.sock");
    const binDir = join(root, "bin");
    workDir = join(root, "w");
    workDir2 = join(root, "w2");
    workDir3 = join(root, "w3");
    daemonLog = join(root, "daemon.out");

    for (const dir of [
      paseoHome,
      binDir,
      workDir,
      workDir2,
      workDir3,
      join(root, "h"),
      join(root, "r", "herdr-core"),
      join(root, "s"),
      join(root, "c", "herdr-core"),
      join(root, "d"),
      join(root, "k"),
    ]) {
      await mkdir(dir, { recursive: true });
    }

    await writeFile(join(root, "c", "herdr-core", "config.toml"), 'notes = false\nshell = ["/bin/sh"]\n', "utf8");

    // Zero-token stub `claude` (`#!<binDir>/node` so process probes see `argv = [node, .../bin/claude]` everywhere):
    // OSC 7501 idle status for herdr-core and Rex, an idle prompt for tmux, then stays alive until killed.
    const nodeLink = join(binDir, "node");
    await symlink(process.execPath, nodeLink);
    const claudeStub = join(binDir, "claude");
    await writeFile(
      claudeStub,
      [
        `#!${nodeLink}`,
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
    await writeUnavailableAgentCliStubs(binDir, { exclude: ["claude"] });

    // Login shells (tmux on macOS runs /etc/profile + path_helper) must still resolve the stub first.
    const pathLine = `export PATH=${JSON.stringify(`${binDir}:${dirname(process.execPath)}`)}:"$PATH"\n`;
    for (const rc of [".profile", ".bash_profile", ".bashrc", ".zprofile", ".zshrc"]) {
      await writeFile(join(root, "h", rc), pathLine, "utf8");
    }

    await writeIsolatedDaemonConfig(paseoHome);

    env = sandboxEnv(root, paseoHome, socket, binDir, hcSocket);

    // 1. Isolated Rex server. Refuse to start unless the CLI resolves to the sandbox socket.
    const probe = spawnSync(REX_BIN, ["--autostart=false", "server", "status", "--json"], { encoding: "utf8", env, timeout: 10_000 });
    if (probe.status === 0 || !`${probe.stderr}`.includes(rexSocket)) {
      throw new Error(`rex does not resolve to the sandbox socket ${rexSocket}: ${probe.stdout}${probe.stderr}`);
    }
    const rexServerEnv = await prepareIsolatedRexShellEnv({
      baseEnv: env,
      homeDir: join(root, "h"),
      zdotDir: join(root, "zdot"),
      pathPrefixDirs: [binDir, dirname(process.execPath)],
    });
    const rexOut = openSync(join(root, "rex-server.out"), "a");
    const rexServer = spawn(
      REX_BIN,
      ["server", "run", "--restore=false", "--no-fs", "--state-dir", join(root, "s", "rex-server")],
      { env: rexServerEnv, cwd: root, stdio: ["ignore", rexOut, rexOut] },
    );
    closeSync(rexOut);
    if (rexServer.pid) trackedRexPids.add(rexServer.pid);
    await waitFor("rex server", async () => {
      const { stdout } = await rex(["server", "status", "--json"]);
      const status = JSON.parse(stdout) as { endpoint?: string };
      if (status.endpoint !== `unix://${rexSocket}`) throw new Error(`rex server listens on ${status.endpoint}`);
      return true;
    }, 15_000);

    // 2. Isolated herdr-core.
    const { stdout: hcStartOut } = await hc(["server", "start", "--json"]);
    const started = JSON.parse(hcStartOut) as { pid?: number };
    if (typeof started.pid === "number" && started.pid > 0) trackedHcPids.add(started.pid);
    expect(existsSync(hcSocket)).toBe(true);

    // 3. Isolated paseo daemon in its own process group.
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

    client = createHostClient(`unix://${socket}`, { clientId: "paseo-mux-rex-e2e", clientType: "cli" });
    await waitFor("daemon connection", async () => {
      await client.connect();
      return true;
    });

    // 4. Stage plugin without node_modules (matching `git:` installs) and install into daemon.
    const staged = join(root, "plugin-src");
    await cp(PLUGIN_DIR, staged, { recursive: true, filter: (src) => basename(src) !== "node_modules" });
    const installed = await client.installDirectoryPlugin(staged);
    expect(installed).toMatchObject({ id: PLUGIN_ID, enabled: true, status: "running" });
    expect(installed.error ?? null).toBeNull();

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

    if (env) {
      // 2. Stop isolated tmux server.
      await tmux(["kill-server"]).catch(() => {});
      const remainingTmux = await listTmuxPaneIds();
      if (remainingTmux.length > 0) problems.push(`sandbox tmux still has live panes: ${remainingTmux.join(", ")}`);

      // 3. Kill herdr-core terminals and stop the isolated herdr-core daemon + holders.
      await recordHcPids();
      for (const id of await listHcTerminalIds().catch(() => [] as string[])) {
        await hc(["kill", id.slice("hc:".length), "--json"]).catch(() => undefined);
      }
      await hc(["server", "stop", "--json"]).catch(() => undefined);

      // 4. Kill Rex sessions and stop the isolated Rex server.
      try {
        const sessions = new Set((await listRexBlocks()).map((b) => b.sessionId));
        const { stdout } = await rex(["ls", "--json"]);
        for (const s of (JSON.parse(stdout) as { sessions?: Array<{ session_id?: string }> }).sessions ?? []) {
          if (typeof s.session_id === "string") sessions.add(s.session_id);
        }
        for (const sessionId of sessions) await rex(["kill", sessionId]).catch(() => undefined);
      } catch {
        // Server may already be stopped.
      }
      await rex(["server", "stop"]).catch(() => undefined);

      const tracked = [...trackedHcPids, ...trackedRexPids];
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && tracked.some(isPidAlive)) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const lingering = tracked.filter(isPidAlive);
      if (lingering.length > 0) {
        problems.push(`herdr-core/Rex server processes survived stop: ${lingering.join(", ")}`);
        for (const pid of lingering) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }
      }
    }

    // 5. Audit flushed daemon.log + daemon.out after daemon exit and before deleting sandbox directory.
    if (paseoHome) {
      const logViolations = await auditDaemonLogFiles(
        { paseoHome, daemonOutPath: daemonLog },
        DAEMON_LOG_GATE_OPTIONS,
      );
      if (logViolations.length > 0) problems.push(formatLogViolations(logViolations));
    }

    // 6. Delete sandbox directory and confirm removal.
    if (root) {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      if (existsSync(root)) problems.push(`sandbox ${root} was not removed`);
    }

    if (problems.length > 0) throw new Error(problems.join("; "));
  }, 60_000);

  it("sees isolated Rex, herdr-core and tmux under backendMode auto with zero user state", async () => {
    // Empty `rexBin` auto-discovers the real `rex` on PATH (the sandbox PATH has no `rex` stub).
    await writeSettings({ backendMode: "auto", defaultLaunchBackend: "auto", rexBin: "" });

    const overview = await waitFor("all three backends available", async () => {
      const ov = await call(muxOverviewRpc, {});
      return ov.backends?.rex?.available ? ov : undefined;
    }, 30_000);
    expect(overview.connection.status).toBe("connected");
    expect(overview.backends?.mode).toBe("auto");
    expect(overview.backends?.rex).toMatchObject({ enabled: true, available: true, sessions: 0, error: null });
    expect(overview.backends?.rex?.version).toBeTruthy();
    expect(overview.backends?.herdrCore).toMatchObject({ enabled: true, available: true, terminals: 0 });
    expect(overview.backends?.tmux).toMatchObject({ enabled: true, available: true, sessions: 0 });
    expect(overview.workspaces).toEqual([]);
  }, 60_000);

  it("creates a Rex workspace and puts 2 consecutive provider sessions in 2 distinct Rex windows", async () => {
    const before = await backendCounts();
    const ws = await call(muxWorkspaceCreateRpc, { cwd: workDir, label: "rex-tabs", backend: "rex" });
    rexWsId = ws.workspaceId;
    expect(ws.workspaceId).toMatch(REX_SESSION_ID);
    expect(ws.terminalId).toMatch(REX_BLOCK_ID);

    const blocks = await listRexBlocks();
    const root1 = blocks.find((b) => `rex:${b.blockId}` === ws.terminalId);
    expect(root1).toBeDefined();
    expect(`rex:${root1!.sessionId}`).toBe(rexWsId);
    expect(root1!.sessionLabel).toBe("rex-tabs");
    expect(await backendCounts()).toEqual({ ...before, rex: before.rex + 1 });

    const first = await launchAndLocate("first Rex provider session in overview", workDir, { [MUX_WORKSPACE_OPTION]: rexWsId });
    const second = await launchAndLocate("second Rex provider session in overview", workDir, { [MUX_WORKSPACE_OPTION]: rexWsId });
    expect(first.agentId).not.toBe(second.agentId);

    for (const { row } of [first, second]) {
      expect(row.workspace.backend).toBe("rex");
      expect(row.workspace.workspaceId).toBe(rexWsId);
      expect(row.tab.tabId).toMatch(REX_WINDOW_ID);
      expect(row.tab.agents).toHaveLength(1);
      expect(row.agent.terminalId).toMatch(REX_BLOCK_ID);
      expect(row.agent).toMatchObject({ backend: "rex", plain: false });
    }
    expect(first.row.tab.tabId).not.toBe(second.row.tab.tabId);

    // The stub `claude` is detected as the agent (process probe + OSC 7501) in both new blocks.
    for (const { agentId } of [first, second]) {
      const detected = await waitFor("Rex claude detection", async () => {
        const overview = await call(muxOverviewRpc, {});
        const hit = findAgentInOverview(overview.workspaces, (a) => a.paseoAgentId === agentId);
        return hit?.agent.kind === "claude" ? hit : undefined;
      });
      expect(detected.agent.kind).toBe("claude");
    }

    rexSession1 = { agentId: first.agentId, terminalId: first.row.agent.terminalId, paneId: first.row.agent.paneId, tabId: first.row.tab.tabId };
    rexSession2 = { agentId: second.agentId, terminalId: second.row.agent.terminalId, paneId: second.row.agent.paneId, tabId: second.row.tab.tabId };

    // Both blocks live in the Rex session, each in its own window.
    const after = await listRexBlocks();
    const b1 = after.find((b) => `rex:${b.blockId}` === rexSession1.terminalId);
    const b2 = after.find((b) => `rex:${b.blockId}` === rexSession2.terminalId);
    expect(b1 && `rex:${b1.sessionId}`).toBe(rexWsId);
    expect(b2 && `rex:${b2.sessionId}`).toBe(rexWsId);
    expect(b1!.windowId).not.toBe(b2!.windowId);
    expect(`rex:${b1!.windowId}`).toBe(rexSession1.tabId);
    expect(`rex:${b2!.windowId}`).toBe(rexSession2.tabId);
  }, 120_000);

  it("closes Rex blocks via mux.pane.close and updates both Rex and mux.overview", async () => {
    const closeAgent = await call(muxPaneCloseRpc, {
      terminalId: rexSession1.terminalId,
      paneId: rexSession1.paneId,
      archiveChat: true,
    });
    expect(closeAgent).toEqual({ closed: true, archived: [rexSession1.agentId], archiveFailures: [] });

    const idsAfterAgentClose = await listRexBlockIds();
    expect(idsAfterAgentClose).not.toContain(rexSession1.terminalId);
    expect(idsAfterAgentClose).toContain(rexSession2.terminalId);

    const overviewAfterAgentClose = await waitFor("closed Rex pane gone from overview", async () => {
      const ov = await call(muxOverviewRpc, {});
      return findAgentInOverview(ov.workspaces, (a) => a.terminalId === rexSession1.terminalId) ? undefined : ov;
    }, 15_000);
    expect(overviewAfterAgentClose.workspaces.some((w) => w.tabs.some((t) => t.tabId === rexSession1.tabId))).toBe(false);
    expect(findAgentInOverview(overviewAfterAgentClose.workspaces, (a) => a.terminalId === rexSession2.terminalId)).toBeDefined();

    // A plain Rex shell tab created through `mux.pane.create` closes cleanly too.
    const plain = await call(muxPaneCreateRpc, { workspaceId: rexWsId });
    expect(plain.tabId).toMatch(REX_WINDOW_ID);
    expect(plain.terminalId).toMatch(REX_BLOCK_ID);
    expect(await listRexBlockIds()).toContain(plain.terminalId);

    const closePlain = await call(muxPaneCloseRpc, { terminalId: plain.terminalId, paneId: plain.paneId });
    expect(closePlain).toEqual({ closed: true, archived: [], archiveFailures: [] });
    expect(await listRexBlockIds()).not.toContain(plain.terminalId);
  }, 60_000);

  it("routes explicit backend, workspaceId and defaultLaunchBackend to Rex, herdr-core or tmux without silent fallback", async () => {
    // Give workDir2 a herdr-core and a tmux workspace: both would win an `auto` cwd lookup over a new Rex workspace.
    const hcWs = await call(muxWorkspaceCreateRpc, { cwd: workDir2, label: "w2-hc", backend: "herdr-core" });
    const tmuxWs = await call(muxWorkspaceCreateRpc, { cwd: workDir2, label: "w2-tmux", backend: "tmux" });
    expect(hcWs.workspaceId).toBe("hc:ws:w2-hc");
    expect(tmuxWs.workspaceId).toMatch(/^tmux:/);

    // 1. Explicit `muxBackend: "rex"` at workDir2 lands on Rex and touches neither herdr-core nor tmux.
    let before = await backendCounts();
    const toRex = await launchAndLocate("explicit Rex provider session", workDir2, { [MUX_BACKEND_OPTION]: "rex" });
    expect(toRex.row.workspace.backend).toBe("rex");
    expect(toRex.row.agent.backend).toBe("rex");
    expect(toRex.row.agent.terminalId).toMatch(REX_BLOCK_ID);
    expect(await listRexBlockIds()).toContain(toRex.row.agent.terminalId);
    expect(await backendCounts()).toEqual({ ...before, rex: before.rex + 1 });

    // 2. Explicit `muxWorkspaceId` of the tmux workspace stays on tmux even though Rex now has a workspace at workDir2.
    before = await backendCounts();
    const toTmux = await launchAndLocate("explicit tmux workspaceId provider session", workDir2, {
      [MUX_WORKSPACE_OPTION]: tmuxWs.workspaceId,
    });
    expect(toTmux.row.workspace.workspaceId).toBe(tmuxWs.workspaceId);
    expect(toTmux.row.agent.terminalId).toMatch(/^tmux:%\d+$/);
    expect(await backendCounts()).toEqual({ ...before, tmux: before.tmux + 1 });

    // 3. Explicit `muxWorkspaceId` of the Rex workspace from step 1 opens a new window in that Rex session.
    before = await backendCounts();
    const toRexWs = await launchAndLocate("explicit Rex workspaceId provider session", workDir2, {
      [MUX_WORKSPACE_OPTION]: toRex.row.workspace.workspaceId,
    });
    expect(toRexWs.row.workspace.workspaceId).toBe(toRex.row.workspace.workspaceId);
    expect(toRexWs.row.tab.tabId).not.toBe(toRex.row.tab.tabId);
    expect(await backendCounts()).toEqual({ ...before, rex: before.rex + 1 });

    // 4. `defaultLaunchBackend: "rex"` under `auto` sends an option-less launch to Rex, although herdr-core outranks it.
    await writeSettings({ backendMode: "auto", defaultLaunchBackend: "rex" });
    before = await backendCounts();
    const byDefault = await launchAndLocate("defaultLaunchBackend=rex provider session", workDir3, {});
    expect(byDefault.row.workspace.backend).toBe("rex");
    expect(byDefault.row.agent.terminalId).toMatch(REX_BLOCK_ID);
    expect(await backendCounts()).toEqual({ ...before, rex: before.rex + 1 });

    // 5. An explicit `muxBackend` still beats `defaultLaunchBackend`.
    before = await backendCounts();
    const overrideDefault = await launchAndLocate("explicit herdr-core over defaultLaunchBackend=rex", workDir3, {
      [MUX_BACKEND_OPTION]: "herdr-core",
    });
    expect(overrideDefault.row.workspace.backend).toBe("herdr-core");
    expect(await backendCounts()).toEqual({ ...before, hc: before.hc + 1 });
    await writeSettings({ defaultLaunchBackend: "auto" });

    // 6. Conflicting Rex `muxWorkspaceId` + `muxBackend: "herdr-core"` fails cleanly without touching any backend.
    before = await backendCounts();
    await expect(
      client.createAgent({
        provider: "mux-claude",
        cwd: workDir,
        providerOptions: { [MUX_WORKSPACE_OPTION]: rexWsId, [MUX_BACKEND_OPTION]: "herdr-core" },
      }),
    ).rejects.toThrow(/conflicts with requested backend herdr-core/);
    expect(await backendCounts()).toEqual(before);
  }, 180_000);

  it("supports backendMode rex exclusively and rejects explicit tmux and herdr-core creation without fallback", async () => {
    await writeSettings({ backendMode: "rex" });

    const overview = await waitFor("backendMode rex overview", async () => {
      const ov = await call(muxOverviewRpc, {});
      return ov.backends?.mode === "rex" ? ov : undefined;
    });
    expect(overview.connection.status).toBe("connected");
    expect(overview.backends?.rex).toMatchObject({ enabled: true, available: true });
    expect(overview.backends?.herdrCore).toMatchObject({ enabled: false, available: false });
    expect(overview.backends?.tmux).toMatchObject({ enabled: false, available: false });
    expect(overview.workspaces.length).toBeGreaterThanOrEqual(2);
    expect(overview.workspaces.every((ws) => ws.backend === "rex")).toBe(true);

    const before = await backendCounts();
    await expect(call(muxWorkspaceCreateRpc, { cwd: workDir, label: "tmux-disabled", backend: "tmux" })).rejects.toThrow(
      /tmux backend is disabled/,
    );
    await expect(
      call(muxWorkspaceCreateRpc, { cwd: workDir, label: "hc-disabled", backend: "herdr-core" }),
    ).rejects.toThrow(/herdr-core backend is disabled/);
    expect(await backendCounts()).toEqual(before);

    // Creating and closing a Rex tab directly under `backendMode: "rex"` still works end-to-end.
    const tab = await call(muxPaneCreateRpc, { workspaceId: rexWsId });
    expect(tab.tabId).toMatch(REX_WINDOW_ID);
    expect(await listRexBlockIds()).toContain(tab.terminalId);
    const closed = await call(muxPaneCloseRpc, { terminalId: tab.terminalId, paneId: tab.paneId });
    expect(closed).toEqual({ closed: true, archived: [], archiveFailures: [] });
    expect(await listRexBlockIds()).not.toContain(tab.terminalId);
  }, 60_000);

  it("logged no uncaught errors or schema failures", async () => {
    assertPluginLogsClean(await client.getPluginLogs(PLUGIN_ID));
    await assertDaemonLogClean({ paseoHome, daemonOutPath: daemonLog }, DAEMON_LOG_GATE_OPTIONS);
  }, 30_000);
});
