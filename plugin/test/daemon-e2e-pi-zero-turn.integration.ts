/**
 * End-to-end Zero-Turn Pi & History Consistency gate (Issue #247):
 * Runs a deterministic zero-token fake Pi 1.9.1 process (`test/support/fake-pi.cjs`) inside real
 * tmux panes, real herdr-core panes, and real Rex blocks driven through a real, isolated `paseo daemon`
 * and `@getpaseo/client` (one suite per backend).
 *
 * Covers:
 * 1. 0-turn Pi WITHOUT companion: binds without freezing (lazy ref); Turn 1 persists v3 JSONL + emits
 *    OSC 7577 -> `herdr-core` adopts the ref and attaches JSONL history; `tmux` and `rex` stay active in
 *    status mode without freezing.
 * 2. 0-turn Pi WITH companion: discovers `sessionFile` at Turn 0 before any `.jsonl` file exists on disk,
 *    submits Turn 1 over the private companion Unix socket, and attaches full JSONL history on all 3 backends.
 * 2b. Stop during a slow companion turn (#521): the turn ends as stopped (the fake records the aborted row real Pi
 *    writes) and the next message is accepted and completes.
 * 2d. A companion turn that ends with an API error (OSC 7501 `error`): the next message is accepted and completes (#691).
 * 2e. `/compact` in a companion chat is typed into Pi, and a message sent while Pi compacts arrives once (#693).
 * 3. `+ New` Pi (`createAgent({ provider: "mux-pi" })`): launches a 0-turn Pi without freezing and completes Turn 1.
 * 4. Two 0-turn Pi panes in the SAME cwd: both bind cleanly and never cross-bind or cross-deliver prompts.
 * 5. Plugin reload (`reloadPlugin`): bindings recover cleanly and subsequent messages complete without
 *    `agent.provider_history.diverged`.
 * 6. Replacement freeze guard: after foreground process replacement in a bound Pi pane, the old chat
 *    freezes to `readonly` and refuses writes with zero bytes reaching the replacement process.
 * 7. Runtime log gate (`assertPluginLogsClean` + `assertDaemonLogClean`): asserts ZERO uncaught errors,
 *    ZERO slow-request stalls, and ZERO `agent.provider_history.diverged` events.
 *
 * Strict isolation: never touches `~/.paseo`, user's tmux/herdr-core/Rex servers, or user Pi config dirs.
 * Zero LLM token usage.
 */
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createHostClient } from "@getpaseo/client/node";
import type { PluginRpcContract } from "@getpaseo/plugin";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ZodType, z } from "zod";
import { COMPANION_SHA256 } from "../server/harness/pi/companion-hash.js";
import { resolveHerdrCoreSocketPath } from "../server/herdr-core/transport.js";
import { parseRexVersionJson } from "../server/rex/parse.js";
import { muxChatCurrentOpenRpc, muxChatCurrentRpc } from "../shared/current-chat.js";
import { MUX_BIND_OPTION } from "../shared/model.js";
import {
  muxChatReconnectRpc,
  muxCompanionRpc,
  muxOverviewRpc,
  muxPaneCloseRpc,
  muxPaneCreateRpc,
  muxWorkspaceCreateRpc,
  type OverviewAgent,
} from "../shared/rpc.js";
import {
  assertDaemonLogClean,
  assertPluginLogsClean,
  auditDaemonLogFiles,
  createScopedAgentWriteRefusalAllowlistEntry,
  type DaemonLogGateOptions,
  formatLogViolations,
} from "./support/e2e-log-gate.js";
import {
  prepareIsolatedRexShellEnv,
  writeIsolatedDaemonConfig,
  writeRexUnreachableStub,
  writeUnavailableAgentCliStubs,
} from "./support/e2e-sandbox.js";

const execFileAsync = promisify(execFile);

type DaemonClient = ReturnType<typeof createHostClient>;

const PLUGIN_ID = "paseo-mux";
const SETTINGS_ID = "mux-connection";
const HC_BIN = "herdr-core";
const HC_SESSION = "s";
const REX_BIN = "rex";
const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_PI_SRC = join(PLUGIN_DIR, "test", "support", "fake-pi.cjs");

function hasBinary(bin: string, args: string[]): boolean {
  const res = spawnSync(bin, args, { stdio: "ignore", timeout: 10_000 });
  return res.error === undefined && res.status === 0;
}

const hasPaseo = hasBinary("paseo", ["--version"]);
const hasTmux = hasBinary("tmux", ["-V"]);
const hasHerdrCore = hasBinary(HC_BIN, ["--version"]);
/** Superlogical `rex` only: Debian/Fedora ship an unrelated Perl `rex` that has no `version --json`. */
const hasRex = (() => {
  const res = spawnSync(REX_BIN, ["--autostart=false", "version", "--json"], {
    encoding: "utf8",
    env: { ...process.env, REX_AUTOSTART: "0" },
    timeout: 10_000,
  });
  return res.error === undefined && res.status === 0 && parseRexVersionJson(res.stdout ?? "") !== null;
})();
const required = process.env.PASEO_MUX_E2E_REQUIRED === "1";
const tmuxRunnable = hasPaseo && hasTmux;
const herdrRunnable = hasPaseo && hasHerdrCore;
const rexRunnable = hasPaseo && hasRex;

if (!tmuxRunnable && required) {
  throw new Error(`PASEO_MUX_E2E_REQUIRED=1 but ${hasPaseo ? "" : "paseo "}${hasTmux ? "" : "tmux "}is missing from PATH`);
}
if (!herdrRunnable && required) {
  throw new Error(`PASEO_MUX_E2E_REQUIRED=1 but ${hasPaseo ? "" : "paseo "}${hasHerdrCore ? "" : "herdr-core "}is missing from PATH`);
}
if (!rexRunnable && required) {
  throw new Error(`PASEO_MUX_E2E_REQUIRED=1 but ${hasPaseo ? "" : "paseo "}${hasRex ? "" : "Superlogical rex "}is missing from PATH`);
}

/** Env prefixes and names that could point the daemon, plugin, or fake-pi at host state; all are dropped. */
const LEAKY_ENV_PREFIXES = ["PASEO_", "HC_", "HERDR_", "REX_", "TMUX", "FAKE_CLAUDE_", "FAKE_PI_"];
const LEAKY_ENV_NAMES = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
  "ANTIGRAVITY_CLI_CONFIG_DIR",
  "ANTIGRAVITY_AGENTAPI_EXE",
  "AGY_DATA_DIR",
  "OSC7577_TOKEN",
];

interface FakePiEvent {
  ts: string;
  pid: number;
  cwd?: string;
  sessionId: string;
  sessionFile: string;
  event: string;
  text?: string;
  source?: string;
  reason?: string;
  filePersisted?: boolean;
  withCompanion?: boolean;
  socketPath?: string;
  argv?: string[];
  oldSessionId?: string | null;
  newSessionId?: string;
}

function sandboxEnv(
  root: string,
  paseoHome: string,
  socket: string,
  binDir: string,
  eventLogPath: string,
  hcSocketPath: string,
): NodeJS.ProcessEnv {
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
    // Isolate Pi sessions and extensions strictly inside the sandbox on both macOS and Linux.
    PI_CODING_AGENT_DIR: join(root, "h", ".pi", "agent"),
    XDG_RUNTIME_DIR: join(root, "r"),
    XDG_STATE_HOME: join(root, "s"),
    XDG_CONFIG_HOME: join(root, "c"),
    XDG_DATA_HOME: join(root, "d"),
    XDG_CACHE_HOME: join(root, "k"),
    TMUX_TMPDIR: root,
    HC_SESSION,
    HC_SOCKET: hcSocketPath,
    REX_RUNTIME_DIR: join(root, "r"),
    REX_AUTOSTART: "0",
    FAKE_PI_EVENT_LOG: eventLogPath,
    FAKE_PI_COMPANION_SHA256: COMPANION_SHA256,
    FAKE_PI_TURN_MS: "200",
    FAKE_PI_STEER_DRAIN_MS: "250",
  };
}

async function waitFor<T>(
  label: string,
  probe: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 30_000,
  intervalMs = 150,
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

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readEvents(eventLogPath: string): Promise<FakePiEvent[]> {
  if (!existsSync(eventLogPath)) return [];
  const raw = await readFile(eventLogPath, "utf8").catch(() => "");
  const out: FakePiEvent[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as FakePiEvent);
    } catch {
      // Ignore partial line during concurrent append.
    }
  }
  return out;
}

function findOverviewAgent(
  overview: z.output<typeof muxOverviewRpc.output>,
  terminalId: string,
): OverviewAgent | undefined {
  for (const ws of overview.workspaces) {
    for (const tab of ws.tabs) {
      for (const agent of tab.agents) {
        if (agent.terminalId === terminalId) return agent;
      }
    }
  }
  return undefined;
}

