import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createBackendRegistry,
  type MuxSettingsValues,
  type SettingsSource,
  type SettingsState,
} from "../server/backend-registry.js";
import { hashGuardedScreen } from "../server/backend/guarded-write.js";
import {
  HOOK_EVENT_MAX_FUTURE_SKEW_MS,
  HOOK_EVENT_TTL_MS,
  MAX_HOOK_EVENT_FILE_BYTES,
  listHookEventFilesDetailed,
  readValidatedHookEventsDetailed,
} from "../server/backend/hook-events.js";
import {
  DEFAULT_HOOK_STATUS_READ_TIMEOUT_MS,
  emptyHookStatusFallbackReasons,
  listHookEventFilesBounded,
  listHookEventFilesBoundedDetailed,
  readLocalPaneHookStatus,
  readLocalPaneHookStatusDetailed,
  resolveHookFirstStatus,
  resolveHookFirstStatusWithOutcome,
  UNKNOWN_HOOK_STATUS,
} from "../server/backend/hook-status.js";
import type { PaneProcessInfo } from "../server/backend/protocol.js";
import type { SubscriptionEventEnvelope } from "../server/backend/types.js";
import { HookDecisionBroker } from "../server/hook-decision-broker.js";
import type { HookDecisionConnection, HookDecisionReply } from "../server/hook-decision-server.js";
import { createHerdrCoreClient, type HerdrCoreClient } from "../server/herdr-core/client.js";
import { writeHcSessionHook } from "../server/herdr-core/session-resolve.js";
import { createRexClient, type RexClient, type RexExecFn, writeRexSessionHook } from "../server/rex/client.js";
import { applyRexBlockEvent, refreshRexBlockState } from "../server/rex/block-events.js";
import { RexBlockRegistry, RexTransport, resolveRexCoreConfig } from "../server/rex/core.js";
import { DisposeScope } from "../server/backend/dispose-scope.js";
import type { RexBlockInspectState } from "../server/rex/parse.js";
import { createTmuxClient, TMUX_FIELD_SEP, type TmuxClient, type TmuxExecFn } from "../server/tmux/client.js";
import { writeTmuxSessionHook } from "../server/tmux/hooks.js";
import { muxSettings } from "../shared/settings.js";

const SESSION_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SESSION_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const BASE_NOW_MS = 1_770_000_000_000;
const PROC_START_MS = BASE_NOW_MS - 60_000;

let dir: string;
const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "hook-first-status-"));
});

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    await fn?.();
  }
  await rm(dir, { recursive: true, force: true });
});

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

function makeShellProc(paneId: string, pid = 100): PaneProcessInfo {
  return {
    pane_id: paneId,
    shell_pid: pid,
    foreground_process_group_id: pid,
    tty: "/dev/ttys001",
    foreground_processes: [
      {
        pid,
        name: "zsh",
        argv0: "-zsh",
        argv: ["-zsh"],
        cmdline: "-zsh",
        cwd: "/work",
      },
    ],
  };
}

function makeSubscribableSettings(initial: MuxSettingsValues) {
  let current: SettingsState<MuxSettingsValues> = { status: "ready", revision: "1", values: initial };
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
  return {
    source,
    push(values: MuxSettingsValues, revision = "next") {
      current = { status: "ready", revision, values };
      listener?.(current);
    },
  };
}

// ---------------------------------------------------------------------------
// Minimal FakeHerdrCore Unix-socket server for offline herdr-core tests
// ---------------------------------------------------------------------------
class FakeHcServer {
  readonly socketPath: string;
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly subSockets: Socket[] = [];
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
            fake.calls.push({ method: req.method, params: req.params ?? {} });
            let result: unknown;
            if (req.method === "hello") {
              result = { generation: 1, version: "0.1.23", features: ["events", "status"] };
            } else if (req.method === "events.subscribe") {
              fake.subSockets.push(sock);
              const handler = fake.handlers.get("events.subscribe");
              result = handler ? handler(req.params ?? {}) : { seq: 1, terminals: [] };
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

  emitEvent(params: Record<string, unknown>): void {
    const payload = `${JSON.stringify({ jsonrpc: "2.0", method: "event", params })}\n`;
    for (const sock of this.subSockets) {
      if (!sock.destroyed) sock.write(payload);
    }
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

// ---------------------------------------------------------------------------
// 1. Shared neutral module `server/backend/hook-status.ts`
// ---------------------------------------------------------------------------
describe("server/backend/hook-status.ts", () => {
  it("resolveHookFirstStatus falls back on missing/unknown and overrides on valid hook status", () => {
    expect(resolveHookFirstStatus("working", undefined)).toBe("working");
    expect(resolveHookFirstStatus("working", null)).toBe("working");
    expect(resolveHookFirstStatus("working", UNKNOWN_HOOK_STATUS)).toBe("working");
    expect(
      resolveHookFirstStatus("idle", {
        status: "working",
        latestEvent: "UserPromptSubmit",
        latestEventTs: BASE_NOW_MS,
        hasData: true,
        activePermission: null,
      }),
    ).toBe("working");
    expect(
      resolveHookFirstStatus("working", {
        status: "blocked",
        latestEvent: "PermissionRequest",
        latestEventTs: BASE_NOW_MS,
        hasData: true,
        activePermission: null,
      }),
    ).toBe("blocked");
    expect(
      resolveHookFirstStatus("working", {
        status: "idle",
        latestEvent: "Stop",
        latestEventTs: BASE_NOW_MS,
        hasData: true,
        activePermission: null,
      }),
    ).toBe("idle");
    // Safety invariant: hook idle/working MUST NEVER downgrade a fallback "blocked" status
    expect(
      resolveHookFirstStatus("blocked", {
        status: "idle",
        latestEvent: "Stop",
        latestEventTs: BASE_NOW_MS,
        hasData: true,
        activePermission: null,
      }),
    ).toBe("blocked");
    expect(
      resolveHookFirstStatus("blocked", {
        status: "working",
        latestEvent: "UserPromptSubmit",
        latestEventTs: BASE_NOW_MS,
        hasData: true,
        activePermission: null,
      }),
    ).toBe("blocked");
  });

  it("listHookEventFilesBounded returns [] on timeout or error without stalling", async () => {
    const t0 = Date.now();
    const timedOut = await listHookEventFilesBounded(dir, 25, () => new Promise<string[]>(() => {}));
    expect(timedOut).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(400);

    const errored = await listHookEventFilesBounded(dir, 50, async () => {
      throw new Error("EIO");
    });
    expect(errored).toEqual([]);
  });

  it("enforces remote isolation, missing session/proc checks, timeout, and error fail-closed semantics", async () => {
    const hcEventsDir = join(dir, "hc-events");
    const rexEventsDir = join(dir, "rex-events");
    const tmuxEventsDir = join(dir, "tmux-events");

    await writeEventFile(hcEventsDir, `addr-t1-${BASE_NOW_MS - 100}-ev-500-11111111.json`, {
      v: 1,
      address: "t1",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 500,
      ancestors: [500, 4000],
    });
    await writeEventFile(rexEventsDir, `block-b1-${BASE_NOW_MS - 100}-ev-501-22222222.json`, {
      v: 1,
      blockId: "block:b1",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 501,
      ancestors: [501, 4000],
    });
    await writeEventFile(tmuxEventsDir, `pane-7-${BASE_NOW_MS - 100}-ev-502-33333333.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "PermissionRequest",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 502,
      ancestors: [502, 4000],
    });

    const startSpy = vi.fn(async () => PROC_START_MS);

    // Remote panes MUST immediately return UNKNOWN_HOOK_STATUS without touching local PIDs or disk
    const remoteHc = await readLocalPaneHookStatus({
      paneId: "hc:mac/t1",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      proc: makeClaudeProc("hc:mac/t1", 4000),
      eventsDir: hcEventsDir,
      readProcessStartTimeMs: startSpy,
      now: () => BASE_NOW_MS,
    });
    expect(remoteHc).toEqual(UNKNOWN_HOOK_STATUS);

    const remoteRex = await readLocalPaneHookStatus({
      paneId: "rex:mac/block:b1",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      proc: makeClaudeProc("rex:mac/block:b1", 4000),
      eventsDir: rexEventsDir,
      readProcessStartTimeMs: startSpy,
      now: () => BASE_NOW_MS,
    });
    expect(remoteRex).toEqual(UNKNOWN_HOOK_STATUS);
    expect(startSpy).not.toHaveBeenCalled();

    // Missing sessionId or foreground_unknown fail closed without calling startSpy
    expect(
      await readLocalPaneHookStatus({
        paneId: "tmux:%7",
        expectedAgent: "claude",
        expectedSessionId: "   ",
        proc: makeClaudeProc("tmux:%7", 4000),
        eventsDir: tmuxEventsDir,
        readProcessStartTimeMs: startSpy,
        now: () => BASE_NOW_MS,
      }),
    ).toEqual(UNKNOWN_HOOK_STATUS);
    expect(
      await readLocalPaneHookStatus({
        paneId: "tmux:%7",
        expectedAgent: "claude",
        expectedSessionId: SESSION_A,
        proc: { ...makeClaudeProc("tmux:%7", 4000), foreground_unknown: true },
        eventsDir: tmuxEventsDir,
        readProcessStartTimeMs: startSpy,
        now: () => BASE_NOW_MS,
      }),
    ).toEqual(UNKNOWN_HOOK_STATUS);
    expect(startSpy).not.toHaveBeenCalled();

    // Local valid pane succeeds
    const localTmux = await readLocalPaneHookStatus({
      paneId: "tmux:%7",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      proc: makeClaudeProc("tmux:%7", 4000),
      eventsDir: tmuxEventsDir,
      readProcessStartTimeMs: startSpy,
      now: () => BASE_NOW_MS,
    });
    expect(localTmux).toMatchObject({ status: "blocked", hasData: true, latestEvent: "PermissionRequest" });
    expect(startSpy).toHaveBeenCalledWith(4000);

    // Timeout returns UNKNOWN_HOOK_STATUS quickly and never leaks unhandled rejections
    expect(DEFAULT_HOOK_STATUS_READ_TIMEOUT_MS).toBe(500);
    const t0 = Date.now();
    const timedOut = await readLocalPaneHookStatus({
      paneId: "tmux:%7",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      proc: makeClaudeProc("tmux:%7", 4000),
      eventsDir: tmuxEventsDir,
      readProcessStartTimeMs: () => new Promise<number | null>(() => {}),
      now: () => BASE_NOW_MS,
      timeoutMs: 30,
    });
    expect(timedOut).toEqual(UNKNOWN_HOOK_STATUS);
    expect(Date.now() - t0).toBeLessThan(400);

    // Thrown error during read fails closed to UNKNOWN_HOOK_STATUS
    const errored = await readLocalPaneHookStatus({
      paneId: "tmux:%7",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      proc: makeClaudeProc("tmux:%7", 4000),
      eventsDir: tmuxEventsDir,
      readProcessStartTimeMs: async () => {
        throw new Error("boom");
      },
      now: () => BASE_NOW_MS,
    });
    expect(errored).toEqual(UNKNOWN_HOOK_STATUS);
  });

  it("listHookEventFilesDetailed and listHookEventFilesBoundedDetailed distinguish ok, ENOENT -> noEvents, non-ENOENT -> parseOrReadError, and timeout", async () => {
    const populatedDir = join(dir, "list-populated");
    await writeEventFile(populatedDir, `pane-7-${BASE_NOW_MS - 50}-ev-500-11111111.json`, "{}");

    const okListed = await listHookEventFilesDetailed(populatedDir);
    expect(okListed).toEqual({
      ok: true,
      entries: [`pane-7-${BASE_NOW_MS - 50}-ev-500-11111111.json`],
    });

    const missingListed = await listHookEventFilesDetailed(join(dir, "does-not-exist"));
    expect(missingListed).toEqual({ ok: false, reason: "noEvents" });

    // Passing a regular file path triggers ENOTDIR (non-ENOENT I/O error -> parseOrReadError)
    const fileAsDir = join(dir, "not-a-directory");
    await writeFile(fileAsDir, "x", { mode: 0o600 });
    const ioErrListed = await listHookEventFilesDetailed(fileAsDir);
    expect(ioErrListed).toEqual({ ok: false, reason: "parseOrReadError" });

    // Bounded detailed wrapper preserves ok, noEvents, parseOrReadError, and classifies hangs as timeout
    expect(await listHookEventFilesBoundedDetailed(populatedDir, 100)).toEqual(okListed);
    expect(await listHookEventFilesBoundedDetailed(join(dir, "does-not-exist"), 100)).toEqual({
      ok: false,
      reason: "noEvents",
    });
    expect(await listHookEventFilesBoundedDetailed(fileAsDir, 100)).toEqual({
      ok: false,
      reason: "parseOrReadError",
    });
    expect(
      await listHookEventFilesBoundedDetailed(populatedDir, 50, async () => {
        throw new Error("EACCES");
      }),
    ).toEqual({ ok: false, reason: "parseOrReadError" });
    expect(
      await listHookEventFilesBoundedDetailed(populatedDir, 50, () => {
        throw new Error("sync failure");
      }),
    ).toEqual({ ok: false, reason: "parseOrReadError" });

    const t0 = Date.now();
    const timedOut = await listHookEventFilesBoundedDetailed(populatedDir, 25, () => new Promise(() => {}));
    expect(timedOut).toEqual({ ok: false, reason: "timeout" });
    expect(Date.now() - t0).toBeLessThan(400);
  });

  it("readValidatedHookEventsDetailed and readLocalPaneHookStatusDetailed classify every fallback reason accurately", async () => {
    const startSpy = vi.fn(async () => PROC_START_MS);
    const baseDetailed = (eventsDir: string) => ({
      eventsDir,
      filePrefix: "pane-7",
      idField: "paneId",
      expectedId: "%7",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      livePids: new Set([4000]),
      agentRootPid: 4000,
      isLocal: true,
      readProcessStartTimeMs: startSpy,
      now: () => BASE_NOW_MS,
      pruneStaleFiles: false,
    });
    const baseLocal = (eventsDir: string) => ({
      paneId: "tmux:%7",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      proc: makeClaudeProc("tmux:%7", 4000),
      eventsDir,
      readProcessStartTimeMs: startSpy,
      now: () => BASE_NOW_MS,
      pruneStaleFiles: false,
    });

    // 1. noEvents (missing dir, empty dir, other-pane file only)
    const missingDir = join(dir, "r-missing");
    expect(await readValidatedHookEventsDetailed(baseDetailed(missingDir))).toEqual({
      events: [],
      emptyReason: "noEvents",
    });
    expect(await readLocalPaneHookStatusDetailed(baseLocal(missingDir))).toEqual({
      hook: UNKNOWN_HOOK_STATUS,
      fallbackReason: "noEvents",
    });
    const emptyDir = join(dir, "r-empty");
    await mkdir(emptyDir, { recursive: true, mode: 0o700 });
    await writeEventFile(emptyDir, `pane-99-${BASE_NOW_MS - 100}-ev-500-11111111.json`, {
      v: 1,
      paneId: "%99",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 500,
      ancestors: [500, 4000],
    });
    expect(await readValidatedHookEventsDetailed(baseDetailed(emptyDir))).toEqual({
      events: [],
      emptyReason: "noEvents",
    });

    // 2. expired: filename TTL, JSON ts TTL, and future skew
    const expFilenameDir = join(dir, "r-exp-file");
    const oldFileTs = BASE_NOW_MS - HOOK_EVENT_TTL_MS - 1_000;
    await writeEventFile(expFilenameDir, `pane-7-${oldFileTs}-ev-500-11111111.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: oldFileTs,
      pid: 500,
      ancestors: [500, 4000],
    });
    expect((await readValidatedHookEventsDetailed(baseDetailed(expFilenameDir))).emptyReason).toBe("expired");
    expect((await readLocalPaneHookStatusDetailed(baseLocal(expFilenameDir))).fallbackReason).toBe("expired");

    const expJsonDir = join(dir, "r-exp-json");
    await writeEventFile(expJsonDir, `pane-7-${BASE_NOW_MS - 100}-ev-500-11111112.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - HOOK_EVENT_TTL_MS - 1_000,
      pid: 500,
      ancestors: [500, 4000],
    });
    expect((await readValidatedHookEventsDetailed(baseDetailed(expJsonDir))).emptyReason).toBe("expired");

    const futureSkewDir = join(dir, "r-future-skew");
    await writeEventFile(futureSkewDir, `pane-7-${BASE_NOW_MS - 100}-ev-500-11111113.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS + HOOK_EVENT_MAX_FUTURE_SKEW_MS + 1_000,
      pid: 500,
      ancestors: [500, 4000],
    });
    expect((await readValidatedHookEventsDetailed(baseDetailed(futureSkewDir))).emptyReason).toBe("expired");

    // 3. sessionMismatch
    const sessDir = join(dir, "r-sess");
    await writeEventFile(sessDir, `pane-7-${BASE_NOW_MS - 100}-ev-500-11111114.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_B,
      ts: BASE_NOW_MS - 100,
      pid: 500,
      ancestors: [500, 4000],
    });
    expect((await readValidatedHookEventsDetailed(baseDetailed(sessDir))).emptyReason).toBe("sessionMismatch");
    expect((await readLocalPaneHookStatusDetailed(baseLocal(sessDir))).fallbackReason).toBe("sessionMismatch");

    // 4. ancestorsMismatch: missing ancestors AND PID mismatch
    const missingAncDir = join(dir, "r-anc-missing");
    await writeEventFile(missingAncDir, `pane-7-${BASE_NOW_MS - 100}-ev-500-11111115.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 500,
    });
    expect((await readValidatedHookEventsDetailed(baseDetailed(missingAncDir))).emptyReason).toBe("ancestorsMismatch");

    const wrongAncDir = join(dir, "r-anc-wrong");
    await writeEventFile(wrongAncDir, `pane-7-${BASE_NOW_MS - 100}-ev-500-11111116.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 500,
      ancestors: [500, 9999],
    });
    expect((await readValidatedHookEventsDetailed(baseDetailed(wrongAncDir))).emptyReason).toBe("ancestorsMismatch");
    expect((await readLocalPaneHookStatusDetailed(baseLocal(wrongAncDir))).fallbackReason).toBe("ancestorsMismatch");

    // 5. processStartMismatch: ts <= startMs AND startMs === null
    const startDir = join(dir, "r-start");
    await writeEventFile(startDir, `pane-7-${PROC_START_MS}-ev-500-11111117.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: PROC_START_MS,
      pid: 500,
      ancestors: [500, 4000],
    });
    expect((await readValidatedHookEventsDetailed(baseDetailed(startDir))).emptyReason).toBe("processStartMismatch");
    expect((await readLocalPaneHookStatusDetailed(baseLocal(startDir))).fallbackReason).toBe("processStartMismatch");

    const nullStartDir = join(dir, "r-start-null");
    await writeEventFile(nullStartDir, `pane-7-${BASE_NOW_MS - 100}-ev-500-11111118.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 500,
      ancestors: [500, 4000],
    });
    expect(
      (
        await readValidatedHookEventsDetailed({
          ...baseDetailed(nullStartDir),
          readProcessStartTimeMs: async () => null,
        })
      ).emptyReason,
    ).toBe("processStartMismatch");

    // 6. idOrAgentMismatch: paneId mismatch, agent mismatch, unrecognized paneId
    const idMismatchDir = join(dir, "r-id-mismatch");
    await writeEventFile(idMismatchDir, `pane-7-${BASE_NOW_MS - 100}-ev-500-11111119.json`, {
      v: 1,
      paneId: "%8",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 500,
      ancestors: [500, 4000],
    });
    expect((await readValidatedHookEventsDetailed(baseDetailed(idMismatchDir))).emptyReason).toBe("idOrAgentMismatch");

    const agentMismatchDir = join(dir, "r-agent-mismatch");
    await writeEventFile(agentMismatchDir, `pane-7-${BASE_NOW_MS - 100}-ev-500-1111111a.json`, {
      v: 1,
      paneId: "%7",
      agent: "codex",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 500,
      ancestors: [500, 4000],
    });
    expect((await readValidatedHookEventsDetailed(baseDetailed(agentMismatchDir))).emptyReason).toBe("idOrAgentMismatch");
    expect(
      (await readLocalPaneHookStatusDetailed({ ...baseLocal(agentMismatchDir), paneId: "invalid-pane" })).fallbackReason,
    ).toBe("idOrAgentMismatch");
    expect(
      (await readLocalPaneHookStatusDetailed({ ...baseLocal(agentMismatchDir), expectedAgent: "" })).fallbackReason,
    ).toBe("idOrAgentMismatch");

    // 7. parseOrReadError: corrupt JSON, invalid schema (bad v / bad event), oversized file
    const corruptDir = join(dir, "r-corrupt");
    await writeEventFile(corruptDir, `pane-7-${BASE_NOW_MS - 100}-ev-500-1111111b.json`, "{corrupt");
    expect((await readValidatedHookEventsDetailed(baseDetailed(corruptDir))).emptyReason).toBe("parseOrReadError");

    const badSchemaDir = join(dir, "r-bad-schema");
    await writeEventFile(badSchemaDir, `pane-7-${BASE_NOW_MS - 100}-ev-500-1111111c.json`, {
      v: 2,
      paneId: "%7",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 500,
      ancestors: [500, 4000],
    });
    expect((await readValidatedHookEventsDetailed(baseDetailed(badSchemaDir))).emptyReason).toBe("parseOrReadError");

    const badEventDir = join(dir, "r-bad-event");
    await writeEventFile(badEventDir, `pane-7-${BASE_NOW_MS - 100}-ev-500-1111111d.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "NotARealEvent",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 500,
      ancestors: [500, 4000],
    });
    expect((await readValidatedHookEventsDetailed(baseDetailed(badEventDir))).emptyReason).toBe("parseOrReadError");

    const oversizedDir = join(dir, "r-oversized");
    await writeEventFile(
      oversizedDir,
      `pane-7-${BASE_NOW_MS - 100}-ev-500-1111111e.json`,
      " ".repeat(MAX_HOOK_EVENT_FILE_BYTES + 128),
    );
    expect((await readValidatedHookEventsDetailed(baseDetailed(oversizedDir))).emptyReason).toBe("parseOrReadError");
    expect(
      (
        await readLocalPaneHookStatusDetailed({
          ...baseLocal(oversizedDir),
          dirListing: { ok: false, reason: "parseOrReadError" },
        })
      ).fallbackReason,
    ).toBe("parseOrReadError");

    // 8. timeout (via read timeout and via dirListing timeout)
    expect(
      (
        await readLocalPaneHookStatusDetailed({
          ...baseLocal(nullStartDir),
          readProcessStartTimeMs: () => new Promise<number | null>(() => {}),
          timeoutMs: 25,
        })
      ).fallbackReason,
    ).toBe("timeout");
    expect(
      (
        await readLocalPaneHookStatusDetailed({
          ...baseLocal(nullStartDir),
          dirListing: { ok: false, reason: "timeout" },
        })
      ).fallbackReason,
    ).toBe("timeout");

    // 9. missingSessionId
    expect(
      (await readValidatedHookEventsDetailed({ ...baseDetailed(nullStartDir), expectedSessionId: "   " })).emptyReason,
    ).toBe("missingSessionId");
    expect(
      (await readLocalPaneHookStatusDetailed({ ...baseLocal(nullStartDir), expectedSessionId: null })).fallbackReason,
    ).toBe("missingSessionId");

    // 10. foregroundUnknown
    expect(
      (await readValidatedHookEventsDetailed({ ...baseDetailed(nullStartDir), livePids: new Set() })).emptyReason,
    ).toBe("foregroundUnknown");
    expect(
      (
        await readLocalPaneHookStatusDetailed({
          ...baseLocal(nullStartDir),
          proc: { ...makeClaudeProc("tmux:%7", 4000), foreground_unknown: true },
        })
      ).fallbackReason,
    ).toBe("foregroundUnknown");
    expect(
      (await readLocalPaneHookStatusDetailed({ ...baseLocal(nullStartDir), proc: null })).fallbackReason,
    ).toBe("foregroundUnknown");

    // 11. remotePane (never touches local disk or PIDs)
    const remoteStartSpy = vi.fn(async () => PROC_START_MS);
    expect(
      (
        await readValidatedHookEventsDetailed({
          ...baseDetailed(nullStartDir),
          isLocal: false,
          readProcessStartTimeMs: remoteStartSpy,
        })
      ).emptyReason,
    ).toBe("remotePane");
    expect(
      (
        await readLocalPaneHookStatusDetailed({
          ...baseLocal(nullStartDir),
          paneId: "hc:mac/t1",
          readProcessStartTimeMs: remoteStartSpy,
        })
      ).fallbackReason,
    ).toBe("remotePane");
    expect(remoteStartSpy).not.toHaveBeenCalled();

    // 12. derivedUnknown (valid subagent-only event yields main status "unknown")
    const subagentDir = join(dir, "r-subagent");
    await writeEventFile(subagentDir, `pane-7-${BASE_NOW_MS - 100}-ev-500-1111111f.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "Stop",
      agentId: "subagent-1",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 500,
      ancestors: [500, 4000],
    });
    const subRes = await readLocalPaneHookStatusDetailed(baseLocal(subagentDir));
    expect(subRes.hook.status).toBe("unknown");
    expect(subRes.hook.hasData).toBe(false);
    expect(subRes.fallbackReason).toBe("derivedUnknown");
  });

  it("readValidatedHookEventsDetailed breaks multi-candidate rejection ties by newest fileTs, then furthest validation stage", async () => {
    const baseOpts = (eventsDir: string) => ({
      eventsDir,
      filePrefix: "pane-7",
      idField: "paneId",
      expectedId: "%7",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      livePids: new Set([4000]),
      agentRootPid: 4000,
      isLocal: true,
      readProcessStartTimeMs: async () => PROC_START_MS,
      now: () => BASE_NOW_MS,
      pruneStaleFiles: false,
    });

    // Newer fileTs wins even when older file reached a deeper validation stage (processStartMismatch vs parseOrReadError)
    const newerWinsDir = join(dir, "tie-newer");
    await writeEventFile(newerWinsDir, `pane-7-${PROC_START_MS}-ev-500-aaaa0001.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: PROC_START_MS,
      pid: 500,
      ancestors: [500, 4000],
    });
    await writeEventFile(newerWinsDir, `pane-7-${BASE_NOW_MS - 100}-ev-501-aaaa0002.json`, "{corrupt");
    expect((await readValidatedHookEventsDetailed(baseOpts(newerWinsDir))).emptyReason).toBe("parseOrReadError");

