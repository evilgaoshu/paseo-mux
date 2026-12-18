import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createBackendRegistry,
  type DisposableBackendClient,
  type MuxSettingsValues,
  type SettingsSource,
  type SettingsState,
} from "../server/backend-registry.js";
import {
  HOOK_EVENT_MAX_FUTURE_SKEW_MS,
  HOOK_EVENT_TTL_MS,
  MAX_HOOK_EVENT_FILE_BYTES,
  listHookEventFiles,
  readValidatedHookEvents,
  type HookDerivedStatus,
} from "../server/backend/hook-events.js";
import {
  listHookEventFilesBoundedDetailed,
  observeHookStatusDecision,
  readLocalPaneHookStatusDetailed,
  resetHookStatusObservabilityForTests,
} from "../server/backend/hook-status.js";
import type { PaneProcessInfo } from "../server/backend/protocol.js";
import { buildDiagnostics, type DiagnosticsInput } from "../server/diagnostics.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { writeHcSessionHook } from "../server/herdr-core/session-resolve.js";
import { resetLogRateLimitsForTests } from "../server/log.js";
import { observability, ObservabilityStore } from "../server/observability.js";
import { createRexClient, type RexExecFn, writeRexSessionHook } from "../server/rex/client.js";
import { createTmuxClient, TMUX_FIELD_SEP, type TmuxExecFn } from "../server/tmux/client.js";
import { TmuxHookShadowTracker } from "../server/tmux/hook-shadow.js";
import { writeTmuxSessionHook } from "../server/tmux/hooks.js";
import { muxSettings } from "../shared/settings.js";
import { auditPluginLogs, type PluginLogEntryLike } from "./support/e2e-log-gate.js";

const SESSION_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SESSION_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const BASE_NOW_MS = 1_770_000_000_000;
const PROC_START_MS = BASE_NOW_MS - 60_000;

const CANARIES = {
  toolInput: `CANARY_HOOK_TOOLINPUT_ALPHA_${"001_".repeat(4)}`,
  screen: `CANARY_HOOK_SCREEN_BRAVO_${"002_".repeat(4)}`,
  prompt: `CANARY_HOOK_PROMPT_CHARLIE_${"003_".repeat(4)}`,
  sessionId: "11111111-2222-4333-8444-555555555555",
  errorMsg: `CANARY_HOOK_ERRMSG_DELTA_${"004_".repeat(4)}`,
  title: `CANARY_HOOK_TITLE_ECHO_${"005_".repeat(4)}`,
} as const;

interface CapturedConsole {
  readonly entries: PluginLogEntryLike[];
  readonly stdout: string[];
  readonly stderr: string[];
  allText(): string;
}

function captureConsole(): CapturedConsole {
  const entries: PluginLogEntryLike[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const format = (args: unknown[]) =>
    args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" ");
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    const message = format(args);
    stdout.push(message);
    entries.push({ stream: "stdout", message });
  });
  vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
    const message = format(args);
    stdout.push(message);
    entries.push({ stream: "stdout", message });
  });
  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    const message = format(args);
    stdout.push(message);
    entries.push({ stream: "stdout", message });
  });
  vi.spyOn(console, "debug").mockImplementation((...args: unknown[]) => {
    const message = format(args);
    stdout.push(message);
    entries.push({ stream: "stdout", message });
  });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    const message = format(args);
    stderr.push(message);
    entries.push({ stream: "stderr", message });
  });
  return {
    entries,
    stdout,
    stderr,
    allText: () => [...stdout, ...stderr].join("\n"),
  };
}

async function writeEventFile(
  eventsDir: string,
  fileName: string,
  content: Record<string, unknown> | string,
): Promise<string> {
  await mkdir(eventsDir, { recursive: true, mode: 0o700 });
  const full = join(eventsDir, fileName);
  const body = typeof content === "string" ? content : `${JSON.stringify(content)}\n`;
  await writeFile(full, body, { mode: 0o600 });
  return full;
}

function makeClaudeProc(paneId: string, pid: number, shellPid = 100): PaneProcessInfo {
  return {
    pane_id: paneId,
    shell_pid: shellPid,
    foreground_process_group_id: pid,
    tty: "/dev/ttys001",
    foreground_processes: [
      {
        pid,
        name: "claude",
        argv0: "claude",
        argv: ["claude"],
        cmdline: "claude",
        cwd: "/work",
      },
    ],
  };
}

class FakeHcServer {
  readonly socketPath: string;
  private readonly sockets: Socket[] = [];
  private readonly handlers = new Map<string, (params: Record<string, unknown>) => unknown>();

  private constructor(
    socketPath: string,
    private readonly server: Server,
  ) {
    this.socketPath = socketPath;
  }