function findOverviewByPaseoAgentId(
  overview: z.output<typeof muxOverviewRpc.output>,
  paseoAgentId: string,
): OverviewAgent | undefined {
  for (const ws of overview.workspaces) {
    for (const tab of ws.tabs) {
      for (const agent of tab.agents) {
        if (agent.paseoAgentId === paseoAgentId) return agent;
      }
    }
  }
  return undefined;
}

function extractTimelineTexts(payload: unknown): Array<{ type: string; text: string }> {
  const entries = (payload as { entries?: Array<{ item?: { type?: string; text?: string } }> })?.entries ?? [];
  const items: Array<{ type: string; text: string }> = [];
  for (const entry of entries) {
    const item = entry?.item;
    if (item && typeof item.type === "string" && typeof item.text === "string") {
      items.push({ type: item.type, text: item.text });
    }
  }
  return items;
}

interface MuxMetaView {
  outcome?: string;
  terminalId?: string;
  sessionRef?: { kind?: string; value?: string } | null;
}

function extractMuxMetadata(snapshot: unknown): MuxMetaView | undefined {
  const rec = snapshot as {
    agent?: { metadata?: { mux?: MuxMetaView } };
    metadata?: { mux?: MuxMetaView };
  } | null;
  return rec?.agent?.metadata?.mux ?? rec?.metadata?.mux;
}

function extractAgentStatus(snapshot: unknown): string | undefined {
  const rec = snapshot as { agent?: { status?: string }; status?: string } | null;
  return rec?.agent?.status ?? rec?.status;
}

function extractAgentNotices(snapshot: unknown): Array<{ id?: string; title?: string; description?: string }> {
  const rec = snapshot as {
    agent?: { notices?: Array<{ id?: string; title?: string; description?: string }> };
    notices?: Array<{ id?: string; title?: string; description?: string }>;
  } | null;
  return rec?.agent?.notices ?? rec?.notices ?? [];
}

interface BackendDriver {
  readonly backend: "tmux" | "herdr-core" | "rex";
  readonly suiteName: string;
  readonly runnable: boolean;
  /** True for backends whose OSC 7577 resume commands Mux reads (`herdr-core`). */
  readonly supportsOsc7577: boolean;
  startBackend?(ctx: SandboxContext): Promise<void>;
  stopBackend?(ctx: SandboxContext): Promise<void>;
  launchFakePiInPane(ctx: SandboxContext, terminalId: string, opts: { withCompanion: boolean; cwd?: string }): Promise<void>;
}

interface SandboxContext {
  root: string;
  paseoHome: string;
  socket: string;
  workDir: string;
  sameCwdDir: string;
  binDir: string;
  eventLogPath: string;
  daemonLog: string;
  env: NodeJS.ProcessEnv;
  hcServerEnv: NodeJS.ProcessEnv;
  hcSocketPath: string;
  daemon: ChildProcess | undefined;
  client: DaemonClient;
  trackedHcPids: Set<number>;
  trackedRexPids: Set<number>;
  invoke: (method: string, input: unknown) => Promise<unknown>;
  call: <I extends ZodType, O extends ZodType>(contract: PluginRpcContract<I, O>, input: z.input<I>) => Promise<z.output<O>>;
  tmux: (args: string[]) => Promise<{ stdout: string; stderr: string }>;
  hc: (args: string[]) => Promise<{ stdout: string; stderr: string }>;
  rex: (args: string[]) => Promise<{ stdout: string; stderr: string }>;
  recordHcServerPids: () => Promise<void>;
}