    // Equal fileTs picks the furthest validation stage regardless of order:
    // parseOrReadError (1) < idOrAgentMismatch (2) < sessionMismatch (3) < expired (4) < ancestorsMismatch (5) < processStartMismatch (6)
    const equalTsDir = join(dir, "tie-stage");
    const ts = BASE_NOW_MS - 100;
    const fParse = `pane-7-${ts}-ev-500-00000001.json`;
    const fId = `pane-7-${ts}-ev-501-00000002.json`;
    const fSession = `pane-7-${ts}-ev-502-00000003.json`;
    const fAncestors = `pane-7-${ts}-ev-503-00000004.json`;
    const fStart = `pane-7-${ts}-ev-504-00000005.json`;

    await writeEventFile(equalTsDir, fParse, "{bad");
    await writeEventFile(equalTsDir, fId, {
      v: 1,
      paneId: "%9",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts,
      pid: 501,
      ancestors: [501, 4000],
    });
    await writeEventFile(equalTsDir, fSession, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_B,
      ts,
      pid: 502,
      ancestors: [502, 4000],
    });
    await writeEventFile(equalTsDir, fAncestors, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts,
      pid: 503,
      ancestors: [503, 9999],
    });
    await writeEventFile(equalTsDir, fStart, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: PROC_START_MS,
      pid: 504,
      ancestors: [504, 4000],
    });

    // Forward & reverse listing order both select processStartMismatch (stage 6)
    expect(
      (await readValidatedHookEventsDetailed({ ...baseOpts(equalTsDir), dirEntries: [fParse, fId, fSession, fAncestors, fStart] }))
        .emptyReason,
    ).toBe("processStartMismatch");
    expect(
      (await readValidatedHookEventsDetailed({ ...baseOpts(equalTsDir), dirEntries: [fStart, fAncestors, fSession, fId, fParse] }))
        .emptyReason,
    ).toBe("processStartMismatch");
    // Without fStart, ancestorsMismatch (stage 5) beats sessionMismatch (3), idOrAgentMismatch (2), parseOrReadError (1)
    expect(
      (await readValidatedHookEventsDetailed({ ...baseOpts(equalTsDir), dirEntries: [fParse, fId, fSession, fAncestors] }))
        .emptyReason,
    ).toBe("ancestorsMismatch");
    // Without fAncestors, sessionMismatch (3) beats idOrAgentMismatch (2) and parseOrReadError (1)
    expect(
      (await readValidatedHookEventsDetailed({ ...baseOpts(equalTsDir), dirEntries: [fSession, fId, fParse] })).emptyReason,
    ).toBe("sessionMismatch");
  });

  it("resolveHookFirstStatusWithOutcome classifies fallbackBlockedGuard, blocked hook hit, and preserved fallback reasons", () => {
    const hookIdle = {
      hook: { status: "idle" as const, latestEvent: "Stop" as const, latestEventTs: BASE_NOW_MS, hasData: true, activePermission: null },
      fallbackReason: null,
    };
    const hookWorking = {
      hook: { status: "working" as const, latestEvent: "UserPromptSubmit" as const, latestEventTs: BASE_NOW_MS, hasData: true, activePermission: null },
      fallbackReason: null,
    };
    const hookBlocked = {
      hook: { status: "blocked" as const, latestEvent: "PermissionRequest" as const, latestEventTs: BASE_NOW_MS, hasData: true, activePermission: null },
      fallbackReason: null,
    };

    // Fallback blocked + hook idle/working -> fallbackBlockedGuard
    expect(resolveHookFirstStatusWithOutcome("blocked", hookIdle)).toEqual({
      status: "blocked",
      source: "fallback",
      fallbackReason: "fallbackBlockedGuard",
    });
    expect(resolveHookFirstStatusWithOutcome("blocked", hookWorking)).toEqual({
      status: "blocked",
      source: "fallback",
      fallbackReason: "fallbackBlockedGuard",
    });

    // Fallback blocked + hook ALSO blocked -> hook hit
    expect(resolveHookFirstStatusWithOutcome("blocked", hookBlocked)).toEqual({
      status: "blocked",
      source: "hook",
      fallbackReason: null,
    });

    // Fallback blocked + hook unavailable -> preserves exact fallbackReason
    expect(
      resolveHookFirstStatusWithOutcome("blocked", { hook: UNKNOWN_HOOK_STATUS, fallbackReason: "expired" }),
    ).toEqual({
      status: "blocked",
      source: "fallback",
      fallbackReason: "expired",
    });
    expect(
      resolveHookFirstStatusWithOutcome("blocked", { hook: UNKNOWN_HOOK_STATUS, fallbackReason: "noEvents" }),
    ).toEqual({
      status: "blocked",
      source: "fallback",
      fallbackReason: "noEvents",
    });
    expect(resolveHookFirstStatusWithOutcome("blocked", undefined)).toEqual({
      status: "blocked",
      source: "fallback",
      fallbackReason: "noEvents",
    });

    // Non-blocked fallback: hook hit vs preserved fallback reason
    expect(resolveHookFirstStatusWithOutcome("idle", hookWorking)).toEqual({
      status: "working",
      source: "hook",
      fallbackReason: null,
    });
    expect(
      resolveHookFirstStatusWithOutcome("working", { hook: UNKNOWN_HOOK_STATUS, fallbackReason: "timeout" }),
    ).toEqual({
      status: "working",
      source: "fallback",
      fallbackReason: "timeout",
    });
  });
});