  static async create(baseDir: string, name = "hc.sock"): Promise<FakeHcServer> {
    const socketPath = join(baseDir, name);
    let fake!: FakeHcServer;
    const server = createServer((sock) => {
      fake.sockets.push(sock);
      let buf = "";
      sock.on("error", () => {});
      sock.setEncoding("utf8");
      sock.on("data", (chunk: string) => {
        buf += chunk;
        let idx = buf.indexOf("\n");
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) {
            const req = JSON.parse(line) as { id: number | string; method: string; params?: Record<string, unknown> };
            let result: unknown;
            if (req.method === "hello") {
              result = { generation: 1, version: "0.1.23", features: ["events", "status"] };
            } else {
              const handler = fake.handlers.get(req.method);
              result = handler ? handler(req.params ?? {}) : {};
            }
            sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
          }
          idx = buf.indexOf("\n");
        }
      });
    });
    fake = new FakeHcServer(socketPath, server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });
    return fake;
  }

  on(method: string, fn: (params: Record<string, unknown>) => unknown): void {
    this.handlers.set(method, fn);
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

let dir: string;
const cleanups: Array<() => Promise<void> | void> = [];
const prevDebug = process.env.PASEO_MUX_DEBUG;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "obs-hook-status-"));
  resetLogRateLimitsForTests();
  resetHookStatusObservabilityForTests();
  observability.reset();
});

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    await fn?.();
  }
  if (prevDebug === undefined) delete process.env.PASEO_MUX_DEBUG;
  else process.env.PASEO_MUX_DEBUG = prevDebug;
  vi.restoreAllMocks();
  resetLogRateLimitsForTests();
  resetHookStatusObservabilityForTests();
  observability.reset();
  await rm(dir, { recursive: true, force: true });
});