function registerPiZeroTurnSuite(driver: BackendDriver): void {
  describe.skipIf(!driver.runnable)(driver.suiteName, () => {
    let ctx: SandboxContext;
    let mainWorkspaceId = "";
    let noCompTerminalId = "";
    let noCompAgentId = "";
    let compTerminalId = "";
    let compAgentId = "";
    let compPid = 0;
    const intentionalWriteWindows: Array<{
      agentId: string;
      startMs: number;
      endMs: number;
      allowSuspended?: boolean;
    }> = [];
    const daemonLogGateOptions: DaemonLogGateOptions = {
      allowlist: [
        createScopedAgentWriteRefusalAllowlistEntry({
          id: "intentional_frozen_chat_write",
          getWindows: () => intentionalWriteWindows,
          reason:
            "Tests 6 and 6b intentionally send a message to a replaced/frozen bound Pi chat and assert not_written refusal (Test 6 may land in the brief disconnected-before-freeze window).",
        }),
      ],
    };

    beforeAll(async () => {
      // Short path under `/tmp` keeps macOS Unix socket paths (paseo, tmux, herdr-core, companion) under 104 bytes.
      const short = driver.backend === "tmux" ? "t" : driver.backend === "rex" ? "r" : "h";
      const root = await realpath(await mkdtemp(`/tmp/pmx-pi-${short}-`));
      const paseoHome = join(root, "paseo");
      const socket = join(root, "d.sock");
      const workDir = join(root, "w");
      const sameCwdDir = join(root, "wsame");
      const binDir = join(root, "bin");
      const eventLogPath = join(root, "events.jsonl");
      const daemonLog = join(root, "daemon.out");

      for (const dir of [
        paseoHome,
        workDir,
        sameCwdDir,
        binDir,
        join(root, "h", ".pi", "agent"),
        join(root, "r"),
        join(root, "s"),
        join(root, "c", "herdr-core"),
        join(root, "d"),
        join(root, "k"),
      ]) {
        await mkdir(dir, { recursive: true });
      }

      // Deterministic fake `pi` binary on sandbox PATH (`#!<binDir>/node` so `isPiProcess` detects
      // `argv[0]=node`, `argv[1]=.../bin/pi` cleanly on macOS and Linux CI).
      const nodeLink = join(binDir, "node");
      await symlink(process.execPath, nodeLink);
      const fakePiSource = await readFile(FAKE_PI_SRC, "utf8");
      const piBin = join(binDir, "pi");
      await writeFile(piBin, `#!${nodeLink}\n${fakePiSource}`, "utf8");
      await chmod(piBin, 0o755);

      if (driver.backend !== "rex") {
        await writeRexUnreachableStub(binDir);
      }
      await writeUnavailableAgentCliStubs(binDir, { exclude: ["pi"] });

      // Login shells (e.g. macOS tmux/Rex) must still resolve sandbox `bin/pi` and `PI_CODING_AGENT_DIR` first.
      const rcSnippet = [
        `export PATH=${JSON.stringify(`${binDir}:${dirname(process.execPath)}`)}:"$PATH"`,
        `export PI_CODING_AGENT_DIR=${JSON.stringify(join(root, "h", ".pi", "agent"))}`,
        `export FAKE_PI_EVENT_LOG=${JSON.stringify(eventLogPath)}`,
        `export FAKE_PI_COMPANION_SHA256=${JSON.stringify(COMPANION_SHA256)}`,
        "",
      ].join("\n");
      for (const rc of [".profile", ".bash_profile", ".bashrc", ".zprofile", ".zshrc"]) {
        await writeFile(join(root, "h", rc), rcSnippet, "utf8");
      }

      await writeFile(
        join(root, "c", "herdr-core", "config.toml"),
        'notes = false\nshell = ["/bin/sh"]\n',
        "utf8",
      );

      await writeIsolatedDaemonConfig(paseoHome);

      const hcBaseEnv: NodeJS.ProcessEnv = {
        HOME: join(root, "h"),
        XDG_RUNTIME_DIR: join(root, "r"),
        XDG_STATE_HOME: join(root, "s"),
        XDG_CONFIG_HOME: join(root, "c"),
        XDG_DATA_HOME: join(root, "d"),
        XDG_CACHE_HOME: join(root, "k"),
        HC_SESSION,
      };
      const hcSocketPath = resolveHerdrCoreSocketPath({
        home: join(root, "h"),
        env: hcBaseEnv,
        session: HC_SESSION,
      });

      const env = sandboxEnv(root, paseoHome, socket, binDir, eventLogPath, hcSocketPath);
      const hcServerEnv: NodeJS.ProcessEnv = { ...env };
      delete hcServerEnv.HC_SOCKET;

      const trackedHcPids = new Set<number>();
      const trackedRexPids = new Set<number>();
      const rex = (args: string[]) =>
        execFileAsync(REX_BIN, ["--autostart=false", ...args], { env, cwd: workDir, timeout: 10_000 });
      const tmux = (args: string[]) => execFileAsync("tmux", args, { env, timeout: 10_000 });
      const hc = (args: string[]) => execFileAsync(HC_BIN, args, { env: hcServerEnv, timeout: 10_000 });
      const recordHcServerPids = async () => {
        try {
          const { stdout } = await hc(["server", "status", "--json"]);
          const parsed = JSON.parse(stdout) as { pid?: number; holders?: Array<{ pid?: number }> };
          if (typeof parsed.pid === "number" && parsed.pid > 0) trackedHcPids.add(parsed.pid);
          for (const h of parsed.holders ?? []) {
            if (typeof h?.pid === "number" && h.pid > 0) trackedHcPids.add(h.pid);
          }
        } catch {
          // Server not running.
        }
      };

      ctx = {
        root,
        paseoHome,
        socket,
        workDir,
        sameCwdDir,
        binDir,
        eventLogPath,
        daemonLog,
        env,
        hcServerEnv,
        hcSocketPath,
        daemon: undefined,
        client: undefined as unknown as DaemonClient,
        trackedHcPids,
        trackedRexPids,
        invoke: () => Promise.reject(new Error("client not initialized")),
        call: () => Promise.reject(new Error("client not initialized")),
        tmux,
        hc,
        rex,
        recordHcServerPids,
      };

      if (driver.startBackend) {
        await driver.startBackend(ctx);
      }

      const out = openSync(daemonLog, "a");
      const daemon = spawn("paseo", ["daemon", "run", "--home", paseoHome], {
        env,
        cwd: root,
        stdio: ["ignore", out, out],
        detached: true,
      });
      closeSync(out);
      ctx.daemon = daemon;

      let exited: string | null = null;
      daemon.once("exit", (code, signal) => {
        exited = `code=${code} signal=${signal}`;
      });
      await waitFor(
        "daemon socket",
        () => {
          if (exited) throw new Error(`paseo daemon exited early (${exited})`);
          return existsSync(socket) ? true : undefined;
        },
        60_000,
      ).catch(async (error) => {
        throw new Error(`${(error as Error).message}\n${await readFile(daemonLog, "utf8").catch(() => "")}`);
      });

      const client = createHostClient(`unix://${socket}`, {
        clientId: `paseo-mux-pi-${driver.backend}`,
        clientType: "cli",
      });
      await waitFor("daemon connection", async () => {
        await client.connect();
        return true;
      });
      ctx.client = client;
      ctx.invoke = (method, input) => client.invokePluginRpc(PLUGIN_ID, method, input);
      ctx.call = async <I extends ZodType, O extends ZodType>(
        contract: PluginRpcContract<I, O>,
        input: z.input<I>,
      ): Promise<z.output<O>> =>
        contract.output.parse(await ctx.invoke(contract.name, contract.input.parse(input))) as z.output<O>;

      // Stage plugin directory without node_modules (mirrors real `git:` installation).
      const staged = join(root, "plugin-src");
      await cp(PLUGIN_DIR, staged, { recursive: true, filter: (src) => basename(src) !== "node_modules" });
      const installed = await client.installDirectoryPlugin(staged);
      expect(installed).toMatchObject({ id: PLUGIN_ID, enabled: true, status: "running" });
      expect(installed.error ?? null).toBeNull();

      // Pin target backend via plugin settings BEFORE probing providers so unused backends are never touched.
      const read = (await ctx.invoke(`settings.${SETTINGS_ID}.read`, {})) as {
        revision: string;
        values: Record<string, unknown>;
      };
      const saved = (await ctx.invoke(`settings.${SETTINGS_ID}.write`, {
        revision: read.revision,
        values: {
          ...read.values,
          backendMode: driver.backend,
          enablePi: true,
          rexBin: driver.backend === "rex" ? "" : join(root, "no-rex"),
          ...(driver.backend === "herdr-core" ? { herdrCoreSocketPath: hcSocketPath } : {}),
        },
      })) as { status: string };
      expect(saved.status).toBe("saved");

      await waitFor("mux-pi provider", async () => {
        const snapshot = await client.getProvidersSnapshot();
        return snapshot.entries.some((entry) => String(entry.provider) === "mux-pi") ? true : undefined;
      });
    }, 120_000);

    afterAll(async () => {
      if (!ctx) return;
      const problems: string[] = [];

      const fakePids = new Set((await readEvents(ctx.eventLogPath)).map((e) => e.pid).filter((p) => p > 0));

      await ctx.client?.close().catch(() => {});

      const pgid = ctx.daemon?.pid;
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

      if (driver.stopBackend) {
        await driver.stopBackend(ctx).catch((err) => {
          problems.push(`stopBackend failed: ${String(err)}`);
        });
      }
      await ctx.tmux(["kill-server"]).catch(() => {});

      const fakeDeadline = Date.now() + 3_000;
      while ([...fakePids].some(pidAlive) && Date.now() < fakeDeadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      const survivors = [...fakePids].filter(pidAlive);
      for (const pid of survivors) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      if (survivors.length > 0) {
        problems.push(`fake-pi processes survived teardown: ${survivors.join(", ")}`);
      }

      const hcSurvivors = [...ctx.trackedHcPids].filter(pidAlive);
      for (const pid of hcSurvivors) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      if (hcSurvivors.length > 0) {
        problems.push(`herdr-core processes survived teardown: ${hcSurvivors.join(", ")}`);
      }

      const rexSurvivors = [...ctx.trackedRexPids].filter(pidAlive);
      for (const pid of rexSurvivors) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      if (rexSurvivors.length > 0) {
        problems.push(`rex server survived teardown: ${rexSurvivors.join(", ")}`);
      }

      if (ctx.paseoHome) {
        const logViolations = await auditDaemonLogFiles(
          {
            paseoHome: ctx.paseoHome,
            daemonOutPath: ctx.daemonLog,
          },
          daemonLogGateOptions,
        );
        if (logViolations.length > 0) problems.push(formatLogViolations(logViolations));
      }

      if (ctx.root) {
        await rm(ctx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        if (existsSync(ctx.root)) problems.push(`sandbox ${ctx.root} was not removed`);
      }

      if (problems.length > 0) {
        throw new Error(problems.join("; "));
      }
    }, 60_000);

    it("1. binds 0-turn Pi WITHOUT companion without freezing and completes Turn 1 cleanly (#247)", async () => {
      const ws = await ctx.call(muxWorkspaceCreateRpc, {
        cwd: ctx.workDir,
        label: `pi-zt-${driver.backend}`,
        backend: driver.backend,
      });
      expect(ws.terminalId).toBeTruthy();
      mainWorkspaceId = ws.workspaceId;
      noCompTerminalId = ws.terminalId!;

      const eventsBefore = (await readEvents(ctx.eventLogPath)).length;
      await driver.launchFakePiInPane(ctx, noCompTerminalId, { withCompanion: false });

      const initEvent = await waitFor("0-turn fake-pi (no companion) startup event", async () => {
        const events = (await readEvents(ctx.eventLogPath)).slice(eventsBefore);
        return events.find((e) => e.event === "session_init" && e.reason === "startup" && e.withCompanion === false);
      });
      expect(initEvent.filePersisted).toBe(false);
      // Confirm no JSONL file exists on disk at Turn 0 (mirroring real Pi 1.9.1).
      expect(
        existsSync(initEvent.sessionFile),
        `sessionFile unexpectedly existed at Turn 0; events=${JSON.stringify(await readEvents(ctx.eventLogPath))}`,
      ).toBe(false);

      const detected = await waitFor(
        `${driver.backend} 0-turn pi detection (no companion)`,
        async () => {
          const overview = await ctx.call(muxOverviewRpc, {});
          const row = findOverviewAgent(overview, noCompTerminalId);
          return row && row.kind === "pi" && row.provider === "mux-pi" && !row.plain && (row.status === "idle" || row.status === "done")
            ? row
            : undefined;
        },
        20_000,
      );
      expect(detected.inputMode).toBe("degraded");

      // Bind the 0-turn Pi pane: must NOT freeze!
      const created = await ctx.client.createAgent({
        provider: "mux-pi",
        cwd: ctx.workDir,
        providerOptions: {
          [MUX_BIND_OPTION]: { terminalId: noCompTerminalId, paneId: noCompTerminalId },
        },
      });
      noCompAgentId = created.id;
      expect(noCompAgentId).toBeTruthy();

      const activeMeta = await waitFor("0-turn no-companion Pi active metadata", async () => {
        const snap = await ctx.client.fetchAgent(noCompAgentId);
        const meta = extractMuxMetadata(snap);
        return meta?.outcome === "active" ? meta : undefined;
      });
      expect(activeMeta.outcome).toBe("active");
      expect(activeMeta.sessionRef ?? null).toBeNull();
      const noticesAtTurn0 = extractAgentNotices(await ctx.client.fetchAgent(noCompAgentId));
      expect(noticesAtTurn0.some((n) => /History unavailable/i.test(`${n.title ?? ""} ${n.description ?? ""}`))).toBe(false);

      // Send Turn 1 via degraded fallback delivery.
      await ctx.client.sendMessage(noCompAgentId, "zero-turn-no-comp-1", { messageId: "pi-nocomp-t1" });

      await waitFor("Turn 1 completion in fake-pi event log", async () => {
        const events = await readEvents(ctx.eventLogPath);
        return events.find((e) => e.pid === initEvent.pid && e.event === "turn_completed" && e.text === "zero-turn-no-comp-1");
      });
      expect(existsSync(initEvent.sessionFile)).toBe(true);

      if (driver.supportsOsc7577) {
        // herdr-core / rex: OSC 7577 adopts the native ref and attaches the Pi v3 JSONL history!
        await waitFor("OSC 7577 ref adoption + Turn 1 JSONL history attach", async () => {
          const tl = await ctx.client.fetchAgentTimeline(noCompAgentId);
          const hasReply = extractTimelineTexts(tl).some((t) => t.text.includes("pi-echo: zero-turn-no-comp-1"));
          if (!hasReply) return undefined;
          const snap = await ctx.client.fetchAgent(noCompAgentId);
          const meta = extractMuxMetadata(snap);
          return extractAgentStatus(snap) === "idle" && meta?.outcome === "active" && meta?.sessionRef ? meta : undefined;
        });

        // Turn 2 after graduating to transcript mode must work cleanly with zero duplicate user bubbles.
        await ctx.client.sendMessage(noCompAgentId, "zero-turn-no-comp-2", { messageId: "pi-nocomp-t2" });
        await waitFor("Turn 2 completion in transcript mode", async () => {
          const tl = await ctx.client.fetchAgentTimeline(noCompAgentId);
          const hasReply = extractTimelineTexts(tl).some((t) => t.text.includes("pi-echo: zero-turn-no-comp-2"));
          if (!hasReply) return undefined;
          const snap = await ctx.client.fetchAgent(noCompAgentId);
          return extractAgentStatus(snap) === "idle" ? true : undefined;
        });

        const texts = extractTimelineTexts(await ctx.client.fetchAgentTimeline(noCompAgentId));
        expect(texts.filter((t) => t.type === "user_message" && t.text === "zero-turn-no-comp-1")).toHaveLength(1);
        expect(texts.filter((t) => t.type === "user_message" && t.text === "zero-turn-no-comp-2")).toHaveLength(1);
      } else {
        // tmux without companion & without hook: stays active in status mode without freezing!
        await waitFor("tmux 0-turn Pi settles idle while remaining active", async () => {
          const snap = await ctx.client.fetchAgent(noCompAgentId);
          return extractAgentStatus(snap) === "idle" && extractMuxMetadata(snap)?.outcome === "active" ? true : undefined;
        });

        await ctx.client.sendMessage(noCompAgentId, "zero-turn-no-comp-2", { messageId: "pi-nocomp-t2" });
        await waitFor("tmux Turn 2 completion in status mode", async () => {
          const events = await readEvents(ctx.eventLogPath);
          const done = events.some((e) => e.pid === initEvent.pid && e.event === "turn_completed" && e.text === "zero-turn-no-comp-2");
          if (!done) return undefined;
          const snap = await ctx.client.fetchAgent(noCompAgentId);
          return extractAgentStatus(snap) === "idle" && extractMuxMetadata(snap)?.outcome === "active" ? true : undefined;
        });
      }
    }, 60_000);

    it("2. binds 0-turn Pi WITH companion: discovers sessionFile at Turn 0, submits Turn 1 via socket, attaches full history", async () => {
      const pane = await ctx.call(muxPaneCreateRpc, { workspaceId: mainWorkspaceId });
      compTerminalId = pane.terminalId;

      const eventsBefore = (await readEvents(ctx.eventLogPath)).length;
      await driver.launchFakePiInPane(ctx, compTerminalId, { withCompanion: true });

      const initEvent = await waitFor("0-turn fake-pi (with companion) startup + socket", async () => {
        const events = (await readEvents(ctx.eventLogPath)).slice(eventsBefore);
        const init = events.find((e) => e.event === "session_init" && e.withCompanion === true);
        if (!init) return undefined;
        const listening = events.find((e) => e.pid === init.pid && e.event === "companion_listening");
        return listening ? init : undefined;
      });
      compPid = initEvent.pid;
      expect(existsSync(initEvent.sessionFile)).toBe(false);

      const detected = await waitFor(
        `${driver.backend} 0-turn pi detection (with companion)`,
        async () => {
          const overview = await ctx.call(muxOverviewRpc, {});
          const row = findOverviewAgent(overview, compTerminalId);
          return row && row.kind === "pi" && row.provider === "mux-pi" && row.inputMode === "companion"
            ? row
            : undefined;
        },
        20_000,
      );
      expect(detected.inputMode).toBe("companion");

      // Bind at Turn 0: companion discovery supplies the exact sessionFile path BEFORE the JSONL file exists!
      const created = await ctx.client.createAgent({
        provider: "mux-pi",
        cwd: ctx.workDir,
        providerOptions: {
          [MUX_BIND_OPTION]: { terminalId: compTerminalId, paneId: compTerminalId },
        },
      });
      compAgentId = created.id;

      const turn0Meta = await waitFor("Turn 0 companion sessionRef discovered in metadata", async () => {
        const snap = await ctx.client.fetchAgent(compAgentId);
        const meta = extractMuxMetadata(snap);
        return meta?.outcome === "active" && meta?.sessionRef?.kind === "path" ? meta : undefined;
      });
      expect(turn0Meta.sessionRef).toEqual({ kind: "path", value: initEvent.sessionFile });
      expect(existsSync(initEvent.sessionFile)).toBe(false);

      // Submit Turn 1 via companion socket and confirm full JSONL history attaches on ALL 3 backends!
      await ctx.client.sendMessage(compAgentId, "zero-turn-with-comp-1", { messageId: "pi-comp-t1" });

      await waitFor("companion Turn 1 reply in timeline", async () => {
        const tl = await ctx.client.fetchAgentTimeline(compAgentId);
        const hasReply = extractTimelineTexts(tl).some((t) => t.text.includes("pi-echo: zero-turn-with-comp-1"));
        if (!hasReply) return undefined;
        const snap = await ctx.client.fetchAgent(compAgentId);
        return extractAgentStatus(snap) === "idle" ? true : undefined;
      });

      const events = await readEvents(ctx.eventLogPath);
      expect(events.some((e) => e.pid === compPid && e.event === "companion_submit" && e.text === "zero-turn-with-comp-1")).toBe(true);
      expect(events.some((e) => e.pid === compPid && e.event === "prompt_received" && e.text === "zero-turn-with-comp-1")).toBe(false);

      const texts = extractTimelineTexts(await ctx.client.fetchAgentTimeline(compAgentId));
      expect(texts.filter((t) => t.type === "user_message" && t.text === "zero-turn-with-comp-1")).toHaveLength(1);
    }, 60_000);

    it("2b. Stop during a slow companion turn ends it as stopped and the next message is accepted and completes (#521)", async () => {
      // Pi records an aborted turn as an assistant message with stopReason "aborted"; the fake does the same. Paseo gives a
      // Stop 2 s to end the turn, so the plugin must end it from that row in time, never answering the next message
      // with `Agent is already working`.
      const rounds = Math.max(1, Number(process.env.PASEO_MUX_STOP_ROUNDS ?? "1") || 1);
      for (let round = 1; round <= rounds; round++) {
        const slow = `SLOW:20000 stop-me-${round}`;
        const next = `after-stop-${round}`;
        await ctx.client.sendMessage(compAgentId, slow, { messageId: `pi-stop-${round}-a` });
        await waitFor("slow turn started", async () =>
          (await readEvents(ctx.eventLogPath)).some((e) => e.pid === compPid && e.event === "turn_started" && e.text === slow) ? true : undefined,
        );
        await waitFor("chat running", async () => (extractAgentStatus(await ctx.client.fetchAgent(compAgentId)) === "running" ? true : undefined));

        await ctx.client.cancelAgent(compAgentId);
        await waitFor("fake-pi aborted", async () => {
          const events = await readEvents(ctx.eventLogPath);
          return events.filter((e) => e.pid === compPid && e.event === "companion_abort").length >= round ? true : undefined;
        });
        await waitFor("chat idle after Stop", async () => (extractAgentStatus(await ctx.client.fetchAgent(compAgentId)) === "idle" ? true : undefined));

        await ctx.client.sendMessage(compAgentId, next, { messageId: `pi-stop-${round}-b` });
        await waitFor("reply after Stop", async () => {
          const texts = extractTimelineTexts(await ctx.client.fetchAgentTimeline(compAgentId));
          if (!texts.some((t) => t.text.includes(`pi-echo: ${next}`))) return undefined;
          return extractAgentStatus(await ctx.client.fetchAgent(compAgentId)) === "idle" ? true : undefined;
        });
        const events = await readEvents(ctx.eventLogPath);
        expect(events.filter((e) => e.pid === compPid && e.event === "turn_started" && e.text === next)).toHaveLength(1);
        expect(events.some((e) => e.pid === compPid && e.event === "turn_completed" && e.text === slow)).toBe(false);
      }
    }, 30_000 + 40_000 * Math.max(1, Number(process.env.PASEO_MUX_STOP_ROUNDS ?? "1") || 1));

    it("2c. accepts immediate plain follow-up messages across 10 fast-reply rounds without false agent_busy (#533)", async () => {
      // Real Pi renders two plain horizontal rules around an empty editor + cwd + token/context status line
      // (never `? for shortcuts`). Sending the next plain message immediately after a <1 s reply returns Paseo
      // to idle (while the pane just redrew its idle screen since the last poll) must recognise Pi's idle screen
      // and never refuse with `agent_busy`.
      const rounds = 10;
      const rawTmuxPane = driver.backend === "tmux" ? compTerminalId.slice("tmux:".length) : null;
      for (let round = 1; round <= rounds; round++) {
        if (round > 1) {
          const redrawsBefore = (await readEvents(ctx.eventLogPath)).filter(
            (e) => e.pid === compPid && e.event === "idle_redrawn",
          ).length;
          process.kill(compPid, "SIGUSR1");
          const redraw = await waitFor(
            `idle redraw before round ${round}`,
            async () => {
              const list = (await readEvents(ctx.eventLogPath)).filter(
                (e) => e.pid === compPid && e.event === "idle_redrawn",
              );
              return list.length > redrawsBefore ? list[list.length - 1] : undefined;
            },
            5_000,
            20,
          );
          const expectedTokens = (redraw as FakePiEvent & { totalInputTokens?: number }).totalInputTokens;
          if (rawTmuxPane && typeof expectedTokens === "number") {
            await waitFor(
              `tmux pane painted idle redraw before round ${round}`,
              async () => {
                const { stdout } = await ctx.tmux(["capture-pane", "-p", "-t", rawTmuxPane]);
                return stdout.includes(`↑${expectedTokens} `) ? true : undefined;
              },
              5_000,
              20,
            );
          }
        }
        const text = `SLOW:80 fast-reply-${round}`;
        await ctx.client.sendMessage(compAgentId, text, { messageId: `pi-fast-reply-${round}` });
        await waitFor(
          `fast-reply round ${round} settled idle with reply`,
          async () => {
            const [tl, snap] = await Promise.all([
              ctx.client.fetchAgentTimeline(compAgentId),
              ctx.client.fetchAgent(compAgentId),
            ]);
            const hasReply = extractTimelineTexts(tl).some((t) => t.text.includes(`pi-echo: ${text}`));
            return hasReply && extractAgentStatus(snap) === "idle" ? true : undefined;
          },
          20_000,
          50,
        );
      }
      const events = await readEvents(ctx.eventLogPath);
      for (let round = 1; round <= rounds; round++) {
        const text = `SLOW:80 fast-reply-${round}`;
        expect(events.filter((e) => e.pid === compPid && e.event === "turn_completed" && e.text === text)).toHaveLength(1);
      }
    }, 90_000);

    it("2d. accepts the next message after a turn that ended with an API error (#691)", async () => {
      const failing = "FAIL: rate limited";
      const next = "after-api-error";
      await ctx.client.sendMessage(compAgentId, failing, { messageId: "pi-error-a" });
      await waitFor("the failed turn", async () =>
        (await readEvents(ctx.eventLogPath)).some((e) => e.pid === compPid && e.event === "turn_completed" && e.text === failing) ? true : undefined,
      );
      await waitFor("chat no longer running after the error", async () =>
        (extractAgentStatus(await ctx.client.fetchAgent(compAgentId)) !== "running" ? true : undefined));

      await ctx.client.sendMessage(compAgentId, next, { messageId: "pi-error-b" });
      await waitFor("reply after the error", async () => {
        const texts = extractTimelineTexts(await ctx.client.fetchAgentTimeline(compAgentId));
        if (!texts.some((t) => t.text.includes(`pi-echo: ${next}`))) return undefined;
        return extractAgentStatus(await ctx.client.fetchAgent(compAgentId)) === "idle" ? true : undefined;
      });
      const events = await readEvents(ctx.eventLogPath);
      expect(events.filter((e) => e.pid === compPid && e.event === "turn_started" && e.text === next)).toHaveLength(1);
    }, 60_000);

    it("2e. runs /compact, and delivers a message sent while Pi compacts once, afterwards (#693)", async () => {
      const during = "sent-while-compacting";
      const own = async () => (await readEvents(ctx.eventLogPath)).filter((e) => e.pid === compPid);
      await ctx.client.sendMessage(compAgentId, "/compact", { messageId: "pi-compact-a" });
      await waitFor("the compaction", async () => ((await own()).some((e) => e.event === "compaction_started") ? true : undefined));
      await waitFor("chat running", async () => (extractAgentStatus(await ctx.client.fetchAgent(compAgentId)) === "running" ? true : undefined));
      await ctx.client.sendMessage(compAgentId, during, { messageId: "pi-compact-b", activeTurnBehavior: "steer" });
      await waitFor("the reply after the compaction", async () => {
        const texts = extractTimelineTexts(await ctx.client.fetchAgentTimeline(compAgentId));
        if (!texts.some((t) => t.text.includes(`pi-echo: ${during}`))) return undefined;
        return extractAgentStatus(await ctx.client.fetchAgent(compAgentId)) === "idle" ? true : undefined;
      });
      const events = await own();
      expect(events.filter((e) => e.event === "turn_started" && e.text === during)).toHaveLength(1);
      expect(events.some((e) => e.event === "turn_started" && String(e.text).startsWith("/compact"))).toBe(false);
      expect(events.some((e) => e.event === "compaction_completed")).toBe(true);
    }, 60_000);

    it("3. launches '+ New' Pi via createAgent(mux-pi) at Turn 0 without freezing and completes Turn 1", async () => {
      const eventsBefore = (await readEvents(ctx.eventLogPath)).length;
      const launched = await ctx.client.createAgent({
        provider: "mux-pi",
        cwd: ctx.workDir,
      });
      const launchedAgentId = launched.id;
      expect(launchedAgentId).toBeTruthy();

      const row = await waitFor("+ New Pi visible in overview", async () => {
        const overview = await ctx.call(muxOverviewRpc, {});
        const found = findOverviewByPaseoAgentId(overview, launchedAgentId);
        return found && found.kind === "pi" && found.provider === "mux-pi" ? found : undefined;
      });
      expect(row.terminalId).toBeTruthy();

      const meta = await waitFor("+ New Pi stays active at Turn 0", async () => {
        const snap = await ctx.client.fetchAgent(launchedAgentId);
        const m = extractMuxMetadata(snap);
        return m?.outcome === "active" ? m : undefined;
      });
      expect(meta.outcome).toBe("active");

      const launchedInit = await waitFor("+ New fake-pi startup event", async () => {
        const events = (await readEvents(ctx.eventLogPath)).slice(eventsBefore);
        return events.find((e) => e.event === "session_init" && e.reason === "startup");
      });
      expect(existsSync(launchedInit.sessionFile)).toBe(false);

      await ctx.client.sendMessage(launchedAgentId, "plus-new-pi-turn-1", { messageId: "pi-plus-new-t1" });

      await waitFor("+ New Pi Turn 1 completed in fake-pi", async () => {
        const events = await readEvents(ctx.eventLogPath);
        return events.find((e) => e.pid === launchedInit.pid && e.event === "turn_completed" && e.text === "plus-new-pi-turn-1");
      });

      if (driver.supportsOsc7577) {
        await waitFor("+ New Pi Turn 1 reply attached via OSC 7577", async () => {
          const tl = await ctx.client.fetchAgentTimeline(launchedAgentId);
          const hasReply = extractTimelineTexts(tl).some((t) => t.text.includes("pi-echo: plus-new-pi-turn-1"));
          if (!hasReply) return undefined;
          const snap = await ctx.client.fetchAgent(launchedAgentId);
          return extractAgentStatus(snap) === "idle" && extractMuxMetadata(snap)?.outcome === "active" ? true : undefined;
        });
      } else {
        await waitFor("+ New Pi idle & active on tmux", async () => {
          const snap = await ctx.client.fetchAgent(launchedAgentId);
          return extractAgentStatus(snap) === "idle" && extractMuxMetadata(snap)?.outcome === "active" ? true : undefined;
        });
      }

      // Clean up temporary + New chat and pane so reload tests only reconnect the primary chats.
      await ctx.client.archiveAgent(launchedAgentId);
      await ctx.call(muxPaneCloseRpc, { terminalId: row.terminalId, paneId: row.paneId ?? row.terminalId }).catch(() => undefined);
    }, 60_000);

    it("4. binds two 0-turn Pi panes in the SAME cwd without ever cross-binding or cross-delivering prompts", async () => {
      const ws = await ctx.call(muxWorkspaceCreateRpc, {
        cwd: ctx.sameCwdDir,
        label: `pi-same-${driver.backend}`,
        backend: driver.backend,
      });
      const termA = ws.terminalId!;
      const paneB = await ctx.call(muxPaneCreateRpc, { workspaceId: ws.workspaceId });
      const termB = paneB.terminalId;
      expect(termA).not.toBe(termB);

      const beforeA = (await readEvents(ctx.eventLogPath)).length;
      await driver.launchFakePiInPane(ctx, termA, { withCompanion: false, cwd: ctx.sameCwdDir });
      const initA = await waitFor("same-cwd fake-pi A startup", async () => {
        const events = (await readEvents(ctx.eventLogPath)).slice(beforeA);
        return events.find((e) => e.event === "session_init" && e.reason === "startup");
      });

      const beforeB = (await readEvents(ctx.eventLogPath)).length;
      await driver.launchFakePiInPane(ctx, termB, { withCompanion: false, cwd: ctx.sameCwdDir });
      const initB = await waitFor("same-cwd fake-pi B startup", async () => {
        const events = (await readEvents(ctx.eventLogPath)).slice(beforeB);
        return events.find((e) => e.event === "session_init" && e.reason === "startup" && e.pid !== initA.pid);
      });
      expect(initA.pid).not.toBe(initB.pid);
      expect(initA.cwd).toBeTruthy();
      expect(initB.cwd).toBeTruthy();
      expect(await realpath(initA.cwd!)).toBe(await realpath(ctx.sameCwdDir));
      expect(await realpath(initB.cwd!)).toBe(await realpath(ctx.sameCwdDir));
      expect(existsSync(initA.sessionFile)).toBe(false);
      expect(existsSync(initB.sessionFile)).toBe(false);

      await waitFor("both same-cwd 0-turn Pi panes detected", async () => {
        const overview = await ctx.call(muxOverviewRpc, {});
        const rowA = findOverviewAgent(overview, termA);
        const rowB = findOverviewAgent(overview, termB);
        return rowA?.kind === "pi" && rowB?.kind === "pi" ? true : undefined;
      });

      const agentA = (
        await ctx.client.createAgent({
          provider: "mux-pi",
          cwd: ctx.sameCwdDir,
          providerOptions: { [MUX_BIND_OPTION]: { terminalId: termA, paneId: termA } },
        })
      ).id;
      const agentB = (
        await ctx.client.createAgent({
          provider: "mux-pi",
          cwd: ctx.sameCwdDir,
          providerOptions: { [MUX_BIND_OPTION]: { terminalId: termB, paneId: termB } },
        })
      ).id;

      await waitFor("both same-cwd 0-turn Pi chats active", async () => {
        const [snapA, snapB] = await Promise.all([ctx.client.fetchAgent(agentA), ctx.client.fetchAgent(agentB)]);
        return extractMuxMetadata(snapA)?.outcome === "active" && extractMuxMetadata(snapB)?.outcome === "active"
          ? true
          : undefined;
      });

      await ctx.client.sendMessage(agentA, "same-cwd-pane-A", { messageId: "pi-same-a" });
      await ctx.client.sendMessage(agentB, "same-cwd-pane-B", { messageId: "pi-same-b" });

      await waitFor("both same-cwd turns completed", async () => {
        const events = await readEvents(ctx.eventLogPath);
        const doneA = events.some((e) => e.pid === initA.pid && e.event === "turn_completed" && e.text === "same-cwd-pane-A");
        const doneB = events.some((e) => e.pid === initB.pid && e.event === "turn_completed" && e.text === "same-cwd-pane-B");
        return doneA && doneB ? true : undefined;
      });

      // Strict isolation: pidA never saw B's prompt and pidB never saw A's prompt.
      const events = await readEvents(ctx.eventLogPath);
      expect(events.filter((e) => e.pid === initA.pid && e.text === "same-cwd-pane-B")).toEqual([]);
      expect(events.filter((e) => e.pid === initB.pid && e.text === "same-cwd-pane-A")).toEqual([]);

      if (driver.supportsOsc7577) {
        await waitFor("distinct histories attached to agentA and agentB", async () => {
          const [tlA, tlB, snapA, snapB] = await Promise.all([
            ctx.client.fetchAgentTimeline(agentA),
            ctx.client.fetchAgentTimeline(agentB),
            ctx.client.fetchAgent(agentA),
            ctx.client.fetchAgent(agentB),
          ]);
          const textsA = extractTimelineTexts(tlA);
          const textsB = extractTimelineTexts(tlB);
          const okA = textsA.some((t) => t.text.includes("pi-echo: same-cwd-pane-A"));
          const okB = textsB.some((t) => t.text.includes("pi-echo: same-cwd-pane-B"));
          if (!okA || !okB) return undefined;
          const refA = extractMuxMetadata(snapA)?.sessionRef?.value;
          const refB = extractMuxMetadata(snapB)?.sessionRef?.value;
          if (!refA || !refB) return undefined;
          return { textsA, textsB, refA, refB };
        });

        const [tlA, tlB, snapA, snapB] = await Promise.all([
          ctx.client.fetchAgentTimeline(agentA),
          ctx.client.fetchAgentTimeline(agentB),
          ctx.client.fetchAgent(agentA),
          ctx.client.fetchAgent(agentB),
        ]);
        expect(extractTimelineTexts(tlA).some((t) => t.text.includes("same-cwd-pane-B"))).toBe(false);
        expect(extractTimelineTexts(tlB).some((t) => t.text.includes("same-cwd-pane-A"))).toBe(false);
        expect(extractMuxMetadata(snapA)?.sessionRef?.value).not.toBe(extractMuxMetadata(snapB)?.sessionRef?.value);
      }
      // The transcript can attach before a polled backend (tmux, Rex) sees the turn end: archiving a running turn
      // force-cancels it, so wait for both chats to settle first.
      await waitFor("both same-cwd chats settled idle and active", async () => {
        const [snapA, snapB] = await Promise.all([ctx.client.fetchAgent(agentA), ctx.client.fetchAgent(agentB)]);
        return extractAgentStatus(snapA) === "idle" &&
          extractAgentStatus(snapB) === "idle" &&
          extractMuxMetadata(snapA)?.outcome === "active" &&
          extractMuxMetadata(snapB)?.outcome === "active"
          ? true
          : undefined;
      });

      // Clean up temporary same-cwd chats and panes before plugin reload test.
      await Promise.all([ctx.client.archiveAgent(agentA), ctx.client.archiveAgent(agentB)]);
      await ctx.call(muxPaneCloseRpc, { terminalId: termA, paneId: termA }).catch(() => undefined);
      await ctx.call(muxPaneCloseRpc, { terminalId: termB, paneId: termB }).catch(() => undefined);
    }, 60_000);

    it("5. recovers Pi bindings cleanly across plugin reload with zero provider_history.diverged", async () => {
      const reloaded = await ctx.client.reloadPlugin(PLUGIN_ID);
      expect(reloaded).toMatchObject({ id: PLUGIN_ID, status: "running" });
      expect(reloaded.error ?? null).toBeNull();

      await waitFor(
        "overview recovers companion and non-companion Pi chats after reload",
        async () => {
          const overview = await ctx.call(muxOverviewRpc, {});
          const compRow = findOverviewAgent(overview, compTerminalId);
          const noCompRow = findOverviewAgent(overview, noCompTerminalId);
          return compRow?.kind === "pi" &&
            compRow.paseoAgentId === compAgentId &&
            noCompRow?.kind === "pi" &&
            noCompRow.paseoAgentId === noCompAgentId
            ? true
            : undefined;
        },
        30_000,
        400,
      );

      // Wait until both refreshed agents are idle before sending post-reload prompts.
      await waitFor("both reloaded Pi chats idle", async () => {
        const [compSnap, noCompSnap] = await Promise.all([
          ctx.client.fetchAgent(compAgentId),
          ctx.client.fetchAgent(noCompAgentId),
        ]);
        return extractAgentStatus(compSnap) === "idle" &&
          extractAgentStatus(noCompSnap) === "idle" &&
          extractMuxMetadata(compSnap)?.outcome === "active" &&
          extractMuxMetadata(noCompSnap)?.outcome === "active"
          ? true
          : undefined;
      });

      // Companion-backed chat continues cleanly over socket and appends to history.
      await ctx.client.sendMessage(compAgentId, "after-reload-comp", { messageId: "pi-reload-comp" });
      await waitFor("companion chat completes post-reload turn", async () => {
        const tl = await ctx.client.fetchAgentTimeline(compAgentId);
        const hasReply = extractTimelineTexts(tl).some((t) => t.text.includes("pi-echo: after-reload-comp"));
        if (!hasReply) return undefined;
        const snap = await ctx.client.fetchAgent(compAgentId);
        return extractAgentStatus(snap) === "idle" ? true : undefined;
      });

      // Non-companion chat also continues cleanly after reload.
      await ctx.client.sendMessage(noCompAgentId, "after-reload-nocomp", { messageId: "pi-reload-nocomp" });
      if (driver.supportsOsc7577) {
        await waitFor("non-companion chat completes post-reload turn with history", async () => {
          const tl = await ctx.client.fetchAgentTimeline(noCompAgentId);
          const hasReply = extractTimelineTexts(tl).some((t) => t.text.includes("pi-echo: after-reload-nocomp"));
          if (!hasReply) return undefined;
          const snap = await ctx.client.fetchAgent(noCompAgentId);
          return extractAgentStatus(snap) === "idle" ? true : undefined;
        });
      } else {
        await waitFor("tmux non-companion chat completes post-reload turn in status mode", async () => {
          const events = await readEvents(ctx.eventLogPath);
          const done = events.some((e) => e.event === "turn_completed" && e.text === "after-reload-nocomp");
          if (!done) return undefined;
          const snap = await ctx.client.fetchAgent(noCompAgentId);
          return extractAgentStatus(snap) === "idle" && extractMuxMetadata(snap)?.outcome === "active" ? true : undefined;
        });
      }
    }, 120_000);

    it("6. freezes and refuses writes after foreground Pi process replacement", async () => {
      process.kill(compPid, "SIGTERM");
      await waitFor("original companion fake-pi exit", () => (!pidAlive(compPid) ? true : undefined), 10_000);

      // Brief settle for shell to reclaim foreground before spawning the replacement occupant.
      await new Promise((r) => setTimeout(r, 300));
      const eventsBefore = (await readEvents(ctx.eventLogPath)).length;
      await driver.launchFakePiInPane(ctx, compTerminalId, { withCompanion: true });

      const replacementInit = await waitFor("replacement fake-pi startup", async () => {
        const events = (await readEvents(ctx.eventLogPath)).slice(eventsBefore);
        const init = events.find((e) => e.event === "session_init" && e.pid !== compPid);
        if (!init) return undefined;
        const listening = events.find((e) => e.pid === init.pid && e.event === "companion_listening");
        return listening ? init : undefined;
      });
      const replacementPid = replacementInit.pid;
      expect(replacementPid).not.toBe(compPid);

      await waitFor("replacement Pi detected in overview", async () => {
        const overview = await ctx.call(muxOverviewRpc, {});
        const row = findOverviewAgent(overview, compTerminalId);
        return row && row.kind === "pi" && (row.status === "idle" || row.status === "done") ? row : undefined;
      });

      const forbiddenText = "must-never-reach-pi-replacement";
      const writeWindow = {
        agentId: compAgentId,
        startMs: Date.now(),
        endMs: Date.now(),
        allowSuspended: true,
      };
      intentionalWriteWindows.push(writeWindow);
      let sendError: unknown = null;
      try {
        await ctx.client.sendMessage(compAgentId, forbiddenText, { messageId: "pi-frozen-write" });
      } catch (error) {
        sendError = error;
      } finally {
        writeWindow.endMs = Date.now();
      }

      await waitFor("freeze readonly state or write rejection", async () => {
        const snap = await ctx.client.fetchAgent(compAgentId);
        const outcome = extractMuxMetadata(snap)?.outcome;
        const notices = extractAgentNotices(snap);
        const hasFreezeNotice = notices.some((n) =>
          /replaced|changed|unavailable|read-only/i.test(`${n.title ?? ""} ${n.description ?? ""}`),
        );
        const lastError = (snap as { agent?: { lastError?: string } } | null)?.agent?.lastError ?? "";
        const hasReadonlyError = /read-only|replaced|changed|unavailable|suspended/i.test(lastError);
        return outcome === "readonly" || hasFreezeNotice || hasReadonlyError || sendError !== null
          ? true
          : undefined;
      });
      writeWindow.endMs = Date.now();

      await waitFor("mux metadata outcome=readonly", async () => {
        const snap = await ctx.client.fetchAgent(compAgentId);
        return extractMuxMetadata(snap)?.outcome === "readonly" ? true : undefined;
      });

      await new Promise((r) => setTimeout(r, 400));
      const eventsAfter = await readEvents(ctx.eventLogPath);
      expect(
        eventsAfter.filter(
          (e) =>
            (e.event === "prompt_received" || e.event === "companion_submit") &&
            (e.text === forbiddenText || e.pid === replacementPid),
        ),
      ).toEqual([]);

      // #585: the frozen chat leads to one new chat on the replacement, however often it is clicked, without typing.
      expect((await ctx.call(muxChatCurrentRpc, { agentId: compAgentId })).harness).toBe("Pi");
      const opened = await Promise.all([1, 2].map(() => ctx.call(muxChatCurrentOpenRpc, { agentId: compAgentId })));
      expect(opened[0]!.agentId).toBeTruthy();
      expect(opened[0]!.agentId).not.toBe(compAgentId);
      expect(opened[1]).toEqual(opened[0]);
      await waitFor("new chat on the replacement active", async () => {
        const snap = await ctx.client.fetchAgent(opened[0]!.agentId!);
        return extractMuxMetadata(snap)?.outcome === "active" ? true : undefined;
      });
      expect(extractMuxMetadata(await ctx.client.fetchAgent(compAgentId))?.outcome).toBe("readonly");
      const eventsOpened = await readEvents(ctx.eventLogPath);
      expect(eventsOpened.filter((e) => e.pid === replacementPid && (e.event === "prompt_received" || e.event === "companion_submit"))).toEqual([]);
    }, 60_000);

    it("6b. upgrading a bound degraded Pi chat to companion drops frozen paseoAgentId and opens a fresh writable companion chat (#388)", async () => {
      // Confirm the degraded Pi pane from Test 1 is currently owned by noCompAgentId in degraded mode.
      const before = await waitFor("degraded Pi row before companion install", async () => {
        const overview = await ctx.call(muxOverviewRpc, {});
        const row = findOverviewAgent(overview, noCompTerminalId);
        return row && row.paseoAgentId === noCompAgentId && row.inputMode === "degraded" ? row : undefined;
      });
      expect(before.paseoAgentId).toBe(noCompAgentId);

      // Install companion into the sandbox Pi profile and reload the degraded Pi pane in place.
      const installed = await ctx.call(muxCompanionRpc, {
        action: "install",
        target: { terminalId: noCompTerminalId, paneId: noCompTerminalId },
      });
      expect(installed.state).toBe("current");
      expect(installed.reload?.status).toBe("reloaded");

      // Old degraded chat must freeze read-only; overview must switch to companion mode with paseoAgentId === null.
      await waitFor("old degraded Pi chat frozen readonly", async () => {
        const snap = await ctx.client.fetchAgent(noCompAgentId);
        return extractMuxMetadata(snap)?.outcome === "readonly" ? true : undefined;
      });
      const afterFreeze = await waitFor("overview releases frozen paseoAgentId", async () => {
        const overview = await ctx.call(muxOverviewRpc, {});
        const row = findOverviewAgent(overview, noCompTerminalId);
        return row && row.inputMode === "companion" && row.inputReady === true && row.paseoAgentId === null
          ? row
          : undefined;
      });
      expect(afterFreeze.paseoAgentId).toBeNull();
      expect(afterFreeze.duplicateChatIds).toEqual([]);

      // Reconnect on the frozen chat must not unfreeze or claim reconnection.
      const recon = await ctx.call(muxChatReconnectRpc, { agentId: noCompAgentId, force: true });
      expect(recon).toEqual({
        reconnected: [],
        skipped: [noCompAgentId],
        skipReasons: { [noCompAgentId]: "pane_unavailable" },
      });

      // Continuing from the old chat (#585) binds a brand-new writable companion chat on the live pane after `/reload`.
      const created = await ctx.call(muxChatCurrentOpenRpc, { agentId: noCompAgentId });
      expect(created.reason).toBeNull();
      const upgradedAgentId = created.agentId!;
      expect(upgradedAgentId).not.toBe(noCompAgentId);

      await waitFor("upgraded companion chat active", async () => {
        const snap = await ctx.client.fetchAgent(upgradedAgentId);
        return extractMuxMetadata(snap)?.outcome === "active" ? true : undefined;
      });

      const eventsBeforeTurn = (await readEvents(ctx.eventLogPath)).length;
      await ctx.client.sendMessage(upgradedAgentId, "upgraded-companion-turn", { messageId: "pi-upgraded-t1" });
      await waitFor("upgraded companion turn completed", async () => {
        const tl = await ctx.client.fetchAgentTimeline(upgradedAgentId);
        const items = extractTimelineTexts(tl);
        const snap = await ctx.client.fetchAgent(upgradedAgentId);
        return items.some((i) => i.type === "assistant_message" && i.text.includes("upgraded-companion-turn")) &&
          extractAgentStatus(snap) === "idle"
          ? true
          : undefined;
      });
      const newEvents = (await readEvents(ctx.eventLogPath)).slice(eventsBeforeTurn);
      expect(newEvents.some((e) => e.event === "companion_submit" && e.text === "upgraded-companion-turn")).toBe(true);

      // Overview must point solely to the new writable chat with zero duplicates, and old chat must stay read-only.
      const finalRow = await waitFor("overview points to upgraded companion chat", async () => {
        const overview = await ctx.call(muxOverviewRpc, {});
        const row = findOverviewAgent(overview, noCompTerminalId);
        return row && row.paseoAgentId === upgradedAgentId ? row : undefined;
      });
      expect(finalRow.duplicateChatIds).toEqual([]);

      const oldWriteWindow = {
        agentId: noCompAgentId,
        startMs: Date.now(),
        endMs: Date.now(),
        allowSuspended: false,
      };
      intentionalWriteWindows.push(oldWriteWindow);
      let oldErr: unknown = null;
      try {
        await ctx.client.sendMessage(noCompAgentId, "must-remain-readonly", { messageId: "pi-old-still-frozen" });
      } catch (error) {
        oldErr = error;
      } finally {
        oldWriteWindow.endMs = Date.now();
      }
      expect(oldErr).not.toBeNull();
      const oldSnap = await ctx.client.fetchAgent(noCompAgentId);
      oldWriteWindow.endMs = Date.now();
      expect(extractMuxMetadata(oldSnap)?.outcome).toBe("readonly");
    }, 90_000);

    it("7. logged ZERO uncaught errors, slow-request stalls, or agent.provider_history.diverged events", async () => {
      assertPluginLogsClean(await ctx.client.getPluginLogs(PLUGIN_ID));
      await assertDaemonLogClean({ paseoHome: ctx.paseoHome, daemonOutPath: ctx.daemonLog }, daemonLogGateOptions);
    }, 30_000);
  });
}

registerPiZeroTurnSuite({
  backend: "tmux",
  suiteName: "zero-turn Pi E2E on isolated paseo daemon + real tmux (#247)",
  runnable: tmuxRunnable,
  supportsOsc7577: false,
  async launchFakePiInPane(ctx, terminalId, opts) {
    const rawPane = terminalId.slice("tmux:".length);
    const cdPrefix = opts.cwd ? `cd ${JSON.stringify(opts.cwd)} && ` : "";
    const cmd = `${cdPrefix}FAKE_PI_WITH_COMPANION=${opts.withCompanion ? "1" : "0"} ${JSON.stringify(join(ctx.binDir, "pi"))}`;
    await ctx.tmux(["send-keys", "-l", "-t", rawPane, "--", cmd]);
    await ctx.tmux(["send-keys", "-t", rawPane, "Enter"]);
  },
});

registerPiZeroTurnSuite({
  backend: "herdr-core",
  suiteName: "zero-turn Pi E2E on isolated paseo daemon + real herdr-core (#247)",
  runnable: herdrRunnable,
  supportsOsc7577: true,
  async startBackend(ctx) {
    const { stdout } = await ctx.hc(["server", "start", "--json"]);
    const started = JSON.parse(stdout) as { pid?: number };
    if (typeof started.pid === "number" && started.pid > 0) {
      ctx.trackedHcPids.add(started.pid);
    }
    await ctx.recordHcServerPids();
  },
  async stopBackend(ctx) {
    await ctx.recordHcServerPids();
    try {
      const { stdout } = await ctx.hc(["ls", "--json"]);
      const parsed = JSON.parse(stdout) as Array<{ address?: string }> | { terminals?: Array<{ address?: string }> };
      const terms = Array.isArray(parsed) ? parsed : (parsed?.terminals ?? []);
      for (const t of terms) {
        if (typeof t?.address === "string" && t.address) {
          await ctx.hc(["kill", t.address, "--json"]).catch(() => undefined);
        }
      }
    } catch {
      // ignore
    }
    await ctx.hc(["server", "stop", "--json"]).catch(() => undefined);
    const deadline = Date.now() + 3_000;
    while ([...ctx.trackedHcPids].some(pidAlive) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
  },
  async launchFakePiInPane(ctx, terminalId, opts) {
    const addr = terminalId.slice("hc:".length);
    const cdPrefix = opts.cwd ? `cd ${JSON.stringify(opts.cwd)} && ` : "";
    const cmd = `${cdPrefix}FAKE_PI_WITH_COMPANION=${opts.withCompanion ? "1" : "0"} ${JSON.stringify(join(ctx.binDir, "pi"))}`;
    await ctx.hc(["send", addr, cmd, "--json"]);
    await ctx.recordHcServerPids();
  },
});

interface RexListedBlock {
  sessionId: string;
  blockId: string;
}

async function listRexBlocks(ctx: SandboxContext): Promise<RexListedBlock[]> {
  const { stdout } = await ctx.rex(["ls", "--json"]);
  const sessions = (JSON.parse(stdout) as { sessions?: Array<{ session_id?: string }> }).sessions ?? [];
  const out: RexListedBlock[] = [];
  for (const session of sessions) {
    if (typeof session.session_id !== "string") continue;
    const { stdout: blocksOut } = await ctx.rex(["block", "ls", "-s", session.session_id, "--json"]);
    const blocks = (JSON.parse(blocksOut) as { blocks?: Array<{ block_id?: string }> }).blocks ?? [];
    for (const block of blocks) {
      if (typeof block.block_id === "string") out.push({ sessionId: session.session_id, blockId: block.block_id });
    }
  }
  return out;
}

registerPiZeroTurnSuite({
  backend: "rex",
  suiteName: "zero-turn Pi E2E on isolated paseo daemon + real Rex (#247)",
  runnable: rexRunnable,
  supportsOsc7577: false,
  async startBackend(ctx) {
    // Refuse to start unless the CLI resolves to the sandbox socket (never the user's `/run/user/<uid>/rex`).
    const sandboxSocket = join(ctx.root, "r", "server.sock");
    const probe = spawnSync(REX_BIN, ["--autostart=false", "server", "status", "--json"], {
      encoding: "utf8",
      env: ctx.env,
      timeout: 10_000,
    });
    if (probe.status === 0 || !`${probe.stderr}`.includes(sandboxSocket)) {
      throw new Error(`rex does not resolve to the sandbox socket ${sandboxSocket}: ${probe.stdout}${probe.stderr}`);
    }
    const rexServerEnv = await prepareIsolatedRexShellEnv({
      baseEnv: ctx.env,
      homeDir: join(ctx.root, "h"),
      zdotDir: join(ctx.root, "zdot"),
      pathPrefixDirs: [ctx.binDir, dirname(process.execPath)],
      extraExports: {
        PI_CODING_AGENT_DIR: join(ctx.root, "h", ".pi", "agent"),
        FAKE_PI_EVENT_LOG: ctx.eventLogPath,
        FAKE_PI_COMPANION_SHA256: COMPANION_SHA256,
      },
    });
    const out = openSync(join(ctx.root, "rex-server.out"), "a");
    const server = spawn(
      REX_BIN,
      ["server", "run", "--restore=false", "--no-fs", "--state-dir", join(ctx.root, "s", "rex-server")],
      { env: rexServerEnv, cwd: ctx.workDir, stdio: ["ignore", out, out] },
    );
    closeSync(out);
    if (server.pid) ctx.trackedRexPids.add(server.pid);
    await waitFor(
      "rex server",
      async () => {
        const { stdout } = await ctx.rex(["server", "status", "--json"]);
        const status = JSON.parse(stdout) as { endpoint?: string };
        if (status.endpoint !== `unix://${sandboxSocket}`) {
          throw new Error(`rex server listens on ${status.endpoint}, expected the sandbox socket`);
        }
        return true;
      },
      15_000,
    );
  },
  async stopBackend(ctx) {
    try {
      const { stdout } = await ctx.rex(["ls", "--json"]);
      const sessions = (JSON.parse(stdout) as { sessions?: Array<{ session_id?: string }> }).sessions ?? [];
      for (const session of sessions) {
        if (typeof session.session_id === "string") await ctx.rex(["kill", session.session_id]).catch(() => undefined);
      }
    } catch {
      // Server not running.
    }
    await ctx.rex(["server", "stop"]).catch(() => undefined);
    const deadline = Date.now() + 5_000;
    while ([...ctx.trackedRexPids].some(pidAlive) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
  },
  async launchFakePiInPane(ctx, terminalId, opts) {
    const blockId = terminalId.slice("rex:".length);
    const block = (await listRexBlocks(ctx)).find((b) => b.blockId === blockId);
    if (!block) throw new Error(`Rex block ${blockId} not found in the sandbox server`);
    // On macOS, Rex opens blocks via `/usr/bin/login`, which resets `HOME` and runs `path_helper`.
    // Restore sandbox env in the interactive shell so fake-pi resolves sandbox paths and companion socket dir.
    const launchCmd = [
      ...(opts.cwd ? [`cd ${JSON.stringify(opts.cwd)} &&`] : []),
      `export HOME=${JSON.stringify(join(ctx.root, "h"))}`,
      `PATH=${JSON.stringify(ctx.binDir)}:"$PATH"`,
      `PI_CODING_AGENT_DIR=${JSON.stringify(join(ctx.root, "h", ".pi", "agent"))}`,
      `XDG_RUNTIME_DIR=${JSON.stringify(join(ctx.root, "r"))}`,
      `FAKE_PI_EVENT_LOG=${JSON.stringify(ctx.eventLogPath)}`,
      `FAKE_PI_COMPANION_SHA256=${JSON.stringify(COMPANION_SHA256)}`,
      `FAKE_PI_WITH_COMPANION=${opts.withCompanion ? "1" : "0"}`,
      `&& ${JSON.stringify(join(ctx.binDir, "pi"))}`,
    ].join(" ");
    await ctx.rex(["send", "-s", block.sessionId, "-b", block.blockId, launchCmd]);
    await ctx.rex(["send-key", "-s", block.sessionId, "-b", block.blockId, "enter"]);
  },
});
