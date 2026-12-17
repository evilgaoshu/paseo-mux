import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HookDerivedStatus } from "../server/backend/hook-events.js";
import {
  DEFAULT_HOOK_STALE_GRACE_MS,
  DEFAULT_HOOK_STALE_SETTLE_MS,
  HookStaleStatusSettleTracker,
  HookStatusResolutionTracker,
  observeHookStatusDecision,
  resetHookStatusObservabilityForTests,
  resolveHookFirstStatusWithOutcome,
} from "../server/backend/hook-status.js";
import type { PaneProcessInfo } from "../server/backend/protocol.js";
import { formatHookStatusResolutionSummary, sanitizeHookStatusResolution } from "../server/diagnostics.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { writeHcSessionHook } from "../server/herdr-core/session-resolve.js";
import { HookDecisionBroker } from "../server/hook-decision-broker.js";
import type { HookDecisionConnection, HookDecisionReply } from "../server/hook-decision-server.js";
import { observability } from "../server/observability.js";
import { createTmuxClient, TMUX_FIELD_SEP, type TmuxExecFn } from "../server/tmux/client.js";
import { writeTmuxSessionHook } from "../server/tmux/hooks.js";

const SESSION_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BASE_NOW_MS = 1_770_000_000_000;
const PROC_START_MS = BASE_NOW_MS - 60_000;

const CLAUDE_AUTO_IDLE_SCREEN = [
  "❯ /plan",
  "  ⎿  Turned on auto mode",
  "─".repeat(80),
  "❯ ",
  "─".repeat(80),
  "  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents   ● high · /effort",
].join("\n");

const CLAUDE_NON_COMPOSER_SCREEN = [
  "Total cost:            $0.00",
  "Total duration (API):  0s",
  "Total duration (wall): 5s",
].join("\n");

let dir: string;
const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "hook-stale-settle-"));
  observability.reset();
  resetHookStatusObservabilityForTests();
});

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    await fn?.();
  }
  observability.reset();
  resetHookStatusObservabilityForTests();
  await rm(dir, { recursive: true, force: true });
});

async function writeEventFile(
  eventsDir: string,
  fileName: string,
  content: Record<string, unknown>,
): Promise<string> {
  await mkdir(eventsDir, { recursive: true, mode: 0o700 });
  const full = join(eventsDir, fileName);
  await writeFile(full, `${JSON.stringify(content)}\n`, { mode: 0o600 });
  return full;
}