describe("observability: hook-first status across tmux, herdr-core, and rex (#304)", () => {
  it("logs hook_applied vs hook_fallback across tmux snapshots, aligns with hookStatusResolution, and avoids log spam on repeated polls", async () => {
    const logs = captureConsole();
    const stateDir = join(dir, "tmux-sessions");
    const eventsDir = join(dir, "tmux-events");
    let screenText = "❯ \n? for shortcuts\n";

    await writeTmuxSessionHook(
      { paneId: "%7", agent: "claude", kind: "id", value: SESSION_A, pid: 4200 },
      { stateDir },
    );

    const execTmux: TmuxExecFn = async (args) => {
      if (args[0] === "list-panes") {
        const line = [
          "%7", "$1", "dev", "@1", "code", "0", "1", "/work", "100", "/dev/ttys001", "claude",
          "0", "0", "0", "120", "40", "claude-dev",
        ].join(TMUX_FIELD_SEP);
        return { stdout: `${line}\n`, stderr: "" };
      }
      if (args[0] === "capture-pane") {
        return { stdout: screenText, stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };

    const client = createTmuxClient({
      execTmux,
      inspectProcess: async () => makeClaudeProc("tmux:%7", 4200),
      hookStore: { stateDir, eventsDir, home: dir, env: {} },
      readProcessStartTimeMs: async () => PROC_START_MS,
      preferHookStatus: true,
      snapshotCacheTtlMs: 0,
      now: () => BASE_NOW_MS,
    });
    cleanups.push(() => client.dispose());

    // 1. Repeated polls with no event -> fallback logged ONCE (transition-cached), counters increment per poll
    for (let i = 0; i < 15; i++) {
      const snap = await client.snapshotState({}, true);
      expect(snap.agents[0]?.agent_status).toBe("idle");
    }
    const noEventLogs = logs.stdout.filter((l) => l.includes("event=hook_fallback") && l.includes("reason=noEvents"));
    expect(noEventLogs).toHaveLength(1);
    expect(noEventLogs[0]).toContain("[paseo-mux:hook-status] level=info event=hook_fallback");
    expect(noEventLogs[0]).toContain("paneId=tmux:%7");
    expect(noEventLogs[0]).toContain("backend=tmux");
    expect(noEventLogs[0]).toContain("agent=claude");
    expect(noEventLogs[0]).toContain("fallbackSource=screen");
    expect(observability.snapshot()?.hookStatus?.fallbacks).toBe(15);
    expect(observability.snapshot()?.hookStatus?.fallbacksByReason?.noEvents).toBe(15);
    expect(client.getHookStatusResolution()?.fallbackReasons.noEvents).toBe(15);

    // 2. Valid UserPromptSubmit event -> transitions to hook_applied; repeated polls emit only 1 log line
    await writeEventFile(eventsDir, `pane-7-${BASE_NOW_MS - 200}-ev-600-aaaa0001.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 200,
      pid: 600,
      ancestors: [600, 4200],
    });
    for (let i = 0; i < 15; i++) {
      const snap = await client.snapshotState({}, true);
      expect(snap.agents[0]?.agent_status).toBe("working");
    }
    const appliedLogs = logs.stdout.filter((l) => l.includes("event=hook_applied"));
    expect(appliedLogs).toHaveLength(1);
    expect(appliedLogs[0]).toContain("paneId=tmux:%7");
    expect(appliedLogs[0]).toContain("backend=tmux");
    expect(appliedLogs[0]).toContain("hookStatus=working");
    expect(appliedLogs[0]).toContain("fallbackStatus=idle");
    expect(appliedLogs[0]).toContain("eventKind=UserPromptSubmit");
    expect(observability.snapshot()?.hookStatus?.applied).toBe(15);
    expect(client.getHookStatusResolution()?.hookHit).toBe(15);

    // 3. Screen becomes blocked while hook says working -> fallbackBlockedGuard logged at warn
    screenText = "Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel\n";
    const blockedSnap = await client.snapshotState({}, true);
    expect(blockedSnap.agents[0]?.agent_status).toBe("blocked");
    const blockedGuardLogs = logs.stdout.filter(
      (l) => l.includes("event=hook_fallback") && l.includes("reason=fallbackBlockedGuard"),
    );
    expect(blockedGuardLogs).toHaveLength(1);
    expect(blockedGuardLogs[0]).toContain("level=warn");
    expect(observability.snapshot()?.hookStatus?.fallbacksByReason?.fallbackBlockedGuard).toBe(1);
    expect(client.getHookStatusResolution()?.fallbackReasons.fallbackBlockedGuard).toBe(1);

    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...logs.entries])).toEqual([]);
  });

  it("logs hook_applied and remotePane / sessionMismatch fallbacks on herdr-core", async () => {
    const logs = captureConsole();
    const fake = await FakeHcServer.create(dir);
    cleanups.push(() => fake.close());

    const hookStateDir = join(dir, "hc-sessions");
    const hookEventsDir = join(dir, "hc-events");
    await writeHcSessionHook(
      { address: "t1", agent: "claude", kind: "id", value: SESSION_A, pid: 5200 },
      { hookStateDir },
    );
    await writeEventFile(hookEventsDir, `addr-t1-${BASE_NOW_MS - 100}-ev-700-bbbb0001.json`, {
      v: 1,
      address: "t1",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 700,
      ancestors: [700, 5200],
    });
    await writeEventFile(hookEventsDir, `addr-t2-${BASE_NOW_MS - 100}-ev-701-bbbb0002.json`, {
      v: 1,
      address: "t2",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_B,
      ts: BASE_NOW_MS - 100,
      pid: 701,
      ancestors: [701, 5201],
    });
    await writeHcSessionHook(
      { address: "t2", agent: "claude", kind: "id", value: SESSION_A, pid: 5201 },
      { hookStateDir },
    );

    fake.on("terminal.list", () => ({
      terminals: [
        {
          address: "t1",
          pid: 100,
          cwd: "/work",
          state: "running",
          title: "claude",
          turn: 1,
          status: { state: "idle" },
          foreground: { pid: 5200, name: "claude", argv: ["claude"], cwd: "/work" },
        },
        {
          address: "t2",
          pid: 101,
          cwd: "/work",
          state: "running",
          title: "claude",
          turn: 1,
          status: { state: "working" },
          foreground: { pid: 5201, name: "claude", argv: ["claude"], cwd: "/work" },
        },
        {
          address: "mac/t1",
          pid: 102,
          cwd: "/work",
          state: "running",
          title: "claude",
          turn: 1,
          status: { state: "working" },
          foreground: { pid: 5200, name: "claude", argv: ["claude", "--resume", SESSION_A], cwd: "/work" },
        },
      ],
    }));

    const client = createHerdrCoreClient({
      socketPath: fake.socketPath,
      hookStateDir,
      hookEventsDir,
      home: dir,
      env: {},
      readProcessStartTimeMs: async () => PROC_START_MS,
      preferHookStatus: true,
      snapshotCacheTtlMs: 0,
      now: () => BASE_NOW_MS,
    });
    cleanups.push(() => client.dispose());

    const list = await client.agentList();
    expect(list.agents.find((a) => a.pane_id === "hc:t1")?.agent_status).toBe("working");
    expect(list.agents.find((a) => a.pane_id === "hc:t2")?.agent_status).toBe("working");
    expect(list.agents.find((a) => a.pane_id === "hc:mac/t1")?.agent_status).toBe("working");

    expect(logs.stdout.some((l) => l.includes("event=hook_applied") && l.includes("paneId=hc:t1") && l.includes("backend=herdr-core") && l.includes("fallbackSource=osc"))).toBe(true);
    expect(logs.stdout.some((l) => l.includes("event=hook_fallback") && l.includes("paneId=hc:t2") && l.includes("reason=sessionMismatch"))).toBe(true);
    expect(logs.stdout.some((l) => l.includes("event=hook_fallback") && l.includes("paneId=hc:mac/t1") && l.includes("reason=remotePane"))).toBe(true);
    expect(observability.snapshot()?.hookStatus).toMatchObject({
      applied: 1,
      fallbacks: 2,
      fallbacksByReason: { sessionMismatch: 1, remotePane: 1 },
      validationRejections: { session_mismatch: 1 },
    });
    expect(client.getHookStatusResolution()).toMatchObject({
      total: 3,
      hookHit: 1,
      fallback: 2,
    });
    expect(auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...logs.entries])).toEqual([]);
  });

  it("logs hook_applied and remotePane fallback on rex", async () => {
    const logs = captureConsole();
    const hookStateDir = join(dir, "rex-sessions");
    const hookEventsDir = join(dir, "rex-events");
    const BLOCK_UUID = "11111111-1111-4111-8111-111111111111";
    const BLOCK_ID = `block:${BLOCK_UUID}`;
    const SESSION_ID = "session:22222222-2222-4222-8222-222222222222";
    const WINDOW_ID = "window:33333333-3333-4333-8333-333333333333";

    await writeRexSessionHook(
      { blockId: BLOCK_ID, agent: "claude", kind: "id", value: SESSION_A, pid: 6200 },
      { hookStateDir },
    );
    await writeEventFile(hookEventsDir, `block-${BLOCK_UUID}-${BASE_NOW_MS - 100}-ev-800-cccc0001.json`, {
      v: 1,
      blockId: BLOCK_ID,
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 800,
      ancestors: [800, 6200],
    });

    const execRex: RexExecFn = async (args) => {
      const hostIdx = args.indexOf("-S");
      const host = hostIdx >= 0 ? (args[hostIdx + 1] ?? null) : null;
      const rest = hostIdx >= 0 ? args.slice(hostIdx + 2) : args[0] === "--autostart=false" ? args.slice(1) : [...args];
      if (rest[0] === "hosts" && rest[1] === "list") {
        return { stdout: JSON.stringify([{ label: "mac" }]), stderr: "" };
      }
      if (rest[0] === "ls") {
        return { stdout: JSON.stringify([{ id: SESSION_ID, name: "work" }]), stderr: "" };
      }
      if (rest[0] === "window" && rest[1] === "ls") {
        return {
          stdout: JSON.stringify([
            {
              id: WINDOW_ID,
              name: "main",
              focused: true,
              layers: [{ blocks: [{ id: BLOCK_ID, label: "claude-rex", focused: true }] }],
            },
          ]),
          stderr: "",
        };
      }
      if (rest[0] === "block" && rest[1] === "ls") {
        return {
          stdout: JSON.stringify([{ id: BLOCK_ID, session_id: SESSION_ID, window_id: WINDOW_ID, label: "claude-rex", focused: true }]),
          stderr: "",
        };
      }
      if (rest[0] === "block" && rest[1] === "call") {
        const method = rest[6];
        if (method === "process") {
          return {
            stdout: JSON.stringify({
              shell: { pid: 100, name: "zsh" },
              foreground: { pid: 6200, name: "claude", argv: ["claude", "--resume", SESSION_A] },
              tty: "/dev/ttys003",
            }),
            stderr: "",
          };
        }
        if (method === "pwd") return { stdout: JSON.stringify({ pwd: "/work" }), stderr: "" };
        if (method === "title") return { stdout: JSON.stringify({ title: "claude" }), stderr: "" };
        if (method === "program_status") {
          return {
            stdout: JSON.stringify({ records: [{ id: "1", app: "claude", state: host ? "working" : "idle" }] }),
            stderr: "",
          };
        }
        if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
      }
      return { stdout: "{}", stderr: "" };
    };

    const client = createRexClient({
      execRex,
      hookStateDir,
      hookEventsDir,
      home: dir,
      env: {},
      includeRemoteHosts: true,
      localCacheTtlMs: 0,
      readProcArgv: async () => ["claude"],
      readProcTty: async () => "/dev/ttys003",
      readProcessStartTimeMs: async () => PROC_START_MS,
      preferHookStatus: true,
      now: () => BASE_NOW_MS,
    });
    cleanups.push(() => client.dispose());

    const list = await client.agentList();
    expect(list.agents.find((a) => a.pane_id === `rex:${BLOCK_ID}`)?.agent_status).toBe("working");
    expect(list.agents.find((a) => a.pane_id === `rex:mac/${BLOCK_ID}`)?.agent_status).toBe("working");

    expect(logs.stdout.some((l) => l.includes("event=hook_applied") && l.includes("backend=rex") && l.includes("fallbackSource=osc"))).toBe(true);
    expect(logs.stdout.some((l) => l.includes("event=hook_fallback") && l.includes("backend=rex") && l.includes("reason=remotePane"))).toBe(true);
    expect(observability.snapshot()?.hookStatus).toMatchObject({
      applied: 1,
      fallbacks: 1,
      fallbacksByReason: { remotePane: 1 },
    });
    expect(client.getHookStatusResolution()).toMatchObject({
      total: 2,
      hookHit: 1,
      fallback: 1,
    });
    expect(auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...logs.entries])).toEqual([]);
  });

  it("logs preferHookStatus config on startup and mode changes in backend-registry without spamming", async () => {
    const logs = captureConsole();
    const baseSettings = muxSettings.schema.parse({ backendMode: "tmux", preferHookStatus: false });
    let current: SettingsState<MuxSettingsValues> = { status: "ready", revision: "1", values: baseSettings };
    let listener: ((state: SettingsState<MuxSettingsValues>) => void | Promise<void>) | null = null;
    const source: SettingsSource<MuxSettingsValues> = {
      async read() {
        return current;
      },
      subscribe(fn) {
        listener = fn;
        return () => {
          if (listener === fn) listener = null;
        };
      },
    };
    const emitSettings = (next: SettingsState<MuxSettingsValues>) => {
      current = next;
      listener?.(current);
    };
    const invalidateSpy = vi.fn();
    const fakeClient = {
      dispose: vi.fn(),
      invalidateSnapshots: invalidateSpy,
    } as unknown as DisposableBackendClient;

    const registry = createBackendRegistry({
      settings: source,
      debounceMs: 0,
      createTmux: () => fakeClient,
    });
    cleanups.push(() => registry.stop());

    await registry.getTmuxClient();
    await registry.getTmuxClient();
    const startupLogs = logs.stdout.filter((l) => l.includes("event=prefer_hook_status_config") && l.includes("phase=startup"));
    expect(startupLogs).toHaveLength(1);
    expect(startupLogs[0]).toContain("enabled=false");
    expect(startupLogs[0]).toContain("backendMode=tmux");

    emitSettings({ status: "ready", revision: "2", values: { ...baseSettings, preferHookStatus: true } });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    const changeLogs = logs.stdout.filter((l) => l.includes("event=prefer_hook_status_config") && l.includes("phase=changed"));
    expect(changeLogs).toHaveLength(1);
    expect(changeLogs[0]).toContain("previous=false");
    expect(changeLogs[0]).toContain("enabled=true");
    expect(logs.stdout.some((l) => l.includes("event=prefer_hook_status_invalidated") && l.includes("invalidatedClients=1"))).toBe(true);
    expect(auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...logs.entries])).toEqual([]);
  });
});

describe("observability: hook event validation rejections, timeouts, and rate-limiting (#304)", () => {
  it("logs rate-limited rejection reasons across every validation failure mode and counts them in observability.hookStatus", async () => {
    process.env.PASEO_MUX_DEBUG = "hook-status";
    const logs = captureConsole();
    const eventsDir = join(dir, "events");
    await mkdir(eventsDir, { recursive: true, mode: 0o700 });

    // 1. symlink_or_unsafe
    const targetPath = join(dir, "outside.json");
    await writeFile(targetPath, "{}", { mode: 0o600 });
    await symlink(targetPath, join(eventsDir, `pane-7-${BASE_NOW_MS - 100}-ev-101-11111111.json`));

    // 2. oversized (> 64 KiB)
    await writeEventFile(eventsDir, `pane-7-${BASE_NOW_MS - 101}-ev-102-22222222.json`, "x".repeat(MAX_HOOK_EVENT_FILE_BYTES + 10));

    // 3. parse_error (corrupt JSON)
    await writeEventFile(eventsDir, `pane-7-${BASE_NOW_MS - 102}-ev-103-33333333.json`, "{corrupt-json");

    // 4. expired_ttl (filename older than TTL)
    const oldTs = BASE_NOW_MS - HOOK_EVENT_TTL_MS - 5_000;
    await writeEventFile(eventsDir, `pane-7-${oldTs}-ev-104-44444444.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "Stop", sessionId: SESSION_A, ts: oldTs, pid: 104, ancestors: [104, 4200],
    });

    // 5. future_skew
    const futureTs = BASE_NOW_MS + HOOK_EVENT_MAX_FUTURE_SKEW_MS + 10_000;
    await writeEventFile(eventsDir, `pane-7-${BASE_NOW_MS - 103}-ev-105-55555555.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "Stop", sessionId: SESSION_A, ts: futureTs, pid: 105, ancestors: [105, 4200],
    });

    // 6. pane_mismatch
    await writeEventFile(eventsDir, `pane-7-${BASE_NOW_MS - 104}-ev-106-66666666.json`, {
      v: 1, paneId: "%99", agent: "claude", event: "Stop", sessionId: SESSION_A, ts: BASE_NOW_MS - 104, pid: 106, ancestors: [106, 4200],
    });

    // 7. agent_mismatch
    await writeEventFile(eventsDir, `pane-7-${BASE_NOW_MS - 105}-ev-107-77777777.json`, {
      v: 1, paneId: "%7", agent: "codex", event: "Stop", sessionId: SESSION_A, ts: BASE_NOW_MS - 105, pid: 107, ancestors: [107, 4200],
    });

    // 8. session_mismatch
    await writeEventFile(eventsDir, `pane-7-${BASE_NOW_MS - 106}-ev-108-88888888.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "Stop", sessionId: SESSION_B, ts: BASE_NOW_MS - 106, pid: 108, ancestors: [108, 4200],
    });

    // 9. pid_ancestry_mismatch
    await writeEventFile(eventsDir, `pane-7-${BASE_NOW_MS - 107}-ev-109-99999999.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "Stop", sessionId: SESSION_A, ts: BASE_NOW_MS - 107, pid: 109, ancestors: [109, 9999],
    });

    // 10. predates_process_start
    await writeEventFile(eventsDir, `pane-7-${BASE_NOW_MS - 108}-ev-110-aaaaaaaa.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "Stop", sessionId: SESSION_A, ts: PROC_START_MS, pid: 110, ancestors: [110, 4200],
    });

    // Run 5 repeated polls (with pruneStaleFiles: false) to verify strict 1/min rate-limiting per pane+reason
    for (let i = 0; i < 5; i++) {
      const events = await readValidatedHookEvents({
        eventsDir,
        filePrefix: "pane-7",
        idField: "paneId",
        expectedId: "%7",
        expectedAgent: "claude",
        expectedSessionId: SESSION_A,
        livePids: new Set([4200]),
        isLocal: true,
        readProcessStartTimeMs: async () => PROC_START_MS,
        now: () => BASE_NOW_MS,
        pruneStaleFiles: false,
        paneId: "tmux:%7",
      });
      expect(events).toEqual([]);
    }

    const expectedReasons = [
      "symlink_or_unsafe",
      "oversized",
      "parse_error",
      "expired_ttl",
      "future_skew",
      "pane_mismatch",
      "agent_mismatch",
      "session_mismatch",
      "pid_ancestry_mismatch",
      "predates_process_start",
    ] as const;

    const rejections = observability.snapshot()?.hookStatus?.validationRejections;
    for (const reason of expectedReasons) {
      const matchingLines = logs.stdout.filter(
        (l) => l.includes("event=hook_event_rejected") && l.includes(`reason=${reason}`),
      );
      expect(matchingLines, `expected exactly 1 rate-limited log line for ${reason}`).toHaveLength(1);
      expect(rejections?.[reason], `expected counter for ${reason}`).toBe(5);
    }

    // 11. read_failed (non-ENOENT dir error: ENOTDIR) + benign ENOENT ignored
    const notADir = join(dir, "file-not-dir");
    await writeFile(notADir, "hello");
    expect(await listHookEventFiles(notADir)).toEqual([]);
    expect(logs.stdout.some((l) => l.includes("event=hook_events_dir_read_failed") && l.includes("errorCode=ENOTDIR"))).toBe(true);

    const beforeReadFailed = observability.snapshot()?.hookStatus?.validationRejections?.read_failed ?? 0;
    expect(await listHookEventFiles(join(dir, "does-not-exist-dir"))).toEqual([]);
    expect(observability.snapshot()?.hookStatus?.validationRejections?.read_failed).toBe(beforeReadFailed);

    // 12. listHookEventFilesBoundedDetailed timeout + failure, and readLocalPaneHookStatusDetailed timeout
    expect(await listHookEventFilesBoundedDetailed(eventsDir, 20, () => new Promise(() => {}))).toEqual({
      ok: false,
      reason: "timeout",
    });
    expect(logs.stdout.some((l) => l.includes("event=hook_events_list_timeout"))).toBe(true);
    expect(
      await listHookEventFilesBoundedDetailed(eventsDir, 50, async () => {
        throw Object.assign(new Error("boom"), { code: "EIO" });
      }),
    ).toEqual({ ok: false, reason: "parseOrReadError" });
    expect(logs.stdout.some((l) => l.includes("event=hook_events_list_failed") && l.includes("errorCode=EIO"))).toBe(true);

    const timeoutDir = join(dir, "timeout-events");
    await writeEventFile(timeoutDir, `pane-9-${BASE_NOW_MS - 100}-ev-200-bbbbbbbb.json`, {
      v: 1, paneId: "%9", agent: "claude", event: "Stop", sessionId: SESSION_A, ts: BASE_NOW_MS - 100, pid: 200, ancestors: [200, 4200],
    });
    const { hook: timedOut } = await readLocalPaneHookStatusDetailed({
      paneId: "tmux:%9",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      proc: makeClaudeProc("tmux:%9", 4200),
      eventsDir: timeoutDir,
      readProcessStartTimeMs: () => new Promise<number | null>(() => {}),
      now: () => BASE_NOW_MS,
      timeoutMs: 20,
    });
    expect(timedOut.status).toBe("unknown");
    expect(logs.stdout.some((l) => l.includes("event=hook_status_read_timeout") && l.includes("paneId=tmux:%9"))).toBe(true);

    // Rapid flapping between hook_applied and hook_fallback is strictly bounded by rate limit
    const validHook: HookDerivedStatus = {
      status: "working",
      latestEvent: "UserPromptSubmit",
      latestEventTs: BASE_NOW_MS,
      hasData: true,
      activePermission: null,
    };
    const ctx = { paneId: "tmux:%55", backend: "tmux" as const, agent: "claude", fallbackSource: "screen" as const };
    for (let i = 0; i < 20; i++) {
      observeHookStatusDecision(ctx, { status: "working", source: "hook", fallbackReason: null }, "idle", validHook);
      observeHookStatusDecision(ctx, { status: "idle", source: "fallback", fallbackReason: "noEvents" }, "idle");
    }
    const flapApplied = logs.stdout.filter((l) => l.includes("paneId=tmux:%55") && l.includes("event=hook_applied"));
    const flapFallback = logs.stdout.filter((l) => l.includes("paneId=tmux:%55") && l.includes("event=hook_fallback"));
    expect(flapApplied.length).toBeLessThanOrEqual(5);
    expect(flapFallback.length).toBeLessThanOrEqual(3);

    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...logs.entries])).toEqual([]);
  });
});