// ---------------------------------------------------------------------------
// 2. tmux backend
// ---------------------------------------------------------------------------
describe("tmux hook-first status (Phase 2b)", () => {
  function makeTmuxHarness(opts: {
    preferHookStatus?: boolean | (() => boolean);
    hookStatusTimeoutMs?: number;
    readProcessStartTimeMs?: (pid: number) => Promise<number | null>;
    now?: () => number;
    snapshotCacheTtlMs?: number;
  }) {
    const stateDir = join(dir, "tmux-sessions");
    const eventsDir = join(dir, "tmux-events");
    let screenText = "❯ \n? for shortcuts\n";
    let paneCommand = "claude";
    let liveProc: PaneProcessInfo = makeClaudeProc("tmux:%7", 4200);
    const sendCalls: string[][] = [];

    const execTmux: TmuxExecFn = async (args) => {
      if (args[0] === "list-panes") {
        const line = [
          "%7",
          "$1",
          "dev",
          "@1",
          "code",
          "0",
          "1",
          "/work",
          "100",
          "/dev/ttys001",
          paneCommand,
          "0",
          "0",
          "0",
          "120",
          "40",
          "claude-dev",
        ].join(TMUX_FIELD_SEP);
        return { stdout: `${line}\n`, stderr: "" };
      }
      if (args[0] === "capture-pane") {
        return { stdout: screenText, stderr: "" };
      }
      if (args[0] === "send-keys" || args[0] === "paste-buffer" || args[0] === "set-buffer") {
        sendCalls.push([...args]);
        return { stdout: "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };

    const client = createTmuxClient({
      execTmux,
      inspectProcess: async () => liveProc,
      hookStore: { stateDir, eventsDir, home: dir, env: {} },
      readProcessStartTimeMs: opts.readProcessStartTimeMs ?? (async () => PROC_START_MS),
      preferHookStatus: opts.preferHookStatus,
      hookStatusTimeoutMs: opts.hookStatusTimeoutMs,
      snapshotCacheTtlMs: opts.snapshotCacheTtlMs ?? 0,
      now: opts.now ?? (() => BASE_NOW_MS),
      promptEnterDelayMs: 0,
    });
    cleanups.push(() => client.dispose());

    return {
      client,
      stateDir,
      eventsDir,
      sendCalls,
      setScreen(text: string) {
        screenText = text;
      },
      setPaneCommand(cmd: string) {
        paneCommand = cmd;
      },
      setProc(proc: PaneProcessInfo) {
        liveProc = proc;
      },
    };
  }

  it("keeps 100% identical screen-based status when preferHookStatus is false/omitted", async () => {
    const h = makeTmuxHarness({});
    await writeTmuxSessionHook(
      { paneId: "%7", agent: "claude", kind: "id", value: SESSION_A, pid: 4200 },
      { stateDir: h.stateDir },
    );
    await writeEventFile(h.eventsDir, `pane-7-${BASE_NOW_MS - 500}-ev-600-aaaa0001.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 500,
      pid: 600,
      ancestors: [600, 4200],
    });

    const snap = await h.client.snapshotState({}, true);
    expect(snap.agents[0]).toMatchObject({ agent_status: "idle", interactive_ready: true });
    const got = await h.client.agentGet("tmux:%7");
    expect(got.agent.agent_status).toBe("idle");
    const paneOnly = await h.client.agentList({}, "tmux:%7", true);
    expect(paneOnly.agents[0]?.agent_status).toBe("idle");
    expect(h.client.getHookStatusResolution()).toBeNull();
  });

  it("overrides screen status across snapshotState/agentGet/getPaneAgent, advances monotonic seqs, and preserves accurate shadow comparison when preferHookStatus is true", async () => {
    let clock = BASE_NOW_MS;
    const h = makeTmuxHarness({ preferHookStatus: true, now: () => clock });
    await writeTmuxSessionHook(
      { paneId: "%7", agent: "claude", kind: "id", value: SESSION_A, pid: 4200 },
      { stateDir: h.stateDir },
    );
    // Screen stays idle throughout, while hooks drive working -> blocked -> idle
    h.setScreen("❯ \n? for shortcuts\n");

    await writeEventFile(h.eventsDir, `pane-7-${clock - 500}-ev-600-aaaa0001.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: clock - 500,
      pid: 600,
      ancestors: [600, 4200],
    });

    const snap1 = await h.client.snapshotState({}, true);
    expect(snap1.agents[0]).toMatchObject({
      agent_status: "working",
      interactive_ready: false,
      state_change_seq: 1,
      completion_seq: null,
    });
    expect((await h.client.agentGet("tmux:%7")).agent.agent_status).toBe("working");
    expect((await h.client.agentList({}, "tmux:%7", true)).agents[0]?.agent_status).toBe("working");

    // Second snapshot 2s later: shadow comparator MUST compare hook ("working") vs screenStatus ("idle"), NOT overridden state.status!
    clock += 2000;
    const snap2 = await h.client.snapshotState({}, true);
    expect(snap2.agents[0]?.agent_status).toBe("working");
    const shadow = h.client.getHookStatusComparison();
    expect(shadow).not.toBeNull();
    expect(shadow?.disagreements.hookWorkingScreenIdle).toBe(1);
    expect(shadow?.agreements).toBe(0);

    // PermissionRequest -> blocked
    clock += 1000;
    await writeEventFile(h.eventsDir, `pane-7-${clock - 100}-perm-601-aaaa0002.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "PermissionRequest",
      sessionId: SESSION_A,
      ts: clock - 100,
      pid: 601,
      ancestors: [601, 4200],
      toolName: "Bash",
    });
    const snap3 = await h.client.snapshotState({}, true);
    expect(snap3.agents[0]).toMatchObject({
      agent_status: "blocked",
      interactive_ready: false,
      state_change_seq: 2,
      completion_seq: null,
    });

    // Stop -> idle: state_change_seq & completion_seq advance monotonically
    clock += 1000;
    await writeEventFile(h.eventsDir, `pane-7-${clock - 50}-ev-602-aaaa0003.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: clock - 50,
      pid: 602,
      ancestors: [602, 4200],
    });
    const snap4 = await h.client.snapshotState({}, true);
    expect(snap4.agents[0]).toMatchObject({
      agent_status: "idle",
      interactive_ready: true,
      state_change_seq: 3,
      completion_seq: 3,
    });
  });

  it("falls back to screen status on missing, expired, ancestors/session/start-time mismatch, corrupt JSON, and read timeout", async () => {
    const cases: Array<{
      name: string;
      setup: (eventsDir: string) => Promise<void>;
      readStartTime?: (pid: number) => Promise<number | null>;
      timeoutMs?: number;
    }> = [
      { name: "missing file", setup: async () => {} },
      {
        name: "expired event",
        setup: async (eventsDir) => {
          const oldTs = BASE_NOW_MS - HOOK_EVENT_TTL_MS - 5_000;
          await writeEventFile(eventsDir, `pane-7-${oldTs}-ev-600-bbbb0001.json`, {
            v: 1,
            paneId: "%7",
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: oldTs,
            pid: 600,
            ancestors: [600, 4200],
          });
        },
      },
      {
        name: "ancestors mismatch",
        setup: async (eventsDir) => {
          await writeEventFile(eventsDir, `pane-7-${BASE_NOW_MS - 100}-ev-600-bbbb0002.json`, {
            v: 1,
            paneId: "%7",
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: BASE_NOW_MS - 100,
            pid: 600,
            ancestors: [600, 9999],
          });
        },
      },
      {
        name: "sessionId mismatch",
        setup: async (eventsDir) => {
          await writeEventFile(eventsDir, `pane-7-${BASE_NOW_MS - 100}-ev-600-bbbb0003.json`, {
            v: 1,
            paneId: "%7",
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_B,
            ts: BASE_NOW_MS - 100,
            pid: 600,
            ancestors: [600, 4200],
          });
        },
      },
      {
        name: "ts <= processStartMs",
        setup: async (eventsDir) => {
          await writeEventFile(eventsDir, `pane-7-${PROC_START_MS}-ev-600-bbbb0004.json`, {
            v: 1,
            paneId: "%7",
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: PROC_START_MS,
            pid: 600,
            ancestors: [600, 4200],
          });
        },
      },
      {
        name: "corrupt JSON",
        setup: async (eventsDir) => {
          await writeEventFile(eventsDir, `pane-7-${BASE_NOW_MS - 100}-ev-600-bbbb0005.json`, "{not valid json");
        },
      },
      {
        name: "read timeout",
        setup: async (eventsDir) => {
          await writeEventFile(eventsDir, `pane-7-${BASE_NOW_MS - 100}-ev-600-bbbb0006.json`, {
            v: 1,
            paneId: "%7",
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: BASE_NOW_MS - 100,
            pid: 600,
            ancestors: [600, 4200],
          });
        },
        readStartTime: () => new Promise<number | null>(() => {}),
        timeoutMs: 25,
      },
    ];

    for (const tc of cases) {
      const subDir = await mkdtemp(join(dir, "tmux-fb-"));
      const stateDir = join(subDir, "sessions");
      const eventsDir = join(subDir, "events");
      await writeTmuxSessionHook(
        { paneId: "%7", agent: "claude", kind: "id", value: SESSION_A, pid: 4200 },
        { stateDir },
      );
      await tc.setup(eventsDir);
      const client = createTmuxClient({
        execTmux: async (args) => {
          if (args[0] === "list-panes") {
            return {
              stdout:
                ["%7", "$1", "dev", "@1", "code", "0", "1", "/work", "100", "/dev/ttys001", "claude", "0", "0", "0", "120", "40", "claude-dev"].join(
                  TMUX_FIELD_SEP,
                ) + "\n",
              stderr: "",
            };
          }
          if (args[0] === "capture-pane") {
            return { stdout: "⠋ Working...\nesc to interrupt\n", stderr: "" };
          }
          return { stdout: "", stderr: "" };
        },
        inspectProcess: async () => makeClaudeProc("tmux:%7", 4200),
        hookStore: { stateDir, eventsDir, home: subDir, env: {} },
        readProcessStartTimeMs: tc.readStartTime ?? (async () => PROC_START_MS),
        preferHookStatus: true,
        hookStatusTimeoutMs: tc.timeoutMs,
        snapshotCacheTtlMs: 0,
        now: () => BASE_NOW_MS,
      });
      try {
        const snap = await client.snapshotState({}, true);
        expect(snap.agents[0]?.agent_status, `fallback case: ${tc.name}`).toBe("working");
      } finally {
        client.dispose();
      }
    }
  });

  it("never bypasses tmux pre-write guards (expected_pid, bare shell, live blocked screen, guarded_send_keys hash) even when hook says idle", async () => {
    const h = makeTmuxHarness({ preferHookStatus: true });
    await writeTmuxSessionHook(
      { paneId: "%7", agent: "claude", kind: "id", value: SESSION_A, pid: 4200 },
      { stateDir: h.stateDir },
    );
    await writeEventFile(h.eventsDir, `pane-7-${BASE_NOW_MS - 100}-ev-600-cccc0001.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 600,
      ancestors: [600, 4200],
    });

    // 1. Review-2b repro: visible blocked approval dialog + hook Stop + live capture-pane fails during agentPrompt
    // -> fallback "blocked" MUST NOT be downgraded to "idle", and agentPrompt MUST reject agent_blocked with 0 keys sent
    let captureCount = 0;
    const reproSendCalls: string[][] = [];
    const reproClient = createTmuxClient({
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          return {
            stdout:
              ["%7", "$1", "dev", "@1", "code", "0", "1", "/work", "100", "/dev/ttys001", "claude", "0", "0", "0", "120", "40", "claude-dev"].join(
                TMUX_FIELD_SEP,
              ) + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") {
          captureCount += 1;
          if (captureCount === 1) {
            return { stdout: "Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel\n", stderr: "" };
          }
          throw new Error("simulated capture-pane failure during live pre-write re-check");
        }
        if (args[0] === "send-keys" || args[0] === "paste-buffer" || args[0] === "set-buffer") {
          reproSendCalls.push([...args]);
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async () => makeClaudeProc("tmux:%7", 4200),
      hookStore: { stateDir: h.stateDir, eventsDir: h.eventsDir, home: dir, env: {} },
      readProcessStartTimeMs: async () => PROC_START_MS,
      preferHookStatus: true,
      snapshotCacheTtlMs: 0,
      now: () => BASE_NOW_MS,
      promptEnterDelayMs: 0,
    });
    cleanups.push(() => reproClient.dispose());
    await expect(reproClient.agentPrompt({ target: "tmux:%7", text: "hi", expectedPid: 4200 })).rejects.toMatchObject({
      code: "agent_blocked",
    });
    expect(reproSendCalls).toHaveLength(0);

    // 1b. Screen shows blocked dialog while hook says Stop -> agentGet stays "blocked" (never downgraded)
    h.setScreen("Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel\n");
    expect((await h.client.agentGet("tmux:%7")).agent.agent_status).toBe("blocked");
    await expect(h.client.agentPrompt({ target: "tmux:%7", text: "hi", expectedPid: 4200 })).rejects.toMatchObject({
      code: "agent_blocked",
    });
    expect(h.sendCalls).toHaveLength(0);

    // 2. expected_pid mismatch -> MUST refuse process_changed with 0 keys sent
    h.setScreen("❯ \n? for shortcuts\n");
    await expect(h.client.agentPrompt({ target: "tmux:%7", text: "hi", expectedPid: 9999 })).rejects.toMatchObject({
      code: "process_changed",
    });
    expect(h.sendCalls).toHaveLength(0);

    // 3. Bare shell foreground -> MUST refuse with 0 keys sent
    h.setPaneCommand("zsh");
    h.setProc(makeShellProc("tmux:%7", 100));
    await expect(h.client.agentPrompt({ target: "tmux:%7", text: "hi" })).rejects.toMatchObject({
      code: "agent_not_found",
    });
    expect(h.sendCalls).toHaveLength(0);

    // 4. guarded_send_keys with stale screen hash -> MUST reject with 0 keys sent
    h.setPaneCommand("claude");
    h.setProc(makeClaudeProc("tmux:%7", 4200));
    const wrongHash = hashGuardedScreen("some completely different screen");
    const guarded = await h.client.guardedSendKeys("tmux:%7", wrongHash, ["Enter"], { expectedPid: 4200 });
    expect(guarded).toMatchObject({ type: "rejected", code: "screen_changed" });
    expect(h.sendCalls).toHaveLength(0);
  });

  it("records hookHit and every fallbackReason (including fallbackBlockedGuard and stalePane) in tmux getHookStatusResolution() only when preferHookStatus is true", async () => {
    // 1. Flag off -> null (0 counts)
    const off = makeTmuxHarness({ preferHookStatus: false });
    await off.client.snapshotState({}, true);
    expect(off.client.getHookStatusResolution()).toBeNull();

    // 2. Flag on -> hookHit + fallbackBlockedGuard + stalePane (preservedUnknown)
    const h = makeTmuxHarness({ preferHookStatus: true });
    await writeTmuxSessionHook(
      { paneId: "%7", agent: "claude", kind: "id", value: SESSION_A, pid: 4200 },
      { stateDir: h.stateDir },
    );
    await writeEventFile(h.eventsDir, `pane-7-${BASE_NOW_MS - 100}-ev-600-f1110001.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 600,
      ancestors: [600, 4200],
    });
    // Poll 1: screen idle + valid hook Stop -> hookHit
    await h.client.snapshotState({}, true);
    // Poll 2: screen blocked + valid hook Stop -> fallbackBlockedGuard
    h.setScreen("Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel\n");
    await h.client.snapshotState({}, true);
    // Poll 3: transient foreground_unknown with non-shell non-agent wrapper ("node") -> preservedUnknown -> stalePane
    h.setPaneCommand("node");
    h.setProc({
      pane_id: "tmux:%7",
      shell_pid: 100,
      foreground_process_group_id: null,
      tty: "/dev/ttys001",
      foreground_processes: [],
      foreground_unknown: true,
      foreground_command_hint: "node",
    });
    await h.client.snapshotState({}, true);

    expect(h.client.getHookStatusResolution()).toEqual({
      total: 3,
      hookHit: 1,
      fallback: 2,
      fallbackReasons: {
        ...emptyHookStatusFallbackReasons(),
        fallbackBlockedGuard: 1,
        stalePane: 1,
      },
    });

    // 3. Each disk/validation fallback reason recorded distinctly
    const reasonCases: Array<{
      reason:
        | "noEvents"
        | "expired"
        | "sessionMismatch"
        | "ancestorsMismatch"
        | "processStartMismatch"
        | "parseOrReadError"
        | "timeout";
      setup: (evDir: string) => Promise<void>;
      readStart?: (pid: number) => Promise<number | null>;
      timeoutMs?: number;
    }> = [
      { reason: "noEvents", setup: async () => {} },
      {
        reason: "expired",
        setup: async (evDir) => {
          const oldTs = BASE_NOW_MS - HOOK_EVENT_TTL_MS - 2_000;
          await writeEventFile(evDir, `pane-7-${oldTs}-ev-600-f2220001.json`, {
            v: 1,
            paneId: "%7",
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: oldTs,
            pid: 600,
            ancestors: [600, 4200],
          });
        },
      },
      {
        reason: "sessionMismatch",
        setup: async (evDir) => {
          await writeEventFile(evDir, `pane-7-${BASE_NOW_MS - 100}-ev-600-f2220002.json`, {
            v: 1,
            paneId: "%7",
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_B,
            ts: BASE_NOW_MS - 100,
            pid: 600,
            ancestors: [600, 4200],
          });
        },
      },
      {
        reason: "ancestorsMismatch",
        setup: async (evDir) => {
          await writeEventFile(evDir, `pane-7-${BASE_NOW_MS - 100}-ev-600-f2220003.json`, {
            v: 1,
            paneId: "%7",
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: BASE_NOW_MS - 100,
            pid: 600,
            ancestors: [600, 9999],
          });
        },
      },
      {
        reason: "processStartMismatch",
        setup: async (evDir) => {
          await writeEventFile(evDir, `pane-7-${PROC_START_MS}-ev-600-f2220004.json`, {
            v: 1,
            paneId: "%7",
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: PROC_START_MS,
            pid: 600,
            ancestors: [600, 4200],
          });
        },
      },
      {
        reason: "parseOrReadError",
        setup: async (evDir) => {
          await writeEventFile(evDir, `pane-7-${BASE_NOW_MS - 100}-ev-600-f2220005.json`, "{corrupt");
        },
      },
      {
        reason: "timeout",
        setup: async (evDir) => {
          await writeEventFile(evDir, `pane-7-${BASE_NOW_MS - 100}-ev-600-f2220006.json`, {
            v: 1,
            paneId: "%7",
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: BASE_NOW_MS - 100,
            pid: 600,
            ancestors: [600, 4200],
          });
        },
        readStart: () => new Promise<number | null>(() => {}),
        timeoutMs: 25,
      },
    ];

    for (const tc of reasonCases) {
      const subDir = await mkdtemp(join(dir, `tmux-res-${tc.reason}-`));
      const stateDir = join(subDir, "sessions");
      const eventsDir = join(subDir, "events");
      await writeTmuxSessionHook(
        { paneId: "%7", agent: "claude", kind: "id", value: SESSION_A, pid: 4200 },
        { stateDir },
      );
      await tc.setup(eventsDir);
      const client = createTmuxClient({
        execTmux: async (args) => {
          if (args[0] === "list-panes") {
            return {
              stdout:
                ["%7", "$1", "dev", "@1", "code", "0", "1", "/work", "100", "/dev/ttys001", "claude", "0", "0", "0", "120", "40", "claude-dev"].join(
                  TMUX_FIELD_SEP,
                ) + "\n",
              stderr: "",
            };
          }
          return { stdout: "⠋ Working...\nesc to interrupt\n", stderr: "" };
        },
        inspectProcess: async () => makeClaudeProc("tmux:%7", 4200),
        hookStore: { stateDir, eventsDir, home: subDir, env: {} },
        readProcessStartTimeMs: tc.readStart ?? (async () => PROC_START_MS),
        preferHookStatus: true,
        hookStatusTimeoutMs: tc.timeoutMs,
        snapshotCacheTtlMs: 0,
        now: () => BASE_NOW_MS,
      });
      try {
        await client.snapshotState({}, true);
        expect(client.getHookStatusResolution(), `tmux reason: ${tc.reason}`).toEqual({
          total: 1,
          hookHit: 0,
          fallback: 1,
          fallbackReasons: {
            ...emptyHookStatusFallbackReasons(),
            [tc.reason]: 1,
          },
        });
      } finally {
        client.dispose();
      }
    }
  });

  it("tmux/detect.ts regression: capture-pane failure after hook-blocked unlatches to hook working/idle, while screen-blocked still holds blocked", async () => {
    // Part A: Poll 1 screen is idle, hook is PermissionRequest -> blocked.
    // Poll 2 & 3: capture-pane fails (screenText === null), hook moves to PostToolUse (working) then Stop (idle).
    // Effective status MUST unlatch to working/idle and record hookHit (NOT fallbackBlockedGuard).
    let clock = BASE_NOW_MS;
    const stateDirA = join(dir, "detect-a-sessions");
    const eventsDirA = join(dir, "detect-a-events");
    let failCaptureA = false;
    await writeTmuxSessionHook(
      { paneId: "%7", agent: "claude", kind: "id", value: SESSION_A, pid: 4200 },
      { stateDir: stateDirA },
    );
    await writeEventFile(eventsDirA, `pane-7-${clock - 200}-perm-600-d1110001.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "PermissionRequest",
      sessionId: SESSION_A,
      ts: clock - 200,
      pid: 600,
      ancestors: [600, 4200],
      toolName: "Bash",
    });

    const clientA = createTmuxClient({
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          return {
            stdout:
              ["%7", "$1", "dev", "@1", "code", "0", "1", "/work", "100", "/dev/ttys001", "claude", "0", "0", "0", "120", "40", "claude-dev"].join(
                TMUX_FIELD_SEP,
              ) + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") {
          if (failCaptureA) throw new Error("transient capture-pane failure");
          return { stdout: "❯ \n? for shortcuts\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async () => makeClaudeProc("tmux:%7", 4200),
      hookStore: { stateDir: stateDirA, eventsDir: eventsDirA, home: dir, env: {} },
      readProcessStartTimeMs: async () => PROC_START_MS,
      preferHookStatus: true,
      snapshotCacheTtlMs: 0,
      now: () => clock,
    });
    cleanups.push(() => clientA.dispose());

    const snap1 = await clientA.snapshotState({}, true);
    expect(snap1.agents[0]?.agent_status).toBe("blocked");

    // Poll 2: capture-pane fails + hook moves to PostToolUse -> working
    failCaptureA = true;
    clock += 500;
    await writeEventFile(eventsDirA, `pane-7-${clock - 50}-ev-601-d1110002.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "PostToolUse",
      sessionId: SESSION_A,
      ts: clock - 50,
      pid: 601,
      ancestors: [601, 4200],
      toolName: "Bash",
    });
    const snap2 = await clientA.snapshotState({}, true);
    expect(snap2.agents[0]?.agent_status).toBe("working");

    // Poll 3: capture-pane still fails + hook moves to Stop -> idle
    clock += 500;
    await writeEventFile(eventsDirA, `pane-7-${clock - 50}-ev-602-d1110003.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: clock - 50,
      pid: 602,
      ancestors: [602, 4200],
    });
    const snap3 = await clientA.snapshotState({}, true);
    expect(snap3.agents[0]?.agent_status).toBe("idle");
    expect(clientA.getHookStatusResolution()).toEqual({
      total: 3,
      hookHit: 3,
      fallback: 0,
      fallbackReasons: emptyHookStatusFallbackReasons(),
    });

    // Part B: Poll 1 screen itself WAS blocked (approval dialog visible), hook says idle -> blocked (fallbackBlockedGuard).
    // Poll 2: capture-pane fails while hook says idle -> safety invariant MUST still hold blocked via prev.screenStatus!
    const stateDirB = join(dir, "detect-b-sessions");
    const eventsDirB = join(dir, "detect-b-events");
    let failCaptureB = false;
    await writeTmuxSessionHook(
      { paneId: "%7", agent: "claude", kind: "id", value: SESSION_A, pid: 4200 },
      { stateDir: stateDirB },
    );
    await writeEventFile(eventsDirB, `pane-7-${BASE_NOW_MS - 100}-ev-603-d2220001.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 603,
      ancestors: [603, 4200],
    });

    const clientB = createTmuxClient({
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          return {
            stdout:
              ["%7", "$1", "dev", "@1", "code", "0", "1", "/work", "100", "/dev/ttys001", "claude", "0", "0", "0", "120", "40", "claude-dev"].join(
                TMUX_FIELD_SEP,
              ) + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") {
          if (failCaptureB) throw new Error("transient capture-pane failure");
          return { stdout: "Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async () => makeClaudeProc("tmux:%7", 4200),
      hookStore: { stateDir: stateDirB, eventsDir: eventsDirB, home: dir, env: {} },
      readProcessStartTimeMs: async () => PROC_START_MS,
      preferHookStatus: true,
      snapshotCacheTtlMs: 0,
      now: () => BASE_NOW_MS,
    });
    cleanups.push(() => clientB.dispose());

    const b1 = await clientB.snapshotState({}, true);
    expect(b1.agents[0]?.agent_status).toBe("blocked");
    failCaptureB = true;
    const b2 = await clientB.snapshotState({}, true);
    expect(b2.agents[0]?.agent_status).toBe("blocked");
    expect(clientB.getHookStatusResolution()).toEqual({
      total: 2,
      hookHit: 0,
      fallback: 2,
      fallbackReasons: {
        ...emptyHookStatusFallbackReasons(),
        fallbackBlockedGuard: 2,
      },
    });

    // Case C: Double read failure (`capture-pane` fails AND hook times out) after hook-`blocked` on an idle screen
    // MUST preserve `blocked` (never downgrade to stale `prev.screenStatus === "idle"` or advance `completion_seq`),
    // while accurately attributing the fallback reason to `timeout`.
    const stateDirC = join(dir, "tmux-latch-c-state");
    const eventsDirC = join(dir, "tmux-latch-c-events");
    await writeTmuxSessionHook(
      { paneId: "%7", agent: "claude", kind: "id", value: SESSION_A, pid: 4200 },
      { stateDir: stateDirC },
    );
    await writeEventFile(eventsDirC, `pane-7-${BASE_NOW_MS - 300}-perm-612-eeee0003.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "PermissionRequest",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 300,
      pid: 612,
      ancestors: [612, 4200],
      toolName: "Bash",
    });

    const listPanesRowC =
      ["%7", "$1", "dev", "@1", "code", "0", "1", "/work", "100", "/dev/ttys001", "claude", "0", "0", "0", "120", "40", "claude-dev"].join(
        TMUX_FIELD_SEP,
      ) + "\n";

    let failCaptureC = false;
    let hangStartTimeC = false;
    const clientC = createTmuxClient({
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          return { stdout: listPanesRowC, stderr: "" };
        }
        if (args[0] === "capture-pane") {
          if (failCaptureC) throw new Error("transient capture-pane failure");
          return { stdout: "❯ \n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async () => makeClaudeProc("tmux:%7", 4200),
      hookStore: { stateDir: stateDirC, eventsDir: eventsDirC, home: dir, env: {} },
      readProcessStartTimeMs: async () => (hangStartTimeC ? new Promise<number | null>(() => {}) : PROC_START_MS),
      preferHookStatus: true,
      hookStatusTimeoutMs: 25,
      snapshotCacheTtlMs: 0,
      now: () => BASE_NOW_MS,
    });
    cleanups.push(() => clientC.dispose());

    const c1 = await clientC.snapshotState({}, true);
    expect(c1.agents[0]?.agent_status).toBe("blocked");
    expect(c1.agents[0]?.completion_seq).toBeNull();
    failCaptureC = true;
    hangStartTimeC = true;
    const c2 = await clientC.snapshotState({}, true);
    expect(c2.agents[0]?.agent_status).toBe("blocked");
    expect(c2.agents[0]?.completion_seq).toBeNull();
    expect(clientC.getHookStatusResolution()).toEqual({
      total: 2,
      hookHit: 1,
      fallback: 1,
      fallbackReasons: {
        ...emptyHookStatusFallbackReasons(),
        timeout: 1,
      },
    });

    // Case D: `preferHookStatus: false`, `markPromptSubmitted()` followed by transient `capture-pane` failure
    // MUST preserve `working` and NOT flip back to stale `prev.screenStatus === "idle"` or advance `completion_seq`.
    let failCaptureD = false;
    const clientD = createTmuxClient({
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          return { stdout: listPanesRowC, stderr: "" };
        }
        if (args[0] === "capture-pane") {
          if (failCaptureD) throw new Error("transient capture-pane failure");
          return { stdout: "❯ \n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async () => makeClaudeProc("tmux:%7", 4200),
      preferHookStatus: false,
      snapshotCacheTtlMs: 0,
      now: () => BASE_NOW_MS,
    });
    cleanups.push(() => clientD.dispose());

    const d1 = await clientD.snapshotState({}, true);
    expect(d1.agents[0]?.agent_status).toBe("idle");
    await clientD.agentPrompt({ target: "tmux:%7", text: "hi", expectedPid: 4200 });
    failCaptureD = true;
    const d2 = await clientD.snapshotState({}, true);
    expect(d2.agents[0]?.agent_status).toBe("working");
    expect(d2.agents[0]?.completion_seq).toBeNull();
    expect(clientD.getHookStatusResolution()).toBeNull();
  });

  it("classifies foreground_unknown with null sessionId consistently as foregroundUnknown", async () => {
    const res = await readLocalPaneHookStatusDetailed({
      paneId: "tmux:%7",
      expectedAgent: "claude",
      expectedSessionId: null,
      proc: {
        pane_id: "tmux:%7",
        shell_pid: 100,
        foreground_process_group_id: null,
        foreground_unknown: true,
        foreground_processes: [],
      },
      eventsDir: join(dir, "tmux-fg-unknown-events"),
      readProcessStartTimeMs: async () => PROC_START_MS,
      now: () => BASE_NOW_MS,
    });
    expect(res).toEqual({
      hook: UNKNOWN_HOOK_STATUS,
      fallbackReason: "foregroundUnknown",
    });
  });
});

// ---------------------------------------------------------------------------
// 3. herdr-core backend
// ---------------------------------------------------------------------------
describe("herdr-core hook-first status (Phase 2b)", () => {
  async function makeHcHarness(opts: {
    preferHookStatus?: boolean | (() => boolean);
    hookStatusTimeoutMs?: number;
    readProcessStartTimeMs?: (pid: number) => Promise<number | null>;
    now?: () => number;
    snapshotCacheTtlMs?: number;
    sockName?: string;
  }) {
    const fake = await FakeHcServer.create(dir, opts.sockName ?? `hc-${Math.random().toString(36).slice(2, 8)}.sock`);
    cleanups.push(() => fake.close());

    const hookStateDir = join(dir, `hc-sessions-${Math.random().toString(36).slice(2, 6)}`);
    const hookEventsDir = join(dir, `hc-events-${Math.random().toString(36).slice(2, 6)}`);

    let localTerm: Record<string, unknown> = {
      address: "t1",
      pid: 100,
      cwd: "/work",
      state: "running",
      title: "claude",
      turn: 0,
      status: { state: "idle" },
      foreground: { pid: 5200, name: "claude", argv: ["claude"], cwd: "/work" },
    };
    let remoteTerm: Record<string, unknown> | null = null;
    let screenText = "❯ \n";

    fake.on("terminal.list", () => ({
      terminals: remoteTerm ? [localTerm, remoteTerm] : [localTerm],
    }));
    fake.on("events.subscribe", () => ({
      seq: 1,
      terminals: remoteTerm ? [localTerm, remoteTerm] : [localTerm],
    }));
    fake.on("terminal.get", (params) => {
      if (params.terminal === "mac/t1" && remoteTerm) return remoteTerm;
      if (params.terminal === "t1") return localTerm;
      return null;
    });
    fake.on("terminal.read", () => ({ text: screenText }));
    fake.on("terminal.send", () => ({ ok: true }));
    fake.on("terminal.keys", () => ({ ok: true }));
    fake.on("doc.get", () => ({ value: { spaces: [] }, version: 1 }));

    const client = createHerdrCoreClient({
      socketPath: fake.socketPath,
      hookStateDir,
      hookEventsDir,
      home: dir,
      env: {},
      resolveTty: async () => "/dev/ttys002",
      readProcessStartTimeMs: opts.readProcessStartTimeMs ?? (async () => PROC_START_MS),
      preferHookStatus: opts.preferHookStatus,
      hookStatusTimeoutMs: opts.hookStatusTimeoutMs,
      snapshotCacheTtlMs: opts.snapshotCacheTtlMs ?? 0,
      now: opts.now ?? (() => BASE_NOW_MS),
    });
    cleanups.push(() => client.dispose());

    return {
      fake,
      client,
      hookStateDir,
      hookEventsDir,
      setLocalTerm(patch: Record<string, unknown>) {
        localTerm = { ...localTerm, ...patch };
      },
      setRemoteTerm(term: Record<string, unknown> | null) {
        remoteTerm = term;
      },
      setScreenText(text: string) {
        screenText = text;
      },
    };
  }

  it("keeps 100% identical status & turn counters when preferHookStatus is false/omitted", async () => {
    const h = await makeHcHarness({});
    await writeHcSessionHook(
      { address: "t1", agent: "claude", kind: "id", value: SESSION_A, pid: 5200 },
      { hookStateDir: h.hookStateDir },
    );
    await writeEventFile(h.hookEventsDir, `addr-t1-${BASE_NOW_MS - 200}-ev-700-dddd0001.json`, {
      v: 1,
      address: "t1",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 200,
      pid: 700,
      ancestors: [700, 5200],
    });

    const list = await h.client.agentList();
    expect(list.agents[0]).toMatchObject({
      agent_status: "idle",
      interactive_ready: true,
      state_change_seq: 0,
      completion_seq: null,
    });
    expect(h.client.getHookStatusResolution()).toBeNull();
  });

  it("applies hook-first status, advances monotonic state_change_seq/completion_seq, and fires observer status events when preferHookStatus is true", async () => {
    let clock = BASE_NOW_MS;
    const h = await makeHcHarness({ preferHookStatus: true, now: () => clock });
    await writeHcSessionHook(
      { address: "t1", agent: "claude", kind: "id", value: SESSION_A, pid: 5200 },
      { hookStateDir: h.hookStateDir },
    );

    // Start with hook=working while herdr-core status stays idle (turn=0)
    await writeEventFile(h.hookEventsDir, `addr-t1-${clock - 500}-ev-700-dddd0001.json`, {
      v: 1,
      address: "t1",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: clock - 500,
      pid: 700,
      ancestors: [700, 5200],
    });

    const list1 = await h.client.agentList();
    // Seeded hook status ("working") differs from fallback ("idle") -> bumps state_change_seq above turn=0 and bumps revision
    expect(list1.agents[0]).toMatchObject({
      agent_status: "working",
      interactive_ready: false,
      state_change_seq: 1,
      completion_seq: null,
    });
    expect(list1.agents[0]!.revision).toBeGreaterThan(1);

    // PermissionRequest -> blocked
    clock += 500;
    await writeEventFile(h.hookEventsDir, `addr-t1-${clock - 100}-perm-701-dddd0002.json`, {
      v: 1,
      address: "t1",
      agent: "claude",
      event: "PermissionRequest",
      sessionId: SESSION_A,
      ts: clock - 100,
      pid: 701,
      ancestors: [701, 5200],
      toolName: "Bash",
    });
    const getBlocked = await h.client.agentGet("hc:t1");
    expect(getBlocked.agent).toMatchObject({
      agent_status: "blocked",
      interactive_ready: false,
      state_change_seq: 2,
      completion_seq: null,
    });

    // Observer: subscribe, receive a title event while hook=blocked, then write Stop and receive another title event -> MUST fire pane.agent_status_changed("idle") even though term.status stayed idle!
    const sub = h.client.subscribe([{ type: "pane.agent_status_changed", pane_id: "hc:t1" }]);
    const iter = sub[Symbol.asyncIterator]();
    const firstEv = await iter.next();
    expect(firstEv.value?.event).toBe("observer.connected");

    h.fake.emitEvent({ type: "title", terminal: "t1", data: { title: "claude (1)" } });
    // First notification sees prevStatus=idle (from initial term) vs nextStatus=blocked -> emits blocked
    const statusEv1 = (await iter.next()).value as SubscriptionEventEnvelope;
    expect(statusEv1.event).toBe("pane.agent_status_changed");
    expect((statusEv1.data as { agent_status: string }).agent_status).toBe("blocked");

    clock += 500;
    await writeEventFile(h.hookEventsDir, `addr-t1-${clock - 50}-ev-702-dddd0003.json`, {
      v: 1,
      address: "t1",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: clock - 50,
      pid: 702,
      ancestors: [702, 5200],
    });
    h.fake.emitEvent({ type: "title", terminal: "t1", data: { title: "claude (2)" } });
    const statusEv2 = (await iter.next()).value as SubscriptionEventEnvelope;
    expect(statusEv2.event).toBe("pane.agent_status_changed");
    expect((statusEv2.data as { agent_status: string }).agent_status).toBe("idle");
    sub.close();

    // Verify monotonic state_change_seq & completion_seq after Stop
    const listIdle = await h.client.agentList();
    expect(listIdle.agents[0]).toMatchObject({
      agent_status: "idle",
      interactive_ready: true,
      state_change_seq: 3,
      completion_seq: 3,
    });
  });

  it("keeps herdr-core state_change_seq and completion_seq non-decreasing across true -> false -> true without spurious completion bumps", async () => {
    let clock = BASE_NOW_MS;
    let flag = true;
    const h = await makeHcHarness({ preferHookStatus: () => flag, now: () => clock });
    h.setLocalTerm({ turn: 1, status: { state: "idle" } });
    await writeHcSessionHook(
      { address: "t1", agent: "claude", kind: "id", value: SESSION_A, pid: 5200 },
      { hookStateDir: h.hookStateDir },
    );

    // 1. Flag ON: working -> idle -> working drives seq well above term.turn=1
    await writeEventFile(h.hookEventsDir, `addr-t1-${clock - 300}-ev-700-11110001.json`, {
      v: 1,
      address: "t1",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: clock - 300,
      pid: 700,
      ancestors: [700, 5200],
    });
    const a1 = (await h.client.agentList()).agents[0]!;
    expect(a1).toMatchObject({ agent_status: "working", state_change_seq: 2, completion_seq: null });

    clock += 200;
    await writeEventFile(h.hookEventsDir, `addr-t1-${clock - 50}-ev-701-11110002.json`, {
      v: 1,
      address: "t1",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: clock - 50,
      pid: 701,
      ancestors: [701, 5200],
    });
    const a2 = (await h.client.agentList()).agents[0]!;
    expect(a2).toMatchObject({ agent_status: "idle", state_change_seq: 3, completion_seq: 3 });

    clock += 200;
    await writeEventFile(h.hookEventsDir, `addr-t1-${clock - 50}-ev-702-11110003.json`, {
      v: 1,
      address: "t1",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: clock - 50,
      pid: 702,
      ancestors: [702, 5200],
    });
    const a3 = (await h.client.agentList()).agents[0]!;
    expect(a3).toMatchObject({ agent_status: "working", state_change_seq: 4, completion_seq: 3 });

    // 2. Toggle OFF: seqs MUST NOT regress from (4, 3) back to term.turn=1, and completion_seq must not jump
    flag = false;
    h.client.invalidateSnapshots();
    const aOff = (await h.client.agentList()).agents[0]!;
    expect(aOff.agent_status).toBe("idle");
    expect(aOff.state_change_seq).toBeGreaterThanOrEqual(a3.state_change_seq);
    expect(aOff.completion_seq).toBe(3);

    // 3. Toggle ON again after hook settled to Stop ("idle"): tracked status was synced to "idle" while off,
    // so re-enabling MUST NOT spuriously bump completion_seq as if working -> idle just happened!
    clock += 200;
    await writeEventFile(h.hookEventsDir, `addr-t1-${clock - 50}-ev-703-11110004.json`, {
      v: 1,
      address: "t1",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: clock - 50,
      pid: 703,
      ancestors: [703, 5200],
    });
    flag = true;
    h.client.invalidateSnapshots();
    const aOnAgain = (await h.client.agentList()).agents[0]!;
    expect(aOnAgain.agent_status).toBe("idle");
    expect(aOnAgain.state_change_seq).toBeGreaterThanOrEqual(aOff.state_change_seq);
    expect(aOnAgain.completion_seq).toBe(3);
  });

  it("isolates remote herdr-core terminals (hc:mac/t1): never reads local hc-events or calls readProcessStartTimeMs", async () => {
    const startSpy = vi.fn(async () => PROC_START_MS);
    const h = await makeHcHarness({ preferHookStatus: true, readProcessStartTimeMs: startSpy });
    // Put a valid local hc-events file matching raw address "t1" and SESSION_A
    await writeHcSessionHook(
      { address: "t1", agent: "claude", kind: "id", value: SESSION_A, pid: 5200 },
      { hookStateDir: h.hookStateDir },
    );
    await writeEventFile(h.hookEventsDir, `addr-t1-${BASE_NOW_MS - 100}-ev-700-eeee0001.json`, {
      v: 1,
      address: "t1",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 700,
      ancestors: [700, 5200],
    });
    // Only remote terminal exists in terminal.list
    h.fake.on("terminal.list", () => ({
      terminals: [
        {
          address: "mac/t1",
          pid: 100,
          cwd: "/work",
          state: "running",
          title: "claude",
          turn: 1,
          status: { state: "working" },
          foreground: { pid: 5200, name: "claude", argv: ["claude", "--resume", SESSION_A], cwd: "/work" },
        },
      ],
    }));

    const list = await h.client.agentList();
    expect(list.agents).toHaveLength(1);
    expect(list.agents[0]).toMatchObject({
      pane_id: "hc:mac/t1",
      agent_status: "working",
    });
    expect(startSpy).not.toHaveBeenCalled();
  });

  it("falls back cleanly to herdr-core status on invalid/expired/mismatched/corrupt/timed-out hook events", async () => {
    const invalidEvents: Array<{ name: string; setup: (evDir: string) => Promise<void>; readStart?: (pid: number) => Promise<number | null>; timeoutMs?: number }> = [
      { name: "missing", setup: async () => {} },
      {
        name: "expired",
        setup: async (evDir) => {
          const oldTs = BASE_NOW_MS - HOOK_EVENT_TTL_MS - 2_000;
          await writeEventFile(evDir, `addr-t1-${oldTs}-ev-700-ffff0001.json`, {
            v: 1,
            address: "t1",
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: oldTs,
            pid: 700,
            ancestors: [700, 5200],
          });
        },
      },
      {
        name: "ancestors mismatch",
        setup: async (evDir) => {
          await writeEventFile(evDir, `addr-t1-${BASE_NOW_MS - 100}-ev-700-ffff0002.json`, {
            v: 1,
            address: "t1",
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: BASE_NOW_MS - 100,
            pid: 700,
            ancestors: [700, 8888],
          });
        },
      },
      {
        name: "sessionId mismatch",
        setup: async (evDir) => {
          await writeEventFile(evDir, `addr-t1-${BASE_NOW_MS - 100}-ev-700-ffff0003.json`, {
            v: 1,
            address: "t1",
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_B,
            ts: BASE_NOW_MS - 100,
            pid: 700,
            ancestors: [700, 5200],
          });
        },
      },
      {
        name: "ts <= processStartMs",
        setup: async (evDir) => {
          await writeEventFile(evDir, `addr-t1-${PROC_START_MS}-ev-700-ffff0004.json`, {
            v: 1,
            address: "t1",
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: PROC_START_MS,
            pid: 700,
            ancestors: [700, 5200],
          });
        },
      },
      {
        name: "corrupt JSON",
        setup: async (evDir) => {
          await writeEventFile(evDir, `addr-t1-${BASE_NOW_MS - 100}-ev-700-ffff0005.json`, "{corrupt");
        },
      },
      {
        name: "timeout",
        setup: async (evDir) => {
          await writeEventFile(evDir, `addr-t1-${BASE_NOW_MS - 100}-ev-700-ffff0006.json`, {
            v: 1,
            address: "t1",
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: BASE_NOW_MS - 100,
            pid: 700,
            ancestors: [700, 5200],
          });
        },
        readStart: () => new Promise<number | null>(() => {}),
        timeoutMs: 25,
      },
    ];

    for (const tc of invalidEvents) {
      const h = await makeHcHarness({
        preferHookStatus: true,
        readProcessStartTimeMs: tc.readStart,
        hookStatusTimeoutMs: tc.timeoutMs,
      });
      h.setLocalTerm({ status: { state: "working" } });
      await writeHcSessionHook(
        { address: "t1", agent: "claude", kind: "id", value: SESSION_A, pid: 5200 },
        { hookStateDir: h.hookStateDir },
      );
      await tc.setup(h.hookEventsDir);
      const list = await h.client.agentList();
      expect(list.agents[0]?.agent_status, `herdr-core fallback: ${tc.name}`).toBe("working");
    }
  });

  it("never bypasses herdr-core pre-write guards (live blocked status, expected_pid, bare shell, guarded_send_keys hash) even when hook says idle", async () => {
    const h = await makeHcHarness({ preferHookStatus: true });
    await writeHcSessionHook(
      { address: "t1", agent: "claude", kind: "id", value: SESSION_A, pid: 5200 },
      { hookStateDir: h.hookStateDir },
    );
    await writeEventFile(h.hookEventsDir, `addr-t1-${BASE_NOW_MS - 100}-ev-700-aaaa1111.json`, {
      v: 1,
      address: "t1",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 700,
      ancestors: [700, 5200],
    });

    const writeCalls = () => h.fake.calls.filter((c) => c.method === "terminal.send" || c.method === "terminal.keys");

    // 1. Live herdr-core status is blocked while hook says idle -> fallback "blocked" MUST stay "blocked" and reject agent_blocked with 0 writes
    h.setLocalTerm({ status: { state: "blocked" } });
    expect((await h.client.agentGet("hc:t1")).agent.agent_status).toBe("blocked");
    await expect(h.client.agentPrompt({ target: "hc:t1", text: "hi", expectedPid: 5200 })).rejects.toMatchObject({
      code: "agent_blocked",
    });
    expect(writeCalls()).toHaveLength(0);

    // 2. expected_pid mismatch -> MUST reject process_changed with 0 writes
    h.setLocalTerm({ status: { state: "idle" } });
    await expect(h.client.agentPrompt({ target: "hc:t1", text: "hi", expectedPid: 9999 })).rejects.toMatchObject({
      code: "process_changed",
    });
    expect(writeCalls()).toHaveLength(0);

    // 3. Bare shell foreground -> MUST reject agent_not_ready with 0 writes
    h.setLocalTerm({ foreground: { pid: 100, name: "zsh", argv: ["-zsh"], cwd: "/work" } });
    await expect(h.client.agentPrompt({ target: "hc:t1", text: "hi" })).rejects.toMatchObject({
      code: "agent_not_ready",
    });
    expect(writeCalls()).toHaveLength(0);

    // 4. guarded_send_keys hash mismatch -> MUST reject screen_changed with 0 writes
    h.setLocalTerm({ foreground: { pid: 5200, name: "claude", argv: ["claude"], cwd: "/work" } });
    const guarded = await h.client.guardedSendKeys("hc:t1", hashGuardedScreen("stale screen"), ["Enter"], {
      expectedPid: 5200,
    });
    expect(guarded).toMatchObject({ type: "rejected", code: "screen_changed" });
    expect(writeCalls()).toHaveLength(0);
  });

  it("records hookHit, local fallbackReasons (including foregroundUnknown and fallbackBlockedGuard), and remotePane (0 local PID lookups) in herdr-core getHookStatusResolution()", async () => {
    // 1. Remote terminal -> remotePane with ZERO local PID/start-time lookups
    const remoteStartSpy = vi.fn(async () => PROC_START_MS);
    const remoteH = await makeHcHarness({ preferHookStatus: true, readProcessStartTimeMs: remoteStartSpy });
    remoteH.fake.on("terminal.list", () => ({
      terminals: [
        {
          address: "mac/t1",
          pid: 100,
          cwd: "/work",
          state: "running",
          title: "claude",
          turn: 1,
          status: { state: "working" },
          foreground: { pid: 5200, name: "claude", argv: ["claude", "--resume", SESSION_A], cwd: "/work" },
        },
      ],
    }));
    await remoteH.client.agentList();
    expect(remoteStartSpy).not.toHaveBeenCalled();
    expect(remoteH.client.getHookStatusResolution()).toEqual({
      total: 1,
      hookHit: 0,
      fallback: 1,
      fallbackReasons: {
        ...emptyHookStatusFallbackReasons(),
        remotePane: 1,
      },
    });

    // 2. Local terminal: hookHit + fallbackBlockedGuard + foregroundUnknown
    const localH = await makeHcHarness({ preferHookStatus: true });
    await writeHcSessionHook(
      { address: "t1", agent: "claude", kind: "id", value: SESSION_A, pid: 5200 },
      { hookStateDir: localH.hookStateDir },
    );
    await writeEventFile(localH.hookEventsDir, `addr-t1-${BASE_NOW_MS - 100}-ev-700-c1110001.json`, {
      v: 1,
      address: "t1",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 700,
      ancestors: [700, 5200],
    });
    // Poll 1: fallback idle + hook Stop -> hookHit
    await localH.client.agentList();
    // Poll 2: fallback blocked + hook Stop -> fallbackBlockedGuard
    localH.setLocalTerm({ status: { state: "blocked" } });
    await localH.client.agentList();
    // Poll 3: foreground absent with app hint "claude" -> foreground_unknown -> foregroundUnknown
    localH.setLocalTerm({ status: { app: "claude", state: "working" }, foreground: undefined });
    await localH.client.agentList();

    expect(localH.client.getHookStatusResolution()).toEqual({
      total: 3,
      hookHit: 1,
      fallback: 2,
      fallbackReasons: {
        ...emptyHookStatusFallbackReasons(),
        fallbackBlockedGuard: 1,
        foregroundUnknown: 1,
      },
    });

    // 3. Local validation/read fallback reasons: noEvents, expired, sessionMismatch, ancestorsMismatch, processStartMismatch, parseOrReadError, timeout
    const hcFallbackCases: Array<{
      reason:
        | "noEvents"
        | "expired"
        | "sessionMismatch"
        | "ancestorsMismatch"
        | "processStartMismatch"
        | "parseOrReadError"
        | "timeout";
      setup: (evDir: string) => Promise<void>;
      readStart?: (pid: number) => Promise<number | null>;
      timeoutMs?: number;
    }> = [
      { reason: "noEvents", setup: async () => {} },
      {
        reason: "expired",
        setup: async (evDir) => {
          const oldTs = BASE_NOW_MS - HOOK_EVENT_TTL_MS - 2_000;
          await writeEventFile(evDir, `addr-t1-${oldTs}-ev-700-c2220001.json`, {
            v: 1,
            address: "t1",
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: oldTs,
            pid: 700,
            ancestors: [700, 5200],
          });
        },
      },
      {
        reason: "sessionMismatch",
        setup: async (evDir) => {
          await writeEventFile(evDir, `addr-t1-${BASE_NOW_MS - 100}-ev-700-c2220002.json`, {
            v: 1,
            address: "t1",
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_B,
            ts: BASE_NOW_MS - 100,
            pid: 700,
            ancestors: [700, 5200],
          });
        },
      },
      {
        reason: "ancestorsMismatch",
        setup: async (evDir) => {
          await writeEventFile(evDir, `addr-t1-${BASE_NOW_MS - 100}-ev-700-c2220003.json`, {
            v: 1,
            address: "t1",
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: BASE_NOW_MS - 100,
            pid: 700,
            ancestors: [700, 8888],
          });
        },
      },
      {
        reason: "processStartMismatch",
        setup: async (evDir) => {
          await writeEventFile(evDir, `addr-t1-${PROC_START_MS}-ev-700-c2220004.json`, {
            v: 1,
            address: "t1",
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: PROC_START_MS,
            pid: 700,
            ancestors: [700, 5200],
          });
        },
      },
      {
        reason: "parseOrReadError",
        setup: async (evDir) => {
          await writeEventFile(evDir, `addr-t1-${BASE_NOW_MS - 100}-ev-700-c2220005.json`, "{bad");
        },
      },
      {
        reason: "timeout",
        setup: async (evDir) => {
          await writeEventFile(evDir, `addr-t1-${BASE_NOW_MS - 100}-ev-700-c2220006.json`, {
            v: 1,
            address: "t1",
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: BASE_NOW_MS - 100,
            pid: 700,
            ancestors: [700, 5200],
          });
        },
        readStart: () => new Promise<number | null>(() => {}),
        timeoutMs: 25,
      },
    ];

    for (const tc of hcFallbackCases) {
      const h = await makeHcHarness({
        preferHookStatus: true,
        readProcessStartTimeMs: tc.readStart,
        hookStatusTimeoutMs: tc.timeoutMs,
      });
      await writeHcSessionHook(
        { address: "t1", agent: "claude", kind: "id", value: SESSION_A, pid: 5200 },
        { hookStateDir: h.hookStateDir },
      );
      await tc.setup(h.hookEventsDir);
      await h.client.agentList();
      expect(h.client.getHookStatusResolution(), `herdr-core reason: ${tc.reason}`).toEqual({
        total: 1,
        hookHit: 0,
        fallback: 1,
        fallbackReasons: {
          ...emptyHookStatusFallbackReasons(),
          [tc.reason]: 1,
        },
      });
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Rex backend
// ---------------------------------------------------------------------------
describe("rex hook-first status (Phase 2b)", () => {
  const BLOCK_ID = "block:11111111-1111-4111-8111-111111111111";
  const BLOCK_UUID = "11111111-1111-4111-8111-111111111111";
  const SESSION_ID = "session:22222222-2222-4222-8222-222222222222";
  const WINDOW_ID = "window:33333333-3333-4333-8333-333333333333";

  function makeRexHarness(opts: {
    preferHookStatus?: boolean | (() => boolean);
    hookStatusTimeoutMs?: number;
    readProcessStartTimeMs?: (pid: number) => Promise<number | null>;
    now?: () => number;
    localCacheTtlMs?: number;
    includeRemoteHosts?: boolean;
  }) {
    const hookStateDir = join(dir, `rex-sessions-${Math.random().toString(36).slice(2, 6)}`);
    const hookEventsDir = join(dir, `rex-events-${Math.random().toString(36).slice(2, 6)}`);
    let localProgState = "idle";
    let localFg: { pid: number; command: string; argv: string[] } = {
      pid: 6200,
      command: "claude",
      argv: ["claude"],
    };
    let remoteHost: string | null = null;
    let remoteProgState = "working";
    let screenText = "❯ \n";
    const writeCalls: string[][] = [];

    const execRex: RexExecFn = async (args) => {
      const hostIdx = args.indexOf("-S");
      const host = hostIdx >= 0 ? args[hostIdx + 1] ?? null : null;
      const rest = hostIdx >= 0 ? args.slice(hostIdx + 2) : args[0] === "--autostart=false" ? args.slice(1) : [...args];

      if (rest[0] === "hosts" && rest[1] === "list") {
        return { stdout: JSON.stringify(remoteHost ? [{ label: remoteHost }] : []), stderr: "" };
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
          const fg = host
            ? { pid: 6200, name: "claude", argv: ["claude", "--resume", SESSION_A] }
            : { pid: localFg.pid, name: localFg.command, argv: localFg.argv };
          return {
            stdout: JSON.stringify({
              shell: { pid: 100, name: "zsh" },
              foreground: fg,
              tty: "/dev/ttys003",
            }),
            stderr: "",
          };
        }
        if (method === "pwd") {
          return { stdout: JSON.stringify({ pwd: "/work" }), stderr: "" };
        }
        if (method === "title") {
          return { stdout: JSON.stringify({ title: "claude" }), stderr: "" };
        }
        if (method === "program_status") {
          const st = host ? remoteProgState : localProgState;
          return { stdout: JSON.stringify({ records: [{ id: "1", app: "claude", state: st }] }), stderr: "" };
        }
        if (method === "program_resume_records") {
          return { stdout: JSON.stringify({ records: [] }), stderr: "" };
        }
        if (method === "input_mode") {
          return { stdout: JSON.stringify({ echo: true, canonical: false, signals: true }), stderr: "" };
        }
        if (method === "modes") {
          return { stdout: JSON.stringify({ screen: "primary", bracketed_paste: true }), stderr: "" };
        }
        if (method === "format") {
          return { stdout: JSON.stringify({ text: screenText }), stderr: "" };
        }
      }
      if (rest[0] === "api" && rest[1] === "call" && rest[4] === "block.event") {
        writeCalls.push([...args]);
        return { stdout: "{}", stderr: "" };
      }
      if (rest[0] === "capture") {
        return { stdout: screenText, stderr: "" };
      }
      if (rest[0] === "send" || rest[0] === "send-key") {
        writeCalls.push([...args]);
        return { stdout: "", stderr: "" };
      }
      return { stdout: "{}", stderr: "" };
    };

    const client = createRexClient({
      execRex,
      hookStateDir,
      hookEventsDir,
      home: dir,
      env: {},
      includeRemoteHosts: opts.includeRemoteHosts ?? false,
      localCacheTtlMs: opts.localCacheTtlMs ?? 0,
      readProcArgv: async () => localFg.argv,
      readProcTty: async () => "/dev/ttys003",
      readProcessStartTimeMs: opts.readProcessStartTimeMs ?? (async () => PROC_START_MS),
      preferHookStatus: opts.preferHookStatus,
      hookStatusTimeoutMs: opts.hookStatusTimeoutMs,
      now: opts.now ?? (() => BASE_NOW_MS),
      promptEnterDelayMs: 0,
    });
    cleanups.push(() => client.dispose());

    return {
      client,
      execRex,
      hookStateDir,
      hookEventsDir,
      writeCalls,
      setLocalProgState(state: string) {
        localProgState = state;
      },
      setLocalFg(fg: { pid: number; command: string; argv: string[] }) {
        localFg = fg;
      },
      setRemoteHost(host: string | null) {
        remoteHost = host;
      },
      setRemoteProgState(state: string) {
        remoteProgState = state;
      },
      setScreenText(text: string) {
        screenText = text;
      },
    };
  }

  it("keeps 100% identical OSC 7501 status when preferHookStatus is false/omitted", async () => {
    const h = makeRexHarness({});
    await writeRexSessionHook(
      { blockId: BLOCK_ID, agent: "claude", kind: "id", value: SESSION_A, pid: 6200 },
      { hookStateDir: h.hookStateDir },
    );
    await writeEventFile(h.hookEventsDir, `block-${BLOCK_UUID}-${BASE_NOW_MS - 200}-ev-800-1111aaaa.json`, {
      v: 1,
      blockId: BLOCK_ID,
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 200,
      pid: 800,
      ancestors: [800, 6200],
    });

    const snap = await h.client.snapshotState({}, true);
    expect(snap.agents[0]).toMatchObject({ agent_status: "idle", interactive_ready: true });
    expect(h.client.getHookStatusResolution()).toBeNull();
  });

  it("applies hook-first status across snapshotState, agentGet, applyRexBlockEvent, and refreshRexBlockState with monotonic seqs", async () => {
    let clock = BASE_NOW_MS;
    const h = makeRexHarness({ preferHookStatus: true, now: () => clock });
    await writeRexSessionHook(
      { blockId: BLOCK_ID, agent: "claude", kind: "id", value: SESSION_A, pid: 6200 },
      { hookStateDir: h.hookStateDir },
    );

    // Rex OSC 7501 stays idle while hooks drive working -> blocked -> idle
    await writeEventFile(h.hookEventsDir, `block-${BLOCK_UUID}-${clock - 500}-ev-800-1111aaaa.json`, {
      v: 1,
      blockId: BLOCK_ID,
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: clock - 500,
      pid: 800,
      ancestors: [800, 6200],
    });
    const snap1 = await h.client.snapshotState({}, true);
    expect(snap1.agents[0]).toMatchObject({
      agent_status: "working",
      interactive_ready: false,
      state_change_seq: 1,
      completion_seq: null,
    });
    expect((await h.client.agentGet(`rex:${BLOCK_ID}`)).agent.agent_status).toBe("working");

    // PermissionRequest -> blocked
    clock += 500;
    await writeEventFile(h.hookEventsDir, `block-${BLOCK_UUID}-${clock - 100}-perm-801-1111aaab.json`, {
      v: 1,
      blockId: BLOCK_ID,
      agent: "claude",
      event: "PermissionRequest",
      sessionId: SESSION_A,
      ts: clock - 100,
      pid: 801,
      ancestors: [801, 6200],
      toolName: "Bash",
    });
    const snap2 = await h.client.snapshotState({}, true);
    expect(snap2.agents[0]).toMatchObject({
      agent_status: "blocked",
      interactive_ready: false,
      state_change_seq: 2,
      completion_seq: null,
    });

    // Incremental event path (`applyRexBlockEvent`) + targeted refresh (`refreshRexBlockState`) MUST also honor hook-first status
    const scope = new DisposeScope();
    const config = resolveRexCoreConfig({
      execRex: h.execRex,
      hookStateDir: h.hookStateDir,
      hookEventsDir: h.hookEventsDir,
      home: dir,
      env: {},
      preferHookStatus: true,
      readProcessStartTimeMs: async () => PROC_START_MS,
      now: () => clock,
    });
    const blocks = new RexBlockRegistry();
    const transport = new RexTransport({ config, scope });
    const deps = { config, transport, blocks };
    const baseState: RexBlockInspectState = {
      block: { host: null, sessionId: SESSION_ID, windowId: WINDOW_ID, id: BLOCK_ID, label: "claude-rex", focused: true, index: 0 },
      pwd: "/work",
      titleRaw: "claude",
      progStatusRecords: new Map([["1", { id: "1", app: "claude", state: "idle" }]]),
      progStatus: { app: "claude", state: "idle" },
      proc: makeClaudeProc(`rex:${BLOCK_ID}`, 6200),
      agentKind: "claude",
      agentSession: { source: "rex:claude", agent: "claude", kind: "id", value: SESSION_A },
      processGeneration: null,
      stale: false,
      lastFreshAt: clock,
      consecutiveFailures: 0,
    };
    const patched = await applyRexBlockEvent(
      deps,
      baseState,
      { kind: "block_title_changed", sessionId: SESSION_ID, blockId: BLOCK_ID, title: "new-title" },
      {},
    );
    expect(patched.kind).toBe("patched");
    if (patched.kind === "patched") {
      expect(patched.inspected.agent?.agent_status).toBe("blocked");
    }

    // Stop -> idle on both refreshRexBlockState and client.snapshotState
    clock += 500;
    await writeEventFile(h.hookEventsDir, `block-${BLOCK_UUID}-${clock - 50}-ev-802-1111aaac.json`, {
      v: 1,
      blockId: BLOCK_ID,
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: clock - 50,
      pid: 802,
      ancestors: [802, 6200],
    });
    const refreshed = await refreshRexBlockState(deps, baseState, new Set(["title"]), {});
    expect(refreshed?.agent).toMatchObject({
      agent_status: "idle",
      interactive_ready: true,
      state_change_seq: 2,
      completion_seq: 2,
    });

    const snap3 = await h.client.snapshotState({}, true);
    expect(snap3.agents[0]).toMatchObject({
      agent_status: "idle",
      interactive_ready: true,
      state_change_seq: 3,
      completion_seq: 3,
    });
  });

  it("isolates remote Rex blocks (rex:mac/block:...): never reads local rex-events or calls readProcessStartTimeMs", async () => {
    const startSpy = vi.fn(async () => PROC_START_MS);
    const h = makeRexHarness({
      preferHookStatus: true,
      includeRemoteHosts: true,
      readProcessStartTimeMs: startSpy,
    });
    h.setRemoteHost("mac");
    h.setRemoteProgState("working");
    // Put a valid local rex-events file matching BLOCK_ID
    await writeEventFile(h.hookEventsDir, `block-${BLOCK_UUID}-${BASE_NOW_MS - 100}-ev-800-2222aaaa.json`, {
      v: 1,
      blockId: BLOCK_ID,
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 800,
      ancestors: [800, 6200],
    });

    // Query both targeted remote agentGet AND full snapshotState (exercises fetchHostSnapshot(remoteHost))
    const remoteAgent = await h.client.agentGet(`rex:mac/${BLOCK_ID}`);
    expect(remoteAgent.agent).toMatchObject({
      pane_id: `rex:mac/${BLOCK_ID}`,
      agent_status: "working",
    });
    const fullSnap = await h.client.snapshotState({}, true);
    const remoteInSnap = fullSnap.agents.find((a) => a.pane_id === `rex:mac/${BLOCK_ID}`);
    expect(remoteInSnap?.agent_status).toBe("working");
    expect(startSpy).not.toHaveBeenCalled();
  });

  it("falls back cleanly to Rex OSC 7501 status on invalid/expired/mismatched/corrupt/timed-out hook events", async () => {
    const invalidCases: Array<{
      name: string;
      setup: (evDir: string) => Promise<void>;
      readStart?: (pid: number) => Promise<number | null>;
      timeoutMs?: number;
    }> = [
      { name: "missing", setup: async () => {} },
      {
        name: "expired",
        setup: async (evDir) => {
          const oldTs = BASE_NOW_MS - HOOK_EVENT_TTL_MS - 1_000;
          await writeEventFile(evDir, `block-${BLOCK_UUID}-${oldTs}-ev-800-3333aaaa.json`, {
            v: 1,
            blockId: BLOCK_ID,
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: oldTs,
            pid: 800,
            ancestors: [800, 6200],
          });
        },
      },
      {
        name: "ancestors mismatch",
        setup: async (evDir) => {
          await writeEventFile(evDir, `block-${BLOCK_UUID}-${BASE_NOW_MS - 100}-ev-800-3333aaab.json`, {
            v: 1,
            blockId: BLOCK_ID,
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: BASE_NOW_MS - 100,
            pid: 800,
            ancestors: [800, 7777],
          });
        },
      },
      {
        name: "sessionId mismatch",
        setup: async (evDir) => {
          await writeEventFile(evDir, `block-${BLOCK_UUID}-${BASE_NOW_MS - 100}-ev-800-3333aaac.json`, {
            v: 1,
            blockId: BLOCK_ID,
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_B,
            ts: BASE_NOW_MS - 100,
            pid: 800,
            ancestors: [800, 6200],
          });
        },
      },
      {
        name: "ts <= processStartMs",
        setup: async (evDir) => {
          await writeEventFile(evDir, `block-${BLOCK_UUID}-${PROC_START_MS}-ev-800-3333aaad.json`, {
            v: 1,
            blockId: BLOCK_ID,
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: PROC_START_MS,
            pid: 800,
            ancestors: [800, 6200],
          });
        },
      },
      {
        name: "corrupt JSON",
        setup: async (evDir) => {
          await writeEventFile(evDir, `block-${BLOCK_UUID}-${BASE_NOW_MS - 100}-ev-800-3333aaae.json`, "not-json");
        },
      },
      {
        name: "timeout",
        setup: async (evDir) => {
          await writeEventFile(evDir, `block-${BLOCK_UUID}-${BASE_NOW_MS - 100}-ev-800-3333aaaf.json`, {
            v: 1,
            blockId: BLOCK_ID,
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: BASE_NOW_MS - 100,
            pid: 800,
            ancestors: [800, 6200],
          });
        },
        readStart: () => new Promise<number | null>(() => {}),
        timeoutMs: 25,
      },
    ];

    for (const tc of invalidCases) {
      const h = makeRexHarness({
        preferHookStatus: true,
        readProcessStartTimeMs: tc.readStart,
        hookStatusTimeoutMs: tc.timeoutMs,
      });
      h.setLocalProgState("working");
      await writeRexSessionHook(
        { blockId: BLOCK_ID, agent: "claude", kind: "id", value: SESSION_A, pid: 6200 },
        { hookStateDir: h.hookStateDir },
      );
      await tc.setup(h.hookEventsDir);
      const snap = await h.client.snapshotState({}, true);
      expect(snap.agents[0]?.agent_status, `rex fallback: ${tc.name}`).toBe("working");
    }
  });

  it("never bypasses Rex pre-write guards (live blocked status, expected_pid, bare shell, guarded_send_keys hash) even when hook says idle", async () => {
    const h = makeRexHarness({ preferHookStatus: true });
    await writeRexSessionHook(
      { blockId: BLOCK_ID, agent: "claude", kind: "id", value: SESSION_A, pid: 6200 },
      { hookStateDir: h.hookStateDir },
    );
    await writeEventFile(h.hookEventsDir, `block-${BLOCK_UUID}-${BASE_NOW_MS - 100}-ev-800-4444aaaa.json`, {
      v: 1,
      blockId: BLOCK_ID,
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 800,
      ancestors: [800, 6200],
    });

    // 1. Live Rex program_status is blocked while hook says idle -> fallback "blocked" MUST stay "blocked" and reject agent_blocked with 0 writes
    h.setLocalProgState("blocked");
    expect((await h.client.agentGet(`rex:${BLOCK_ID}`)).agent.agent_status).toBe("blocked");
    await expect(h.client.agentPrompt({ target: `rex:${BLOCK_ID}`, text: "hi", expectedPid: 6200 })).rejects.toMatchObject({
      code: "agent_blocked",
    });
    expect(h.writeCalls).toHaveLength(0);

    // 2. expected_pid mismatch -> MUST reject process_changed with 0 writes
    h.setLocalProgState("idle");
    await expect(h.client.agentPrompt({ target: `rex:${BLOCK_ID}`, text: "hi", expectedPid: 9999 })).rejects.toMatchObject({
      code: "process_changed",
    });
    expect(h.writeCalls).toHaveLength(0);

    // 3. Bare shell foreground -> MUST reject with 0 writes
    h.setLocalFg({ pid: 100, command: "zsh", argv: ["-zsh"] });
    await expect(h.client.agentPrompt({ target: `rex:${BLOCK_ID}`, text: "hi" })).rejects.toMatchObject({
      code: "agent_not_found",
    });
    expect(h.writeCalls).toHaveLength(0);

    // 4. guarded_send_keys hash mismatch -> MUST reject screen_changed with 0 writes
    h.setLocalFg({ pid: 6200, command: "claude", argv: ["claude"] });
    const guarded = await h.client.guardedSendKeys(`rex:${BLOCK_ID}`, hashGuardedScreen("stale screen"), ["Enter"], {
      expectedPid: 6200,
    });
    expect(guarded).toMatchObject({ type: "rejected", code: "screen_changed" });
    expect(h.writeCalls).toHaveLength(0);
  });

  it("records hookHit, local fallbackReasons, remotePane (0 local PID lookups), and stalePane in rex getHookStatusResolution()", async () => {
    // 1. Remote host block -> remotePane with ZERO local PID lookups
    const remoteStartSpy = vi.fn(async () => PROC_START_MS);
    const remoteH = makeRexHarness({
      preferHookStatus: true,
      includeRemoteHosts: true,
      readProcessStartTimeMs: remoteStartSpy,
    });
    remoteH.setRemoteHost("mac");
    await remoteH.client.agentGet(`rex:mac/${BLOCK_ID}`);
    expect(remoteStartSpy).not.toHaveBeenCalled();
    expect(remoteH.client.getHookStatusResolution()).toEqual({
      total: 1,
      hookHit: 0,
      fallback: 1,
      fallbackReasons: {
        ...emptyHookStatusFallbackReasons(),
        remotePane: 1,
      },
    });

    // 2. Local block: hookHit + fallbackBlockedGuard + stalePane (preserved on transient process failure)
    let failLocalProcess = false;
    const staleStateDir = join(dir, "rex-stale-sessions");
    const staleEventsDir = join(dir, "rex-stale-events");
    await writeRexSessionHook(
      { blockId: BLOCK_ID, agent: "claude", kind: "id", value: SESSION_A, pid: 6200 },
      { hookStateDir: staleStateDir },
    );
    await writeEventFile(staleEventsDir, `block-${BLOCK_UUID}-${BASE_NOW_MS - 100}-ev-800-e1110001.json`, {
      v: 1,
      blockId: BLOCK_ID,
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 800,
      ancestors: [800, 6200],
    });

    let localState = "idle";
    const staleClient = createRexClient({
      execRex: async (args) => {
        const rest = args[0] === "--autostart=false" ? args.slice(1) : [...args];
        if (rest[0] === "ls") return { stdout: JSON.stringify([{ id: SESSION_ID, name: "work" }]), stderr: "" };
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify([
              { id: WINDOW_ID, name: "main", focused: true, layers: [{ blocks: [{ id: BLOCK_ID, label: "claude-rex", focused: true }] }] },
            ]),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[6];
          if (method === "process") {
            if (failLocalProcess) throw new Error("transient rex process failure");
            return {
              stdout: JSON.stringify({ shell: { pid: 100, name: "zsh" }, foreground: { pid: 6200, name: "claude", argv: ["claude"] }, tty: "/dev/ttys003" }),
              stderr: "",
            };
          }
          if (method === "pwd") return { stdout: JSON.stringify({ pwd: "/work" }), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: "claude" }), stderr: "" };
          if (method === "program_status") {
            return { stdout: JSON.stringify({ records: [{ id: "1", app: "claude", state: localState }] }), stderr: "" };
          }
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
      hookStateDir: staleStateDir,
      hookEventsDir: staleEventsDir,
      home: dir,
      env: {},
      includeRemoteHosts: false,
      localCacheTtlMs: 0,
      readProcArgv: async () => ["claude"],
      readProcTty: async () => "/dev/ttys003",
      readProcessStartTimeMs: async () => PROC_START_MS,
      preferHookStatus: true,
      now: () => BASE_NOW_MS,
    });
    cleanups.push(() => staleClient.dispose());

    // Poll 1 (non-live): fresh local block with hook Stop -> hookHit
    await staleClient.snapshotState({}, false);
    // Poll 2 (non-live): program_status blocked + hook Stop -> fallbackBlockedGuard
    localState = "blocked";
    await staleClient.snapshotState({}, false);
    // Poll 3 (non-live): transient process failure preserves previous block as stale -> stalePane
    failLocalProcess = true;
    const staleSnap = await staleClient.snapshotState({}, false);
    expect(staleSnap.agents[0]?.stale).toBe(true);

    expect(staleClient.getHookStatusResolution()).toEqual({
      total: 3,
      hookHit: 1,
      fallback: 2,
      fallbackReasons: {
        ...emptyHookStatusFallbackReasons(),
        fallbackBlockedGuard: 1,
        stalePane: 1,
      },
    });

    // 3. Local validation/read fallback reasons: noEvents, expired, sessionMismatch, ancestorsMismatch, processStartMismatch, parseOrReadError, timeout
    const rexFallbackCases: Array<{
      reason:
        | "noEvents"
        | "expired"
        | "sessionMismatch"
        | "ancestorsMismatch"
        | "processStartMismatch"
        | "parseOrReadError"
        | "timeout";
      setup: (evDir: string) => Promise<void>;
      readStart?: (pid: number) => Promise<number | null>;
      timeoutMs?: number;
    }> = [
      { reason: "noEvents", setup: async () => {} },
      {
        reason: "expired",
        setup: async (evDir) => {
          const oldTs = BASE_NOW_MS - HOOK_EVENT_TTL_MS - 1_000;
          await writeEventFile(evDir, `block-${BLOCK_UUID}-${oldTs}-ev-800-e2220001.json`, {
            v: 1,
            blockId: BLOCK_ID,
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: oldTs,
            pid: 800,
            ancestors: [800, 6200],
          });
        },
      },
      {
        reason: "sessionMismatch",
        setup: async (evDir) => {
          await writeEventFile(evDir, `block-${BLOCK_UUID}-${BASE_NOW_MS - 100}-ev-800-e2220002.json`, {
            v: 1,
            blockId: BLOCK_ID,
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_B,
            ts: BASE_NOW_MS - 100,
            pid: 800,
            ancestors: [800, 6200],
          });
        },
      },
      {
        reason: "ancestorsMismatch",
        setup: async (evDir) => {
          await writeEventFile(evDir, `block-${BLOCK_UUID}-${BASE_NOW_MS - 100}-ev-800-e2220003.json`, {
            v: 1,
            blockId: BLOCK_ID,
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: BASE_NOW_MS - 100,
            pid: 800,
            ancestors: [800, 7777],
          });
        },
      },
      {
        reason: "processStartMismatch",
        setup: async (evDir) => {
          await writeEventFile(evDir, `block-${BLOCK_UUID}-${PROC_START_MS}-ev-800-e2220004.json`, {
            v: 1,
            blockId: BLOCK_ID,
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: PROC_START_MS,
            pid: 800,
            ancestors: [800, 6200],
          });
        },
      },
      {
        reason: "parseOrReadError",
        setup: async (evDir) => {
          await writeEventFile(evDir, `block-${BLOCK_UUID}-${BASE_NOW_MS - 100}-ev-800-e2220005.json`, "not-json");
        },
      },
      {
        reason: "timeout",
        setup: async (evDir) => {
          await writeEventFile(evDir, `block-${BLOCK_UUID}-${BASE_NOW_MS - 100}-ev-800-e2220006.json`, {
            v: 1,
            blockId: BLOCK_ID,
            agent: "claude",
            event: "Stop",
            sessionId: SESSION_A,
            ts: BASE_NOW_MS - 100,
            pid: 800,
            ancestors: [800, 6200],
          });
        },
        readStart: () => new Promise<number | null>(() => {}),
        timeoutMs: 25,
      },
    ];

    for (const tc of rexFallbackCases) {
      const h = makeRexHarness({
        preferHookStatus: true,
        readProcessStartTimeMs: tc.readStart,
        hookStatusTimeoutMs: tc.timeoutMs,
      });
      await writeRexSessionHook(
        { blockId: BLOCK_ID, agent: "claude", kind: "id", value: SESSION_A, pid: 6200 },
        { hookStateDir: h.hookStateDir },
      );
      await tc.setup(h.hookEventsDir);
      await h.client.snapshotState({}, true);
      expect(h.client.getHookStatusResolution(), `rex reason: ${tc.reason}`).toEqual({
        total: 1,
        hookHit: 0,
        fallback: 1,
        fallbackReasons: {
          ...emptyHookStatusFallbackReasons(),
          [tc.reason]: 1,
        },
      });
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Live toggle via createBackendRegistry without retiring/disposing clients
// ---------------------------------------------------------------------------
describe("createBackendRegistry live preferHookStatus toggle", () => {
  it("toggles preferHookStatus false -> true -> false live across tmux, herdr-core, and rex without retiring clients and immediately invalidates cached snapshots", async () => {
    const settings = makeSubscribableSettings(muxSettings.schema.parse({ backendMode: "auto" }));
    expect(muxSettings.schema.parse({}).preferHookStatus).toBe(false);

    // Prepare tmux, herdr-core, and rex stores with valid hook="working" while fallback="idle"
    const tmuxStateDir = join(dir, "reg-tmux-sessions");
    const tmuxEventsDir = join(dir, "reg-tmux-events");
    await writeTmuxSessionHook({ paneId: "%7", agent: "claude", kind: "id", value: SESSION_A, pid: 4200 }, { stateDir: tmuxStateDir });
    await writeEventFile(tmuxEventsDir, `pane-7-${BASE_NOW_MS - 100}-ev-600-55550001.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 600,
      ancestors: [600, 4200],
    });

    const hcFake = await FakeHcServer.create(dir, "reg-hc.sock");
    cleanups.push(() => hcFake.close());
    const hcStateDir = join(dir, "reg-hc-sessions");
    const hcEventsDir = join(dir, "reg-hc-events");
    await writeHcSessionHook({ address: "t1", agent: "claude", kind: "id", value: SESSION_A, pid: 5200 }, { hookStateDir: hcStateDir });
    await writeEventFile(hcEventsDir, `addr-t1-${BASE_NOW_MS - 100}-ev-700-55550002.json`, {
      v: 1,
      address: "t1",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 700,
      ancestors: [700, 5200],
    });
    hcFake.on("terminal.list", () => ({
      terminals: [
        {
          address: "t1",
          pid: 100,
          cwd: "/work",
          state: "running",
          title: "claude",
          turn: 0,
          status: { state: "idle" },
          foreground: { pid: 5200, name: "claude", argv: ["claude"], cwd: "/work" },
        },
      ],
    }));

    const rexBlockId = "block:99999999-9999-4999-8999-999999999999";
    const rexBlockUuid = "99999999-9999-4999-8999-999999999999";
    const rexStateDir = join(dir, "reg-rex-sessions");
    const rexEventsDir = join(dir, "reg-rex-events");
    await writeRexSessionHook({ blockId: rexBlockId, agent: "claude", kind: "id", value: SESSION_A, pid: 6200 }, { hookStateDir: rexStateDir });
    await writeEventFile(rexEventsDir, `block-${rexBlockUuid}-${BASE_NOW_MS - 100}-ev-800-55550003.json`, {
      v: 1,
      blockId: rexBlockId,
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 800,
      ancestors: [800, 6200],
    });

    let invalidateCalls = 0;
    let settingsChangeCalls = 0;
    let hcCreated = 0;
    let rexCreated = 0;
    let tmuxCreated = 0;

    const registry = createBackendRegistry({
      settings: settings.source,
      debounceMs: 0,
      onInvalidate: () => {
        invalidateCalls += 1;
      },
      onSettingsChange: () => {
        settingsChangeCalls += 1;
      },
      createTmux: (runtime) => {
        tmuxCreated += 1;
        return createTmuxClient({
          execTmux: async (args) => {
            if (args[0] === "list-panes") {
              return {
                stdout:
                  ["%7", "$1", "dev", "@1", "code", "0", "1", "/work", "100", "/dev/ttys001", "claude", "0", "0", "0", "120", "40", "claude-dev"].join(
                    TMUX_FIELD_SEP,
                  ) + "\n",
                stderr: "",
              };
            }
            return { stdout: "❯ \n? for shortcuts\n", stderr: "" };
          },
          inspectProcess: async () => makeClaudeProc("tmux:%7", 4200),
          hookStore: { stateDir: tmuxStateDir, eventsDir: tmuxEventsDir, home: dir, env: {} },
          readProcessStartTimeMs: async () => PROC_START_MS,
          preferHookStatus: runtime.preferHookStatus,
          // Long TTL proves invalidateSnapshots() actually clears cached snapshots on flip!
          snapshotCacheTtlMs: 60_000,
          now: () => BASE_NOW_MS,
        });
      },
      createHerdrCore: (_socketPath, runtime) => {
        hcCreated += 1;
        return createHerdrCoreClient({
          socketPath: hcFake.socketPath,
          hookStateDir: hcStateDir,
          hookEventsDir: hcEventsDir,
          home: dir,
          env: {},
          resolveTty: async () => "/dev/ttys002",
          readProcessStartTimeMs: async () => PROC_START_MS,
          preferHookStatus: runtime.preferHookStatus,
          snapshotCacheTtlMs: 60_000,
          now: () => BASE_NOW_MS,
        });
      },
      createRex: (_rexBin, runtime) => {
        rexCreated += 1;
        return createRexClient({
          execRex: async (args) => {
            const rest = args[0] === "--autostart=false" ? args.slice(1) : [...args];
            if (rest[0] === "ls") return { stdout: JSON.stringify([{ id: "session:s1", name: "w" }]), stderr: "" };
            if (rest[0] === "window" && rest[1] === "ls") {
              return {
                stdout: JSON.stringify([
                  { id: "window:w1", name: "m", focused: true, layers: [{ blocks: [{ id: rexBlockId, label: "c", focused: true }] }] },
                ]),
                stderr: "",
              };
            }
            if (rest[0] === "block" && rest[1] === "call") {
              const method = rest[6];
              if (method === "process") {
                return { stdout: JSON.stringify({ shell: { pid: 100, name: "zsh" }, foreground: { pid: 6200, name: "claude", argv: ["claude"] }, tty: "/dev/ttys003" }), stderr: "" };
              }
              if (method === "pwd") return { stdout: JSON.stringify({ pwd: "/work" }), stderr: "" };
              if (method === "title") return { stdout: JSON.stringify({ title: "claude" }), stderr: "" };
              if (method === "program_status") return { stdout: JSON.stringify({ records: [{ id: "1", app: "claude", state: "idle" }] }), stderr: "" };
              if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
            }
            return { stdout: "{}", stderr: "" };
          },
          hookStateDir: rexStateDir,
          hookEventsDir: rexEventsDir,
          home: dir,
          env: {},
          includeRemoteHosts: false,
          localCacheTtlMs: 60_000,
          readProcArgv: async () => ["claude"],
          readProcTty: async () => "/dev/ttys003",
          readProcessStartTimeMs: async () => PROC_START_MS,
          preferHookStatus: runtime.preferHookStatus,
          now: () => BASE_NOW_MS,
        });
      },
    });
    cleanups.push(() => registry.stop());

    // Initial state: preferHookStatus=false -> all 3 backends return fallback ("idle") and cache for 60s
    const tmux1 = (await registry.getTmuxClient()) as TmuxClient;
    const hc1 = (await registry.getHerdrCoreClient()) as HerdrCoreClient;
    const rex1 = (await registry.getRexClient()) as RexClient;
    expect((await tmux1.agentList()).agents[0]?.agent_status).toBe("idle");
    expect((await hc1.agentList()).agents[0]?.agent_status).toBe("idle");
    expect((await rex1.agentList()).agents[0]?.agent_status).toBe("idle");

    // Flip false -> true: NO backend retirement/invalidation, SAME client instances, cached snapshots invalidated immediately
    settings.push(muxSettings.schema.parse({ backendMode: "auto", preferHookStatus: true }), "2");
    expect(invalidateCalls).toBe(0);
    expect(settingsChangeCalls).toBe(1);
    expect(await registry.getTmuxClient()).toBe(tmux1);
    expect(await registry.getHerdrCoreClient()).toBe(hc1);
    expect(await registry.getRexClient()).toBe(rex1);
    expect([tmuxCreated, hcCreated, rexCreated]).toEqual([1, 1, 1]);

    expect((await tmux1.agentList()).agents[0]?.agent_status).toBe("working");
    expect((await hc1.agentList()).agents[0]?.agent_status).toBe("working");
    expect((await rex1.agentList()).agents[0]?.agent_status).toBe("working");

    // Flip true -> false: STILL same client instances, cached snapshots invalidated immediately -> back to "idle"
    settings.push(muxSettings.schema.parse({ backendMode: "auto", preferHookStatus: false }), "3");
    expect(invalidateCalls).toBe(0);
    expect(settingsChangeCalls).toBe(2);
    expect(await registry.getTmuxClient()).toBe(tmux1);
    expect(await registry.getHerdrCoreClient()).toBe(hc1);
    expect(await registry.getRexClient()).toBe(rex1);
    expect([tmuxCreated, hcCreated, rexCreated]).toEqual([1, 1, 1]);

    expect((await tmux1.agentList()).agents[0]?.agent_status).toBe("idle");
    expect((await hc1.agentList()).agents[0]?.agent_status).toBe("idle");
    expect((await rex1.agentList()).agents[0]?.agent_status).toBe("idle");
  });

  it("BackendRegistry.getHookStatusResolution() merges active backends with byBackend, never starts inactive backends, and returns null when flag is off", async () => {
    const settings = makeSubscribableSettings(muxSettings.schema.parse({ backendMode: "auto", preferHookStatus: false }));

    const tmuxStateDir = join(dir, "agg-tmux-sessions");
    const tmuxEventsDir = join(dir, "agg-tmux-events");
    await writeTmuxSessionHook({ paneId: "%7", agent: "claude", kind: "id", value: SESSION_A, pid: 4200 }, { stateDir: tmuxStateDir });
    await writeEventFile(tmuxEventsDir, `pane-7-${BASE_NOW_MS - 100}-ev-600-66660001.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 600,
      ancestors: [600, 4200],
    });

    // herdr-core has NO hook event file -> will record noEvents fallback when preferHookStatus is on
    const hcFake = await FakeHcServer.create(dir, "agg-hc.sock");
    cleanups.push(() => hcFake.close());
    const hcStateDir = join(dir, "agg-hc-sessions");
    const hcEventsDir = join(dir, "agg-hc-events");
    await writeHcSessionHook({ address: "t1", agent: "claude", kind: "id", value: SESSION_A, pid: 5200 }, { hookStateDir: hcStateDir });
    hcFake.on("terminal.list", () => ({
      terminals: [
        {
          address: "t1",
          pid: 100,
          cwd: "/work",
          state: "running",
          title: "claude",
          turn: 0,
          status: { state: "idle" },
          foreground: { pid: 5200, name: "claude", argv: ["claude"], cwd: "/work" },
        },
      ],
    }));

    // rex has a valid hook event -> will record hookHit when preferHookStatus is on
    const rexBlockId = "block:88888888-8888-4888-8888-888888888888";
    const rexBlockUuid = "88888888-8888-4888-8888-888888888888";
    const rexStateDir = join(dir, "agg-rex-sessions");
    const rexEventsDir = join(dir, "agg-rex-events");
    await writeRexSessionHook({ blockId: rexBlockId, agent: "claude", kind: "id", value: SESSION_A, pid: 6200 }, { hookStateDir: rexStateDir });
    await writeEventFile(rexEventsDir, `block-${rexBlockUuid}-${BASE_NOW_MS - 100}-ev-800-66660002.json`, {
      v: 1,
      blockId: rexBlockId,
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 800,
      ancestors: [800, 6200],
    });

    let tmuxCreated = 0;
    let hcCreated = 0;
    let rexCreated = 0;

    const registry = createBackendRegistry({
      settings: settings.source,
      debounceMs: 0,
      createTmux: (runtime) => {
        tmuxCreated += 1;
        return createTmuxClient({
          execTmux: async (args) => {
            if (args[0] === "list-panes") {
              return {
                stdout:
                  ["%7", "$1", "dev", "@1", "code", "0", "1", "/work", "100", "/dev/ttys001", "claude", "0", "0", "0", "120", "40", "claude-dev"].join(
                    TMUX_FIELD_SEP,
                  ) + "\n",
                stderr: "",
              };
            }
            return { stdout: "❯ \n? for shortcuts\n", stderr: "" };
          },
          inspectProcess: async () => makeClaudeProc("tmux:%7", 4200),
          hookStore: { stateDir: tmuxStateDir, eventsDir: tmuxEventsDir, home: dir, env: {} },
          readProcessStartTimeMs: async () => PROC_START_MS,
          preferHookStatus: runtime.preferHookStatus,
          snapshotCacheTtlMs: 0,
          now: () => BASE_NOW_MS,
        });
      },
      createHerdrCore: (_socketPath, runtime) => {
        hcCreated += 1;
        return createHerdrCoreClient({
          socketPath: hcFake.socketPath,
          hookStateDir: hcStateDir,
          hookEventsDir: hcEventsDir,
          home: dir,
          env: {},
          resolveTty: async () => "/dev/ttys002",
          readProcessStartTimeMs: async () => PROC_START_MS,
          preferHookStatus: runtime.preferHookStatus,
          snapshotCacheTtlMs: 0,
          now: () => BASE_NOW_MS,
        });
      },
      createRex: (_rexBin, runtime) => {
        rexCreated += 1;
        return createRexClient({
          execRex: async (args) => {
            const rest = args[0] === "--autostart=false" ? args.slice(1) : [...args];
            if (rest[0] === "ls") return { stdout: JSON.stringify([{ id: "session:s1", name: "w" }]), stderr: "" };
            if (rest[0] === "window" && rest[1] === "ls") {
              return {
                stdout: JSON.stringify([
                  { id: "window:w1", name: "m", focused: true, layers: [{ blocks: [{ id: rexBlockId, label: "c", focused: true }] }] },
                ]),
                stderr: "",
              };
            }
            if (rest[0] === "block" && rest[1] === "call") {
              const method = rest[6];
              if (method === "process") {
                return { stdout: JSON.stringify({ shell: { pid: 100, name: "zsh" }, foreground: { pid: 6200, name: "claude", argv: ["claude"] }, tty: "/dev/ttys003" }), stderr: "" };
              }
              if (method === "pwd") return { stdout: JSON.stringify({ pwd: "/work" }), stderr: "" };
              if (method === "title") return { stdout: JSON.stringify({ title: "claude" }), stderr: "" };
              if (method === "program_status") return { stdout: JSON.stringify({ records: [{ id: "1", app: "claude", state: "idle" }] }), stderr: "" };
              if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
            }
            return { stdout: "{}", stderr: "" };
          },
          hookStateDir: rexStateDir,
          hookEventsDir: rexEventsDir,
          home: dir,
          env: {},
          includeRemoteHosts: false,
          localCacheTtlMs: 0,
          readProcArgv: async () => ["claude"],
          readProcTty: async () => "/dev/ttys003",
          readProcessStartTimeMs: async () => PROC_START_MS,
          preferHookStatus: runtime.preferHookStatus,
          now: () => BASE_NOW_MS,
        });
      },
    });
    cleanups.push(() => registry.stop());

    // 1. Before any client is created: returns null AND creates ZERO backends
    expect(registry.getHookStatusResolution()).toBeNull();
    expect([tmuxCreated, hcCreated, rexCreated]).toEqual([0, 0, 0]);

    // 2. Activate only tmux with flag OFF -> returns null and still does NOT create herdr-core or rex
    const tmuxClient = (await registry.getTmuxClient()) as TmuxClient;
    await tmuxClient.agentList();
    expect(registry.getHookStatusResolution()).toBeNull();
    expect([tmuxCreated, hcCreated, rexCreated]).toEqual([1, 0, 0]);

    // 3. Flip flag ON, poll tmux only -> aggregates tmux alone without starting herdr-core or rex
    settings.push(muxSettings.schema.parse({ backendMode: "auto", preferHookStatus: true }), "2");
    await tmuxClient.agentList();
    expect(registry.getHookStatusResolution()).toEqual({
      total: 1,
      hookHit: 1,
      fallback: 0,
      fallbackReasons: emptyHookStatusFallbackReasons(),
      byBackend: {
        tmux: { hookHit: 1, fallback: 0 },
      },
    });
    expect([tmuxCreated, hcCreated, rexCreated]).toEqual([1, 0, 0]);

    // 4. Now activate herdr-core (noEvents fallback) and rex (hookHit) -> merges all 3 with byBackend
    const hcClient = (await registry.getHerdrCoreClient()) as HerdrCoreClient;
    const rexClient = (await registry.getRexClient()) as RexClient;
    await hcClient.agentList();
    await rexClient.agentList();
    expect(registry.getHookStatusResolution()).toEqual({
      total: 3,
      hookHit: 2,
      fallback: 1,
      fallbackReasons: {
        ...emptyHookStatusFallbackReasons(),
        noEvents: 1,
      },
      byBackend: {
        tmux: { hookHit: 1, fallback: 0 },
        herdrCore: { hookHit: 0, fallback: 1 },
        rex: { hookHit: 1, fallback: 0 },
      },
    });
  });
});

// ---------------------------------------------------------------------------
// Live broker PermissionRequest elevation & fallbackBlockedGuard regression (#409)
// ---------------------------------------------------------------------------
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

describe("issue #409: fallbackBlockedGuard and live broker PermissionRequest awareness", () => {
  it("fallbackBlockedGuard: fallback 'blocked' ALWAYS wins over hook 'working' and hook 'idle' in helpers, tmux, and herdr-core", async () => {
    // 1. Direct helper checks
    for (const hookStatus of ["working", "idle"] as const) {
      const hook = {
        status: hookStatus,
        latestEvent: hookStatus === "working" ? ("UserPromptSubmit" as const) : ("Stop" as const),
        latestEventTs: BASE_NOW_MS - 100,
        hasData: true,
        activePermission: null,
      };
      expect(resolveHookFirstStatus("blocked", hook)).toBe("blocked");
      expect(resolveHookFirstStatusWithOutcome("blocked", { hook, fallbackReason: null })).toEqual({
        status: "blocked",
        source: "fallback",
        fallbackReason: "fallbackBlockedGuard",
      });
    }

    // 2. tmux: screen shows a blocked dialog while disk hooks say working, then idle
    const tmuxStateDir = join(dir, "guard-tmux-sessions");
    const tmuxEventsDir = join(dir, "guard-tmux-events");
    await writeTmuxSessionHook(
      { paneId: "%7", agent: "claude", kind: "id", value: SESSION_A, pid: 4100 },
      { stateDir: tmuxStateDir },
    );
    await writeEventFile(tmuxEventsDir, `pane-7-${BASE_NOW_MS - 500}-ev-500-11111111.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 500,
      pid: 500,
      ancestors: [500, 4100, 100],
    });
    const paneRow = [
      "%7", "$0", "work", "@0", "main", "0", "1", "/work", "100", "/dev/ttys001", "claude", "0", "0", "0", "120", "40", "claude",
    ].join(TMUX_FIELD_SEP);
    const blockedScreen = "Do you want to proceed?\n❯ 1. Yes\n  2. No\n";
    const tmuxClient = createTmuxClient({
      execTmux: async (args) => {
        if (args[0] === "list-panes") return { stdout: `${paneRow}\n`, stderr: "" };
        if (args[0] === "capture-pane") return { stdout: blockedScreen, stderr: "" };
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async () => makeClaudeProc("tmux:%7", 4100),
      hookStore: { stateDir: tmuxStateDir, eventsDir: tmuxEventsDir },
      snapshotCacheTtlMs: 0,
      preferHookStatus: true,
      readProcessStartTimeMs: async () => PROC_START_MS,
      now: () => BASE_NOW_MS,
    });
    cleanups.push(() => tmuxClient.dispose());

    const tmuxWorkingHook = await tmuxClient.agentList();
    expect(tmuxWorkingHook.agents[0]?.agent_status).toBe("blocked");
    expect(tmuxClient.getHookStatusResolution()?.fallbackReasons.fallbackBlockedGuard).toBe(1);

    // Add Stop (hook -> idle); screen blocked MUST still win
    await writeEventFile(tmuxEventsDir, `pane-7-${BASE_NOW_MS - 100}-ev-501-22222222.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 501,
      ancestors: [501, 4100, 100],
    });
    const tmuxIdleHook = await tmuxClient.agentList();
    expect(tmuxIdleHook.agents[0]?.agent_status).toBe("blocked");
    expect(tmuxClient.getHookStatusResolution()?.fallbackReasons.fallbackBlockedGuard).toBe(2);

    // 3. herdr-core: OSC fallback is blocked ("waiting") while disk hooks say working, then idle
    const hcServer = await FakeHcServer.create(dir, "guard-hc.sock");
    cleanups.push(() => hcServer.close());
    const hcStateDir = join(dir, "guard-hc-sessions");
    const hcEventsDir = join(dir, "guard-hc-events");
    await writeHcSessionHook(
      { address: "t1", agent: "claude", kind: "id", value: SESSION_A, pid: 4200 },
      { hookStateDir: hcStateDir },
    );
    await writeEventFile(hcEventsDir, `addr-t1-${BASE_NOW_MS - 500}-ev-510-33333333.json`, {
      v: 1,
      address: "t1",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 500,
      pid: 510,
      ancestors: [510, 4200, 100],
    });
    hcServer.on("terminal.list", () => ({
      terminals: [
        {
          address: "t1",
          app: "claude",
          status: { state: "blocked", app: "claude" },
          status_ms: BASE_NOW_MS - 200,
          turn: 1,
          pid: 100,
          cwd: "/work",
          foreground: { pid: 4200, name: "claude", argv: ["claude"], cwd: "/work" },
          labels: {},
        },
      ],
    }));
    const hcClient = createHerdrCoreClient({
      socketPath: hcServer.socketPath,
      hookStateDir: hcStateDir,
      hookEventsDir: hcEventsDir,
      home: dir,
      env: {},
      snapshotCacheTtlMs: 0,
      preferHookStatus: true,
      readProcessStartTimeMs: async () => PROC_START_MS,
      now: () => BASE_NOW_MS,
    });
    cleanups.push(() => hcClient.dispose());

    const hcWorkingHook = await hcClient.agentList();
    expect(hcWorkingHook.agents[0]?.agent_status).toBe("blocked");
    expect(hcClient.getHookStatusResolution()?.fallbackReasons.fallbackBlockedGuard).toBe(1);

    await writeEventFile(hcEventsDir, `addr-t1-${BASE_NOW_MS - 100}-ev-511-44444444.json`, {
      v: 1,
      address: "t1",
      agent: "claude",
      event: "Stop",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 100,
      pid: 511,
      ancestors: [511, 4200, 100],
    });
    const hcIdleHook = await hcClient.agentList();
    expect(hcIdleHook.agents[0]?.agent_status).toBe("blocked");
    expect(hcClient.getHookStatusResolution()?.fallbackReasons.fallbackBlockedGuard).toBe(2);
  });

  it("readLocalPaneHookStatusDetailed elevates disk 'working' AND empty/noEvents dirs to live broker 'blocked', while failing closed on PID/session/remote/start-time mismatches", async () => {
    const eventsDir = join(dir, "live-broker-events");
    await writeEventFile(eventsDir, `pane-7-${BASE_NOW_MS - 500}-ev-500-11111111.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 500,
      pid: 500,
      ancestors: [500, 4000, 100],
    });

    const clockMs = BASE_NOW_MS;
    const broker = new HookDecisionBroker({ defaultWaitMs: 30_000, now: () => clockMs });
    cleanups.push(() => broker.stop());
    const lookup = (paneId: string, sessionId: string) => broker.getActivePermission(paneId, sessionId);
    const proc = makeClaudeProc("tmux:%7", 4000);

    // 1. Before admission: disk UserPromptSubmit -> working
    const before = await readLocalPaneHookStatusDetailed({
      paneId: "tmux:%7",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      proc,
      eventsDir,
      readProcessStartTimeMs: async () => PROC_START_MS,
      now: () => clockMs,
      getActiveHookPermission: lookup,
    });
    expect(before).toEqual({
      hook: {
        status: "working",
        latestEvent: "UserPromptSubmit",
        latestEventTs: BASE_NOW_MS - 500,
        hasData: true,
        activePermission: null,
      },
      fallbackReason: null,
    });

    // 2. Active sync broker wait -> elevates to blocked with liveBrokerPermission: true
    const conn = makeFakeBrokerConnection();
    const admitted = broker.admit({
      connection: conn,
      paneId: "tmux:%7",
      sessionId: SESSION_A,
      toolName: "Bash",
      ts: BASE_NOW_MS - 100,
      ancestors: [505, 4000, 100],
    });
    if (!admitted.admitted) throw new Error("expected admit");

    const elevated = await readLocalPaneHookStatusDetailed({
      paneId: "tmux:%7",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      proc,
      eventsDir,
      readProcessStartTimeMs: async () => PROC_START_MS,
      now: () => clockMs,
      getActiveHookPermission: lookup,
    });
    expect(elevated).toEqual({
      hook: {
        status: "blocked",
        latestEvent: "PermissionRequest",
        latestEventTs: BASE_NOW_MS - 100,
        hasData: true,
        activePermission: null,
        liveBrokerPermission: true,
      },
      fallbackReason: null,
    });

    // 3. Even when eventsDir does not exist yet (dirListing: noEvents) -> STILL elevates after validation passes!
    const noDisk = await readLocalPaneHookStatusDetailed({
      paneId: "tmux:%7",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      proc,
      eventsDir: join(dir, "missing-events-dir"),
      dirListing: { ok: false, reason: "noEvents" },
      readProcessStartTimeMs: async () => PROC_START_MS,
      now: () => clockMs,
      getActiveHookPermission: lookup,
    });
    expect(noDisk).toEqual({
      hook: {
        status: "blocked",
        latestEvent: "PermissionRequest",
        latestEventTs: BASE_NOW_MS - 100,
        hasData: true,
        activePermission: null,
        liveBrokerPermission: true,
      },
      fallbackReason: null,
    });

    // 4. Fail-closed checks: wrong sessionId, wrong paneId, remote pane, foreground_unknown, mismatched PID, predates process start, null startMs
    const wrongSession = await readLocalPaneHookStatusDetailed({
      paneId: "tmux:%7",
      expectedAgent: "claude",
      expectedSessionId: SESSION_B,
      proc,
      eventsDir: join(dir, "missing-events-dir"),
      readProcessStartTimeMs: async () => PROC_START_MS,
      now: () => clockMs,
      getActiveHookPermission: lookup,
    });
    expect(wrongSession.hook).toEqual(UNKNOWN_HOOK_STATUS);

    const wrongPid = await readLocalPaneHookStatusDetailed({
      paneId: "tmux:%7",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      proc: makeClaudeProc("tmux:%7", 9999),
      eventsDir: join(dir, "missing-events-dir"),
      readProcessStartTimeMs: async () => PROC_START_MS,
      now: () => clockMs,
      getActiveHookPermission: lookup,
    });
    expect(wrongPid.hook).toEqual(UNKNOWN_HOOK_STATUS);

    const predatesStart = await readLocalPaneHookStatusDetailed({
      paneId: "tmux:%7",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      proc,
      eventsDir: join(dir, "missing-events-dir"),
      readProcessStartTimeMs: async () => BASE_NOW_MS - 50,
      now: () => clockMs,
      getActiveHookPermission: lookup,
    });
    expect(predatesStart.hook).toEqual(UNKNOWN_HOOK_STATUS);

    const unknownStart = await readLocalPaneHookStatusDetailed({
      paneId: "tmux:%7",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      proc,
      eventsDir: join(dir, "missing-events-dir"),
      readProcessStartTimeMs: async () => null,
      now: () => clockMs,
      getActiveHookPermission: lookup,
    });
    expect(unknownStart.hook).toEqual(UNKNOWN_HOOK_STATUS);

    const fgUnknown = await readLocalPaneHookStatusDetailed({
      paneId: "tmux:%7",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      proc: { ...proc, foreground_unknown: true },
      eventsDir,
      readProcessStartTimeMs: async () => PROC_START_MS,
      now: () => clockMs,
      getActiveHookPermission: lookup,
    });
    expect(fgUnknown).toEqual({ hook: UNKNOWN_HOOK_STATUS, fallbackReason: "foregroundUnknown" });

    const remoteSpy = vi.fn(lookup);
    const remoteRes = await readLocalPaneHookStatusDetailed({
      paneId: "hc:mac/t1",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      proc: makeClaudeProc("hc:mac/t1", 4000),
      eventsDir,
      readProcessStartTimeMs: async () => PROC_START_MS,
      now: () => clockMs,
      getActiveHookPermission: remoteSpy,
    });
    expect(remoteRes).toEqual({ hook: UNKNOWN_HOOK_STATUS, fallbackReason: "remotePane" });
    expect(remoteSpy).not.toHaveBeenCalled();

    // 5. Once decided (resolved), elevation stops immediately -> back to disk working
    const resolved = await broker.resolve(admitted.entry.requestId, { type: "allow" });
    expect(resolved.type).toBe("resolved");
    const afterResolve = await readLocalPaneHookStatusDetailed({
      paneId: "tmux:%7",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      proc,
      eventsDir,
      readProcessStartTimeMs: async () => PROC_START_MS,
      now: () => clockMs,
      getActiveHookPermission: lookup,
    });
    expect(afterResolve.hook).toMatchObject({ status: "working", latestEvent: "UserPromptSubmit" });
    expect(afterResolve.hook.liveBrokerPermission).toBeUndefined();
  });

  it("tmux shadow comparison and hook-first status + herdr-core + backend-registry elevate live broker waits to blocked and clear on cancel/resolve/expiry (#409)", async () => {
    // 1. Verify preferHookStatus stays off by default
    expect(muxSettings.schema.parse({}).preferHookStatus).toBe(false);

    let clockMs = BASE_NOW_MS;
    const broker = new HookDecisionBroker({ defaultWaitMs: 10_000, now: () => clockMs });
    cleanups.push(() => broker.stop());
    const lookup = (paneId: string, sessionId: string) => broker.getActivePermission(paneId, sessionId);

    // 2. tmux with preferHookStatus: false (default): observeHookShadow MUST see blocked agreement (0 hookWorkingScreenBlocked)
    const tmuxStateDir = join(dir, "live-tmux-sessions");
    const tmuxEventsDir = join(dir, "live-tmux-events");
    await writeTmuxSessionHook(
      { paneId: "%7", agent: "claude", kind: "id", value: SESSION_A, pid: 4300 },
      { stateDir: tmuxStateDir },
    );
    await writeEventFile(tmuxEventsDir, `pane-7-${BASE_NOW_MS - 500}-ev-500-11111111.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
      ts: BASE_NOW_MS - 500,
      pid: 500,
      ancestors: [500, 4300, 100],
    });
    const paneRow = [
      "%7", "$0", "work", "@0", "main", "0", "1", "/work", "100", "/dev/ttys001", "claude", "0", "0", "0", "120", "40", "claude",
    ].join(TMUX_FIELD_SEP);
    let currentScreen = "Do you want to proceed?\n❯ 1. Yes\n  2. No\n";
    let preferHook = false;

    const settings = makeSubscribableSettings(muxSettings.schema.parse({ backendMode: "auto", preferHookStatus: false }));
    let seenTmuxLookup = false;
    let seenHcLookup = false;
    const hcServer = await FakeHcServer.create(dir, "live-hc.sock");
    cleanups.push(() => hcServer.close());
    const hcStateDir = join(dir, "live-hc-sessions");
    const hcEventsDir = join(dir, "live-hc-events");
    await writeHcSessionHook(
      { address: "t1", agent: "claude", kind: "id", value: SESSION_A, pid: 4400 },
      { hookStateDir: hcStateDir },
    );
    hcServer.on("terminal.list", () => ({
      terminals: [
        {
          address: "t1",
          app: "claude",
          status: { state: "working", app: "claude" },
          status_ms: BASE_NOW_MS - 400,
          turn: 1,
          pid: 100,
          cwd: "/work",
          foreground: { pid: 4400, name: "claude", argv: ["claude"], cwd: "/work" },
          labels: {},
        },
      ],
    }));

    const registry = createBackendRegistry({
      settings: settings.source,
      debounceMs: 0,
      getActiveHookPermission: lookup,
      createTmux: (runtime) => {
        seenTmuxLookup = typeof runtime.getActiveHookPermission === "function";
        return createTmuxClient({
          execTmux: async (args) => {
            if (args[0] === "list-panes") return { stdout: `${paneRow}\n`, stderr: "" };
            if (args[0] === "capture-pane") return { stdout: currentScreen, stderr: "" };
            return { stdout: "", stderr: "" };
          },
          inspectProcess: async () => makeClaudeProc("tmux:%7", 4300),
          hookStore: { stateDir: tmuxStateDir, eventsDir: tmuxEventsDir },
          snapshotCacheTtlMs: 0,
          preferHookStatus: () => preferHook || runtime.preferHookStatus(),
          readProcessStartTimeMs: async () => PROC_START_MS,
          now: () => clockMs,
          getActiveHookPermission: runtime.getActiveHookPermission,
        });
      },
      createHerdrCore: (_socketPath, runtime) => {
        seenHcLookup = typeof runtime.getActiveHookPermission === "function";
        return createHerdrCoreClient({
          socketPath: hcServer.socketPath,
          hookStateDir: hcStateDir,
          hookEventsDir: hcEventsDir,
          home: dir,
          env: {},
          snapshotCacheTtlMs: 0,
          preferHookStatus: runtime.preferHookStatus,
          readProcessStartTimeMs: async () => PROC_START_MS,
          now: () => clockMs,
          getActiveHookPermission: runtime.getActiveHookPermission,
        });
      },
    });
    cleanups.push(() => registry.stop());

    const tmuxClient = (await registry.getTmuxClient()) as TmuxClient;
    expect(seenTmuxLookup).toBe(true);

    // Admit sync permission on tmux:%7 while disk only has UserPromptSubmit and screen is blocked
    const tmuxConn = makeFakeBrokerConnection();
    const tmuxAdmit = broker.admit({
      connection: tmuxConn,
      paneId: "tmux:%7",
      sessionId: SESSION_A,
      toolName: "Bash",
      ts: BASE_NOW_MS - 100,
      ancestors: [505, 4300, 100],
    });
    if (!tmuxAdmit.admitted) throw new Error("expected admit");

    // Two polls spanning >= 1500ms with preferHookStatus OFF: observeHookShadow sees agreement, ZERO hookWorkingScreenBlocked!
    await tmuxClient.snapshotState();
    clockMs += 2_000;
    await tmuxClient.snapshotState();
    const shadow = tmuxClient.getHookStatusComparison();
    expect(shadow).toMatchObject({
      agreements: 2,
      disagreements: { total: 0, hookWorkingScreenBlocked: 0 },
    });

    // Flip preferHookStatus ON with working screen: tmux elevates to blocked while broker waits, then back to working on cancel
    preferHook = true;
    currentScreen = "⠋ Running tool...\nesc to interrupt\n";
    expect((await tmuxClient.agentList()).agents[0]?.agent_status).toBe("blocked");
    expect(broker.cancel(tmuxAdmit.entry.requestId, "resolved_in_terminal")).toBe(true);
    expect((await tmuxClient.agentList()).agents[0]?.agent_status).toBe("working");

    // 3. herdr-core with preferHookStatus ON and NO disk events yet: OSC says working, live broker elevates to blocked, expires back to working
    settings.push(muxSettings.schema.parse({ backendMode: "auto", preferHookStatus: true }), "2");
    const hcClient = (await registry.getHerdrCoreClient()) as HerdrCoreClient;
    expect(seenHcLookup).toBe(true);

    const hcConn = makeFakeBrokerConnection();
    const hcAdmit = broker.admit({
      connection: hcConn,
      paneId: "hc:t1",
      sessionId: SESSION_A,
      toolName: "Bash",
      ts: clockMs - 50,
      waitMs: 5_000,
      ancestors: [506, 4400, 100],
    });
    if (!hcAdmit.admitted) throw new Error("expected admit");
    expect((await hcClient.agentList()).agents[0]?.agent_status).toBe("blocked");

    // Advance past broker waitMs -> expires, herdr-core falls back to OSC "working"
    clockMs += 5_000;
    expect((await hcClient.agentList()).agents[0]?.agent_status).toBe("working");
  });
});
