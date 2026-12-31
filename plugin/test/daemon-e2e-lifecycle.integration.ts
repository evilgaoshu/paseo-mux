/**
 * End-to-end Agent Lifecycle gate (Issue #180 Stage 1.3 / #143 section 3 remaining items):
 * Runs a deterministic zero-token fake Claude process (`test/support/fake-claude.mjs`) inside real
 * tmux panes, real herdr-core panes and real Rex blocks driven through a real, isolated `paseo daemon` and
 * `@getpaseo/client` (one suite per backend).
 *
 * Covers:
 * 1. Bind existing pane via `createAgent` (`muxBind`) + `sendMessage` -> pane receives input and completes a turn.
 * 2. Idempotency: resending with the same `clientMessageId` (`messageId`) does NOT write twice to the pane (#79).
 * 3. Steer queue during active turn: sending a 2nd message while turn 1 is in progress exposes queued state via
 *    `mux.steers.get` + `mux.steers.subscribe` without presenting it as already committed prematurely, then empties
 *    and correlates cleanly once turn 1 completes (#174).
 * 4. `/clear` and `/new` in-place reset: `terminalId` stays identical and NO extra pane is spawned (#164).
 * 5. `finished-unseen` marker appears after turn completes -> cleared after `mux.pane.seen` (#80 / #130).
 * 6. Freeze guard: after foreground process is replaced (new PID/session in the same pane), agent enters freeze
 *    (read-only) state and refuses writes with zero bytes reaching the replacement process (#22 / #78).
 * 7. Plugin reload (`reloadPlugin`): binding recovers and subsequent messages complete cleanly.
 * 8. Stop during a running turn: exactly one interrupt key, the turn ends without a reply, and the chat stays usable.
 * 9. Terminal backend restart. All three backends bring the same pane id back: herdr-core with the agent still running
 *    (the chat continues), tmux and Rex with a new shell (the old chat is read-only and never writes to the new occupant).
 *
 * Strict isolation: never touches `~/.paseo`, user's daily tmux server, user's herdr-core socket, user's Rex server
 * (`REX_RUNTIME_DIR` points into the sandbox), or user agent config dirs. Copies `plugin/` without `node_modules/` into `/tmp/pmx-lc-*` before installing.
 * Zero LLM token usage.
 */
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync } from "node:fs";
import { appendFile, chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createHostClient } from "@getpaseo/client/node";
import type { PluginRpcContract } from "@getpaseo/plugin";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ZodType, z } from "zod";
import { resolveHerdrCoreSocketPath } from "../server/herdr-core/transport.js";
import { parseRexVersionJson } from "../server/rex/parse.js";
import { muxChatCurrentOpenRpc } from "../shared/current-chat.js";
import { paseoKeepsReportedModel } from "./support/paseo-version.js";
import { MUX_BIND_OPTION, MUX_ORIGIN_OPTION, NATIVE_DEFAULT_MODEL, MUX_RESUME_OPTION } from "../shared/model.js";
import { muxPendingSteersRpc, type PendingSteersSnapshot, pendingSteersSnapshotSchema } from "../shared/pending-steers.js";
import {
  muxOverviewRpc,
  muxPaneSeenRpc,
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
  type LogAllowlistEntry,
} from "./support/e2e-log-gate.js";
import { collectRestartFailureDiagnostics } from "./support/e2e-restart-diagnostics.js";
import {
  prepareIsolatedRexShellEnv,
  writeIsolatedDaemonConfig,
  writeRexUnreachableStub,
  writeUnavailableAgentCliStubs,
} from "./support/e2e-sandbox.js";

const RUNTIME_PERMISSION_MODE_REFUSAL_ALLOWLIST: LogAllowlistEntry = {
  id: "intentional_runtime_permission_mode_refusal",
  pattern:
    /session: set_agent_mode_request error.*(?:This session's Shift\+Tab cycle may include Bypass|A permission mode that skips approvals can only be turned on in the terminal|The terminal input is not empty)/,
  reason:
    "Test 7b intentionally asks for permission modes that a running mux-claude session must refuse.",
};

const execFileAsync = promisify(execFile);

type DaemonClient = ReturnType<typeof createHostClient>;

const PLUGIN_ID = "paseo-mux";
const SETTINGS_ID = "mux-connection";
const HC_BIN = "herdr-core";
const HC_SESSION = "s";
const REX_BIN = "rex";
const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_CLAUDE_SRC = join(PLUGIN_DIR, "test", "support", "fake-claude.cjs");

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

/** Env prefixes and names that could point the daemon or plugin at the user's real state; all are dropped. */
const LEAKY_ENV_PREFIXES = ["PASEO_", "HC_", "HERDR_", "REX_", "TMUX", "FAKE_CLAUDE_"];
const LEAKY_ENV_NAMES = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "PI_CODING_AGENT_DIR",
  "ANTIGRAVITY_CLI_CONFIG_DIR",
  "ANTIGRAVITY_AGENTAPI_EXE",
  "AGY_DATA_DIR",
];

interface FakeClaudeEvent {
  ts: string;
  pid: number;
  sessionId: string;
  event: string;
  transcriptPath?: string;
  argv?: string[];
  text?: string;
  whileWorking?: boolean;
  command?: string;
  oldSessionId?: string | null;
  newSessionId?: string;
  reason?: string;
  mode?: string;
}