describe("observability: tmux shadow sustained disagreement logging & rate-limiting (#304)", () => {
  it("logs sustained disagreements and postApprovalRunning with rate-limiting and records observability.hookStatus.sustainedDisagreements", () => {
    const logs = captureConsole();
    const tracker = new TmuxHookShadowTracker({ minSustainedPolls: 2, minSustainedMs: 1500 });

    const permHook: HookDerivedStatus = {
      status: "blocked",
      latestEvent: "PermissionRequest",
      latestEventTs: 1000,
      hasData: true,
      activePermission: null,
    };
    const workingHook: HookDerivedStatus = {
      status: "working",
      latestEvent: "PostToolUse",
      latestEventTs: 1000,
      hasData: true,
      activePermission: null,
    };
    const idleHook: HookDerivedStatus = {
      status: "idle",
      latestEvent: "Stop",
      latestEventTs: 1000,
      hasData: true,
      activePermission: null,
    };

    // Poll 1: not sustained yet -> 0 logs
    tracker.observe("tmux:%1", "working", permHook, 1000);
    tracker.observe("tmux:%2", "idle", workingHook, 1000);
    tracker.observe("tmux:%3", "blocked", idleHook, 1000);
    expect(logs.stdout).toHaveLength(0);

    // Poll 2 (2s later): crosses sustained threshold -> logs emitted once per pane+category
    tracker.observe("tmux:%1", "working", permHook, 3000);
    tracker.observe("tmux:%2", "idle", workingHook, 3000);
    tracker.observe("tmux:%3", "blocked", idleHook, 3000);

    // Repeated 10 polls within the 60s rate-limit window -> ZERO additional spam logs
    for (let i = 0; i < 10; i++) {
      const t = 5000 + i * 2000;
      tracker.observe("tmux:%1", "working", permHook, t);
      tracker.observe("tmux:%2", "idle", workingHook, t);
    }

    const p1Logs = logs.stdout.filter((l) => l.includes("paneId=tmux:%1") && l.includes("event=shadow_sustained_disagreement"));
    const p2Logs = logs.stdout.filter((l) => l.includes("paneId=tmux:%2") && l.includes("event=shadow_sustained_disagreement"));
    const p3Logs = logs.stdout.filter((l) => l.includes("paneId=tmux:%3") && l.includes("event=shadow_sustained_disagreement"));
    expect(p1Logs).toHaveLength(1);
    expect(p1Logs[0]).toContain("level=info");
    expect(p1Logs[0]).toContain("group=known");
    expect(p1Logs[0]).toContain("category=postApprovalRunning");
    expect(p1Logs[0]).toContain("hookStatus=blocked");
    expect(p1Logs[0]).toContain("fallbackStatus=working");
    expect(p1Logs[0]).not.toContain("[redacted]");

    expect(p2Logs).toHaveLength(1);
    expect(p2Logs[0]).toContain("level=warn");
    expect(p2Logs[0]).toContain("group=disagreement");
    expect(p2Logs[0]).toContain("category=hookWorkingScreenIdle");

    expect(p3Logs).toHaveLength(1);
    expect(p3Logs[0]).toContain("level=warn");
    expect(p3Logs[0]).toContain("category=hookIdleScreenBlocked");

    // Advance past 60s window -> next sustained sample emits with suppressed=10
    tracker.observe("tmux:%2", "idle", workingHook, 65_000);
    const p2LogsAfter = logs.stdout.filter((l) => l.includes("paneId=tmux:%2") && l.includes("event=shadow_sustained_disagreement"));
    expect(p2LogsAfter).toHaveLength(2);
    expect(p2LogsAfter[1]).toContain("suppressed=10");

    // Existing hookStatusComparison remains intact & backwards-compatible, AND observability.hookStatus tracks categories
    const cmp = tracker.snapshot();
    expect(cmp?.knownDivergences.postApprovalRunning).toBe(11);
    expect(cmp?.disagreements.hookWorkingScreenIdle).toBe(12);
    expect(cmp?.disagreements.hookIdleScreenBlocked).toBe(1);
    expect(observability.snapshot()?.hookStatus?.sustainedDisagreements).toEqual({
      postApprovalRunning: 11,
      hookWorkingScreenIdle: 12,
      hookIdleScreenBlocked: 1,
    });

    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...logs.entries])).toEqual([]);
  });
});