function makeClaudeProc(paneId: string, pid: number, shellPid = 100): PaneProcessInfo {
  return {
    pane_id: paneId,
    shell_pid: shellPid,
    foreground_process_group_id: pid,
    tty: "/dev/ttys001",
    foreground_processes: [
      { pid, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/work" },
    ],
  };
}

function makeFakeBrokerConnection(): HookDecisionConnection & { close(): void } {
  let open = true;
  let replied = false;
  const listeners = new Set<() => void>();
  return {
    nonce: "test-nonce",
    get isOpen() {
      return open;
    },
    get hasReplied() {
      return replied;
    },
    async send(_reply: HookDecisionReply) {
      replied = true;
      open = false;
    },
    onClose(listener: () => void) {
      if (!open) {
        queueMicrotask(listener);
        return () => {};
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    destroy() {
      this.close();
    },
    close() {
      if (!open) return;
      open = false;
      for (const listener of [...listeners]) listener();
      listeners.clear();
    },
  };
}

interface FakeHcServer {
  socketPath: string;
  on(method: string, handler: (params: Record<string, unknown>) => unknown): void;
  close(): Promise<void>;
}

async function startFakeHcServer(socketPath: string): Promise<FakeHcServer> {
  const handlers = new Map<string, (params: Record<string, unknown>) => unknown>();
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl === -1) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
        const handler = handlers.get(req.method);
        const result = handler ? handler(req.params ?? {}) : {};
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
      }
    });
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    socketPath,
    on: (method, handler) => handlers.set(method, handler),
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("HookStaleStatusSettleTracker & resolveHookFirstStatusWithOutcome (#395 item 4, #409)", () => {
  it("bounds stale working hooks (UserPromptSubmit / PostToolUseFailure) after grace + settle + >=2 samples, and stays fail-closed on every guard", () => {
    const tracker = new HookStaleStatusSettleTracker();
    const paneId = "tmux:%1";
    const eventTs = BASE_NOW_MS;
    const workingHook: HookDerivedStatus = {
      status: "working",
      latestEvent: "UserPromptSubmit",
      latestEventTs: eventTs,
      hasData: true,
      activePermission: null,
    };
    const res = { hook: workingHook, fallbackReason: null };

    // Single poll even past grace -> never triggers (< minSamples, 0 settle span)
    expect(
      resolveHookFirstStatusWithOutcome("idle", res, {
        settleTracker: tracker,
        paneId,
        fallbackPositiveIdle: true,
        nowMs: eventTs + DEFAULT_HOOK_STALE_GRACE_MS + 1_000,
      }),
    ).toEqual({ status: "working", source: "hook", fallbackReason: null });

    // Second poll before settleMs elapsed -> still working
    expect(
      resolveHookFirstStatusWithOutcome("idle", res, {
        settleTracker: tracker,
        paneId,
        fallbackPositiveIdle: true,
        nowMs: eventTs + DEFAULT_HOOK_STALE_GRACE_MS + 1_000 + DEFAULT_HOOK_STALE_SETTLE_MS - 1,
      }),
    ).toEqual({ status: "working", source: "hook", fallbackReason: null });

    // Interrupted by fallbackPositiveIdle === false -> resets streak immediately!
    expect(
      resolveHookFirstStatusWithOutcome("idle", res, {
        settleTracker: tracker,
        paneId,
        fallbackPositiveIdle: false,
        nowMs: eventTs + DEFAULT_HOOK_STALE_GRACE_MS + 1_000 + DEFAULT_HOOK_STALE_SETTLE_MS,
      }),
    ).toEqual({ status: "working", source: "hook", fallbackReason: null });
    expect(tracker.size).toBe(0);

    // Fresh streak starting after interruption: poll 1 does not trigger
    const t1 = eventTs + 12_000;
    expect(
      resolveHookFirstStatusWithOutcome("idle", res, {
        settleTracker: tracker,
        paneId,
        fallbackPositiveIdle: true,
        nowMs: t1,
      }),
    ).toEqual({ status: "working", source: "hook", fallbackReason: null });

    // Poll 2 after settleMs -> falls back to idle with staleWorkingFallbackIdle!
    expect(
      resolveHookFirstStatusWithOutcome("idle", res, {
        settleTracker: tracker,
        paneId,
        fallbackPositiveIdle: true,
        nowMs: t1 + DEFAULT_HOOK_STALE_SETTLE_MS,
      }),
    ).toEqual({ status: "idle", source: "fallback", fallbackReason: "staleWorkingFallbackIdle" });

    // PostToolUseFailure with fallbackStatus === "done" also settles cleanly
    const failureHook: HookDerivedStatus = {
      status: "working",
      latestEvent: "PostToolUseFailure",
      latestEventTs: eventTs + 20_000,
      hasData: true,
      activePermission: null,
    };
    const failRes = { hook: failureHook, fallbackReason: null };
    // New latestEventTs resets streak; insufficient grace (< 10s) never triggers even with >= 2 polls & >= 5s settle
    expect(
      resolveHookFirstStatusWithOutcome("done", failRes, {
        settleTracker: tracker,
        paneId,
        fallbackPositiveIdle: true,
        nowMs: eventTs + 22_000,
      }),
    ).toEqual({ status: "working", source: "hook", fallbackReason: null });
    expect(
      resolveHookFirstStatusWithOutcome("done", failRes, {
        settleTracker: tracker,
        paneId,
        fallbackPositiveIdle: true,
        nowMs: eventTs + 29_999,
      }),
    ).toEqual({ status: "working", source: "hook", fallbackReason: null });
    // Exact grace boundary -> settles to "done"
    expect(
      resolveHookFirstStatusWithOutcome("done", failRes, {
        settleTracker: tracker,
        paneId,
        fallbackPositiveIdle: true,
        nowMs: eventTs + 30_000,
      }),
    ).toEqual({ status: "done", source: "fallback", fallbackReason: "staleWorkingFallbackIdle" });

    // fallbackStatus === "unknown" NEVER triggers and resets streak
    expect(
      resolveHookFirstStatusWithOutcome("unknown", failRes, {
        settleTracker: tracker,
        paneId,
        fallbackPositiveIdle: true,
        nowMs: eventTs + 40_000,
      }),
    ).toEqual({ status: "working", source: "hook", fallbackReason: null });
    expect(tracker.size).toBe(0);

    // 2-arg call without settleTracker stays 100% backwards-compatible (Rex untouched)
    expect(resolveHookFirstStatusWithOutcome("idle", res)).toEqual({
      status: "working",
      source: "hook",
      fallbackReason: null,
    });
  });

  it("bounds stale disk-backed PermissionRequest (staleBlockedFallbackIdle) while NEVER expiring liveBrokerPermission or active fallback blocked (#409)", () => {
    const tracker = new HookStaleStatusSettleTracker();
    const paneId = "tmux:%2";
    const eventTs = BASE_NOW_MS;
    const diskBlocked: HookDerivedStatus = {
      status: "blocked",
      latestEvent: "PermissionRequest",
      latestEventTs: eventTs,
      hasData: true,
      activePermission: null,
    };
    const liveBrokerBlocked: HookDerivedStatus = {
      ...diskBlocked,
      liveBrokerPermission: true,
    };

    // Stale disk-backed blocked -> poll 1 starts streak, poll 2 past grace+settle falls back to idle
    expect(
      resolveHookFirstStatusWithOutcome("idle", { hook: diskBlocked, fallbackReason: null }, {
        settleTracker: tracker,
        paneId,
        fallbackPositiveIdle: true,
        nowMs: eventTs + 5_000,
      }),
    ).toEqual({ status: "blocked", source: "hook", fallbackReason: null });
    expect(
      resolveHookFirstStatusWithOutcome("idle", { hook: diskBlocked, fallbackReason: null }, {
        settleTracker: tracker,
        paneId,
        fallbackPositiveIdle: true,
        nowMs: eventTs + 10_000,
      }),
    ).toEqual({ status: "idle", source: "fallback", fallbackReason: "staleBlockedFallbackIdle" });

    // Live broker permission NEVER expires even after 60s of positive idle and resets prior streak
    for (let i = 0; i < 4; i++) {
      expect(
        resolveHookFirstStatusWithOutcome("idle", { hook: liveBrokerBlocked, fallbackReason: null }, {
          settleTracker: tracker,
          paneId,
          fallbackPositiveIdle: true,
          nowMs: eventTs + 20_000 + i * 10_000,
        }),
      ).toEqual({ status: "blocked", source: "hook", fallbackReason: null });
    }
    expect(tracker.size).toBe(0);

    // Active fallback "blocked" NEVER falls back to idle and resets any prior streak
    resolveHookFirstStatusWithOutcome("idle", { hook: diskBlocked, fallbackReason: null }, {
      settleTracker: tracker,
      paneId,
      fallbackPositiveIdle: true,
      nowMs: eventTs + 60_000,
    });
    expect(tracker.size).toBe(1);
    expect(
      resolveHookFirstStatusWithOutcome("blocked", { hook: diskBlocked, fallbackReason: null }, {
        settleTracker: tracker,
        paneId,
        fallbackPositiveIdle: true,
        nowMs: eventTs + 70_000,
      }),
    ).toEqual({ status: "blocked", source: "hook", fallbackReason: null });
    expect(tracker.size).toBe(0);

    // prune() removes dead panes
    resolveHookFirstStatusWithOutcome("idle", { hook: diskBlocked, fallbackReason: null }, {
      settleTracker: tracker,
      paneId: "tmux:%99",
      fallbackPositiveIdle: true,
      nowMs: eventTs + 80_000,
    });
    expect(tracker.size).toBe(1);
    tracker.prune(new Set(["tmux:%2"]));
    expect(tracker.size).toBe(0);
  });

  it("accounts for staleWorkingFallbackIdle and staleBlockedFallbackIdle in diagnostics and observability allowlists", () => {
    const resTracker = new HookStatusResolutionTracker();
    const workingOutcome = {
      status: "idle" as const,
      source: "fallback" as const,
      fallbackReason: "staleWorkingFallbackIdle" as const,
    };
    const blockedOutcome = {
      status: "idle" as const,
      source: "fallback" as const,
      fallbackReason: "staleBlockedFallbackIdle" as const,
    };
    resTracker.recordHit();
    resTracker.recordOutcome(workingOutcome);
    resTracker.recordOutcome(blockedOutcome);

    const ctx = { paneId: "tmux:%1", backend: "tmux" as const, agent: "claude", fallbackSource: "screen" as const };
    observeHookStatusDecision(ctx, workingOutcome, "idle");
    observeHookStatusDecision(ctx, blockedOutcome, "idle");

    const sanitized = sanitizeHookStatusResolution(resTracker.snapshot());
    expect(sanitized).toMatchObject({
      total: 3,
      hookHit: 1,
      fallback: 2,
      fallbackReasons: {
        staleWorkingFallbackIdle: 1,
        staleBlockedFallbackIdle: 1,
      },
    });
    const summary = formatHookStatusResolutionSummary(sanitized!);
    expect(summary).toContain("staleWorkingFallbackIdle=1");
    expect(summary).toContain("staleBlockedFallbackIdle=1");

    const obs = observability.snapshot();
    expect(obs?.hookStatus?.fallbacksByReason).toMatchObject({
      staleWorkingFallbackIdle: 1,
      staleBlockedFallbackIdle: 1,
    });
  });
});