function sandboxEnv(
  root: string,
  paseoHome: string,
  socket: string,
  stubBinDir: string,
  eventLogPath: string,
  gateDir: string,
  hcSocketPath: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (LEAKY_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)) || LEAKY_ENV_NAMES.includes(key)) continue;
    if (key === "VITEST" || key.startsWith("VITEST_") || key === "NODE_ENV") continue;
    env[key] = value;
  }
  const basePath = env.PATH ?? "/usr/bin:/bin";
  return {
    ...env,
    // Keep `binDir` (interactive `fake-claude` launched by absolute path in panes) OFF daemon PATH so Paseo's
    // built-in Claude SDK provider never spawns `fake-claude` directly; prepend `stubBinDir` (fast-exit stubs)
    // so CLI version probes never leak into host CLIs or `/Applications/Rex.app`.
    PATH: basePath ? `${stubBinDir}${delimiter}${basePath}` : stubBinDir,
    SHELL: "/bin/sh",
    PASEO_HOME: paseoHome,
    PASEO_LISTEN: socket,
    PASEO_RELAY_ENABLED: "false",
    HOME: join(root, "h"),
    // macOS Rex blocks launch through `/usr/bin/login`, which resets `HOME` to the host account's home
    // directory; setting `CLAUDE_CONFIG_DIR` keeps both `fake-claude` and the plugin isolated in the sandbox.
    CLAUDE_CONFIG_DIR: join(root, "h", ".claude"),
    XDG_RUNTIME_DIR: join(root, "r"),
    XDG_STATE_HOME: join(root, "s"),
    XDG_CONFIG_HOME: join(root, "c"),
    XDG_DATA_HOME: join(root, "d"),
    XDG_CACHE_HOME: join(root, "k"),
    TMUX_TMPDIR: root,
    HC_SESSION,
    HC_SOCKET: hcSocketPath,
    // Rex keeps its socket under `/run/user/<uid>/rex` unless `REX_RUNTIME_DIR` says otherwise (`XDG_RUNTIME_DIR` is
    // not enough), so every suite points it into the sandbox: no plugin or test call can reach the user's Rex server.
    REX_RUNTIME_DIR: join(root, "r"),
    REX_AUTOSTART: "0",
    FAKE_CLAUDE_EVENT_LOG: eventLogPath,
    FAKE_CLAUDE_GATE_DIR: gateDir,
    FAKE_CLAUDE_TURN_MS: "250",
    FAKE_CLAUDE_STEER_DRAIN_MS: "600",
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

async function readEvents(eventLogPath: string): Promise<FakeClaudeEvent[]> {
  if (!existsSync(eventLogPath)) return [];
  const raw = await readFile(eventLogPath, "utf8").catch(() => "");
  const out: FakeClaudeEvent[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as FakeClaudeEvent);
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

interface PublishedMuxOrigin {
  terminalId?: string;
  paneId?: string;
  agentId?: string;
  model?: string;
  thinkingOption?: string;
}

function extractProviderOptions(snapshot: unknown): Record<string, unknown> | undefined {
  const rec = snapshot as {
    agent?: { options?: Record<string, unknown>; config?: { providerOptions?: Record<string, unknown> } };
    options?: Record<string, unknown>;
    config?: { providerOptions?: Record<string, unknown> };
  } | null;
  return rec?.agent?.options ?? rec?.options ?? rec?.agent?.config?.providerOptions ?? rec?.config?.providerOptions;
}

function extractAgentModel(snapshot: unknown): string | undefined {
  const rec = snapshot as {
    agent?: { model?: string | null; runtimeInfo?: { model?: string | null } };
    model?: string | null;
    runtimeInfo?: { model?: string | null };
  } | null;
  const model = rec?.agent?.runtimeInfo?.model ?? rec?.runtimeInfo?.model ?? rec?.agent?.model ?? rec?.model;
  return typeof model === "string" && model.trim() ? model.trim() : undefined;
}

function extractAgentThinkingOptionId(snapshot: unknown): string | undefined {
  const rec = snapshot as {
    agent?: { thinkingOptionId?: string | null; runtimeInfo?: { thinkingOptionId?: string | null } };
    thinkingOptionId?: string | null;
    runtimeInfo?: { thinkingOptionId?: string | null };
  } | null;
  const thinking =
    rec?.agent?.runtimeInfo?.thinkingOptionId ??
    rec?.runtimeInfo?.thinkingOptionId ??
    rec?.agent?.thinkingOptionId ??
    rec?.thinkingOptionId;
  return typeof thinking === "string" && thinking.trim() ? thinking.trim() : undefined;
}

function extractAgentModeId(snapshot: unknown): string | null | undefined {
  const rec = snapshot as {
    agent?: { currentModeId?: string | null; runtimeInfo?: { modeId?: string | null } };
    currentModeId?: string | null;
    runtimeInfo?: { modeId?: string | null };
  } | null;
  if (rec?.agent && "currentModeId" in rec.agent) return rec.agent.currentModeId ?? null;
  if (rec && "currentModeId" in rec) return rec.currentModeId ?? null;
  return rec?.agent?.runtimeInfo?.modeId ?? rec?.runtimeInfo?.modeId;
}

function extractMuxMetadataOutcome(snapshot: unknown): string | undefined {
  const rec = snapshot as {
    agent?: { metadata?: { mux?: { outcome?: string } } };
    metadata?: { mux?: { outcome?: string } };
  } | null;
  return rec?.agent?.metadata?.mux?.outcome ?? rec?.metadata?.mux?.outcome;
}

function extractAgentStatus(snapshot: unknown): string | undefined {
  const rec = snapshot as { agent?: { status?: string }; status?: string } | null;
  return rec?.agent?.status ?? rec?.status;
}

/** Wait until fake-claude's reply to `text` is in the timeline and the chat is idle again. */
async function waitForReply(ctx: SandboxContext, agentId: string, text: string): Promise<void> {
  await waitFor(`reply to ${text}`, async () => {
    const texts = extractTimelineTexts(await ctx.client.fetchAgentTimeline(agentId));
    if (!texts.some((t) => t.text.includes(`echo: ${text}`))) return undefined;
    return extractAgentStatus(await ctx.client.fetchAgent(agentId)) === "idle" ? true : undefined;
  });
}

/** Launch fake-claude in an existing pane and return its pid once the overview shows it idle. */
async function launchIdleAgent(ctx: SandboxContext, driver: BackendDriver, terminalId: string): Promise<number> {
  const knownPids = new Set((await readEvents(ctx.eventLogPath)).map((e) => e.pid));
  await driver.launchFakeClaudeInPane(ctx, terminalId);
  const init = await waitFor("fake-claude startup", async () =>
    (await readEvents(ctx.eventLogPath)).find((e) => e.event === "session_init" && !knownPids.has(e.pid)),
  );
  await waitFor("idle claude agent in overview", async () => {
    const row = findOverviewAgent(await ctx.call(muxOverviewRpc, {}), terminalId);
    return row?.kind === "claude" && (row.status === "idle" || row.status === "done") ? row : undefined;
  });
  return init.pid;
}

async function bindChat(ctx: SandboxContext, terminalId: string): Promise<string> {
  const created = await ctx.client.createAgent({
    provider: "mux-claude",
    cwd: ctx.workDir,
    providerOptions: { [MUX_BIND_OPTION]: { terminalId, paneId: terminalId } },
  });
  return created.id;
}

function extractAgentNotices(snapshot: unknown): Array<{ id?: string; title?: string; description?: string }> {
  const rec = snapshot as {
    agent?: { runtimeInfo?: { extra?: unknown }; notices?: Array<{ id?: string; title?: string; description?: string }> };
    notices?: Array<{ id?: string; title?: string; description?: string }>;
  } | null;
  return rec?.agent?.notices ?? rec?.notices ?? [];
}

interface ArchivedRecord {
  persistence?: { metadata?: { pluginProviderPersistence?: { data: { sessionRef?: { value: string } | null } } } } | null;
  metadata?: { mux?: { sessionRef?: unknown } };
}

interface BackendDriver {
  readonly backend: "tmux" | "herdr-core" | "rex";
  readonly suiteName: string;
  readonly runnable: boolean;
  startBackend?(ctx: SandboxContext): Promise<void>;
  stopBackend?(ctx: SandboxContext): Promise<void>;
  launchFakeClaudeInPane(ctx: SandboxContext, terminalId: string): Promise<void>;
  countBackendPanes(ctx: SandboxContext): Promise<number>;
  /** Whether programs in panes keep running while the backend server restarts. */
  readonly agentsSurviveRestart: boolean;
  /** Restart the backend server and return once pane `terminalId` exists again. */
  restartBackend(ctx: SandboxContext, terminalId: string): Promise<void>;
  /** Throws unless a bare `claude` typed into a new pane runs the sandbox fake (never a real host CLI). */
  assertNewPanesResolveFakeClaude?(ctx: SandboxContext): Promise<void>;
}

interface SandboxContext {
  root: string;
  paseoHome: string;
  socket: string;
  workDir: string;
  binDir: string;
  eventLogPath: string;
  gateDir: string;
  daemonLog: string;
  env: NodeJS.ProcessEnv;
  hcServerEnv: NodeJS.ProcessEnv;
  hcSocketPath: string;
  daemon: ChildProcess | undefined;
  client: DaemonClient;
  trackedHcPids: Set<number>;
  /** `rex server run` pid of the Rex suite. */
  trackedRexPids: Set<number>;
  invoke: (method: string, input: unknown) => Promise<unknown>;
  call: <I extends ZodType, O extends ZodType>(contract: PluginRpcContract<I, O>, input: z.input<I>) => Promise<z.output<O>>;
  tmux: (args: string[]) => Promise<{ stdout: string; stderr: string }>;
  hc: (args: string[]) => Promise<{ stdout: string; stderr: string }>;
  /** `rex --autostart=false ...` against the sandbox Rex server. */
  rex: (args: string[]) => Promise<{ stdout: string; stderr: string }>;
  recordHcServerPids: () => Promise<void>;
}

function registerBackendLifecycleSuite(driver: BackendDriver): void {
  describe.skipIf(!driver.runnable)(driver.suiteName, () => {
    let ctx: SandboxContext;
    let terminalId = "";
    let agentId = "";
    let activePid = 0;
    let clearedAgentId = "";
    let newAgentId = "";
    const intentionalWriteWindows: Array<{
      agentId: string;
      startMs: number;
      endMs: number;
      allowSuspended?: boolean;
    }> = [];
    /** The sends that return only after a new pane runs the resumed agent (tests 10 and 12). */
    const resumeSendWindows: Array<{ startMs: number; endMs: number }> = [];
    const daemonLogGateOptions: DaemonLogGateOptions = {
      allowlist: [
        {
          id: "send_waits_for_resume",
          pattern: /ws_slow_request .*requestType=send_agent_message_request/,
          // Scoped to the one send of tests 10 and 12 each.
          match: ({ parsed, timestampMs }) =>
            timestampMs !== null && Number(parsed?.durationMs) <= 30_000 &&
            resumeSendWindows.some((window) => timestampMs >= window.startMs && timestampMs <= window.endMs),
          reason: "Tests 10 and 12: sending to a chat whose agent is gone includes starting it in a new pane.",
        },
        createScopedAgentWriteRefusalAllowlistEntry({
          id: "intentional_frozen_chat_write",
          getWindows: () => intentionalWriteWindows,
          reason:
            "Tests 7 and 7c intentionally send a message to a replaced/frozen bound chat (after foreground process replacement or a backend restart) and assert not_written refusal (may land in the brief disconnected-before-freeze window).",
        }),
        RUNTIME_PERMISSION_MODE_REFUSAL_ALLOWLIST,
      ],
    };

    beforeAll(async () => {
      // Short path under `/tmp` keeps macOS Unix socket paths (paseo, tmux, herdr-core holder) under 104 bytes.
      const root = await realpath(await mkdtemp(`/tmp/pmx-lc-${driver.backend === "tmux" ? "t" : driver.backend === "rex" ? "r" : "h"}-`));
      const paseoHome = join(root, "paseo");
      const socket = join(root, "d.sock");
      const workDir = join(root, "w");
      const binDir = join(root, "bin");
      const stubBinDir = join(root, "stub-bin");
      const eventLogPath = join(root, "events.jsonl");
      const gateDir = join(root, "gates");
      const daemonLog = join(root, "daemon.out");

      for (const dir of [
        paseoHome,
        workDir,
        binDir,
        stubBinDir,
        gateDir,
        join(root, "h"),
        join(root, "r"),
        join(root, "s"),
        join(root, "c", "herdr-core"),
        join(root, "d"),
        join(root, "k"),
      ]) {
        await mkdir(dir, { recursive: true });
      }

      // Deterministic fake `claude` binary launched by absolute path in backend panes: `#!<binDir>/node` so
      // `isClaudeProcess` stably detects `argv[0]=node`, `argv[1]=.../bin/claude` on both macOS and Linux CI.
      const nodeLink = join(binDir, "node");
      await symlink(process.execPath, nodeLink);
      const fakeSource = await readFile(FAKE_CLAUDE_SRC, "utf8");
      const claudeBin = join(binDir, "claude");
      await writeFile(claudeBin, `#!${nodeLink}\n${fakeSource}`, "utf8");
      await chmod(claudeBin, 0o755);

      if (driver.backend !== "rex") {
        await writeRexUnreachableStub(stubBinDir);
      }
      await writeUnavailableAgentCliStubs(stubBinDir);

      await writeFile(
        join(root, "c", "herdr-core", "config.toml"),
        'notes = false\nshell = ["/bin/sh"]\n',
        "utf8",
      );

      // Seed `~/.claude/settings.json` with a configured model so `mux-claude`'s catalog drops `native-default`
      // (matching real non-default catalogs: `agy`, `codex`, `pi`, and configured `claude`) for #438 verification.
      const claudeCfgDir = join(root, "h", ".claude");
      await mkdir(claudeCfgDir, { recursive: true });
      await writeFile(
        join(claudeCfgDir, "settings.json"),
        JSON.stringify({ model: "claude-sonnet-4-5", effortLevel: "high" }),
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

      const env = sandboxEnv(root, paseoHome, socket, stubBinDir, eventLogPath, gateDir, hcSocketPath);
      const hcServerEnv: NodeJS.ProcessEnv = {
        ...env,
        // Prepend `binDir` so panes spawned by `herdr-core` resolve `claude` -> deterministic `fake-claude`
        // while keeping `binDir` off Paseo daemon's own PATH.
        PATH: env.PATH ? `${binDir}${delimiter}${env.PATH}` : binDir,
      };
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

      const tempCtx: SandboxContext = {
        root,
        paseoHome,
        socket,
        workDir,
        binDir,
        eventLogPath,
        gateDir,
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
      ctx = tempCtx;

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
        clientId: `paseo-mux-lc-${driver.backend}`,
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

      // Pin target backend via plugin settings BEFORE probing providers so unused backends (e.g. Rex) are never touched.
      const read = (await ctx.invoke(`settings.${SETTINGS_ID}.read`, {})) as {
        revision: string;
        values: Record<string, unknown>;
      };
      const saved = (await ctx.invoke(`settings.${SETTINGS_ID}.write`, {
        revision: read.revision,
        values: {
          ...read.values,
          backendMode: driver.backend,
          // Empty `rexBin` auto-discovers the real `rex` on PATH; other suites point it at an absent path.
          rexBin: driver.backend === "rex" ? "" : join(root, "no-rex"),
          ...(driver.backend === "herdr-core" ? { herdrCoreSocketPath: hcSocketPath } : {}),
        },
      })) as { status: string };
      expect(saved.status).toBe("saved");

      // Wait for mux-claude provider registration.
      await waitFor("mux-claude provider", async () => {
        const snapshot = await client.getProvidersSnapshot();
        return snapshot.entries.some((entry) => String(entry.provider) === "mux-claude") ? true : undefined;
      });
    }, 120_000);

    afterAll(async () => {
      if (!ctx) return;
      const problems: string[] = [];

      // Collect any fake-claude PIDs launched during this suite before removing files.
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

      // Verify no fake-claude processes lingered after backend shutdown.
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
        problems.push(`fake-claude processes survived teardown: ${survivors.join(", ")}`);
      }

      // Verify any tracked herdr-core processes exited cleanly.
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

      // Verify the sandbox Rex server exited cleanly.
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

      // Audit flushed daemon.log + daemon.out after daemon exit and before removing sandbox files.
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

    /** A finished one-turn Claude Code session saved for `workDir`. */
    const seedSavedSession = async (sessionId: string) => {
      const projectDir = join(ctx.root, "h", ".claude", "projects", ctx.workDir.replace(/[^A-Za-z0-9]/g, "-"));
      await mkdir(projectDir, { recursive: true });
      const entry = (uuid: string, parentUuid: string | null, rest: object) =>
        JSON.stringify({ uuid, parentUuid, sessionId, cwd: ctx.workDir, timestamp: new Date().toISOString(), ...rest });
      await writeFile(join(projectDir, `${sessionId}.jsonl`), `${[
        entry("seed-1", null, { type: "user", message: { role: "user", content: "seeded question" } }),
        entry("seed-2", "seed-1", { type: "assistant", message: { id: "seed-msg", role: "assistant", model: "claude-sonnet-4-5",
          stop_reason: "end_turn", content: [{ type: "text", text: "seeded answer" }] } }),
        entry("seed-3", "seed-2", { type: "system", subtype: "turn_duration", durationMs: 1 }),
      ].join("\n")}\n`, "utf8");
    };

    it("1. starts deterministic fake-claude, binds via createAgent(muxBind), and completes a sendMessage turn", async () => {
      const ws = await ctx.call(muxWorkspaceCreateRpc, {
        cwd: ctx.workDir,
        label: `lc-${driver.backend}`,
        backend: driver.backend,
      });
      expect(ws.terminalId).toBeTruthy();
      terminalId = ws.terminalId!;

      await driver.launchFakeClaudeInPane(ctx, terminalId);

      // Wait until the plugin detects the fake-claude process as a ready `claude` agent.
      const detected = await waitFor(
        `${driver.backend} claude agent detection`,
        async () => {
          const overview = await ctx.call(muxOverviewRpc, {});
          const row = findOverviewAgent(overview, terminalId);
          return row && row.kind === "claude" && row.provider === "mux-claude" && !row.plain && (row.status === "idle" || row.status === "done")
            ? row
            : undefined;
        },
        20_000,
      );
      expect(detected.kind).toBe("claude");
      expect(detected.provider).toBe("mux-claude");

      const initEvent = await waitFor("fake-claude startup event", async () => {
        const events = await readEvents(ctx.eventLogPath);
        return events.find((e) => e.event === "session_init" && e.reason === "startup");
      });
      activePid = initEvent.pid;
      expect(activePid).toBeGreaterThan(0);

      // Bind via createAgent with muxBind.
      const created = await ctx.client.createAgent({
        provider: "mux-claude",
        cwd: ctx.workDir,
        providerOptions: {
          [MUX_BIND_OPTION]: { terminalId, paneId: terminalId },
        },
      });
      agentId = created.id;
      expect(agentId).toBeTruthy();

      // Overview reflects the bound Paseo chat.
      const linked = await waitFor("overview bound chat", async () => {
        const overview = await ctx.call(muxOverviewRpc, {});
        const row = findOverviewAgent(overview, terminalId);
        return row?.paseoAgentId === agentId ? row : undefined;
      });
      expect(linked.paseoAgentId).toBe(agentId);

      // Send turn 1 and verify pane receives input and completes the turn.
      await ctx.client.sendMessage(agentId, "hello-turn-1", { messageId: "lc-turn-1" });

      await waitFor("turn 1 completion in timeline", async () => {
        const tl = await ctx.client.fetchAgentTimeline(agentId);
        const texts = extractTimelineTexts(tl);
        const hasAssistant = texts.some((t) => t.text.includes("echo: hello-turn-1"));
        if (!hasAssistant) return undefined;
        const snap = await ctx.client.fetchAgent(agentId);
        return extractAgentStatus(snap) === "idle" ? true : undefined;
      });

      const events = await readEvents(ctx.eventLogPath);
      const turn1Writes = events.filter((e) => e.event === "prompt_received" && e.text === "hello-turn-1");
      expect(turn1Writes).toHaveLength(1);
    }, 60_000);

    it("2. enforces clientMessageId idempotency so resending does not write twice to the pane (#79)", async () => {
      // Case 2a: resend already-completed messageId.
      await ctx.client.sendMessage(agentId, "hello-turn-1", { messageId: "lc-turn-1" }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 400));

      const afterReplay = (await readEvents(ctx.eventLogPath)).filter(
        (e) => e.event === "prompt_received" && e.text === "hello-turn-1",
      );
      expect(afterReplay).toHaveLength(1);

      // Case 2b: in-flight duplicate with identical clientMessageId while turn is actively running.
      const idemGate = `idem-${driver.backend}`;
      const idemText = `HOLD:${idemGate} idem-payload`;
      const p1 = ctx.client.sendMessage(agentId, idemText, { messageId: "lc-idem-inflight" });
      await waitFor("idem gate started", () => (existsSync(join(ctx.gateDir, `${idemGate}.started`)) ? true : undefined));

      // Duplicate send with the exact same messageId while turn is in flight.
      const p2 = ctx.client
        .sendMessage(agentId, idemText, { messageId: "lc-idem-inflight" })
        .catch(() => undefined);

      await Promise.all([p1, p2]);
      await new Promise((r) => setTimeout(r, 300));
      await writeFile(join(ctx.gateDir, `${idemGate}.release`), "go\n", "utf8");

      await waitFor("idem turn completion", async () => {
        const tl = await ctx.client.fetchAgentTimeline(agentId);
        const hasAssistant = extractTimelineTexts(tl).some((t) => t.text.includes(`echo: ${idemText}`));
        if (!hasAssistant) return undefined;
        const snap = await ctx.client.fetchAgent(agentId);
        return extractAgentStatus(snap) === "idle" ? true : undefined;
      });

      const inflightWrites = (await readEvents(ctx.eventLogPath)).filter(
        (e) => e.event === "prompt_received" && e.text === idemText,
      );
      expect(inflightWrites).toHaveLength(1);
    }, 60_000);

    it("3. exposes queued steer state during active turn (mux.steers.get + subscribe) and clears on completion (#174)", async () => {
      const steerGate = `steer-${driver.backend}`;
      const primaryText = `HOLD:${steerGate} primary-active-turn`;
      const steerText = "queued-steer-follow-up";
      const steerMsgId = `lc-steer-${driver.backend}`;

      // Subscribe to live steer updates before starting the turn.
      const observedSubSnapshots: PendingSteersSnapshot[] = [];
      const sub = ctx.client.observePluginRpc(PLUGIN_ID, "mux.steers.subscribe", { agentId });
      const stopListening = sub.subscribe({
        snapshot() {},
        update(message) {
          const payload = (message as { payload?: { data?: unknown; event?: unknown; value?: unknown } })?.payload;
          const raw = payload?.data ?? payload?.event ?? payload?.value;
          const parsed = pendingSteersSnapshotSchema.safeParse(raw);
          if (parsed.success) observedSubSnapshots.push(parsed.data);
        },
      });
      await sub.ready;

      try {
        // Start held turn 1.
        await ctx.client.sendMessage(agentId, primaryText, { messageId: `lc-primary-${driver.backend}` });
        await waitFor("primary held turn started", () =>
          existsSync(join(ctx.gateDir, `${steerGate}.started`)) ? true : undefined,
        );
        await waitFor("agent running status", async () => {
          const snap = await ctx.client.fetchAgent(agentId);
          return extractAgentStatus(snap) === "running" ? true : undefined;
        });

        // Queue 2nd message mid-turn via steer delivery.
        await ctx.client.sendMessage(agentId, steerText, {
          messageId: steerMsgId,
          activeTurnBehavior: "steer",
        });

        // Assert queued state is immediately visible via `mux.steers.get`.
        const queued = await waitFor("pending steer visible via mux.steers.get", async () => {
          const snap = await ctx.call(muxPendingSteersRpc, { agentId });
          return snap.items.some((item) => item.text === steerText) ? snap : undefined;
        });
        expect(queued.agentId).toBe(agentId);
        expect(queued.harness).toBe("claude");
        expect(queued.items).toHaveLength(1);
        expect(queued.items[0]!.text).toBe(steerText);

        // Subscription also observed the queued steer snapshot (if subscription pushes are wired on this daemon).
        await waitFor("steer subscription update", () =>
          observedSubSnapshots.some((snap) => snap.items.some((item) => item.text === steerText)) ? true : undefined,
        );

        // While turn 1 is still active, the steered message must NOT be completed/committed as an assistant reply or duplicated.
        const midTimeline = extractTimelineTexts(await ctx.client.fetchAgentTimeline(agentId));
        expect(midTimeline.some((t) => t.text.includes(`echo: ${steerText}`))).toBe(false);
        // The fake-claude process received and queued the steer, and has NOT drained it into the JSONL transcript yet.
        await waitFor("fake-claude logged steer_queued", async () => {
          const eventsMid = await readEvents(ctx.eventLogPath);
          return eventsMid.some((e) => e.event === "steer_queued" && e.text === steerText) ? true : undefined;
        });
        const eventsMid = await readEvents(ctx.eventLogPath);
        expect(eventsMid.some((e) => e.event === "steer_drained" && e.text === steerText)).toBe(false);

        // Release turn 1 -> turn 1 completes, then fake-claude drains the queued steer into turn 2.
        await writeFile(join(ctx.gateDir, `${steerGate}.release`), "go\n", "utf8");

        // Wait for steer queue to empty and turn 2 to complete.
        await waitFor("pending steer queue emptied", async () => {
          const snap = await ctx.call(muxPendingSteersRpc, { agentId });
          return snap.items.length === 0 ? snap : undefined;
        });

        await waitFor("steered turn completion", async () => {
          const tl = await ctx.client.fetchAgentTimeline(agentId);
          const texts = extractTimelineTexts(tl);
          const hasSteerReply = texts.some((t) => t.text.includes(`echo: ${steerText}`));
          if (!hasSteerReply) return undefined;
          const snap = await ctx.client.fetchAgent(agentId);
          return extractAgentStatus(snap) === "idle" ? true : undefined;
        });

        // No duplicate user message bubble after correlation.
        const finalTimeline = extractTimelineTexts(await ctx.client.fetchAgentTimeline(agentId));
        const steerUserRows = finalTimeline.filter((t) => t.type === "user_message" && t.text === steerText);
        expect(steerUserRows).toHaveLength(1);
        expect(observedSubSnapshots.at(-1)?.items ?? []).toEqual([]);
      } finally {
        stopListening();
        await sub.release().catch(() => {});
      }
    }, 60_000);

    it("3b. Stop during a running turn sends one interrupt key, ends the turn without a reply and keeps the chat usable", async () => {
      const gate = `stop-${driver.backend}`;
      const heldText = `HOLD:${gate} stopped-turn`;
      await ctx.client.sendMessage(agentId, heldText, { messageId: `lc-stop-${driver.backend}` });
      await waitFor("held turn started", () => (existsSync(join(ctx.gateDir, `${gate}.started`)) ? true : undefined));
      await waitFor("agent running status", async () =>
        extractAgentStatus(await ctx.client.fetchAgent(agentId)) === "running" ? true : undefined,
      );

      await ctx.client.cancelAgent(agentId);

      await waitFor("fake-claude interrupted", async () =>
        (await readEvents(ctx.eventLogPath)).some((e) => e.event === "turn_interrupted") ? true : undefined,
      );
      await waitFor("agent idle after Stop", async () =>
        extractAgentStatus(await ctx.client.fetchAgent(agentId)) === "idle" ? true : undefined,
      );

      // The next message is a normal turn in the same process.
      await ctx.client.sendMessage(agentId, "after-stop-turn", { messageId: `lc-after-stop-${driver.backend}` });
      await waitForReply(ctx, agentId, "after-stop-turn");

      const events = await readEvents(ctx.eventLogPath);
      const escs = events.filter((e) => e.event === "esc_received");
      expect(escs).toHaveLength(1);
      expect(escs[0]).toMatchObject({ pid: activePid, whileWorking: true });
      for (const text of [heldText, "after-stop-turn"]) {
        expect(events.filter((e) => e.event === "prompt_received" && e.text === text)).toHaveLength(1);
      }
      expect(events.some((e) => e.event === "turn_completed" && e.text === heldText)).toBe(false);
      const texts = extractTimelineTexts(await ctx.client.fetchAgentTimeline(agentId));
      expect(texts.filter((t) => t.text.includes(`echo: ${heldText}`))).toEqual([]);
    }, 60_000);

    it("4. marks finishedUnseen after turn completes and clears it via mux.pane.seen (#80 / #130)", async () => {
      // Turns completed above while no viewer held an active `viewing: true` lease -> finishedUnseen must be true.
      const unseenRow = await waitFor("finishedUnseen=true in mux.overview", async () => {
        const overview = await ctx.call(muxOverviewRpc, {});
        const row = findOverviewAgent(overview, terminalId);
        return row?.finishedUnseen === true ? row : undefined;
      });
      expect(unseenRow.finishedUnseen).toBe(true);

      const seenResult = await ctx.call(muxPaneSeenRpc, { terminalId });
      expect(seenResult.cleared).toBe(true);

      const clearedOverview = await ctx.call(muxOverviewRpc, {});
      const clearedRow = findOverviewAgent(clearedOverview, terminalId);
      expect(clearedRow?.finishedUnseen).toBe(false);
    }, 30_000);

    it("5. resets in-place on /clear and /new: terminalId stays identical and NO extra pane is spawned (#164)", async () => {
      const panesBefore = await driver.countBackendPanes(ctx);
      expect(panesBefore).toBe(1);

      const eventsBeforeClear = await readEvents(ctx.eventLogPath);
      expect(eventsBeforeClear.filter((e) => e.event === "session_init" && e.reason === "startup")).toHaveLength(1);
      expect(eventsBeforeClear.filter((e) => e.event === "reset_completed" && e.command === "/clear")).toHaveLength(0);

      // Verify the real Paseo daemon preserved `muxOrigin` (including `model: "claude-sonnet-4-5"`)
      // and the active model on the bound agent before `/clear`.
      const beforeClear = await waitFor("published muxOrigin with model before /clear", async () => {
        const snap = await ctx.client.fetchAgent(agentId);
        const origin = extractProviderOptions(snap)?.[MUX_ORIGIN_OPTION] as PublishedMuxOrigin | undefined;
        if (origin?.terminalId === terminalId && origin.agentId === agentId && origin.model === "claude-sonnet-4-5") {
          return { snap, origin };
        }
        return undefined;
      });
      const publishedOrigin1 = beforeClear.origin;
      expect(publishedOrigin1).toMatchObject({
        terminalId,
        paneId: terminalId,
        agentId,
        model: "claude-sonnet-4-5",
      });
      const clonedModel1 = extractAgentModel(beforeClear.snap);
      expect(clonedModel1).toBe("claude-sonnet-4-5");
      const clonedThinking1 = extractAgentThinkingOptionId(beforeClear.snap);

      // Step 5a: `/clear` flow (archive old chat + create replacement cloning model/thinking and muxOrigin).
      await ctx.client.archiveAgent(agentId);
      // The pane is reused only on what Paseo still answers for the archived chat: the session it was bound to.
      const archived = (await ctx.client.fetchAgent(agentId)) as { agent?: ArchivedRecord } & ArchivedRecord;
      const { persistence, metadata } = archived.agent ?? archived;
      const boundRef = persistence?.metadata?.pluginProviderPersistence?.data.sessionRef;
      expect(boundRef?.value).toBeTruthy();
      expect(metadata?.mux?.sessionRef).toEqual(boundRef);
      const cleared = await ctx.client.createAgent({
        provider: "mux-claude",
        cwd: ctx.workDir,
        model: clonedModel1,
        ...(clonedThinking1 ? { thinkingOptionId: clonedThinking1 } : {}),
        providerOptions: { [MUX_ORIGIN_OPTION]: publishedOrigin1 },
      });
      clearedAgentId = cleared.id;
      expect(clearedAgentId).not.toBe(agentId);

      // Must reuse the exact same terminalId and spawn ZERO extra panes!
      expect(await driver.countBackendPanes(ctx)).toBe(panesBefore);
      const afterClearRow = await waitFor("overview bound to clearedAgentId on same terminalId", async () => {
        const overview = await ctx.call(muxOverviewRpc, {});
        const row = findOverviewAgent(overview, terminalId);
        return row?.paseoAgentId === clearedAgentId ? row : undefined;
      });
      expect(afterClearRow.terminalId).toBe(terminalId);

      // Stage 1 in-process reset ran without restarting fake-claude: `/clear` rotated native sessionId on the same PID.
      const eventsAfterClear = await readEvents(ctx.eventLogPath);
      const clearResets = eventsAfterClear.filter((e) => e.event === "reset_completed" && e.command === "/clear");
      expect(clearResets).toHaveLength(1);
      expect(clearResets[0]!.pid).toBe(activePid);
      expect(pidAlive(activePid)).toBe(true);
      expect(eventsAfterClear.filter((e) => e.event === "session_init" && e.reason === "startup")).toHaveLength(1);
      expect(new Set(eventsAfterClear.map((e) => e.pid))).toEqual(new Set([activePid]));

      // Old timeline must not leak into cleared chat; new message works cleanly on the same pane.
      const clearTimelineBefore = extractTimelineTexts(await ctx.client.fetchAgentTimeline(clearedAgentId));
      expect(clearTimelineBefore.some((t) => t.text.includes("hello-turn-1"))).toBe(false);

      await ctx.client.sendMessage(clearedAgentId, "after-clear-turn", { messageId: "lc-after-clear" });
      await waitFor("after-clear turn completion", async () => {
        const tl = await ctx.client.fetchAgentTimeline(clearedAgentId);
        const hasReply = extractTimelineTexts(tl).some((t) => t.text.includes("echo: after-clear-turn"));
        if (!hasReply) return undefined;
        const snap = await ctx.client.fetchAgent(clearedAgentId);
        return extractAgentStatus(snap) === "idle" ? true : undefined;
      });

      // Step 5b: chained `/new` flow using clearedAgent's updated muxOrigin + cloned model/thinking.
      const beforeNew = await waitFor("published muxOrigin with model before /new", async () => {
        const snap = await ctx.client.fetchAgent(clearedAgentId);
        const origin = extractProviderOptions(snap)?.[MUX_ORIGIN_OPTION] as PublishedMuxOrigin | undefined;
        if (
          origin?.terminalId === terminalId &&
          origin.agentId === clearedAgentId &&
          origin.model === "claude-sonnet-4-5"
        ) {
          return { snap, origin };
        }
        return undefined;
      });
      const publishedOrigin2 = beforeNew.origin;
      expect(publishedOrigin2).toMatchObject({
        terminalId,
        paneId: terminalId,
        agentId: clearedAgentId,
        model: "claude-sonnet-4-5",
      });
      const clonedModel2 = extractAgentModel(beforeNew.snap);
      expect(clonedModel2).toBe("claude-sonnet-4-5");
      const clonedThinking2 = extractAgentThinkingOptionId(beforeNew.snap);

      // Verify `mux-claude`'s catalog drops `native-default` (seeded in `beforeAll`), and probe draft controls
      // with carried-over `native-default` + `muxOrigin` (exact Paseo `/clear` draft probe).
      const catalogRes = await ctx.client.listProviderModels("mux-claude", { cwd: ctx.workDir });
      expect(catalogRes.models?.some((m) => m.id === NATIVE_DEFAULT_MODEL)).toBe(false);

      const draftControls = await ctx.client.listProviderControls({
        provider: "mux-claude",
        cwd: ctx.workDir,
        model: NATIVE_DEFAULT_MODEL,
        providerOptions: { [MUX_ORIGIN_OPTION]: publishedOrigin2 },
      });
      expect(draftControls.error ?? null).toBeNull();
      expect(draftControls.options?.[MUX_ORIGIN_OPTION]).toEqual(publishedOrigin2);

      // The composer of that draft asks for its `/` commands through a second probe, before any agent exists for it.
      const draftCommands = await ctx.client.listCommands({
        agentId: "mux-e2e-draft-commands",
        draftConfig: { provider: "mux-claude", cwd: ctx.workDir, model: "claude-sonnet-4-5" },
      });
      expect(draftCommands.error ?? null).toBeNull();
      expect(draftCommands.commands.map((command) => command.name)).toContain("compact");

      // Archive and create replacement with carried-over `native-default` (simulating Paseo's `buildDraftAgentSetup`
      // after `bindMuxChat`), verifying Stage 1 stays in-process (zero SIGTERM) and Turn-0 publishes `runtimeInfo.model`
      // + `muxOrigin.model` BEFORE any prompt is sent (#438).
      await ctx.client.archiveAgent(clearedAgentId);
      const fresh = await ctx.client.createAgent({
        provider: "mux-claude",
        cwd: ctx.workDir,
        model: NATIVE_DEFAULT_MODEL,
        ...(clonedThinking2 ? { thinkingOptionId: clonedThinking2 } : {}),
        providerOptions: { [MUX_ORIGIN_OPTION]: publishedOrigin2 },
      });
      newAgentId = fresh.id;
      expect(newAgentId).not.toBe(clearedAgentId);

      // Still the exact same terminalId and STILL zero extra panes!
      expect(await driver.countBackendPanes(ctx)).toBe(panesBefore);
      const afterNewRow = await waitFor("overview bound to newAgentId on same terminalId", async () => {
        const overview = await ctx.call(muxOverviewRpc, {});
        const row = findOverviewAgent(overview, terminalId);
        return row?.paseoAgentId === newAgentId ? row : undefined;
      });
      expect(afterNewRow.terminalId).toBe(terminalId);

      // Chained `/new` with carried-over `native-default` STILL took Stage 1 in-process reset without restarting fake-claude.
      const eventsAfterNew = await readEvents(ctx.eventLogPath);
      const resetsAfterNew = eventsAfterNew.filter((e) => e.event === "reset_completed" && e.command === "/clear");
      expect(resetsAfterNew).toHaveLength(2);
      expect(resetsAfterNew[1]!.pid).toBe(activePid);
      expect(pidAlive(activePid)).toBe(true);
      expect(eventsAfterNew.filter((e) => e.event === "session_init" && e.reason === "startup")).toHaveLength(1);
      expect(new Set(eventsAfterNew.map((e) => e.pid))).toEqual(new Set([activePid]));

      // Turn-0 (before sending any message): `runtimeInfo.model` and updated `muxOrigin.model` are ALREADY published!
      const turn0Fresh = await waitFor("Turn-0 runtimeInfo.model and muxOrigin.model after /clear (#438)", async () => {
        const snap = await ctx.client.fetchAgent(newAgentId);
        const rec = snap as {
          agent?: { runtimeInfo?: { model?: string | null } };
          runtimeInfo?: { model?: string | null };
        };
        const rtModel = rec.agent?.runtimeInfo?.model ?? rec.runtimeInfo?.model;
        const origin = extractProviderOptions(snap)?.[MUX_ORIGIN_OPTION] as PublishedMuxOrigin | undefined;
        if (rtModel === "claude-sonnet-4-5" && origin?.agentId === newAgentId && origin.model === "claude-sonnet-4-5") {
          return { rtModel, origin };
        }
        return undefined;
      });
      expect(turn0Fresh.rtModel).toBe("claude-sonnet-4-5");
      expect(turn0Fresh.origin).toMatchObject({
        terminalId,
        paneId: terminalId,
        agentId: newAgentId,
        model: "claude-sonnet-4-5",
      });

      // The chat's own model follows, still before any message: Paseo copies that one into the draft of the next `/clear`.
      if (paseoKeepsReportedModel()) {
        await waitFor("the chat's own model to stop being native-default", async () => {
          const snap = (await ctx.client.fetchAgent(newAgentId)) as { agent?: { model?: string | null }; model?: string | null };
          return (snap.agent?.model ?? snap.model) === "claude-sonnet-4-5" ? true : undefined;
        });
      }

      await ctx.client.sendMessage(newAgentId, "after-new-turn", { messageId: "lc-after-new" });
      await waitFor("after-new turn completion", async () => {
        const tl = await ctx.client.fetchAgentTimeline(newAgentId);
        const hasReply = extractTimelineTexts(tl).some((t) => t.text.includes("echo: after-new-turn"));
        if (!hasReply) return undefined;
        const snap = await ctx.client.fetchAgent(newAgentId);
        return extractAgentStatus(snap) === "idle" ? true : undefined;
      });
    }, 90_000);

    it("6. recovers binding cleanly across plugin reload", async () => {
      const reloaded = await ctx.client.reloadPlugin(PLUGIN_ID);
      expect(reloaded).toMatchObject({ id: PLUGIN_ID, status: "running" });
      expect(reloaded.error ?? null).toBeNull();

      // Overview recovers the existing pane and its linked Paseo chat after reload.
      // Use `noAutoStart: true` so background auto-reconnect (`ref.reload()`) cannot race with the
      // `sendMessage` persistence-reopen check immediately below.
      const recovered = await waitFor("overview after reload", async () => {
        const overview = await ctx.call(muxOverviewRpc, { noAutoStart: true });
        const row = findOverviewAgent(overview, terminalId);
        return row && row.kind === "claude" && row.paseoAgentId === newAgentId ? row : undefined;
      });
      expect(recovered.terminalId).toBe(terminalId);

      // Sending a message after reload reopens persistence, validates occupant, and completes a turn.
      await ctx.client.sendMessage(newAgentId, "after-reload-turn", { messageId: "lc-after-reload" });
      await waitFor("after-reload turn completion", async () => {
        const tl = await ctx.client.fetchAgentTimeline(newAgentId);
        const hasReply = extractTimelineTexts(tl).some((t) => t.text.includes("echo: after-reload-turn"));
        if (!hasReply) return undefined;
        const snap = await ctx.client.fetchAgent(newAgentId);
        return extractAgentStatus(snap) === "idle" ? true : undefined;
      });
    }, 120_000);

    it("7. freezes and refuses writes after foreground process replacement (#22 / #78)", async () => {
      // Terminate the bound fake-claude process and launch a replacement fake-claude (new PID + session) in the same pane.
      process.kill(activePid, "SIGTERM");
      await waitFor("original fake-claude exit", () => (!pidAlive(activePid) ? true : undefined), 10_000);

      // Give the shell a brief moment to reclaim the foreground before starting the replacement occupant.
      await new Promise((r) => setTimeout(r, 300));
      await driver.launchFakeClaudeInPane(ctx, terminalId);

      const replacementInit = await waitFor("replacement fake-claude startup", async () => {
        const events = await readEvents(ctx.eventLogPath);
        return events.find((e) => e.event === "session_init" && e.pid !== activePid);
      });
      const replacementPid = replacementInit.pid;
      expect(replacementPid).not.toBe(activePid);

      // Wait until the backend reports the new claude process in the pane.
      await waitFor("replacement detected in overview", async () => {
        const overview = await ctx.call(muxOverviewRpc, {});
        const row = findOverviewAgent(overview, terminalId);
        return row && row.kind === "claude" && (row.status === "idle" || row.status === "done") ? row : undefined;
      });

      // Attempting to send on the old bound chat MUST fail/refuse and NEVER write to the replacement process.
      const forbiddenText = "must-never-reach-replacement";
      const writeWindow = {
        agentId: newAgentId,
        startMs: Date.now(),
        endMs: Date.now(),
        allowSuspended: true,
      };
      intentionalWriteWindows.push(writeWindow);
      let sendError: unknown = null;
      try {
        await ctx.client.sendMessage(newAgentId, forbiddenText, { messageId: "lc-frozen-write" });
      } catch (error) {
        sendError = error;
      } finally {
        writeWindow.endMs = Date.now();
      }

      // Verify sendMessage was refused and/or the mirrored mux metadata transitioned to `readonly` (frozen).
      await waitFor("freeze readonly state or write rejection", async () => {
        const snap = await ctx.client.fetchAgent(newAgentId);
        const outcome = extractMuxMetadataOutcome(snap);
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
      // Confirm the bound chat actually entered frozen read-only state (not just a transient send failure).
      await waitFor("mux metadata outcome=readonly", async () => {
        const snap = await ctx.client.fetchAgent(newAgentId);
        return extractMuxMetadataOutcome(snap) === "readonly" ? true : undefined;
      });

      await new Promise((r) => setTimeout(r, 400));
      const eventsAfterFreeze = await readEvents(ctx.eventLogPath);
      expect(eventsAfterFreeze.filter((e) => e.event === "prompt_received" && e.text === forbiddenText)).toEqual([]);
      expect(eventsAfterFreeze.filter((e) => e.pid === replacementPid && e.event === "prompt_received")).toEqual([]);

      // #585: the frozen chat leads to a new chat on the replacement, again without typing into it.
      const { agentId: currentAgentId } = await ctx.call(muxChatCurrentOpenRpc, { agentId: newAgentId });
      expect(currentAgentId).toBeTruthy();
      expect(currentAgentId).not.toBe(newAgentId);
      await waitFor("new chat on the replacement active", async () =>
        extractMuxMetadataOutcome(await ctx.client.fetchAgent(currentAgentId!)) === "active" ? true : undefined);
      expect(await ctx.call(muxChatCurrentOpenRpc, { agentId: newAgentId })).toEqual({ agentId: currentAgentId, reason: null });
      expect(extractMuxMetadataOutcome(await ctx.client.fetchAgent(newAgentId))).toBe("readonly");
      expect((await readEvents(ctx.eventLogPath)).filter((e) => e.pid === replacementPid && e.event === "prompt_received")).toEqual([]);

      // `/clear` in the read-only chat, with no other chat left on the pane: its draft still names the pane, but the
      // reset the draft probe starts must not clear or stop the replacement, which is not that chat's conversation.
      const staleOrigin = extractProviderOptions(await ctx.client.fetchAgent(newAgentId))?.[MUX_ORIGIN_OPTION];
      expect(staleOrigin).toMatchObject({ terminalId, agentId: newAgentId });
      await ctx.client.archiveAgent(currentAgentId!);
      await ctx.client.archiveAgent(newAgentId);
      const probe = await ctx.client.listProviderControls({
        provider: "mux-claude",
        cwd: ctx.workDir,
        model: (staleOrigin as PublishedMuxOrigin).model,
        providerOptions: { [MUX_ORIGIN_OPTION]: staleOrigin as PublishedMuxOrigin },
      });
      expect(probe.error ?? null).toBeNull();
      expect(probe.options?.[MUX_ORIGIN_OPTION]).toEqual(staleOrigin);
      // Nothing is reported when the reset leaves the pane alone: give it the time a reset takes.
      await new Promise((r) => setTimeout(r, 3_000));
      const touched = (await readEvents(ctx.eventLogPath)).filter(
        (e) => e.pid === replacementPid && (e.event === "reset_completed" || e.event === "prompt_received"),
      );
      expect(touched).toEqual([]);
      expect(pidAlive(replacementPid)).toBe(true);
    }, 60_000);

    it("7b. launches mux-claude with selected permission mode, refreshes live mode from transcript, and switches or refuses runtime setAgentMode (#589)", async () => {
      const panesBefore = await driver.countBackendPanes(ctx);

      // Invalid permission mode must fail cleanly before spawning any pane.
      await expect(
        ctx.client.createAgent({
          provider: "mux-claude",
          cwd: ctx.workDir,
          modeId: "invalid-e2e-mode",
        }),
      ).rejects.toThrow();
      expect(await driver.countBackendPanes(ctx)).toBe(panesBefore);

      await driver.assertNewPanesResolveFakeClaude?.(ctx);

      if (driver.backend === "tmux") {
        // Use a non-login `/bin/sh` with `binDir` first on PATH so macOS `/etc/profile` (`path_helper`)
        // cannot reorder `/opt/homebrew/bin` ahead of the deterministic `fake-claude` binary.
        await ctx.tmux([
          "set-option",
          "-g",
          "default-command",
          `env PATH=${JSON.stringify(`${ctx.binDir}${delimiter}${ctx.env.PATH ?? ""}`)} /bin/sh`,
        ]);
      }

      try {
        const existingPids = new Set((await readEvents(ctx.eventLogPath)).map((e) => e.pid));
        const launched = await ctx.client.createAgent({
          provider: "mux-claude",
          cwd: ctx.workDir,
          modeId: "bypassPermissions",
        });
        expect(launched.id).toBeTruthy();

        const modeInit = await waitFor("fake-claude launched with --permission-mode bypassPermissions", async () => {
          const events = await readEvents(ctx.eventLogPath);
          return events.find(
            (e) => e.event === "session_init" && e.reason === "startup" && !existingPids.has(e.pid),
          );
        });
        const argv = modeInit.argv ?? [];
        const flagIdx = argv.indexOf("--permission-mode");
        expect(flagIdx, `expected --permission-mode in launched argv: ${JSON.stringify(argv)}`).toBeGreaterThanOrEqual(0);
        expect(argv[flagIdx + 1]).toBe("bypassPermissions");

        // Turn 0: launch mode seed reports `bypassPermissions` before any transcript mode record exists.
        await waitFor("seeded currentModeId=bypassPermissions on Turn 0", async () => {
          const snap = await ctx.client.fetchAgent(launched.id);
          return extractAgentModeId(snap) === "bypassPermissions" ? true : undefined;
        });

        // Standalone terminal mode change (`type: "permission-mode"`) updates live mode without a new turn.
        expect(modeInit.transcriptPath).toBeTruthy();
        await appendFile(
          modeInit.transcriptPath!,
          `${JSON.stringify({ type: "permission-mode", permissionMode: "plan", sessionId: modeInit.sessionId })}\n`,
          "utf8",
        );
        await waitFor("live currentModeId=plan after standalone permission-mode JSONL append", async () => {
          const snap = await ctx.client.fetchAgent(launched.id);
          return extractAgentModeId(snap) === "plan" ? true : undefined;
        });

        // A session whose Shift+Tab cycle contains Bypass is never switched: no key is sent.
        const cycled = async (pid: number) =>
          (await readEvents(ctx.eventLogPath)).filter((e) => e.event === "mode_cycled" && e.pid === pid).map((e) => e.mode);
        await expect(ctx.client.setAgentMode(launched.id, "auto")).rejects.toThrow(/Shift\+Tab cycle may include Bypass/);
        expect(await cycled(modeInit.pid)).toEqual([]);
        const snapAfterRefusal = await ctx.client.fetchAgent(launched.id);
        expect(extractAgentModeId(snapAfterRefusal)).toBe("plan");
        await ctx.client.archiveAgent(launched.id).catch(() => undefined);

        // Started with an explicit safe mode, the idle session is switched through the real backend, one key per mode.
        const pidsBefore = new Set((await readEvents(ctx.eventLogPath)).map((e) => e.pid));
        const safe = await ctx.client.createAgent({ provider: "mux-claude", cwd: ctx.workDir, modeId: "default" });
        const safeInit = await waitFor("fake-claude launched with --permission-mode default", async () =>
          (await readEvents(ctx.eventLogPath)).find(
            (e) => e.event === "session_init" && e.reason === "startup" && !pidsBefore.has(e.pid),
          ),
        );
        const modeOf = async () => extractAgentModeId(await ctx.client.fetchAgent(safe.id));
        await waitFor("seeded currentModeId=default", async () => ((await modeOf()) === "default" ? true : undefined));
        await ctx.client.setAgentMode(safe.id, "plan");
        expect(await cycled(safeInit.pid)).toEqual(["acceptEdits", "plan"]);
        await waitFor("currentModeId=plan after the switch", async () => ((await modeOf()) === "plan" ? true : undefined));
        await expect(ctx.client.setAgentMode(safe.id, "bypassPermissions")).rejects.toThrow(/skips approvals can only be turned on in the terminal/);
        await ctx.client.setAgentMode(safe.id, "default");
        expect(await cycled(safeInit.pid)).toEqual(["acceptEdits", "plan", "auto", "default"]);
        await ctx.client.archiveAgent(safe.id).catch(() => undefined);
      } finally {
        if (driver.backend === "tmux") {
          await ctx.tmux(["set-option", "-gu", "default-command"]).catch(() => undefined);
        }
      }
    }, 60_000);

    it("7c. backend restart: the chat continues if its agent survived, otherwise it is read-only and never writes to the pane's new occupant", async () => {
      const ws = await ctx.call(muxWorkspaceCreateRpc, {
        cwd: ctx.workDir,
        label: `rs-${driver.backend}`,
        backend: driver.backend,
      });
      const paneId = ws.terminalId!;
      const oldPid = await launchIdleAgent(ctx, driver, paneId);
      const oldChat = await bindChat(ctx, paneId);
      await ctx.client.sendMessage(oldChat, "before-restart", { messageId: "lc-before-restart" });
      await waitForReply(ctx, oldChat, "before-restart");
      const promptsTo = async (pid: number) =>
        (await readEvents(ctx.eventLogPath)).filter((e) => e.pid === pid && e.event === "prompt_received").map((e) => e.text);

      const restartStartedMs = Date.now();
      await driver.restartBackend(ctx, paneId);

      try {
        if (driver.agentsSurviveRestart) {
          // Until the chat has reconnected, input is refused with nothing written. Each retry needs a new message id: the
          // Paseo daemon answers a reused one from its own receipts.
          const retryWindow = { agentId: oldChat, startMs: Date.now(), endMs: Date.now(), allowSuspended: true };
          intentionalWriteWindows.push(retryWindow);
          for (let attempt = 1; ; attempt++) {
            const error = await ctx.client
              .sendMessage(oldChat, "after-restart", { messageId: `lc-after-restart-${attempt}` })
              .then(() => null, (err: unknown) => err);
            retryWindow.endMs = Date.now();
            if (error === null) break;
            if (attempt >= 20 || !String(error).includes("Input is suspended until the terminal backend")) throw error;
            await new Promise((r) => setTimeout(r, 1_000));
          }
          await waitForReply(ctx, oldChat, "after-restart");
          expect(await promptsTo(oldPid)).toEqual(["before-restart", "after-restart"]);
          expect(extractMuxMetadataOutcome(await ctx.client.fetchAgent(oldChat))).not.toBe("readonly");
          return;
        }

        await waitFor("fake-claude exit with its backend", () => (pidAlive(oldPid) ? undefined : true), 10_000);
        const newPid = await launchIdleAgent(ctx, driver, paneId);

        // Send at once: the old chat may not have noticed the replacement yet.
        const frozenWindow = { agentId: oldChat, startMs: Date.now(), endMs: Date.now(), allowSuspended: true };
        intentionalWriteWindows.push(frozenWindow);
        const refused = await ctx.client
          .sendMessage(oldChat, "must-never-reach-new-occupant", { messageId: "lc-restart-frozen" })
          .then(() => false, () => true);
        frozenWindow.endMs = Date.now();
        expect(refused).toBe(true);
        await waitFor("old chat is read-only", async () =>
          extractMuxMetadataOutcome(await ctx.client.fetchAgent(oldChat)) === "readonly" ? true : undefined,
        );
        frozenWindow.endMs = Date.now();

        // A new chat on the same pane id works, and only its message reached the new process.
        const newChat = await bindChat(ctx, paneId);
        await ctx.client.sendMessage(newChat, "after-restart", { messageId: "lc-after-restart" });
        await waitForReply(ctx, newChat, "after-restart");
        expect(await promptsTo(newPid)).toEqual(["after-restart"]);
      } catch (error) {
        const diagnostics = await collectRestartFailureDiagnostics({
          backend: driver.backend,
          paneId,
          agentId: oldChat,
          restartStartedMs,
          pluginId: PLUGIN_ID,
          client: ctx.client,
          redactTexts: ["before-restart", "after-restart", "must-never-reach-new-occupant"],
        });
        const baseMessage = error instanceof Error ? error.message : String(error);
        throw new Error(`${baseMessage}\n\n${diagnostics}`, { cause: error });
      }
    }, 120_000);

    it("10. a message to an archived chat whose agent is gone resumes its session in a new pane, in the same chat", async () => {
      await driver.assertNewPanesResolveFakeClaude?.(ctx);
      if (driver.backend === "tmux") {
        await ctx.tmux(["set-option", "-g", "default-command",
          `env PATH=${JSON.stringify(`${ctx.binDir}${delimiter}${ctx.env.PATH ?? ""}`)} /bin/sh`]);
      }
      // A saved session with a real id: only those can be resumed, and fake-claude's own ids are not UUIDs.
      const sessionId = randomUUID();
      await seedSavedSession(sessionId);

      const starts = async () => (await readEvents(ctx.eventLogPath)).filter((e) => e.event === "session_init" && e.sessionId === sessionId);
      const created = await ctx.client.createAgent({ provider: "mux-claude", cwd: ctx.workDir, providerOptions: { [MUX_RESUME_OPTION]: sessionId } });
      await ctx.client.sendMessage(created.id, "before-archive", { messageId: "lc-before-archive" });
      await waitForReply(ctx, created.id, "before-archive");
      const terminalOf = async () =>
        ((await ctx.client.fetchAgent(created.id)) as { agent?: { metadata?: { mux?: { terminalId?: string } } } } | null)?.agent?.metadata?.mux?.terminalId;
      const oldTerminal = await terminalOf();
      expect(oldTerminal).toBeTruthy();
      const oldPid = (await starts())[0]!.pid;

      await ctx.client.archiveAgent(created.id);
      process.kill(oldPid, "SIGTERM");
      await waitFor("fake-claude exit", () => (pidAlive(oldPid) ? undefined : true), 10_000);
      await waitFor("no claude agent left in the old pane", async () =>
        findOverviewAgent(await ctx.call(muxOverviewRpc, {}), oldTerminal!)?.kind === "claude" ? undefined : true);

      const window = { startMs: Date.now(), endMs: Number.MAX_SAFE_INTEGER };
      resumeSendWindows.push(window);
      await ctx.client.sendMessage(created.id, "after-archive", { messageId: "lc-after-archive" });
      await waitForReply(ctx, created.id, "after-archive");
      window.endMs = Date.now();

      const [, resumed, ...more] = await starts();
      expect(more).toEqual([]);
      expect(resumed!.argv).toEqual(expect.arrayContaining(["--resume", sessionId]));
      const received = (await readEvents(ctx.eventLogPath)).filter((e) => e.event === "prompt_received" && e.text === "after-archive");
      expect(received.map((e) => e.pid)).toEqual([resumed!.pid]);
      const texts = extractTimelineTexts(await ctx.client.fetchAgentTimeline(created.id)).map((item) => item.text);
      for (const text of ["seeded question", "seeded answer", "before-archive", "echo: before-archive", "after-archive"]) {
        expect(texts.filter((candidate) => candidate === text), text).toHaveLength(1);
      }
      expect(await terminalOf()).not.toBe(oldTerminal);
      expect(extractMuxMetadataOutcome(await ctx.client.fetchAgent(created.id))).toBe("active");
    }, 120_000);

    it("11. a chat reopened with no message after its agent is gone offers to resume it, in one row of its timeline", async () => {
      const ws = await ctx.call(muxWorkspaceCreateRpc, { cwd: ctx.workDir, label: `ro-${driver.backend}`, backend: driver.backend });
      const paneId = ws.terminalId!;
      const pid = await launchIdleAgent(ctx, driver, paneId);
      const chat = await bindChat(ctx, paneId);
      await ctx.client.sendMessage(chat, "before-unarchive", { messageId: "lc-before-unarchive" });
      await waitForReply(ctx, chat, "before-unarchive");
      const resumeOffers = async () =>
        ((await ctx.client.fetchAgentTimeline(chat)) as { entries: Array<{ item: { type: string; message?: string } }> })
          .entries.filter(({ item }) => item.type === "notification" && item.message?.includes("Sending a message resumes this session"));

      await ctx.client.archiveAgent(chat);
      process.kill(pid, "SIGTERM");
      await waitFor("fake-claude exit", () => (pidAlive(pid) ? undefined : true), 10_000);
      await waitFor("no claude agent left in the pane", async () =>
        findOverviewAgent(await ctx.call(muxOverviewRpc, {}), paneId)?.kind === "claude" ? undefined : true);
      // Unarchive: the chat's timeline exists, so Paseo drops what a session says while it opens.
      await ctx.client.refreshAgent(chat);
      await waitFor("offer to resume in the timeline", async () => ((await resumeOffers()).length > 0 ? true : undefined), 15_000);
      expect(await resumeOffers()).toHaveLength(1);
    }, 120_000);

    it("12. a saved session nothing runs is offered by Import, starts nothing when imported, and resumes on the first message", async () => {
      const sessionId = randomUUID();
      await seedSavedSession(sessionId);
      const starts = async () => (await readEvents(ctx.eventLogPath)).filter((e) => e.event === "session_init" && e.sessionId === sessionId);

      const listing = await ctx.client.fetchRecentProviderSessions({ cwd: ctx.workDir, providers: ["mux-claude"], limit: 50 });
      const entry = listing.entries.find((candidate) => candidate.providerHandleId.includes(sessionId));
      expect(entry).toMatchObject({ providerId: "mux-claude", lastPromptPreview: expect.stringContaining("not running") });
      const imported = await ctx.client.importAgent({ providerId: "mux-claude", providerHandleId: entry!.providerHandleId, cwd: entry!.cwd });
      const texts = async () => extractTimelineTexts(await ctx.client.fetchAgentTimeline(imported.id)).map((item) => item.text);
      expect(await texts()).toEqual(expect.arrayContaining(["seeded question", "seeded answer"]));
      expect(await starts()).toEqual([]);

      const window = { startMs: Date.now(), endMs: Number.MAX_SAFE_INTEGER };
      resumeSendWindows.push(window);
      await ctx.client.sendMessage(imported.id, "after-import", { messageId: "lc-after-import" });
      await waitForReply(ctx, imported.id, "after-import");
      window.endMs = Date.now();

      const [resumed, ...more] = await starts();
      expect(more).toEqual([]);
      expect(resumed!.argv).toEqual(expect.arrayContaining(["--resume", sessionId]));
      for (const text of ["seeded question", "seeded answer", "after-import", "echo: after-import"]) {
        expect((await texts()).filter((candidate) => candidate === text), text).toHaveLength(1);
      }
      expect(extractMuxMetadataOutcome(await ctx.client.fetchAgent(imported.id))).toBe("active");
    }, 120_000);

    it("8. logged no uncaught errors, slow-request stalls, or runtime log gate violations (#192)", async () => {
      assertPluginLogsClean(await ctx.client.getPluginLogs(PLUGIN_ID));
      await assertDaemonLogClean({ paseoHome: ctx.paseoHome, daemonOutPath: ctx.daemonLog }, daemonLogGateOptions);
    }, 30_000);
  });
}

registerBackendLifecycleSuite({
  backend: "tmux",
  suiteName: "agent lifecycle E2E on isolated paseo daemon + real tmux (test:e2e:daemon)",
  runnable: tmuxRunnable,
  agentsSurviveRestart: false,
  async restartBackend(ctx, terminalId) {
    await ctx.tmux(["kill-server"]);
    // Pane ids start again at %0 on a new server: open windows until the old id is in use again.
    const rawPane = terminalId.slice("tmux:".length);
    await waitFor("new tmux server", async () => {
      await ctx.tmux(["new-session", "-d", "-c", ctx.workDir]);
      return true;
    });
    await waitFor(`tmux pane ${rawPane}`, async () => {
      const { stdout } = await ctx.tmux(["list-panes", "-a", "-F", "#{pane_id}"]);
      if (stdout.split("\n").includes(rawPane)) return true;
      await ctx.tmux(["new-window", "-d", "-c", ctx.workDir]);
      return undefined;
    });
  },
  async launchFakeClaudeInPane(ctx, terminalId) {
    const rawPane = terminalId.slice("tmux:".length);
    await ctx.tmux(["send-keys", "-l", "-t", rawPane, "--", join(ctx.binDir, "claude")]);
    await ctx.tmux(["send-keys", "-t", rawPane, "Enter"]);
  },
  async countBackendPanes(ctx) {
    const { stdout } = await ctx.tmux(["list-panes", "-a", "-F", "#{pane_id}"]);
    return stdout
      .trim()
      .split("\n")
      .filter((line) => line.trim().length > 0).length;
  },
});

registerBackendLifecycleSuite({
  backend: "herdr-core",
  suiteName: "agent lifecycle E2E on isolated paseo daemon + real herdr-core (test:e2e:daemon)",
  runnable: herdrRunnable,
  agentsSurviveRestart: true,
  async restartBackend(ctx) {
    await ctx.recordHcServerPids();
    await ctx.hc(["server", "restart", "--json"]);
    await ctx.recordHcServerPids();
  },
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
  async launchFakeClaudeInPane(ctx, terminalId) {
    const addr = terminalId.slice("hc:".length);
    await ctx.hc(["send", addr, join(ctx.binDir, "claude"), "--json"]);
    await ctx.recordHcServerPids();
  },
  async countBackendPanes(ctx) {
    const { stdout } = await ctx.hc(["ls", "--json"]);
    const parsed = JSON.parse(stdout) as Array<{ state?: string }> | { terminals?: Array<{ state?: string }> };
    const terms = Array.isArray(parsed) ? parsed : (parsed?.terminals ?? []);
    return terms.filter((t) => t?.state !== "finished").length;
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
    const blocks = (JSON.parse(blocksOut) as { blocks?: Array<{ block_id?: string; placement?: string }> }).blocks ?? [];
    for (const block of blocks) {
      if (typeof block.block_id === "string") out.push({ sessionId: session.session_id, blockId: block.block_id });
    }
  }
  return out;
}

/** Start the sandbox Rex server. It restores the sessions saved by a previous run (Rex's default). */
async function startRexServer(ctx: SandboxContext): Promise<void> {
  const sandboxSocket = join(ctx.root, "r", "server.sock");
  // Every block shell inherits the server's env (FAKE_CLAUDE_*, HOME, PATH), so `+ New` finds the fake `claude` there
  // while `binDir` stays off the daemon's own PATH. On macOS `/usr/bin/login` resets HOME and `/etc/zprofile`
  // (`path_helper`) reorders PATH in both interactive (`rex new`) and non-interactive (`rex run`) login shells.
  const serverEnv = await prepareIsolatedRexShellEnv({
    baseEnv: ctx.env,
    homeDir: join(ctx.root, "h"),
    zdotDir: join(ctx.root, "zdot"),
    pathPrefixDirs: [ctx.binDir],
  });
  const out = openSync(join(ctx.root, "rex-server.out"), "a");
  const server = spawn(
    REX_BIN,
    ["server", "run", "--no-fs", "--state-dir", join(ctx.root, "s", "rex-server")],
    { env: serverEnv, cwd: ctx.workDir, stdio: ["ignore", out, out] },
  );
  closeSync(out);
  if (server.pid) ctx.trackedRexPids.add(server.pid);
  await waitFor("rex server", async () => {
    const { stdout } = await ctx.rex(["server", "status", "--json"]);
    const status = JSON.parse(stdout) as { endpoint?: string };
    if (status.endpoint !== `unix://${sandboxSocket}`) {
      throw new Error(`rex server listens on ${status.endpoint}, expected the sandbox socket`);
    }
    return true;
  }, 15_000);
}

registerBackendLifecycleSuite({
  backend: "rex",
  suiteName: "agent lifecycle E2E on isolated paseo daemon + real Rex (test:e2e:daemon)",
  runnable: rexRunnable,
  agentsSurviveRestart: false,
  async restartBackend(ctx, terminalId) {
    await ctx.rex(["server", "stop"]);
    await waitFor("rex server exit", () => ([...ctx.trackedRexPids].some(pidAlive) ? undefined : true), 10_000);
    await startRexServer(ctx);
    const blockId = terminalId.slice("rex:".length);
    await waitFor("restored Rex block", async () => (await listRexBlocks(ctx)).find((b) => b.blockId === blockId));
  },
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
    await startRexServer(ctx);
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
  async launchFakeClaudeInPane(ctx, terminalId) {
    const blockId = terminalId.slice("rex:".length);
    const block = (await listRexBlocks(ctx)).find((b) => b.blockId === blockId);
    if (!block) throw new Error(`Rex block ${blockId} not found in the sandbox server`);
    // On macOS, Rex opens blocks via `/usr/bin/login`, which resets `HOME` and runs `path_helper`.
    // Restore sandbox `HOME` and `PATH` in the interactive shell so both the initial launch and in-place
    // `/clear` / `/new` relaunches resolve the sandbox fake `claude` binary and sandbox home directory.
    const launchCmd = `export HOME=${JSON.stringify(join(ctx.root, "h"))} PATH=${JSON.stringify(ctx.binDir)}:"$PATH" && ${JSON.stringify(join(ctx.binDir, "claude"))}`;
    await ctx.rex(["send", "-s", block.sessionId, "-b", block.blockId, launchCmd]);
    await ctx.rex(["send-key", "-s", block.sessionId, "-b", block.blockId, "enter"]);
  },
  async countBackendPanes(ctx) {
    return (await listRexBlocks(ctx)).length;
  },
  async assertNewPanesResolveFakeClaude(ctx) {
    const { stdout } = await ctx.rex(["new", "--cwd", ctx.workDir, "--json"]);
    const sessionId = (JSON.parse(stdout) as { session_id?: string }).session_id;
    if (!sessionId) throw new Error(`rex new --json returned no session_id: ${stdout}`);
    try {
      const block = await waitFor("Rex probe block", async () => (await listRexBlocks(ctx)).find((b) => b.sessionId === sessionId));
      const target = ["-s", block.sessionId, "-b", block.blockId];
      const outFile = join(ctx.root, "claude-path");
      const probe = `{ command -v claude; echo done; } > ${JSON.stringify(outFile)}`;
      await ctx.rex(["send", ...target, probe]);
      await ctx.rex(["send-key", ...target, "enter"]);
      const resolved = await waitFor("claude path in a new Rex block", async () => {
        const lines = (await readFile(outFile, "utf8")).split("\n");
        return lines.includes("done") ? lines[0] : undefined;
      });
      expect(resolved, "a new Rex block must run the sandbox fake claude, not a host CLI").toBe(join(ctx.binDir, "claude"));

      const runOutFile = join(ctx.root, "claude-run-path");
      await ctx.rex([
        "run",
        "-s",
        sessionId,
        "--cwd",
        ctx.workDir,
        "--focus=false",
        "--json",
        "--",
        "/bin/sh",
        "-c",
        `{ command -v claude; echo done; } > ${JSON.stringify(runOutFile)}`,
      ]);
      const runResolved = await waitFor("claude path in a rex-run command block", async () => {
        const lines = (await readFile(runOutFile, "utf8")).split("\n");
        return lines.includes("done") ? lines[0] : undefined;
      });
      expect(runResolved, "a `rex run` command block must also run the sandbox fake claude after path_helper (#584)").toBe(
        join(ctx.binDir, "claude"),
      );
    } finally {
      await ctx.rex(["kill", sessionId]);
    }
  },
});