describe("observability: hookStatus diagnostics allowlist & privacy canaries (#304)", () => {
  it("caps observability.hookStatus maps at 32 keys, strips unknown fields, and preserves hookStatusComparison + hookStatusResolution", () => {
    const store = new ObservabilityStore();
    store.recordHookStatusApplied();
    for (let i = 0; i < 40; i++) {
      store.recordHookStatusFallback(`fb_reason_${i}`);
      store.recordHookValidationRejection(`rej_reason_${i}`);
      store.recordHookSustainedDisagreement(`cat_${i}`);
    }

    const diag = buildDiagnostics({
      pluginVersion: "0.4.0",
      piEnabled: false,
      backend: { connected: true, version: "1.0.0", error: null },
      companion: { state: "current" },
      hookStatusComparison: {
        totalObservations: 10,
        comparedSamples: 10,
        agreements: 9,
        noData: 0,
        transientSkew: 0,
        knownDivergences: { postApprovalRunning: 0 },
        disagreements: {
          total: 1,
          hookBlockedScreenIdle: 1,
          hookWorkingScreenIdle: 0,
          hookWorkingScreenBlocked: 0,
          hookIdleScreenWorking: 0,
          hookIdleScreenBlocked: 0,
          other: 0,
        },
      },
      observability: store.snapshot(),
      agents: [],
    });

    expect(diag.hookStatusComparison?.disagreements.hookBlockedScreenIdle).toBe(1);
    expect(diag.observability?.hookStatus?.applied).toBe(1);
    expect(diag.observability?.hookStatus?.fallbacks).toBe(40);
    expect(Object.keys(diag.observability?.hookStatus?.fallbacksByReason ?? {})).toHaveLength(32);
    expect(Object.keys(diag.observability?.hookStatus?.validationRejections ?? {})).toHaveLength(32);
    expect(Object.keys(diag.observability?.hookStatus?.sustainedDisagreements ?? {})).toHaveLength(32);
  });

  it("leaks zero canary markers from toolInput, screen, prompt, sessionId, title, or Error.message into logs or diagnostics", async () => {
    process.env.PASEO_MUX_DEBUG = "hook-status";
    const logs = captureConsole();
    const stateDir = join(dir, "priv-sessions");
    const eventsDir = join(dir, "priv-events");

    await writeTmuxSessionHook(
      { paneId: "%7", agent: "claude", kind: "id", value: CANARIES.sessionId, pid: 4200 },
      { stateDir },
    );
    await writeEventFile(eventsDir, `pane-7-${BASE_NOW_MS - 100}-perm-601-12345678.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "PermissionRequest",
      sessionId: CANARIES.sessionId,
      ts: BASE_NOW_MS - 100,
      pid: 601,
      ancestors: [601, 4200],
      toolName: "Bash",
      toolInput: { command: `run-internal-tool --target ${CANARIES.toolInput} --mode safe` },
    });
    await writeEventFile(
      eventsDir,
      `pane-7-${BASE_NOW_MS - 90}-ev-602-87654321.json`,
      `{"prompt":"${CANARIES.prompt}","toolInput":"${CANARIES.toolInput}"`,
    );

    let clock = BASE_NOW_MS;
    const execTmux: TmuxExecFn = async (args) => {
      if (args[0] === "list-panes") {
        const line = [
          "%7", "$1", "dev", "@1", "code", "0", "1", "/work", "100", "/dev/ttys001", "claude",
          "0", "0", "0", "120", "40", CANARIES.title,
        ].join(TMUX_FIELD_SEP);
        return { stdout: `${line}\n`, stderr: "" };
      }
      if (args[0] === "capture-pane") {
        return { stdout: `❯ ${CANARIES.screen}\n? for shortcuts\n`, stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };

    const client = createTmuxClient({
      execTmux,
      inspectProcess: async () => makeClaudeProc("tmux:%7", 4200),
      hookStore: { stateDir, eventsDir, home: dir, env: {} },
      readProcessStartTimeMs: async () => PROC_START_MS,
      preferHookStatus: true,
      snapshotCacheTtlMs: 0,
      now: () => clock,
    });
    cleanups.push(() => client.dispose());

    await client.snapshotState({}, true);
    clock += 2_000;
    await client.snapshotState({}, true);

    await listHookEventFilesBoundedDetailed(eventsDir, 50, async () => {
      throw new Error(CANARIES.errorMsg);
    });

    const diag = buildDiagnostics({
      pluginVersion: "0.4.0",
      piEnabled: false,
      backend: { connected: true, version: "1.0.0", error: null },
      companion: { state: "current" },
      hookStatusComparison: client.getHookStatusComparison(),
      hookStatusResolution: client.getHookStatusResolution(),
      observability: observability.snapshot(),
      agents: [],
    } as DiagnosticsInput);

    const allLogs = logs.allText();
    const diagJson = JSON.stringify(diag);
    expect(allLogs).toContain("event=hook_applied");
    expect(allLogs).toContain("event=hook_event_rejected");
    expect(allLogs).toContain("event=shadow_sustained_disagreement");

    for (const marker of Object.values(CANARIES)) {
      expect(allLogs).not.toContain(marker);
      expect(diagJson).not.toContain(marker);
    }

    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...logs.entries])).toEqual([]);
  });
});