describe("tmux stale hook settle integration (#395 item 4, #409)", () => {
  it("unsticks early-Esc working hook on unchanged Claude idle_prompt, keeps shadow metrics raw, and stays fail-closed on capture failure, screen change, and idle_default", async () => {
    let clockMs = BASE_NOW_MS;
    const hookStateDir = join(dir, "tmux-sessions");
    const hookEventsDir = join(dir, "tmux-events");
    await writeTmuxSessionHook(
      { paneId: "%1", agent: "claude", kind: "id", value: SESSION_A, pid: 4100 },
      { stateDir: hookStateDir },
    );

    // Early Esc: UserPromptSubmit wrote working at BASE_NOW_MS, no Stop/Interrupt ever emitted
    await writeEventFile(hookEventsDir, `pane-1-${BASE_NOW_MS}-ev-500-aaaa0001.json`, {
      v: 1,
      paneId: "%1",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS,
      pid: 500,
      ancestors: [500, 4100, 100],
    });

    let currentScreen: string | null = CLAUDE_AUTO_IDLE_SCREEN;
    let paneAlive = true;
    const paneRow = () =>
      paneAlive
        ? [
            "%1", "$0", "@0", "0", "0", "1", "100", "/dev/ttys001", "claude", "/work",
            "0", "0", "0", "main", "claude", "120", "40",
          ].join(TMUX_FIELD_SEP)
        : "";
    const execTmux: TmuxExecFn = async (args) => {
      if (args[0] === "list-panes") return { stdout: paneRow() ? `${paneRow()}\n` : "", stderr: "" };
      if (args[0] === "capture-pane") {
        if (currentScreen === null) throw new Error("capture-pane failed");
        return { stdout: currentScreen, stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };

    const broker = new HookDecisionBroker({ defaultWaitMs: 60_000, now: () => clockMs });
    cleanups.push(() => broker.stop());

    const client = createTmuxClient({
      execTmux,
      inspectProcess: async () => makeClaudeProc("tmux:%1", 4100),
      hookStore: { stateDir: hookStateDir, eventsDir: hookEventsDir, home: dir, env: {} },
      snapshotCacheTtlMs: 0,
      preferHookStatus: true,
      readProcessStartTimeMs: async () => PROC_START_MS,
      now: () => clockMs,
      getActiveHookPermission: (paneId, sessionId) => broker.getActivePermission(paneId, sessionId),
    });
    cleanups.push(() => client.dispose());

    // 1. Poll 1 (t+4s): screen is idle_prompt, hook is working -> starts streak, stays working
    clockMs = BASE_NOW_MS + 4_000;
    const p1 = await client.agentList();
    expect(p1.agents[0]?.agent_status).toBe("working");

    // 2. Poll 2 (t+12s) with capture-pane failure (screenText === null) -> resets streak, stays working!
    clockMs = BASE_NOW_MS + 12_000;
    currentScreen = null;
    const p2 = await client.agentList();
    expect(p2.agents[0]?.agent_status).toBe("working");

    // 3. Poll 3 (t+13s) with idle_default non-composer screen -> NEVER settles!
    clockMs = BASE_NOW_MS + 13_000;
    currentScreen = CLAUDE_NON_COMPOSER_SCREEN;
    await client.agentList();
    clockMs = BASE_NOW_MS + 20_000;
    const pIdleDefault = await client.agentList();
    expect(pIdleDefault.agents[0]?.agent_status).toBe("working");

    // 4. Changing screen text (even with idle_prompt chrome) -> changedSinceLastSample resets streak!
    clockMs = BASE_NOW_MS + 21_000;
    currentScreen = CLAUDE_AUTO_IDLE_SCREEN;
    await client.agentList();
    clockMs = BASE_NOW_MS + 27_000;
    currentScreen = `${CLAUDE_AUTO_IDLE_SCREEN}\n`; // hash changed -> changedSinceLastSample = true
    const pChanged = await client.agentList();
    expect(pChanged.agents[0]?.agent_status).toBe("working");

    // 5. Unchanged idle_prompt across >= 2 polls & >= 5s settle -> unsticks to idle!
    clockMs = BASE_NOW_MS + 28_000;
    const pUnchanged1 = await client.agentList();
    expect(pUnchanged1.agents[0]?.agent_status).toBe("working"); // sample 1 after change reset
    clockMs = BASE_NOW_MS + 33_000;
    const pSettled = await client.agentList();
    expect(pSettled.agents[0]?.agent_status).toBe("idle");
    expect(pSettled.agents[0]?.completion_seq).toBe(pSettled.agents[0]?.state_change_seq);
    expect(client.getHookStatusResolution()?.fallbackReasons.staleWorkingFallbackIdle).toBe(1);
    // Raw shadow metrics are NOT masked: hookWorkingScreenIdle was still observed!
    expect(client.getHookStatusComparison()?.disagreements.hookWorkingScreenIdle).toBeGreaterThan(0);

    // 6. Stale disk-backed PermissionRequest settles to idle (staleBlockedFallbackIdle), while live broker wait NEVER settles
    const permTs = clockMs + 1_000;
    await writeEventFile(hookEventsDir, `pane-1-${permTs}-perm-501-aaaa0002.json`, {
      v: 1,
      paneId: "%1",
      agent: "claude",
      event: "PermissionRequest",
      sessionId: SESSION_A,
      ts: permTs,
      pid: 501,
      ancestors: [501, 4100, 100],
      toolName: "Bash",
    });

    // Live broker permission active -> stays blocked even past grace + settle!
    clockMs = permTs + 500;
    const conn = makeFakeBrokerConnection();
    const admitted = broker.admit({
      connection: conn,
      paneId: "tmux:%1",
      sessionId: SESSION_A,
      toolName: "Bash",
      ancestors: [501, 4100],
      ts: permTs,
      waitMs: 60_000,
    });
    expect(admitted.admitted).toBe(true);
    clockMs = permTs + 12_000;
    expect((await client.agentList()).agents[0]?.agent_status).toBe("blocked");
    clockMs = permTs + 20_000;
    expect((await client.agentList()).agents[0]?.agent_status).toBe("blocked");

    // Once broker request disconnects/closes, only stale disk perm remains -> settles to idle after >= 2 polls + settle!
    conn.close();
    clockMs = permTs + 21_000;
    expect((await client.agentList()).agents[0]?.agent_status).toBe("blocked");
    clockMs = permTs + 26_000;
    const pBlockedSettled = await client.agentList();
    expect(pBlockedSettled.agents[0]?.agent_status).toBe("idle");
    expect(client.getHookStatusResolution()?.fallbackReasons.staleBlockedFallbackIdle).toBe(1);

    // Prune when pane disappears
    paneAlive = false;
    clockMs += 1_000;
    expect((await client.agentList()).agents).toEqual([]);
  });
});

describe("herdr-core stale hook settle integration (#395 item 4, #409)", () => {
  it("settles on post-hook status_ms > latestEventTs and older-herdr working/turn progression, while failing closed when proof is absent", async () => {
    let clockMs = BASE_NOW_MS;
    const sockPath = join(dir, "hc.sock");
    const server = await startFakeHcServer(sockPath);
    cleanups.push(() => server.close());

    const hcStateDir = join(dir, "hc-sessions");
    const hcEventsDir = join(dir, "hc-events");
    await writeHcSessionHook(
      { address: "t1", agent: "claude", kind: "id", value: SESSION_A, pid: 4200 },
      { hookStateDir: hcStateDir },
    );

    const hookTs1 = BASE_NOW_MS;
    await writeEventFile(hcEventsDir, `addr-t1-${hookTs1}-ev-600-bbbb0001.json`, {
      v: 1,
      address: "t1",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: hookTs1,
      pid: 600,
      ancestors: [600, 4200, 100],
    });

    let termState: Record<string, unknown> = {
      address: "t1",
      app: "claude",
      status: { state: "idle", app: "claude" },
      status_ms: hookTs1 - 500, // PRE-hook idle (herdr-core missed working)
      turn: 1,
      pid: 100,
      cwd: "/work",
      foreground: { pid: 4200, name: "claude", argv: ["claude"], cwd: "/work" },
      labels: {},
    };
    server.on("terminal.list", () => ({ terminals: [termState] }));

    const broker = new HookDecisionBroker({ defaultWaitMs: 60_000, now: () => clockMs });
    cleanups.push(() => broker.stop());

    const client = createHerdrCoreClient({
      socketPath: sockPath,
      hookStateDir: hcStateDir,
      hookEventsDir: hcEventsDir,
      home: dir,
      env: {},
      snapshotCacheTtlMs: 0,
      preferHookStatus: true,
      readProcessStartTimeMs: async () => PROC_START_MS,
      now: () => clockMs,
      getActiveHookPermission: (paneId, sessionId) => broker.getActivePermission(paneId, sessionId),
    });
    cleanups.push(() => client.dispose());

    // 1. Pre-hook status_ms <= hook.latestEventTs with no working/turn transition -> FAIL CLOSED (stays working forever!)
    clockMs = hookTs1 + 12_000;
    expect((await client.agentList()).agents[0]?.agent_status).toBe("working");
    clockMs = hookTs1 + 25_000;
    expect((await client.agentList()).agents[0]?.agent_status).toBe("working");

    // 2. Primary proof: status_ms advances > hook.latestEventTs (e.g. early Esc flipped working -> idle)
    termState = { ...termState, status_ms: hookTs1 + 2_000 };
    clockMs = hookTs1 + 26_000;
    expect((await client.agentList()).agents[0]?.agent_status).toBe("working"); // sample 1

    // Interrupted by status: null (unknown) -> resets streak!
    termState = { ...termState, status: null };
    clockMs = hookTs1 + 32_000;
    expect((await client.agentList()).agents[0]?.agent_status).toBe("working");

    // Interrupted by foreground_unknown -> resets streak!
    termState = { ...termState, status: { state: "idle", app: "claude" } };
    clockMs = hookTs1 + 33_000;
    expect((await client.agentList()).agents[0]?.agent_status).toBe("working"); // sample 1
    termState = { ...termState, foreground: null };
    clockMs = hookTs1 + 39_000;
    await client.agentList(); // foreground_unknown fallback -> clears settle state
    termState = { ...termState, foreground: { pid: 4200, name: "claude", argv: ["claude"], cwd: "/work" } };

    // Clean 2-poll settle across >= 5s -> unsticks to idle!
    clockMs = hookTs1 + 40_000;
    expect((await client.agentList()).agents[0]?.agent_status).toBe("working"); // sample 1
    clockMs = hookTs1 + 45_000;
    const settled1 = await client.agentList();
    expect(settled1.agents[0]?.agent_status).toBe("idle");
    expect(settled1.agents[0]?.completion_seq).toBe(settled1.agents[0]?.state_change_seq);
    expect(client.getHookStatusResolution()?.fallbackReasons.staleWorkingFallbackIdle).toBe(1);

    // 3. Secondary proof (older herdr-core with status_ms: null): working -> idle settles!
    const hookTs2 = clockMs + 1_000;
    await writeEventFile(hcEventsDir, `addr-t1-${hookTs2}-ev-601-bbbb0002.json`, {
      v: 1,
      address: "t1",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: hookTs2,
      pid: 601,
      ancestors: [601, 4200, 100],
    });
    termState = { ...termState, status: { state: "working", app: "claude" }, status_ms: null, turn: 2 };
    clockMs = hookTs2 + 2_000;
    expect((await client.agentList()).agents[0]?.agent_status).toBe("working");
    // Now herdr-core flips to idle (still status_ms: null)
    termState = { ...termState, status: { state: "idle", app: "claude" }, status_ms: null, turn: 2 };
    clockMs = hookTs2 + 5_000;
    expect((await client.agentList()).agents[0]?.agent_status).toBe("working"); // sample 1
    clockMs = hookTs2 + 10_000;
    const settled2 = await client.agentList();
    expect(settled2.agents[0]?.agent_status).toBe("idle");
    expect(client.getHookStatusResolution()?.fallbackReasons.staleWorkingFallbackIdle).toBe(2);

    // 4. Secondary proof (status_ms: null, turn incremented without observing working) -> settles!
    const hookTs3 = clockMs + 1_000;
    await writeEventFile(hcEventsDir, `addr-t1-${hookTs3}-ev-602-bbbb0003.json`, {
      v: 1,
      address: "t1",
      agent: "claude",
      event: "PostToolUseFailure",
      sessionId: SESSION_A,
      ts: hookTs3,
      pid: 602,
      ancestors: [602, 4200, 100],
    });
    termState = { ...termState, status: { state: "idle", app: "claude" }, status_ms: null, turn: 2 };
    clockMs = hookTs3 + 1_000;
    expect((await client.agentList()).agents[0]?.agent_status).toBe("working"); // initialTurn=2, no proof yet
    termState = { ...termState, status: { state: "idle", app: "claude" }, status_ms: null, turn: 3 };
    clockMs = hookTs3 + 5_000;
    expect((await client.agentList()).agents[0]?.agent_status).toBe("working"); // sample 1 with turn 3 > 2
    clockMs = hookTs3 + 10_000;
    const settled3 = await client.agentList();
    expect(settled3.agents[0]?.agent_status).toBe("idle");
    expect(client.getHookStatusResolution()?.fallbackReasons.staleWorkingFallbackIdle).toBe(3);

    // 5. Stale disk-backed PermissionRequest settles via status_ms > permTs, while live broker wait NEVER settles
    const permTs = clockMs + 1_000;
    await writeEventFile(hcEventsDir, `addr-t1-${permTs}-perm-603-bbbb0004.json`, {
      v: 1,
      address: "t1",
      agent: "claude",
      event: "PermissionRequest",
      sessionId: SESSION_A,
      ts: permTs,
      pid: 603,
      ancestors: [603, 4200, 100],
      toolName: "Bash",
    });
    termState = { ...termState, status: { state: "idle", app: "claude" }, status_ms: permTs + 500, turn: 3 };
    clockMs = permTs + 1_000;
    const conn = makeFakeBrokerConnection();
    const admitted = broker.admit({
      connection: conn,
      paneId: "hc:t1",
      sessionId: SESSION_A,
      toolName: "Bash",
      ancestors: [603, 4200],
      ts: permTs,
      waitMs: 60_000,
    });
    expect(admitted.admitted).toBe(true);
    clockMs = permTs + 12_000;
    expect((await client.agentList()).agents[0]?.agent_status).toBe("blocked");
    clockMs = permTs + 20_000;
    expect((await client.agentList()).agents[0]?.agent_status).toBe("blocked");

    conn.close();
    clockMs = permTs + 21_000;
    expect((await client.agentList()).agents[0]?.agent_status).toBe("blocked");
    clockMs = permTs + 26_000;
    const settledBlocked = await client.agentList();
    expect(settledBlocked.agents[0]?.agent_status).toBe("idle");
    expect(client.getHookStatusResolution()?.fallbackReasons.staleBlockedFallbackIdle).toBe(1);
  });
});
