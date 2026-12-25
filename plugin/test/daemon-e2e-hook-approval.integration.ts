/**
 * End-to-end Synchronous `PermissionRequest` Hook Approval gate (Stage 2d PR 5):
 * Runs deterministic zero-token `fake-claude` (`test/support/fake-claude.cjs`) with the REAL
 * installer-generated hook script (`scripts/install-tmux-hooks.mjs --optional`) inside isolated
 * real tmux / herdr-core / Rex panes driven through a real `paseo daemon` and `@getpaseo/client`.
 *
 * Covers `docs/design/approval-hook-decision.md` §6 (Daemon E2E Plan Cases A–D) and §7 decisions:
 * - Unviewed gate (§7.5): no active viewing lease -> hook falls back immediately (< 3 s), no hook card.
 * - Case A: Card Allow -> hook receives `behavior: "allow"` with NO `updatedPermissions` / `updatedInput`,
 *   timeline row has `transport: "hook"`, and `confirmation` settles to `"confirmed"` via real `PostToolUse`.
 * - Case B: Card Deny -> hook receives `behavior: "deny"` WITHOUT `interrupt: true`.
 * - Case C: Wait timeout (`PASEO_MUX_HOOK_WAIT_MS=2000`) -> hook exits 0 with empty stdout, hook card is
 *   withdrawn with the explicit timeout-handoff note, fallback screen card (`transport: "screen"`) appears
 *   and approves cleanly via `pane.guarded_send_keys`.
 * - Case D: Terminal user answers first -> real `fake-claude` does not kill the hook on terminal Allow;
 *   the plugin cancels the waiting hook over the Unix socket so zero hook processes linger and withdraws the card.
 * - Stop during hook wait (§7.7): `cancelAgent` delivers `deny` + `interrupt: true` via hook and sends ZERO `Esc`.
 * - Subagent 10 s cap (§7.1, §2 Live verification 5a/5b): `agent_id` present, `tool_use_id` absent, terminal
 *   dialog withheld until hook exits, wait capped at ~10 s (vs 30 s default main-thread wait).
 * - Duplicate click: two concurrent clicks on the same card deliver once and record one decision row.
 * - Every test case passes the zero-noise daemon & plugin log gate (`e2e-log-gate.ts`). Zero LLM tokens.
 */
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createHostClient } from "@getpaseo/client/node";
import type { PluginRpcContract } from "@getpaseo/plugin";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ZodType, z } from "zod";
import { resolveHookSocketPath } from "../server/hook-socket-path.mjs";
import { resolveHerdrCoreSocketPath } from "../server/herdr-core/transport.js";
import { parseRexVersionJson } from "../server/rex/parse.js";
import { DECISION_PLUGIN_ID, DECISION_ROW_KIND, type DecisionRowData, DecisionRowSchema } from "../shared/decision.js";
import { MUX_BIND_OPTION } from "../shared/model.js";
import { HOOK_APPROVAL_DECISION_MARKER, HOOK_SCRIPT_NAME } from "../shared/persisted-names.js";
import { muxOverviewRpc, muxPaneViewingSub, muxWorkspaceCreateRpc, type OverviewAgent } from "../shared/rpc.js";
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
const FAKE_CLAUDE_SRC = join(PLUGIN_DIR, "test", "support", "fake-claude.cjs");
const INSTALLER_SCRIPT = join(PLUGIN_DIR, "scripts", "install-tmux-hooks.mjs");
const HOOK_TIMEOUT_WITHDRAW_NOTE = "Hook approval timed out; falling back to terminal dialog";

const SLOW_REQUEST_THRESHOLDS_BY_TYPE: Record<string, number> = {
  // Rex screen-fallback permission resolution and Stop invoke multiple `rex` CLI subprocesses inside one WS call.
  agent_permission_response: 5_000,
  cancel_agent_request: 5_000,
};

const STRICT_LOG_GATE_OPTIONS: DaemonLogGateOptions = {
  allowlist: [],
  slowRequestThresholdsByType: SLOW_REQUEST_THRESHOLDS_BY_TYPE,
};

const DUPLICATE_CLICK_LOG_GATE_OPTIONS: DaemonLogGateOptions = {
  slowRequestThresholdsByType: SLOW_REQUEST_THRESHOLDS_BY_TYPE,
  allowlist: [
    {
      id: "intentional_duplicate_permission_click",
      pattern:
        /^(?=.*(?:Failed to respond to permission|Error handling message))(?=.*(?:A response to this permission request is already being submitted|Permission request .* not found)).*$/,
      reason:
        "Test 8 intentionally fires two concurrent respondToPermission calls on the same hook card and asserts exactly-once delivery.",
    },
  ],
};

const UNCONFIRMED_DENY_LOG_ALLOWLIST = [
  {
    id: "intentional_unconfirmed_same_input_post_tool_failure",
    pattern:
      /\[paseo-mux:hook-decision\].*\blevel=warn\b.*\bevent=confirmation_settled\b(?=.*\baction=deny\b)(?=.*\btool=Bash\b)(?=.*\bconfirmation=unconfirmed\b)/,
    reason:
      "Test 7d intentionally simulates an indistinguishable same-input PostToolUseFailure after Deny and asserts conservative settlement to unconfirmed.",
  },
];

function hasBinary(bin: string, args: string[]): boolean {
  const res = spawnSync(bin, args, { stdio: "ignore", timeout: 10_000 });
  return res.error === undefined && res.status === 0;
}

const hasPaseo = hasBinary("paseo", ["--version"]);
const hasTmux = hasBinary("tmux", ["-V"]);
const hasHerdrCore = hasBinary(HC_BIN, ["--version"]);
const hasPython3 = hasBinary("python3", ["--version"]);
const hasRex = (() => {
  const res = spawnSync(REX_BIN, ["--autostart=false", "version", "--json"], {
    encoding: "utf8",
    env: { ...process.env, REX_AUTOSTART: "0" },
    timeout: 10_000,
  });
  return res.error === undefined && res.status === 0 && parseRexVersionJson(res.stdout ?? "") !== null;
})();

const required = process.env.PASEO_MUX_E2E_REQUIRED === "1";
const tmuxRunnable = hasPaseo && hasTmux && hasPython3;
const herdrRunnable = hasPaseo && hasHerdrCore && hasPython3;
const rexRunnable = hasPaseo && hasRex && hasPython3;

if (!tmuxRunnable && required) {
  throw new Error(
    `PASEO_MUX_E2E_REQUIRED=1 but ${hasPaseo ? "" : "paseo "}${hasTmux ? "" : "tmux "}${hasPython3 ? "" : "python3 "}is missing from PATH`,
  );
}
if (!herdrRunnable && required) {
  throw new Error(
    `PASEO_MUX_E2E_REQUIRED=1 but ${hasPaseo ? "" : "paseo "}${hasHerdrCore ? "" : "herdr-core "}${hasPython3 ? "" : "python3 "}is missing from PATH`,
  );
}
if (!rexRunnable && required) {
  throw new Error(
    `PASEO_MUX_E2E_REQUIRED=1 but ${hasPaseo ? "" : "paseo "}${hasRex ? "" : "Superlogical rex "}${hasPython3 ? "" : "python3 "}is missing from PATH`,
  );
}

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
  text?: string;
  reason?: string;
  hookEvent?: string;
  hookPid?: number | null;
  toolName?: string;
  command?: string;
  source?: string;
  isSubagent?: boolean;
  agentId?: string | null;
  hasToolUseId?: boolean;
  timeoutSec?: number;
  dialogVisible?: boolean;
  dialogVisibleBeforeExit?: boolean;
  behavior?: string;
  message?: string | null;
  interrupt?: boolean;
  hasUpdatedPermissions?: boolean;
  hasUpdatedInput?: boolean;
  rawDecision?: Record<string, unknown>;
  exitCode?: number | null;
  signal?: string | null;
  stdout?: string;
  stderr?: string;
  elapsedMs?: number;
  timedOut?: boolean;
  ignoredLate?: boolean;
  answer?: string;
  selectedOptionIndex?: number;
  hookStillRunning?: boolean;
  whileWorking?: boolean;
  dialogOpen?: boolean;
  hookActive?: boolean;
}

interface PendingPermissionCard {
  id: string;
  name?: string;
  kind?: string;
  title?: string;
  description?: string;
  actions?: Array<{ id?: string; label?: string; behavior?: string }>;
  metadata?: {
    mux?: {
      kind?: string;
      transport?: string;
      allowScope?: string;
      truncated?: boolean;
    };
  };
}

interface TimelineDecisionItem {
  id: string;
  data: DecisionRowData;
}

function sandboxEnv(
  root: string,
  paseoHome: string,
  socket: string,
  binDir: string,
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
  const pathPrefix = `${binDir}:${dirname(process.execPath)}`;
  return {
    ...env,
    PATH: `${pathPrefix}:${basePath}`,
    SHELL: "/bin/sh",
    PASEO_HOME: paseoHome,
    PASEO_LISTEN: socket,
    PASEO_RELAY_ENABLED: "false",
    HOME: join(root, "h"),
    CLAUDE_CONFIG_DIR: join(root, "h", ".claude"),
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

/** List direct child PIDs of `parentPid` via `ps` (works on both macOS and Linux). */
async function listChildPids(parentPid: number): Promise<number[]> {
  try {
    const { stdout } = await execFileAsync("ps", ["-eo", "pid=,ppid="], { timeout: 5_000 });
    const out: number[] = [];
    for (const line of stdout.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 2) continue;
      const pid = Number.parseInt(parts[0]!, 10);
      const ppid = Number.parseInt(parts[1]!, 10);
      if (Number.isSafeInteger(pid) && ppid === parentPid) out.push(pid);
    }
    return out;
  } catch {
    return [];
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

function extractPendingPermissions(snapshot: unknown): PendingPermissionCard[] {
  const rec = snapshot as {
    agent?: { pendingPermissions?: PendingPermissionCard[] };
    pendingPermissions?: PendingPermissionCard[];
  } | null;
  return rec?.agent?.pendingPermissions ?? rec?.pendingPermissions ?? [];
}

function extractAgentStatus(snapshot: unknown): string | undefined {
  const rec = snapshot as { agent?: { status?: string }; status?: string } | null;
  return rec?.agent?.status ?? rec?.status;
}

function extractDecisionRows(timeline: unknown): TimelineDecisionItem[] {
  const entries = (timeline as { entries?: Array<{ item?: Record<string, unknown> }> })?.entries ?? [];
  const out: TimelineDecisionItem[] = [];
  for (const entry of entries) {
    const item = entry?.item;
    if (item?.type !== "plugin") continue;
    if (item.pluginId !== DECISION_PLUGIN_ID || item.kind !== DECISION_ROW_KIND) continue;
    if (typeof item.id !== "string") continue;
    const parsed = DecisionRowSchema.safeParse(item.data);
    if (parsed.success) {
      out.push({ id: item.id, data: parsed.data });
    }
  }
  return out;
}

function backendEventsDir(root: string, backend: "tmux" | "herdr-core" | "rex"): string {
  const subdir = backend === "tmux" ? "tmux-events" : backend === "herdr-core" ? "hc-events" : "rex-events";
  return join(root, "s", "paseo-mux", subdir);
}

async function listPermFiles(eventsDir: string): Promise<string[]> {
  try {
    const entries = await readdir(eventsDir);
    return entries.filter((name) => name.includes("-perm-"));
  } catch {
    return [];
  }
}

interface ViewingLeaseHandle {
  release(): Promise<void>;
}

async function acquireViewingLease(
  client: DaemonClient,
  terminalId: string,
  agentId: string,
  clientId: string,
): Promise<ViewingLeaseHandle> {
  const events: Array<z.output<typeof muxPaneViewingSub.event>> = [];
  const errors: unknown[] = [];
  const abort = new AbortController();
  const sub = client.observePluginRpc(
    PLUGIN_ID,
    muxPaneViewingSub.name,
    muxPaneViewingSub.input.parse({ terminalId, agentId, clientId }),
    { signal: abort.signal },
  );
  const unsub = sub.subscribe({
    snapshot() {},
    update(message) {
      if (message.type === "plugin.rpc.event") {
        events.push(muxPaneViewingSub.event.parse(message.payload.event));
      }
    },
    error(err) {
      errors.push(err);
    },
  });
  await sub.ready;
  await waitFor("initial mux.pane.viewing event", () => events[0], 10_000);
  expect(errors).toEqual([]);
  return {
    async release() {
      unsub();
      abort.abort();
      await sub.release().catch(() => {});
    },
  };
}

interface SandboxContext {
  root: string;
  paseoHome: string;
  socket: string;
  workDir: string;
  binDir: string;
  claudeConfigDir: string;
  eventLogPath: string;
  gateDir: string;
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

interface BackendDriver {
  readonly backend: "tmux" | "herdr-core" | "rex";
  readonly suiteName: string;
  readonly runnable: boolean;
  startBackend?(ctx: SandboxContext): Promise<void>;
  stopBackend?(ctx: SandboxContext): Promise<void>;
  launchFakeClaudeInPane(ctx: SandboxContext, terminalId: string): Promise<void>;
  sendTerminalEnter(ctx: SandboxContext, terminalId: string): Promise<void>;
}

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

function registerHookApprovalSuite(driver: BackendDriver): void {
  describe.skipIf(!driver.runnable)(driver.suiteName, () => {
    let ctx: SandboxContext;
    let terminalId = "";
    let agentId = "";
    let activePid = 0;
    let viewingLease: ViewingLeaseHandle | null = null;
    let msgSeq = 0;
    let allowDuplicateClickDaemonError = false;
    let allowUnconfirmedDenyWarn = false;

    const nextMessageId = (label: string) => `hk-${driver.backend}-${++msgSeq}-${label}`;

    async function ensureViewingLease(): Promise<void> {
      if (!viewingLease) {
        viewingLease = await acquireViewingLease(ctx.client, terminalId, agentId, `viewer-${driver.backend}`);
      }
    }

    async function waitForIdle(label: string, timeoutMs = 20_000): Promise<void> {
      await waitFor(
        `${label} (idle)`,
        async () => {
          const snap = await ctx.client.fetchAgent(agentId);
          const status = extractAgentStatus(snap);
          const pending = extractPendingPermissions(snap);
          return status === "idle" && pending.length === 0 ? true : undefined;
        },
        timeoutMs,
      );
    }

    async function waitForTurnCompleted(promptText: string, afterCount: number, timeoutMs = 25_000): Promise<void> {
      await waitFor(
        `turn_completed for ${promptText}`,
        async () => {
          const events = await readEvents(ctx.eventLogPath);
          const matching = events.filter((e) => e.event === "turn_completed" && e.text === promptText);
          return matching.length > afterCount ? true : undefined;
        },
        timeoutMs,
      );
      await waitForIdle(promptText, timeoutMs);
    }

    beforeAll(async () => {
      const root = await realpath(
        await mkdtemp(`/tmp/pmx-hk-${driver.backend === "tmux" ? "t" : driver.backend === "rex" ? "r" : "h"}-`),
      );
      const paseoHome = join(root, "paseo");
      const socket = join(root, "d.sock");
      const workDir = join(root, "w");
      const binDir = join(root, "bin");
      const claudeConfigDir = join(root, "h", ".claude");
      const eventLogPath = join(root, "events.jsonl");
      const gateDir = join(root, "gates");
      const daemonLog = join(root, "daemon.out");

      for (const dir of [
        paseoHome,
        workDir,
        binDir,
        gateDir,
        claudeConfigDir,
        join(root, "r"),
        join(root, "s"),
        join(root, "c", "herdr-core"),
        join(root, "d"),
        join(root, "k"),
      ]) {
        await mkdir(dir, { recursive: true });
      }

      // Deterministic fake `claude` binary on sandbox PATH (`--version` reports `2.1.999-fake-e2e (Claude Code)`).
      const nodeLink = join(binDir, "node");
      await symlink(process.execPath, nodeLink);
      const fakeSource = await readFile(FAKE_CLAUDE_SRC, "utf8");
      const claudeBin = join(binDir, "claude");
      await writeFile(claudeBin, `#!${nodeLink}\n${fakeSource}`, "utf8");
      await chmod(claudeBin, 0o755);

      if (driver.backend !== "rex") {
        await writeRexUnreachableStub(binDir);
      }
      await writeUnavailableAgentCliStubs(binDir, { exclude: ["claude"] });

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

      const env = sandboxEnv(root, paseoHome, socket, binDir, eventLogPath, gateDir, hcSocketPath);
      const hcServerEnv: NodeJS.ProcessEnv = { ...env };
      delete hcServerEnv.HC_SOCKET;

      // Run the REAL installer against the isolated sandbox CLAUDE_CONFIG_DIR (zero hand-written substitute hook).
      await execFileAsync(process.execPath, [INSTALLER_SCRIPT, "--optional"], {
        env,
        cwd: PLUGIN_DIR,
        timeout: 15_000,
      });

      const installedHookScript = join(claudeConfigDir, "hooks", HOOK_SCRIPT_NAME);
      const installedSettingsPath = join(claudeConfigDir, "settings.json");
      const scriptText = await readFile(installedHookScript, "utf8");
      expect(scriptText).toContain(HOOK_APPROVAL_DECISION_MARKER);

      const installedSettings = JSON.parse(await readFile(installedSettingsPath, "utf8")) as {
        hooks?: Record<string, Array<{ hooks?: Array<{ type?: string; command?: string; async?: boolean; timeout?: number }> }>>;
      };
      const permHooks = (installedSettings.hooks?.PermissionRequest ?? []).flatMap((entry) => entry.hooks ?? []);
      const managedPermHook = permHooks.find((h) => typeof h.command === "string" && h.command.includes(HOOK_SCRIPT_NAME));
      expect(managedPermHook).toBeDefined();
      expect(managedPermHook?.async).toBeUndefined();
      expect(managedPermHook?.timeout).toBe(150);
      expect(installedSettings.hooks?.PostToolUse?.length ?? 0).toBeGreaterThan(0);
      expect(installedSettings.hooks?.Stop?.length ?? 0).toBeGreaterThan(0);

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
        binDir,
        claudeConfigDir,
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
        clientId: `paseo-mux-hk-${driver.backend}`,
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

      const staged = join(root, "plugin-src");
      await cp(PLUGIN_DIR, staged, { recursive: true, filter: (src) => basename(src) !== "node_modules" });
      const installed = await client.installDirectoryPlugin(staged);
      expect(installed).toMatchObject({ id: PLUGIN_ID, enabled: true, status: "running" });
      expect(installed.error ?? null).toBeNull();

      // Pin backend while keeping `hookApprovalWaitSeconds` at its production default (30 s).
      const read = (await ctx.invoke(`settings.${SETTINGS_ID}.read`, {})) as {
        revision: string;
        values: Record<string, unknown>;
      };
      const saved = (await ctx.invoke(`settings.${SETTINGS_ID}.write`, {
        revision: read.revision,
        values: {
          ...read.values,
          backendMode: driver.backend,
          rexBin: driver.backend === "rex" ? "" : join(root, "no-rex"),
          ...(driver.backend === "herdr-core" ? { herdrCoreSocketPath: hcSocketPath } : {}),
        },
      })) as { status: string };
      expect(saved.status).toBe("saved");

      await waitFor("mux-claude provider", async () => {
        const snapshot = await client.getProvidersSnapshot();
        return snapshot.entries.some((entry) => String(entry.provider) === "mux-claude") ? true : undefined;
      });

      // Verify HookDecisionServer is listening on a 0600 Unix socket inside a 0700 private directory.
      const resolvedSocket = resolveHookSocketPath({ env, home: join(root, "h") });
      expect(resolvedSocket.ok).toBe(true);
      if (!resolvedSocket.ok) {
        throw new Error(`Failed to resolve hook socket path: ${resolvedSocket.reason} (${resolvedSocket.message})`);
      }
      const hookSockPath = resolvedSocket.socketPath;
      await waitFor("HookDecisionServer socket", () => (existsSync(hookSockPath) ? true : undefined), 15_000);
      const dirStat = await lstat(dirname(hookSockPath));
      const sockStat = await lstat(hookSockPath);
      expect(dirStat.isDirectory()).toBe(true);
      expect(dirStat.mode & 0o777).toBe(0o700);
      expect(sockStat.isSocket()).toBe(true);
      expect(sockStat.mode & 0o777).toBe(0o600);
    }, 120_000);

    // Every test case passes the zero-noise log gate (plugin logs + daemon logs).
    // Tests 0–7c run with an empty allowlist; Test 7d enables the narrow unconfirmed-deny warning allowlist,
    // and Test 8 enables the narrow duplicate-click allowlist.
    afterEach(async () => {
      if (!ctx?.client) return;
      assertPluginLogsClean(
        await ctx.client.getPluginLogs(PLUGIN_ID),
        allowUnconfirmedDenyWarn ? { allowlist: UNCONFIRMED_DENY_LOG_ALLOWLIST } : undefined,
      );
      await assertDaemonLogClean(
        { paseoHome: ctx.paseoHome, daemonOutPath: ctx.daemonLog },
        allowDuplicateClickDaemonError
          ? {
              ...DUPLICATE_CLICK_LOG_GATE_OPTIONS,
              allowlist: [
                ...(DUPLICATE_CLICK_LOG_GATE_OPTIONS.allowlist ?? []),
                ...(allowUnconfirmedDenyWarn ? UNCONFIRMED_DENY_LOG_ALLOWLIST : []),
              ],
            }
          : allowUnconfirmedDenyWarn
            ? { ...STRICT_LOG_GATE_OPTIONS, allowlist: UNCONFIRMED_DENY_LOG_ALLOWLIST }
            : STRICT_LOG_GATE_OPTIONS,
      );
    }, 30_000);

    afterAll(async () => {
      if (!ctx) return;
      const problems: string[] = [];

      await viewingLease?.release().catch(() => {});
      viewingLease = null;

      const fakePids = new Set((await readEvents(ctx.eventLogPath)).map((e) => e.pid).filter((p) => p > 0));
      const hookPids = new Set(
        (await readEvents(ctx.eventLogPath))
          .map((e) => e.hookPid)
          .filter((p): p is number => typeof p === "number" && p > 0),
      );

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
      while ([...fakePids, ...hookPids].some(pidAlive) && Date.now() < fakeDeadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      const survivors = [...fakePids].filter(pidAlive);
      const hookSurvivors = [...hookPids].filter(pidAlive);
      for (const pid of [...survivors, ...hookSurvivors]) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      if (survivors.length > 0) problems.push(`fake-claude processes survived teardown: ${survivors.join(", ")}`);
      if (hookSurvivors.length > 0) problems.push(`hook processes survived teardown: ${hookSurvivors.join(", ")}`);

      const hcSurvivors = [...ctx.trackedHcPids].filter(pidAlive);
      for (const pid of hcSurvivors) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      if (hcSurvivors.length > 0) problems.push(`herdr-core processes survived teardown: ${hcSurvivors.join(", ")}`);

      const rexSurvivors = [...ctx.trackedRexPids].filter(pidAlive);
      for (const pid of rexSurvivors) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      if (rexSurvivors.length > 0) problems.push(`rex server survived teardown: ${rexSurvivors.join(", ")}`);

      if (ctx.paseoHome) {
        const logViolations = await auditDaemonLogFiles(
          { paseoHome: ctx.paseoHome, daemonOutPath: ctx.daemonLog },
          allowDuplicateClickDaemonError
            ? {
                ...DUPLICATE_CLICK_LOG_GATE_OPTIONS,
                allowlist: [
                  ...(DUPLICATE_CLICK_LOG_GATE_OPTIONS.allowlist ?? []),
                  ...(allowUnconfirmedDenyWarn ? UNCONFIRMED_DENY_LOG_ALLOWLIST : []),
                ],
              }
            : allowUnconfirmedDenyWarn
              ? { ...STRICT_LOG_GATE_OPTIONS, allowlist: UNCONFIRMED_DENY_LOG_ALLOWLIST }
              : STRICT_LOG_GATE_OPTIONS,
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

    it("0. starts fake-claude with installer-generated hooks and binds a Paseo chat", async () => {
      const ws = await ctx.call(muxWorkspaceCreateRpc, {
        cwd: ctx.workDir,
        label: `hk-${driver.backend}`,
        backend: driver.backend,
      });
      expect(ws.terminalId).toBeTruthy();
      terminalId = ws.terminalId!;

      await driver.launchFakeClaudeInPane(ctx, terminalId);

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

      const initEvent = await waitFor("fake-claude startup event", async () => {
        const events = await readEvents(ctx.eventLogPath);
        return events.find((e) => e.event === "session_init" && e.reason === "startup");
      });
      activePid = initEvent.pid;
      expect(activePid).toBeGreaterThan(0);

      const created = await ctx.client.createAgent({
        provider: "mux-claude",
        cwd: ctx.workDir,
        providerOptions: {
          [MUX_BIND_OPTION]: { terminalId, paneId: terminalId },
        },
      });
      agentId = created.id;
      expect(agentId).toBeTruthy();

      // Run a quick warmup turn to confirm binding and populate lifecycle events directory.
      const warmup = "warmup-hook-e2e";
      await ctx.client.sendMessage(agentId, warmup, { messageId: nextMessageId("warmup") });
      await waitForTurnCompleted(warmup, 0, 20_000);
    }, 60_000);

    it("1. Unviewed gate (§7.5): without an active viewing lease, hook falls back immediately without waiting", async () => {
      const command = "echo unviewed-gate";
      const promptText = `APPROVE_HOOK:Bash:${command}`;
      const beforeEvents = await readEvents(ctx.eventLogPath);
      const beforeTurnCount = beforeEvents.filter((e) => e.event === "turn_completed" && e.text === promptText).length;

      await ctx.client.sendMessage(agentId, promptText, { messageId: nextMessageId("unviewed") });

      const fallback = await waitFor(
        "immediate hook_fallback_to_tui without viewer lease",
        async () => {
          const events = await readEvents(ctx.eventLogPath);
          return events.find((e) => e.event === "hook_fallback_to_tui" && e.command === command);
        },
        15_000,
      );
      expect(fallback.exitCode).toBe(0);
      expect(fallback.stdout).toBe("");
      expect(fallback.stderr).toBe("");
      // Must fall back immediately (nowhere near the 30 s configured wait timeout).
      expect(fallback.elapsedMs ?? 99_999).toBeLessThan(5_000);

      // No hook card should have been emitted (neither currently open nor already withdrawn).
      const snap = await ctx.client.fetchAgent(agentId);
      const pending = extractPendingPermissions(snap);
      expect(pending.filter((p) => p.metadata?.mux?.transport === "hook")).toEqual([]);
      const tlBefore = await ctx.client.fetchAgentTimeline(agentId);
      expect(extractDecisionRows(tlBefore).filter((r) => r.id.startsWith("hook-approval:"))).toEqual([]);

      // Complete the fallback terminal dialog so the session returns to idle.
      await driver.sendTerminalEnter(ctx, terminalId);
      await waitForTurnCompleted(promptText, beforeTurnCount, 20_000);
    }, 45_000);

    it("2. Case A (Card Allow): hook receives one-time allow (no updatedPermissions/updatedInput), timeline row is transport=hook and settles to confirmed", async () => {
      await ensureViewingLease();

      const command = "echo hook-allow-case-a";
      const promptText = `APPROVE_HOOK:Bash:${command}`;
      const beforeEvents = await readEvents(ctx.eventLogPath);
      const beforeTurnCount = beforeEvents.filter((e) => e.event === "turn_completed" && e.text === promptText).length;

      await ctx.client.sendMessage(agentId, promptText, { messageId: nextMessageId("case-a") });

      const hookCard = await waitFor(
        "Case A hook permission card",
        async () => {
          const snap = await ctx.client.fetchAgent(agentId);
          return extractPendingPermissions(snap).find(
            (p) => p.id.startsWith("hook-approval:") && p.metadata?.mux?.transport === "hook",
          );
        },
        15_000,
      );
      expect(hookCard.metadata?.mux?.transport).toBe("hook");
      expect(hookCard.metadata?.mux?.allowScope).toBe("once");
      // Main-thread Bash hook card matches the live terminal dialog and offers its per-command rule (#2) labelled with the
      // CLI's own text; the auto-mode switch (#3) stays read-only; still no `Deny & stop` button (§7.4).
      expect(hookCard.actions?.map((a) => a.label)).toEqual(["Allow once", "Yes, and always allow similar commands in this project", "Deny"]);
      expect(hookCard.actions?.some((a) => a.id === "deny_stop")).toBe(false);

      // Req 5 privacy isolation: overview summary must never leak raw `tool_input` / command text.
      const overview = await ctx.call(muxOverviewRpc, {});
      expect(JSON.stringify(overview)).not.toContain(command);

      await ctx.client.respondToPermission(agentId, hookCard.id, {
        behavior: "allow",
        selectedActionId: "allow",
      });

      const hookDecision = await waitFor(
        "Case A hook_decision_received",
        async () => {
          const events = await readEvents(ctx.eventLogPath);
          return events.find((e) => e.event === "hook_decision_received" && e.command === command && !e.ignoredLate);
        },
        15_000,
      );
      expect(hookDecision.behavior).toBe("allow");
      expect(hookDecision.hasUpdatedPermissions).toBe(false);
      expect(hookDecision.hasUpdatedInput).toBe(false);
      expect(hookDecision.exitCode).toBe(0);
      expect(hookDecision.rawDecision).toEqual({ behavior: "allow" });

      const executed = await waitFor(
        "Case A tool_executed",
        async () => {
          const events = await readEvents(ctx.eventLogPath);
          return events.find((e) => e.event === "tool_executed" && e.command === command);
        },
        10_000,
      );
      expect(executed.source).toBe("hook");

      await waitForTurnCompleted(promptText, beforeTurnCount, 20_000);

      // Verify DecisionRow has transport: "hook" and settles to confirmation: "confirmed" via real PostToolUse hook.
      const confirmedRow = await waitFor(
        "Case A confirmed DecisionRow",
        async () => {
          const tl = await ctx.client.fetchAgentTimeline(agentId);
          const matching = extractDecisionRows(tl).filter((r) => r.id === hookCard.id);
          const latest = matching.at(-1);
          return latest && latest.data.confirmation === "confirmed" ? latest : undefined;
        },
        15_000,
      );
      expect(confirmedRow.data.outcome).toBe("approved");
      expect(confirmedRow.data.source).toBe("paseo");
      expect(confirmedRow.data.transport).toBe("hook");
      expect(confirmedRow.data.confirmation).toBe("confirmed");
    }, 60_000);

    it("2b. Case A2 (Hook card secondary option handoff): clicking the per-command rule (#2, CLI text) on a main-thread Bash hook card releases the hook via fallback, selects #2 via guarded arrows + Enter, and confirms via PostToolUse", async () => {
      await ensureViewingLease();

      const command = "echo hook-card-persistent-case-a2";
      const promptText = `APPROVE_HOOK:Bash:${command}`;
      const beforeEvents = await readEvents(ctx.eventLogPath);
      const beforeTurnCount = beforeEvents.filter((e) => e.event === "turn_completed" && e.text === promptText).length;

      await ctx.client.sendMessage(agentId, promptText, { messageId: nextMessageId("case-a2") });

      const hookCard = await waitFor(
        "Case A2 main-thread Bash hook card with secondary persistent option",
        async () => {
          const snap = await ctx.client.fetchAgent(agentId);
          return extractPendingPermissions(snap).find(
            (p) =>
              p.id.startsWith("hook-approval:") &&
              p.metadata?.mux?.transport === "hook" &&
              (p.actions?.length ?? 0) === 3,
          );
        },
        15_000,
      );
      expect(hookCard.metadata?.mux?.transport).toBe("hook");
      expect(hookCard.metadata?.mux?.allowScope).toBe("once");
      expect(hookCard.description).toContain("Persistent choices are saved beyond this session\nVia hook · falls back to terminal");
      expect(hookCard.description).not.toContain("one-time allow only");
      expect(hookCard.actions?.map((a) => a.label)).toEqual(["Allow once", "Yes, and always allow similar commands in this project", "Deny"]);
      // The auto-mode switch (#3) is listed read-only, with no button and no action id.
      expect(hookCard.description).toContain(
        "Terminal only:\n  3. Yes, and switch to auto mode · auto mode handles these prompts for you [Mode change]",
      );
      expect(hookCard.actions?.some((a) => a.id?.startsWith("allow-opt:3:") || a.label?.includes("auto mode"))).toBe(false);

      const persistentAction = hookCard.actions?.find((a) => a.label === "Yes, and always allow similar commands in this project");
      expect(persistentAction?.id).toMatch(/^allow-opt:2:persistent:[0-9a-f]{8}$/);

      // Privacy isolation: overview summary must never leak raw `tool_input` / command text.
      const overview = await ctx.call(muxOverviewRpc, {});
      expect(JSON.stringify(overview)).not.toContain(command);

      await ctx.client.respondToPermission(agentId, hookCard.id, {
        behavior: "allow",
        selectedActionId: persistentAction!.id,
      });

      const fallbackEvent = await waitFor(
        "Case A2 hook_fallback_to_tui (exit 0, empty stdout)",
        async () => {
          const events = await readEvents(ctx.eventLogPath);
          return events.find((e) => e.event === "hook_fallback_to_tui" && e.command === command);
        },
        15_000,
      );
      expect(fallbackEvent.exitCode).toBe(0);
      expect(fallbackEvent.stdout).toBe("");

      const answered = await waitFor(
        "Case A2 terminal_dialog_answered on option #2",
        async () => {
          const events = await readEvents(ctx.eventLogPath);
          return events.find((e) => e.event === "terminal_dialog_answered" && e.command === command);
        },
        15_000,
      );
      expect(answered.answer).toBe("allow");
      expect(answered.selectedOptionIndex).toBe(2);

      const executed = await waitFor(
        "Case A2 tool_executed via terminal after screen handoff",
        async () => {
          const events = await readEvents(ctx.eventLogPath);
          return events.find((e) => e.event === "tool_executed" && e.command === command);
        },
        15_000,
      );
      expect(executed.source).toBe("terminal");

      // Never emitted any hook_decision_received (zero updatedPermissions / updatedInput / hook allow).
      const allEvents = await readEvents(ctx.eventLogPath);
      expect(allEvents.some((e) => e.event === "hook_decision_received" && e.command === command)).toBe(false);

      await waitForTurnCompleted(promptText, beforeTurnCount, 20_000);

      // DecisionRow under hookCard.id records transport: "screen", optionScope: "persistent", and settles to confirmed via PostToolUse.
      const confirmedRow = await waitFor(
        "Case A2 confirmed persistent DecisionRow",
        async () => {
          const tl = await ctx.client.fetchAgentTimeline(agentId);
          const matching = extractDecisionRows(tl).filter((r) => r.id === hookCard.id);
          const latest = matching.at(-1);
          return latest && latest.data.confirmation === "confirmed" ? latest : undefined;
        },
        15_000,
      );
      expect(confirmedRow.data.outcome).toBe("approved");
      expect(confirmedRow.data.source).toBe("paseo");
      expect(confirmedRow.data.transport).toBe("screen");
      expect(confirmedRow.data.optionScope).toBe("persistent");
      expect(confirmedRow.data.optionLabel).toBe("Yes, and always allow similar commands in this project");
      expect(confirmedRow.data.confirmation).toBe("confirmed");
    }, 60_000);

    it("3. Case B (Card Deny): hook receives deny WITHOUT interrupt=true and tool does not execute", async () => {
      await ensureViewingLease();
      // Use `Edit` (also in §7.3 v1 allowlist) to cover a second tool and avoid colliding with
      // Case C's immediate `Bash` PostToolUse inside Case B's 15 s confirmation window.
      const command = "src/case-b-deny.ts";
      const promptText = `APPROVE_HOOK:Edit:${command}`;
      const beforeEvents = await readEvents(ctx.eventLogPath);
      const beforeTurnCount = beforeEvents.filter((e) => e.event === "turn_completed" && e.text === promptText).length;

      await ctx.client.sendMessage(agentId, promptText, { messageId: nextMessageId("case-b") });

      const hookCard = await waitFor(
        "Case B hook permission card",
        async () => {
          const snap = await ctx.client.fetchAgent(agentId);
          return extractPendingPermissions(snap).find(
            (p) => p.id.startsWith("hook-approval:") && p.metadata?.mux?.transport === "hook",
          );
        },
        15_000,
      );

      await ctx.client.respondToPermission(agentId, hookCard.id, {
        behavior: "deny",
        selectedActionId: "deny",
      });

      const hookDecision = await waitFor(
        "Case B hook_decision_received",
        async () => {
          const events = await readEvents(ctx.eventLogPath);
          return events.find((e) => e.event === "hook_decision_received" && e.command === command && !e.ignoredLate);
        },
        15_000,
      );
      expect(hookDecision.behavior).toBe("deny");
      expect(hookDecision.message).toBe("Denied by user in Paseo.");
      expect(hookDecision.interrupt).toBe(false);
      expect(hookDecision.rawDecision?.interrupt).not.toBe(true);
      expect(hookDecision.exitCode).toBe(0);

      await waitForTurnCompleted(promptText, beforeTurnCount, 20_000);

      const events = await readEvents(ctx.eventLogPath);
      expect(events.filter((e) => e.event === "tool_executed" && e.command === command)).toEqual([]);
      expect(events.some((e) => e.event === "tool_denied" && e.command === command && e.source === "hook" && !e.interrupt)).toBe(true);

      const denyRow = await waitFor(
        "Case B denied DecisionRow",
        async () => {
          const tl = await ctx.client.fetchAgentTimeline(agentId);
          return extractDecisionRows(tl).find((r) => r.id === hookCard.id && r.data.outcome === "denied");
        },
        10_000,
      );
      expect(denyRow.data.source).toBe("paseo");
      expect(denyRow.data.transport).toBe("hook");
      expect(denyRow.data.confirmation).toBe("pending");
    }, 60_000);

    it("4. Case C (Timeout / fallback): short PASEO_MUX_HOOK_WAIT_MS times out -> empty stdout exit 0, hook card withdrawn with handoff note, screen card approves", async () => {
      await ensureViewingLease();
      const command = "echo hook-timeout-case-c";
      // 3500 ms stays short for CI while giving slower Rex `sendMessage` (~2-2.7 s) room to observe the live hook card.
      const promptText = `APPROVE_HOOK_WAIT:3500:Bash:${command}`;
      const beforeEvents = await readEvents(ctx.eventLogPath);
      const beforeTurnCount = beforeEvents.filter((e) => e.event === "turn_completed" && e.text === promptText).length;

      // Also listen on the client event stream before sending so a fast hook card is never missed if `sendMessage` is slow.
      let observedHookCardId: string | null = null;
      const offPerm = ctx.client.on((ev: unknown) => {
        const rec = ev as {
          type?: string;
          payload?: { agentId?: string; request?: PendingPermissionCard };
        };
        if (
          rec.type === "agent_permission_request" &&
          rec.payload?.agentId === agentId &&
          rec.payload.request?.id?.startsWith("hook-approval:") &&
          rec.payload.request.metadata?.mux?.transport === "hook"
        ) {
          observedHookCardId = rec.payload.request.id;
        }
      });

      let hookCardId: string;
      try {
        await ctx.client.sendMessage(agentId, promptText, { messageId: nextMessageId("case-c") });

        hookCardId = await waitFor(
          "Case C hook permission card",
          async () => {
            if (observedHookCardId) return observedHookCardId;
            const snap = await ctx.client.fetchAgent(agentId);
            const found = extractPendingPermissions(snap).find(
              (p) => p.id.startsWith("hook-approval:") && p.metadata?.mux?.transport === "hook",
            );
            return found?.id;
          },
          15_000,
        );
      } finally {
        offPerm();
      }

      // Do not answer the hook card; wait for the 3.5 s broker timeout to hand off to the screen path.
      const fallback = await waitFor(
        "Case C hook_fallback_to_tui",
        async () => {
          const events = await readEvents(ctx.eventLogPath);
          return events.find((e) => e.event === "hook_fallback_to_tui" && e.command === command);
        },
        15_000,
      );
      expect(fallback.exitCode).toBe(0);
      expect(fallback.stdout).toBe("");
      expect(fallback.stderr).toBe("");
      expect(fallback.timedOut).toBe(false);
      expect(fallback.elapsedMs ?? 0).toBeGreaterThanOrEqual(3_000);
      expect(fallback.elapsedMs ?? 99_999).toBeLessThan(12_000);

      // Hook card must be withdrawn with the explicit timeout-handoff note.
      const withdrawnRow = await waitFor(
        "Case C hook timeout withdrawn DecisionRow",
        async () => {
          const tl = await ctx.client.fetchAgentTimeline(agentId);
          return extractDecisionRows(tl).find(
            (r) => r.id === hookCardId && r.data.outcome === "withdrawn",
          );
        },
        15_000,
      );
      expect(withdrawnRow.data.source).toBe("system");
      expect(withdrawnRow.data.transport).toBe("hook");
      expect(withdrawnRow.data.note).toBe(HOOK_TIMEOUT_WITHDRAW_NOTE);

      // Fallback screen card (`transport: "screen"`) must surface for the still-open terminal dialog.
      const screenCard = await waitFor(
        "Case C fallback screen permission card",
        async () => {
          const snap = await ctx.client.fetchAgent(agentId);
          return extractPendingPermissions(snap).find(
            (p) => p.id.startsWith("tui-approval:") && p.metadata?.mux?.transport === "screen",
          );
        },
        15_000,
      );
      expect(screenCard.metadata?.mux?.transport).toBe("screen");
      expect(screenCard.metadata?.mux?.allowScope).toBe("once");

      // Approve via the fallback screen card (`pane.guarded_send_keys` sends Enter).
      await ctx.client.respondToPermission(agentId, screenCard.id, {
        behavior: "allow",
        selectedActionId: "allow",
      });

      const executed = await waitFor(
        "Case C tool_executed via screen",
        async () => {
          const events = await readEvents(ctx.eventLogPath);
          return events.find((e) => e.event === "tool_executed" && e.command === command);
        },
        15_000,
      );
      expect(executed.source).toBe("terminal");

      const screenDecisionRow = await waitFor(
        "Case C screen approved DecisionRow",
        async () => {
          const tl = await ctx.client.fetchAgentTimeline(agentId);
          return extractDecisionRows(tl).find((r) => r.id === screenCard.id && r.data.outcome === "approved");
        },
        10_000,
      );
      expect(screenDecisionRow.data.transport).toBe("screen");
      expect(screenDecisionRow.data.source).toBe("paseo");

      await waitForTurnCompleted(promptText, beforeTurnCount, 20_000);
    }, 60_000);

    it("4b. Case C2 (Multi-option screen card): the per-command rule button (#2, CLI text) navigates via guarded arrow + Enter and records Persistent row; the auto-mode switch (#3) gets no button", async () => {
      await ensureViewingLease();
      const command = "echo multi-option-persistent-case-c2";
      // Excluded MCP tool immediately falls back from sync hook to the live terminal dialog (screen transport).
      const promptText = `APPROVE_HOOK:mcp__demo__run:${command}`;
      const beforeEvents = await readEvents(ctx.eventLogPath);
      const beforeTurnCount = beforeEvents.filter((e) => e.event === "turn_completed" && e.text === promptText).length;

      await ctx.client.sendMessage(agentId, promptText, { messageId: nextMessageId("case-c2") });

      const screenCard = await waitFor(
        "Case C2 multi-option screen permission card",
        async () => {
          const snap = await ctx.client.fetchAgent(agentId);
          return extractPendingPermissions(snap).find(
            (p) => p.id.startsWith("tui-approval:") && p.metadata?.mux?.transport === "screen",
          );
        },
        15_000,
      );
      expect(screenCard.metadata?.mux?.transport).toBe("screen");
      expect(screenCard.metadata?.mux?.allowScope).toBe("once");
      expect(screenCard.description).toContain("Persistent choices are saved beyond this session · via screen");
      const ruleLabel = "Yes, and always allow similar commands in this project";
      const autoModeLabel = "Yes, and switch to auto mode · auto mode handles these prompts for you";
      expect(screenCard.actions?.map((a) => a.label)).toEqual(["Allow once", ruleLabel, "Deny"]);
      // The auto-mode switch stays read-only: listed on the card, no button and no action id for option #3.
      expect(screenCard.description).toContain(`Terminal only:\n  3. ${autoModeLabel} [Mode change]`);
      expect(screenCard.actions?.some((a) => a.id?.startsWith("allow-opt:3:") || a.label?.includes("auto mode"))).toBe(false);

      const persistentAction = screenCard.actions?.find((a) => a.label === ruleLabel);
      expect(persistentAction?.id).toMatch(/^allow-opt:2:persistent:[0-9a-f]{8}$/);

      await ctx.client.respondToPermission(agentId, screenCard.id, {
        behavior: "allow",
        selectedActionId: persistentAction!.id,
      });

      const answered = await waitFor(
        "Case C2 terminal_dialog_answered on option #2",
        async () => {
          const events = await readEvents(ctx.eventLogPath);
          return events.find((e) => e.event === "terminal_dialog_answered" && e.command === command);
        },
        15_000,
      );
      expect(answered.answer).toBe("allow");
      expect(answered.selectedOptionIndex).toBe(2);

      const decisionRow = await waitFor(
        "Case C2 persistent approved DecisionRow",
        async () => {
          const tl = await ctx.client.fetchAgentTimeline(agentId);
          return extractDecisionRows(tl).find((r) => r.id === screenCard.id && r.data.outcome === "approved");
        },
        10_000,
      );
      expect(decisionRow.data.transport).toBe("screen");
      expect(decisionRow.data.source).toBe("paseo");
      expect(decisionRow.data.optionScope).toBe("persistent");
      expect(decisionRow.data.optionLabel).toBe(ruleLabel);

      await waitForTurnCompleted(promptText, beforeTurnCount, 20_000);
    }, 60_000);

    it("5. Case D (Terminal user answers first): hook is cancelled cleanly over socket with zero lingering hook processes and card withdrawn", async () => {
      await ensureViewingLease();
      const command = "echo hook-terminal-first-case-d";
      const promptText = `APPROVE_HOOK:Bash:${command}`;
      const beforeEvents = await readEvents(ctx.eventLogPath);
      const beforeTurnCount = beforeEvents.filter((e) => e.event === "turn_completed" && e.text === promptText).length;
      const eventsDir = backendEventsDir(ctx.root, driver.backend);
      const beforePermFiles = new Set(await listPermFiles(eventsDir));

      await ctx.client.sendMessage(agentId, promptText, { messageId: nextMessageId("case-d") });

      const hookCard = await waitFor(
        "Case D hook permission card",
        async () => {
          const snap = await ctx.client.fetchAgent(agentId);
          return extractPendingPermissions(snap).find(
            (p) => p.id.startsWith("hook-approval:") && p.metadata?.mux?.transport === "hook",
          );
        },
        15_000,
      );

      const spawned = await waitFor(
        "Case D hook_spawned event",
        async () => {
          const events = await readEvents(ctx.eventLogPath);
          return events.find((e) => e.event === "hook_spawned" && e.command === command);
        },
        10_000,
      );
      const hookPid = spawned.hookPid!;
      expect(hookPid).toBeGreaterThan(0);
      expect(pidAlive(hookPid)).toBe(true);

      // Terminal user answers Enter directly while the hook is still waiting.
      await driver.sendTerminalEnter(ctx, terminalId);

      const answered = await waitFor(
        "Case D terminal_dialog_answered",
        async () => {
          const events = await readEvents(ctx.eventLogPath);
          return events.find((e) => e.event === "terminal_dialog_answered" && e.command === command);
        },
        10_000,
      );
      expect(answered.hookStillRunning).toBe(true);

      const executed = await waitFor(
        "Case D tool_executed via terminal",
        async () => {
          const events = await readEvents(ctx.eventLogPath);
          return events.find((e) => e.event === "tool_executed" && e.command === command);
        },
        10_000,
      );
      expect(executed.source).toBe("terminal");

      // Plugin must cancel the waiting hook well before the 30 s timeout so zero hook processes linger.
      const exited = await waitFor(
        "Case D hook_exited_after_terminal",
        async () => {
          const events = await readEvents(ctx.eventLogPath);
          return events.find((e) => e.event === "hook_exited_after_terminal" && e.command === command);
        },
        15_000,
      );
      expect(exited.exitCode).toBe(0);
      expect(exited.stdout).toBe("");
      expect(exited.stderr).toBe("");
      expect(new Date(exited.ts).getTime() - new Date(answered.ts).getTime()).toBeLessThan(10_000);
      expect(exited.elapsedMs ?? 99_999).toBeLessThan(18_000);

      // §3 Req 1 `cancelled` contract: cancelled hook must NOT write a stale `perm` file.
      const afterPermFiles = await listPermFiles(eventsDir);
      const newPermFiles = afterPermFiles.filter((name) => !beforePermFiles.has(name));
      expect(newPermFiles).toEqual([]);

      await waitFor("Case D hookPid exited", () => (!pidAlive(hookPid) ? true : undefined), 5_000);
      await waitFor(
        "Case D zero lingering child hook processes",
        async () => {
          const children = await listChildPids(activePid);
          return children.length === 0 ? true : undefined;
        },
        10_000,
      );

      // Hook card must be withdrawn.
      await waitFor(
        "Case D hook card withdrawn",
        async () => {
          const snap = await ctx.client.fetchAgent(agentId);
          const stillOpen = extractPendingPermissions(snap).some((p) => p.id === hookCard.id);
          if (stillOpen) return undefined;
          const tl = await ctx.client.fetchAgentTimeline(agentId);
          return extractDecisionRows(tl).find((r) => r.id === hookCard.id && r.data.outcome === "withdrawn");
        },
        10_000,
      );

      await waitForTurnCompleted(promptText, beforeTurnCount, 20_000);
    }, 60_000);

    it("6. Stop during hook wait (§7.7): sends deny + interrupt=true via hook and ZERO Esc to the terminal", async () => {
      await ensureViewingLease();
      const command = "echo hook-stop-interrupt";
      const promptText = `APPROVE_HOOK:Bash:${command}`;
      const beforeEvents = await readEvents(ctx.eventLogPath);
      const beforeEscCount = beforeEvents.filter((e) => e.event === "esc_received").length;
      const beforeTurnCount = beforeEvents.filter((e) => e.event === "turn_completed" && e.text === promptText).length;

      await ctx.client.sendMessage(agentId, promptText, { messageId: nextMessageId("stop") });

      const hookCard = await waitFor(
        "Stop case hook permission card",
        async () => {
          const snap = await ctx.client.fetchAgent(agentId);
          return extractPendingPermissions(snap).find(
            (p) => p.id.startsWith("hook-approval:") && p.metadata?.mux?.transport === "hook",
          );
        },
        15_000,
      );

      // Trigger Paseo's Stop (`session.interrupt`).
      await ctx.client.cancelAgent(agentId);

      const hookDecision = await waitFor(
        "Stop hook_decision_received with interrupt=true",
        async () => {
          const events = await readEvents(ctx.eventLogPath);
          return events.find((e) => e.event === "hook_decision_received" && e.command === command && !e.ignoredLate);
        },
        15_000,
      );
      expect(hookDecision.behavior).toBe("deny");
      expect(hookDecision.interrupt).toBe(true);
      expect(hookDecision.rawDecision?.interrupt).toBe(true);

      // Card must be cleared and recorded as a denied hook DecisionRow with `optionScope: "deny"`.
      const stopRow = await waitFor(
        "Stop denied DecisionRow",
        async () => {
          const snap = await ctx.client.fetchAgent(agentId);
          if (extractPendingPermissions(snap).some((p) => p.id === hookCard.id)) return undefined;
          const tl = await ctx.client.fetchAgentTimeline(agentId);
          return extractDecisionRows(tl).find((r) => r.id === hookCard.id && r.data.outcome === "denied");
        },
        10_000,
      );
      expect(stopRow.data.source).toBe("paseo");
      expect(stopRow.data.optionScope).toBe("deny");
      expect(stopRow.data.transport).toBe("hook");
      expect(stopRow.data.confirmation).toBe("pending");

      await waitForTurnCompleted(promptText, beforeTurnCount, 20_000);

      // Wait briefly to catch any stray delayed Esc keystroke, then assert ZERO Esc arrived.
      await new Promise((r) => setTimeout(r, 500));
      const afterEvents = await readEvents(ctx.eventLogPath);
      const afterEscCount = afterEvents.filter((e) => e.event === "esc_received").length;
      expect(afterEscCount).toBe(beforeEscCount);
      expect(afterEvents.filter((e) => e.event === "tool_executed" && e.command === command)).toEqual([]);
    }, 60_000);

    it("7. Subagent 10 s cap (§7.1, §2 Live verification 5a/5b): agent_id present, no tool_use_id, dialog withheld until hook returns, wait capped at ~10 s", async () => {
      await ensureViewingLease();
      const subagentId = "sub0123456789abcdef";
      const command = "echo subagent-cap-test";
      const promptText = `APPROVE_HOOK_SUBAGENT:${subagentId}:Bash:${command}`;
      const beforeEvents = await readEvents(ctx.eventLogPath);
      const beforeTurnCount = beforeEvents.filter((e) => e.event === "turn_completed" && e.text === promptText).length;

      await ctx.client.sendMessage(agentId, promptText, { messageId: nextMessageId("subagent-cap") });

      const spawned = await waitFor(
        "Subagent hook_spawned",
        async () => {
          const events = await readEvents(ctx.eventLogPath);
          return events.find((e) => e.event === "hook_spawned" && e.command === command);
        },
        15_000,
      );
      expect(spawned.isSubagent).toBe(true);
      expect(spawned.agentId).toBe(subagentId);
      expect(spawned.hasToolUseId).toBe(false);
      expect(spawned.dialogVisible).toBe(false);

      // Subagent hook card surfaces via ApprovalController.wake() even while terminal status stays `working`.
      const hookCard = await waitFor(
        "Subagent hook permission card",
        async () => {
          const snap = await ctx.client.fetchAgent(agentId);
          return extractPendingPermissions(snap).find(
            (p) => p.id.startsWith("hook-approval:") && p.metadata?.mux?.transport === "hook",
          );
        },
        15_000,
      );
      expect(hookCard.title?.toLowerCase()).toContain("subagent");

      // While hook is waiting, terminal dialog must NOT have been shown yet.
      const eventsDuringWait = await readEvents(ctx.eventLogPath);
      expect(eventsDuringWait.filter((e) => e.event === "subagent_dialog_shown" && e.command === command)).toEqual([]);

      // Do not answer; wait for the 10 s subagent cap (far below the 30 s default main-thread wait).
      const fallback = await waitFor(
        "Subagent 10 s timeout hook_fallback_to_tui",
        async () => {
          const events = await readEvents(ctx.eventLogPath);
          return events.find((e) => e.event === "hook_fallback_to_tui" && e.command === command);
        },
        20_000,
      );
      expect(fallback.exitCode).toBe(0);
      expect(fallback.stdout).toBe("");
      expect(fallback.stderr).toBe("");
      expect(fallback.timedOut).toBe(false);
      expect(fallback.dialogVisibleBeforeExit).toBe(false);
      expect(fallback.elapsedMs ?? 0).toBeGreaterThanOrEqual(8_500);
      expect(fallback.elapsedMs ?? 99_999).toBeLessThan(16_000);

      // Hook card must be withdrawn with the timeout handoff note.
      const subagentWithdrawn = await waitFor(
        "Subagent hook timeout withdrawn DecisionRow",
        async () => {
          const tl = await ctx.client.fetchAgentTimeline(agentId);
          return extractDecisionRows(tl).find((r) => r.id === hookCard.id && r.data.outcome === "withdrawn");
        },
        10_000,
      );
      expect(subagentWithdrawn.data.transport).toBe("hook");
      expect(subagentWithdrawn.data.note).toBe(HOOK_TIMEOUT_WITHDRAW_NOTE);

      // Terminal dialog must appear ONLY after the hook returned (verified by both event order and timestamp).
      const dialogShown = await waitFor(
        "Subagent subagent_dialog_shown after hook exit",
        async () => {
          const events = await readEvents(ctx.eventLogPath);
          return events.find((e) => e.event === "subagent_dialog_shown" && e.command === command);
        },
        5_000,
      );
      const finalSubEvents = await readEvents(ctx.eventLogPath);
      const fallbackIdx = finalSubEvents.findIndex((e) => e.event === "hook_fallback_to_tui" && e.command === command);
      const dialogIdx = finalSubEvents.findIndex((e) => e.event === "subagent_dialog_shown" && e.command === command);
      expect(fallbackIdx).toBeGreaterThanOrEqual(0);
      expect(dialogIdx).toBeGreaterThan(fallbackIdx);
      expect(new Date(dialogShown.ts).getTime()).toBeGreaterThanOrEqual(new Date(fallback.ts).getTime());

      // Finish the fallback dialog cleanly.
      await driver.sendTerminalEnter(ctx, terminalId);
      await waitForTurnCompleted(promptText, beforeTurnCount, 20_000);
    }, 60_000);

    it("7b. Cross-turn Deny followed by same-tool Allow (#375): next-turn Bash PostToolUse settles prior Deny to confirmed, not contradicted", async () => {
      await ensureViewingLease();
      const denyCmd = "echo cross-turn-deny-375";
      const allowCmd = "echo cross-turn-allow-375";
      const denyPrompt = `APPROVE_HOOK:Bash:${denyCmd}`;
      const allowPrompt = `APPROVE_HOOK:Bash:${allowCmd}`;
      const beforeEvents = await readEvents(ctx.eventLogPath);
      const beforeDenyTurns = beforeEvents.filter((e) => e.event === "turn_completed" && e.text === denyPrompt).length;
      const beforeAllowTurns = beforeEvents.filter((e) => e.event === "turn_completed" && e.text === allowPrompt).length;

      // Turn N: Deny Bash via hook -> turn completes (Stop written to disk).
      await ctx.client.sendMessage(agentId, denyPrompt, { messageId: nextMessageId("cross-deny") });
      const denyCard = await waitFor(
        "Cross-turn Deny hook card",
        async () => {
          const snap = await ctx.client.fetchAgent(agentId);
          return extractPendingPermissions(snap).find(
            (p) => p.id.startsWith("hook-approval:") && p.metadata?.mux?.transport === "hook",
          );
        },
        15_000,
      );
      await ctx.client.respondToPermission(agentId, denyCard.id, { behavior: "deny", selectedActionId: "deny" });
      await waitForTurnCompleted(denyPrompt, beforeDenyTurns, 20_000);

      // Turn N+1 (well inside the 15 s confirmation window): Allow another Bash -> real PostToolUse(Bash) lands on disk.
      await ctx.client.sendMessage(agentId, allowPrompt, { messageId: nextMessageId("cross-allow") });
      const allowCard = await waitFor(
        "Cross-turn Allow hook card",
        async () => {
          const snap = await ctx.client.fetchAgent(agentId);
          return extractPendingPermissions(snap).find(
            (p) => p.id.startsWith("hook-approval:") && p.id !== denyCard.id && p.metadata?.mux?.transport === "hook",
          );
        },
        15_000,
      );
      await ctx.client.respondToPermission(agentId, allowCard.id, { behavior: "allow", selectedActionId: "allow" });
      await waitForTurnCompleted(allowPrompt, beforeAllowTurns, 20_000);

      // Wait until Turn N+1's Allow settles to confirmed (proving Turn N+1's PostToolUse(Bash) was read).
      await waitFor(
        "Cross-turn Allow confirmed DecisionRow",
        async () => {
          const tl = await ctx.client.fetchAgentTimeline(agentId);
          const latest = extractDecisionRows(tl).filter((r) => r.id === allowCard.id).at(-1);
          return latest?.data.confirmation === "confirmed" ? latest : undefined;
        },
        15_000,
      );

      // Turn N's Deny must NEVER become contradicted and must settle to confirmed once the 15 s window closes.
      const settledDeny = await waitFor(
        "Cross-turn Deny settled DecisionRow",
        async () => {
          const tl = await ctx.client.fetchAgentTimeline(agentId);
          const latest = extractDecisionRows(tl).filter((r) => r.id === denyCard.id).at(-1);
          return latest && latest.data.confirmation !== "pending" ? latest : undefined;
        },
        25_000,
      );
      expect(settledDeny.data.outcome).toBe("denied");
      expect(settledDeny.data.transport).toBe("hook");
      expect(settledDeny.data.confirmation).toBe("confirmed");
    }, 90_000);

    it("7c. Same-turn follow-up failing Bash after hook Deny (#387): distinct toolInputHash settles Deny to confirmed, not contradicted", async () => {
      await ensureViewingLease();
      const deniedCmd = "touch denied-387.txt";
      const followupCmd = "ls denied-387.txt";
      const promptText = `APPROVE_HOOK_DENY_FOLLOWUP_FAIL:Bash:${deniedCmd}|${followupCmd}`;
      const beforeEvents = await readEvents(ctx.eventLogPath);
      const beforeTurns = beforeEvents.filter((e) => e.event === "turn_completed" && e.text === promptText).length;

      await ctx.client.sendMessage(agentId, promptText, { messageId: nextMessageId("deny-followup-fail") });
      const denyCard = await waitFor(
        "7c Deny hook card",
        async () => {
          const snap = await ctx.client.fetchAgent(agentId);
          return extractPendingPermissions(snap).find(
            (p) => p.id.startsWith("hook-approval:") && p.metadata?.mux?.transport === "hook",
          );
        },
        15_000,
      );

      await ctx.client.respondToPermission(agentId, denyCard.id, { behavior: "deny", selectedActionId: "deny" });
      await waitForTurnCompleted(promptText, beforeTurns, 20_000);

      const postFailEvent = await waitFor(
        "7c PostToolUseFailure fired",
        async () => {
          const evs = (await readEvents(ctx.eventLogPath)).slice(beforeEvents.length);
          return evs.find((e) => e.event === "lifecycle_hook_fired" && e.hookEvent === "PostToolUseFailure" && e.toolName === "Bash");
        },
        10_000,
      );
      expect(postFailEvent).toBeDefined();

      const settled = await waitFor(
        "7c Deny settled DecisionRow",
        async () => {
          const tl = await ctx.client.fetchAgentTimeline(agentId);
          const latest = extractDecisionRows(tl).filter((r) => r.id === denyCard.id).at(-1);
          return latest && latest.data.confirmation !== "pending" ? latest : undefined;
        },
        25_000,
      );
      expect(settled.data.outcome).toBe("denied");
      expect(settled.data.transport).toBe("hook");
      expect(settled.data.confirmation).toBe("confirmed");
    }, 60_000);

    it("7d. Same-input PostToolUseFailure after hook Deny (#387): settles conservatively to unconfirmed, never contradicted or confirmed", async () => {
      await ensureViewingLease();
      allowUnconfirmedDenyWarn = true;
      const deniedCmd = "rm missing-387.txt";
      const promptText = `APPROVE_HOOK_DENY_SAME_FAIL:Bash:${deniedCmd}`;
      const beforeEvents = await readEvents(ctx.eventLogPath);
      const beforeTurns = beforeEvents.filter((e) => e.event === "turn_completed" && e.text === promptText).length;

      await ctx.client.sendMessage(agentId, promptText, { messageId: nextMessageId("deny-same-fail") });
      const denyCard = await waitFor(
        "7d Deny hook card",
        async () => {
          const snap = await ctx.client.fetchAgent(agentId);
          return extractPendingPermissions(snap).find(
            (p) => p.id.startsWith("hook-approval:") && p.metadata?.mux?.transport === "hook",
          );
        },
        15_000,
      );

      await ctx.client.respondToPermission(agentId, denyCard.id, { behavior: "deny", selectedActionId: "deny" });
      await waitForTurnCompleted(promptText, beforeTurns, 20_000);

      const settled = await waitFor(
        "7d Deny settled DecisionRow",
        async () => {
          const tl = await ctx.client.fetchAgentTimeline(agentId);
          const latest = extractDecisionRows(tl).filter((r) => r.id === denyCard.id).at(-1);
          return latest && latest.data.confirmation !== "pending" ? latest : undefined;
        },
        25_000,
      );
      expect(settled.data.outcome).toBe("denied");
      expect(settled.data.transport).toBe("hook");
      expect(settled.data.confirmation).toBe("unconfirmed");
    }, 60_000);

    it("8. Duplicate click on the same card: delivers once and records one decision row", async () => {
      await ensureViewingLease();
      allowDuplicateClickDaemonError = true;
      const command = "echo hook-double-click";
      const promptText = `APPROVE_HOOK:Bash:${command}`;
      const beforeEvents = await readEvents(ctx.eventLogPath);
      const beforeTurnCount = beforeEvents.filter((e) => e.event === "turn_completed" && e.text === promptText).length;
      const beforeDecisionIds = new Set(
        extractDecisionRows(await ctx.client.fetchAgentTimeline(agentId)).map((r) => r.id),
      );

      await ctx.client.sendMessage(agentId, promptText, { messageId: nextMessageId("dup-click") });

      const hookCard = await waitFor(
        "Duplicate-click hook permission card",
        async () => {
          const snap = await ctx.client.fetchAgent(agentId);
          return extractPendingPermissions(snap).find(
            (p) => p.id.startsWith("hook-approval:") && p.metadata?.mux?.transport === "hook",
          );
        },
        15_000,
      );

      const results = await Promise.allSettled([
        ctx.client.respondToPermission(agentId, hookCard.id, { behavior: "allow", selectedActionId: "allow" }),
        ctx.client.respondToPermission(agentId, hookCard.id, { behavior: "allow", selectedActionId: "allow" }),
      ]);
      expect(results.some((r) => r.status === "fulfilled")).toBe(true);

      await waitForTurnCompleted(promptText, beforeTurnCount, 20_000);

      // Wait briefly so any erroneous second write or second timeline row would have landed.
      await new Promise((r) => setTimeout(r, 400));

      const events = await readEvents(ctx.eventLogPath);
      const decisions = events.filter((e) => e.event === "hook_decision_received" && e.command === command);
      const executions = events.filter((e) => e.event === "tool_executed" && e.command === command);
      expect(decisions).toHaveLength(1);
      expect(decisions[0]?.behavior).toBe("allow");
      expect(executions).toHaveLength(1);
      expect(executions[0]?.source).toBe("hook");

      const tl = await ctx.client.fetchAgentTimeline(agentId);
      const newRows = extractDecisionRows(tl).filter((r) => !beforeDecisionIds.has(r.id));
      const hookRows = newRows.filter((r) => r.id === hookCard.id);
      const otherRows = newRows.filter((r) => r.id !== hookCard.id);
      expect(hookRows).toHaveLength(1);
      expect(hookRows[0]?.data.outcome).toBe("approved");
      expect(hookRows[0]?.data.transport).toBe("hook");
      expect(newRows.filter((r) => r.data.outcome === "approved" || r.data.outcome === "denied")).toHaveLength(1);
      // Main-thread TUI dialogs render before the hook process connects, so on slower backends (e.g. Rex on macOS)
      // a `tui-approval:` screen card may appear first and be explicitly withdrawn when the hook takes over (PR #366).
      expect(otherRows.length).toBeLessThanOrEqual(1);
      if (otherRows.length === 1) {
        expect(otherRows[0]!.id).toMatch(/^tui-approval:/);
        expect(otherRows[0]!.data).toMatchObject({
          outcome: "withdrawn",
          source: "system",
          transport: "screen",
          note: "Replaced by direct hook approval",
        });
      }
    }, 60_000);
  });
}

registerHookApprovalSuite({
  backend: "tmux",
  suiteName: "hook approval decision E2E on isolated paseo daemon + real tmux (test:e2e:daemon)",
  runnable: tmuxRunnable,
  async launchFakeClaudeInPane(ctx, terminalId) {
    const rawPane = terminalId.slice("tmux:".length);
    await ctx.tmux(["send-keys", "-l", "-t", rawPane, "--", join(ctx.binDir, "claude")]);
    await ctx.tmux(["send-keys", "-t", rawPane, "Enter"]);
  },
  async sendTerminalEnter(ctx, terminalId) {
    const rawPane = terminalId.slice("tmux:".length);
    await ctx.tmux(["send-keys", "-t", rawPane, "Enter"]);
  },
});

registerHookApprovalSuite({
  backend: "herdr-core",
  suiteName: "hook approval decision E2E on isolated paseo daemon + real herdr-core (test:e2e:daemon)",
  runnable: herdrRunnable,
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
  async sendTerminalEnter(ctx, terminalId) {
    const addr = terminalId.slice("hc:".length);
    await ctx.hc(["keys", addr, "enter", "--json"]);
  },
});

registerHookApprovalSuite({
  backend: "rex",
  suiteName: "hook approval decision E2E on isolated paseo daemon + real Rex (test:e2e:daemon)",
  runnable: rexRunnable,
  async startBackend(ctx) {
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
        CLAUDE_CONFIG_DIR: ctx.claudeConfigDir,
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
  async launchFakeClaudeInPane(ctx, terminalId) {
    const blockId = terminalId.slice("rex:".length);
    const block = (await listRexBlocks(ctx)).find((b) => b.blockId === blockId);
    if (!block) throw new Error(`Rex block ${blockId} not found in the sandbox server`);
    // On macOS, Rex opens blocks via `/usr/bin/login`, which resets `HOME` and `PATH` and may run host profile scripts.
    const launchCmd = [
      `export HOME=${JSON.stringify(join(ctx.root, "h"))}`,
      `CLAUDE_CONFIG_DIR=${JSON.stringify(ctx.claudeConfigDir)}`,
      `XDG_STATE_HOME=${JSON.stringify(join(ctx.root, "s"))}`,
      `XDG_RUNTIME_DIR=${JSON.stringify(join(ctx.root, "r"))}`,
      `FAKE_CLAUDE_EVENT_LOG=${JSON.stringify(ctx.eventLogPath)}`,
      `FAKE_CLAUDE_GATE_DIR=${JSON.stringify(ctx.gateDir)}`,
      `FAKE_CLAUDE_TURN_MS=250`,
      `FAKE_CLAUDE_STEER_DRAIN_MS=600`,
      `PATH=${JSON.stringify(ctx.binDir)}:"$PATH"`,
      `&& ${JSON.stringify(join(ctx.binDir, "claude"))}`,
    ].join(" ");
    await ctx.rex(["send", "-s", block.sessionId, "-b", block.blockId, launchCmd]);
    await ctx.rex(["send-key", "-s", block.sessionId, "-b", block.blockId, "enter"]);
  },
  async sendTerminalEnter(ctx, terminalId) {
    const blockId = terminalId.slice("rex:".length);
    const block = (await listRexBlocks(ctx)).find((b) => b.blockId === blockId);
    if (!block) throw new Error(`Rex block ${blockId} not found in the sandbox server`);
    await ctx.rex(["send-key", "-s", block.sessionId, "-b", block.blockId, "enter"]);
  },
});
