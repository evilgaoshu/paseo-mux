import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginNotificationSendInput, PluginNotifications } from "@getpaseo/plugin/server";
import {
  AgentInfoResultSchema,
  AgentListResultSchema,
  PaneListResultSchema,
  PaneProcessIdentityResultSchema,
  PaneProcessInfoResultSchema,
} from "../server/backend/protocol.js";
import { FinishedUnseenStore } from "../server/finished-unseen.js";
import { harnesses } from "../server/harness/registry.js";
import { createMuxNotifier } from "../server/notifications.js";
import { DisposeScope } from "../server/backend/dispose-scope.js";
import { refreshRexBlockState } from "../server/rex/block-events.js";
import { inspectRexBlock, type RexBlockInspectDeps } from "../server/rex/block-inspect.js";
import { createRexClient } from "../server/rex/client.js";
import { RexBlockRegistry, RexTransport, resolveRexCoreConfig } from "../server/rex/core.js";
import type { RawRexBlock, RexBlockInspectState } from "../server/rex/parse.js";
import { MAX_REMOTE_STALE_FAILURES } from "../server/rex/transport.js";
import { registerManagementRpcs } from "../server/rpc.js";
import { muxOverviewRpc } from "../shared/rpc.js";

const REMOTE = "dev@remote.example.com";
const SHELL_PANE = `rex:${REMOTE}/block:b-shell`;
const AGENT_PANE = `rex:${REMOTE}/block:b-claude`;

interface RemoteFixtureState {
  lsError: Error | null;
  windowError: Error | null;
  blockErrors: Partial<Record<string, Partial<Record<string, Error | null>>>>;
  blocks: Array<{
    id: string;
    label: string;
    processPayload: Record<string, unknown>;
    programStatusPayload: Record<string, unknown>;
    pwdPayload: Record<string, unknown>;
    titlePayload: Record<string, unknown>;
    resumePayload: Record<string, unknown>;
  }>;
  /** Optional gate that pauses remote SSH calls while testing stale-while-revalidate. */
  remoteGate: Promise<void> | null;
  calls: Array<{ host: string | null; rest: string[] }>;
}

function makeRemoteFixture() {
  const state: RemoteFixtureState = {
    lsError: null,
    windowError: null,
    blockErrors: {},
    remoteGate: null,
    calls: [],
    blocks: [
      {
        id: "block:b-shell",
        label: "shell",
        processPayload: {
          child: { pid: 4000, name: "zsh" },
          foreground: { pid: 4000, name: "zsh", argv0: "-zsh", cwd: "/srv/app" },
          tty: "/dev/pts/3",
        },
        programStatusPayload: { records: [] },
        pwdPayload: { pwd: "file://remote.example.com/srv/app" },
        titlePayload: { title: "zsh" },
        resumePayload: { records: [] },
      },
      {
        id: "block:b-claude",
        label: "claude",
        processPayload: {
          child: { pid: 5000, name: "zsh" },
          foreground: { pid: 5100, name: "claude", argv0: "claude", argv: ["claude"], cwd: "/srv/app" },
          tty: "/dev/pts/4",
        },
        programStatusPayload: { records: [{ app: "claude", state: "working", title: "Refactoring" }] },
        pwdPayload: { pwd: "file://remote.example.com/srv/app" },
        titlePayload: { title: "Claude" },
        resumePayload: {
          records: [{ program: "claude", argv: ["claude", "--resume", "11111111-2222-3333-4444-555555555555"], chosen: true }],
        },
      },
    ],
  };

  const execRex = async (args: readonly string[]) => {
    const hostIdx = args.indexOf("-S");
    const host = hostIdx !== -1 ? (args[hostIdx + 1] ?? null) : null;
    const rest = args.filter(
      (arg, i) => arg !== "--autostart=false" && arg !== "-S" && (hostIdx === -1 || i !== hostIdx + 1),
    );
    state.calls.push({ host, rest });

    if (!host) {
      if (rest[0] === "version") return { stdout: JSON.stringify({ rex_version: "0.9.0" }), stderr: "" };
      if (rest[0] === "server" && rest[1] === "status") {
        return { stdout: JSON.stringify({ rex_version: "0.9.0", sessions: 0, blocks: 0 }), stderr: "" };
      }
      if (rest[0] === "hosts") {
        return { stdout: JSON.stringify({ hosts: [{ host: { label: REMOTE } }] }), stderr: "" };
      }
      if (rest[0] === "ls") return { stdout: JSON.stringify({ sessions: [] }), stderr: "" };
      return { stdout: "{}", stderr: "" };
    }

    if (state.remoteGate) {
      await state.remoteGate;
    }

    if (rest[0] === "ls") {
      if (state.lsError) throw state.lsError;
      return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "remote-ws" }] }), stderr: "" };
    }
    if (rest[0] === "window") {
      if (state.windowError) throw state.windowError;
      return {
        stdout: JSON.stringify({
          windows: [
            {
              window_id: "window:w-1",
              label: "Main",
              focused_block_id: state.blocks[0]?.id ?? null,
              layers: [
                {
                  blocks: state.blocks.map((b) => ({
                    block_id: b.id,
                    label: b.label,
                    creator_name: "com.superlogical.terminal",
                  })),
                },
              ],
            },
          ],
        }),
        stderr: "",
      };
    }
    if (rest[0] === "block" && rest[1] === "call") {
      const bIdx = rest.indexOf("-b");
      const blockId = rest[bIdx + 1]!;
      const method = rest[bIdx + 2]!;
      const overrideErr = state.blockErrors[blockId]?.[method] ?? state.blockErrors[blockId]?.["*"];
      if (overrideErr) throw overrideErr;
      const block = state.blocks.find((b) => b.id === blockId);
      if (!block) {
        throw Object.assign(new Error(`block not found: ${blockId}`), {
          code: 3,
          stderr: `Error: block not found: ${blockId}`,
        });
      }
      if (method === "process") return { stdout: JSON.stringify(block.processPayload), stderr: "" };
      if (method === "program_status") return { stdout: JSON.stringify(block.programStatusPayload), stderr: "" };
      if (method === "pwd") return { stdout: JSON.stringify(block.pwdPayload), stderr: "" };
      if (method === "title") return { stdout: JSON.stringify(block.titlePayload), stderr: "" };
      if (method === "program_resume_records") return { stdout: JSON.stringify(block.resumePayload), stderr: "" };
      if (method === "input_mode") return { stdout: JSON.stringify({ echo: false, canonical: false, signals: true }), stderr: "" };
      if (method === "modes") return { stdout: JSON.stringify({ screen: "primary", modes: [] }), stderr: "" };
      return { stdout: "{}", stderr: "" };
    }
    return { stdout: "{}", stderr: "" };
  };

  return { state, execRex };
}

describe("Rex remote stale facts, probe failure resilience, and stale-status safety (#248)", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "paseo-rex-stale-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it("serves stale cached pane.process_info and pane.process_identity after TTL expiry without blocking on slow SSH, while refreshing in background", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-12T12:00:00.000Z"));
    const { state, execRex } = makeRemoteFixture();
    const client = createRexClient({
      home: dir,
      env: {},
      localCacheTtlMs: 1_500,
      remoteCacheTtlMs: 15_000,
      remoteMaxStaleMs: 60_000,
      hostListCacheTtlMs: 60_000,
      remoteColdWaitMs: 5_000,
      execRex,
    });

    // 1. Cold warm-up populates the cache.
    const initialPanes = PaneListResultSchema.parse(await client.request("pane.list", {}));
    expect(initialPanes.panes.map((p) => p.pane_id)).toEqual([SHELL_PANE, AGENT_PANE]);
    expect(initialPanes.panes[0]?.stale).toBeUndefined();

    // 2. Advance wall clock past TTL (15s) while within max stale age (60s), and stall SSH behind a gate.
    vi.setSystemTime(new Date("2026-12-12T12:00:20.000Z"));
    let releaseSsh!: () => void;
    state.remoteGate = new Promise<void>((resolve) => {
      releaseSsh = resolve;
    });
    // Change remote state so we can observe the background refresh completing later.
    state.blocks[0]!.processPayload = {
      child: { pid: 4000, name: "zsh" },
      foreground: { pid: 4055, name: "vim", argv0: "vim", cwd: "/srv/app" },
      tty: "/dev/pts/3",
    };
    state.calls.length = 0;

    // 3. `cached: true` calls MUST resolve immediately from stale data (well under FACTS_DEADLINE_MS) without
    //    awaiting the stalled SSH gate, and trigger one background refresh.
    const timed = <T>(p: Promise<T>): Promise<T> =>
      Promise.race([
        p,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("stalled on live SSH after TTL expiry")), 150)),
      ]);
    const cachedProc = PaneProcessInfoResultSchema.parse(
      await timed(client.request("pane.process_info", { pane_id: SHELL_PANE, cached: true })),
    );
    expect(cachedProc.process_info.foreground_process_group_id).toBe(4000);
    expect(cachedProc.process_info.foreground_processes[0]?.name).toBe("zsh");

    const cachedId = PaneProcessIdentityResultSchema.parse(
      await timed(client.request("pane.process_identity", { pane_id: AGENT_PANE, cached: true })),
    );
    expect(cachedId).toMatchObject({ remote: true, host: REMOTE, pid: 5100, tty: "/dev/pts/4" });

    // `pane.list` / `agent.list` also serve stale-while-revalidate and mark rows `stale: true`.
    const staleAgents = AgentListResultSchema.parse(await timed(client.request("agent.list", {})));
    expect(staleAgents.agents).toHaveLength(1);
    expect(staleAgents.agents[0]?.stale).toBe(true);

    // Only one remote background fetch started (`ls` coalesced); zero extra per-pane `block call process` calls ran yet.
    expect(state.calls.filter((c) => c.host === REMOTE && c.rest[0] === "ls")).toHaveLength(1);
    expect(state.calls.filter((c) => c.host === REMOTE && c.rest[0] === "block")).toHaveLength(0);

    // 4. Release the SSH gate and let the background refresh settle; next cached read reflects the fresh process (`vim`).
    state.remoteGate = null;
    releaseSsh();
    await vi.waitFor(async () => {
      const refreshed = PaneProcessInfoResultSchema.parse(
        await client.request("pane.process_info", { pane_id: SHELL_PANE, cached: true }),
      );
      expect(refreshed.process_info.foreground_process_group_id).toBe(4055);
      expect(refreshed.process_info.foreground_processes[0]?.name).toBe("vim");
    });
    const freshAgents = AgentListResultSchema.parse(await client.request("agent.list", {}));
    expect(freshAgents.agents[0]?.stale).toBeUndefined();
  });

  it("preserves known agent identity, proc, progStatus, and sessionRef across single SSH block-call failures without erasing them", async () => {
    let clock = 100_000;
    const { state, execRex } = makeRemoteFixture();
    const client = createRexClient({
      home: dir,
      env: {},
      now: () => clock,
      localCacheTtlMs: 0,
      remoteCacheTtlMs: 0,
      remoteMaxStaleMs: 60_000,
      hostListCacheTtlMs: 0,
      execRex,
    });

    // Baseline healthy read.
    const initial = AgentListResultSchema.parse(await client.request("agent.list", {}));
    expect(initial.agents).toHaveLength(1);
    expect(initial.agents[0]).toMatchObject({
      pane_id: AGENT_PANE,
      agent: "claude",
      agent_status: "working",
      agent_session: { kind: "id", value: "11111111-2222-3333-4444-555555555555" },
    });
    expect(initial.agents[0]?.stale).toBeUndefined();

    // Single SSH failure on `process` AND `program_status` for the agent block, and `process` for the shell block.
    clock += 5_000;
    const sshErr = Object.assign(new Error("ssh: connection reset by peer"), { code: 255 });
    state.blockErrors["block:b-claude"] = { process: sshErr, program_status: sshErr };
    state.blockErrors["block:b-shell"] = { process: sshErr };

    const afterSingleFail = AgentListResultSchema.parse(await client.request("agent.list", {}));
    expect(afterSingleFail.agents).toHaveLength(1);
    expect(afterSingleFail.agents[0]).toMatchObject({
      pane_id: AGENT_PANE,
      agent: "claude",
      agent_status: "working",
      stale: true,
      agent_session: { kind: "id", value: "11111111-2222-3333-4444-555555555555" },
    });

    // Partial failure: `process` succeeds (still claude), only `program_status` fails -> preserves `progStatus` with `stale: true`.
    clock += 5_000;
    state.blockErrors["block:b-claude"] = { process: null, program_status: sshErr };
    const afterStatusFail = AgentListResultSchema.parse(await client.request("agent.list", {}));
    expect(afterStatusFail.agents).toHaveLength(1);
    expect(afterStatusFail.agents[0]).toMatchObject({
      pane_id: AGENT_PANE,
      agent: "claude",
      agent_status: "working",
      stale: true,
    });

    // Recovery: SSH succeeds again -> fresh data, `stale` cleared.
    clock += 5_000;
    state.blockErrors = {};
    state.blocks[1]!.programStatusPayload = { records: [{ app: "claude", state: "done", title: "Done" }] };
    const recovered = AgentListResultSchema.parse(await client.request("agent.list", {}));
    expect(recovered.agents).toHaveLength(1);
    expect(recovered.agents[0]).toMatchObject({
      pane_id: AGENT_PANE,
      agent: "claude",
      agent_status: "done",
    });
    expect(recovered.agents[0]?.stale).toBeUndefined();
  });

  it("degrades after MAX_REMOTE_STALE_FAILURES consecutive block-probe failures and enforces remoteMaxStaleMs upper age bound", async () => {
    let clock = 100_000;
    const { state, execRex } = makeRemoteFixture();
    const client = createRexClient({
      home: dir,
      env: {},
      now: () => clock,
      localCacheTtlMs: 0,
      remoteCacheTtlMs: 0,
      remoteMaxStaleMs: 60_000,
      hostListCacheTtlMs: 0,
      execRex,
    });

    // Warm up cleanly.
    expect(AgentListResultSchema.parse(await client.request("agent.list", {})).agents).toHaveLength(1);

    // Consecutive block-level SSH failures: failures 1..MAX-1 preserve, failure #MAX degrades.
    const sshErr = Object.assign(new Error("ssh: broken pipe"), { code: 255 });
    state.blockErrors["block:b-claude"] = { process: sshErr, program_status: sshErr };

    for (let attempt = 1; attempt < MAX_REMOTE_STALE_FAILURES; attempt++) {
      clock += 5_000;
      const res = AgentListResultSchema.parse(await client.request("agent.list", {}));
      expect(res.agents).toHaveLength(1);
      expect(res.agents[0]).toMatchObject({ pane_id: AGENT_PANE, agent: "claude", stale: true });
    }

    // Failure #3 (= MAX_REMOTE_STALE_FAILURES): degrades cleanly (no stale claude left).
    clock += 5_000;
    const degraded = AgentListResultSchema.parse(await client.request("agent.list", {}));
    expect(degraded.agents).toEqual([]);

    // Now verify `remoteMaxStaleMs` upper age bound on TTL-cached remote snapshots & `cached: true` reads.
    let ttlClock = 200_000;
    const ttlFixture = makeRemoteFixture();
    const ttlClient = createRexClient({
      home: dir,
      env: {},
      now: () => ttlClock,
      localCacheTtlMs: 1_500,
      remoteCacheTtlMs: 10_000,
      remoteMaxStaleMs: 30_000,
      hostListCacheTtlMs: 60_000,
      remoteColdWaitMs: 20,
      execRex: ttlFixture.execRex,
    });

    await ttlClient.request("pane.list", {});
    // Advance past `remoteMaxStaleMs` (30s) even with ZERO prior failures, and fail SSH.
    ttlClock += 35_000;
    ttlFixture.state.lsError = Object.assign(new Error("ssh timeout"), { code: 255 });

    // `cached: true` must NOT return stale data past `remoteMaxStaleMs`, and `pane.list` must degrade to empty.
    const pastMaxAgePanes = PaneListResultSchema.parse(await ttlClient.request("pane.list", {}));
    expect(pastMaxAgePanes.panes).toEqual([]);
    await expect(ttlClient.request("pane.process_info", { pane_id: SHELL_PANE, cached: true })).rejects.toThrow();
    await expect(ttlClient.request("pane.process_identity", { pane_id: AGENT_PANE, cached: true })).rejects.toThrow();
  });

  it("updates/clears state immediately on genuine process exit or block disappearance (never confuses empty/exit with failure)", async () => {
    let clock = 100_000;
    const { state, execRex } = makeRemoteFixture();
    const client = createRexClient({
      home: dir,
      env: {},
      now: () => clock,
      localCacheTtlMs: 0,
      remoteCacheTtlMs: 0,
      remoteMaxStaleMs: 60_000,
      hostListCacheTtlMs: 0,
      execRex,
    });

    expect(AgentListResultSchema.parse(await client.request("agent.list", {})).agents).toHaveLength(1);

    // 1. Confirmed exit back to plain shell (`zsh`) with empty `program_status` -> agent MUST clear immediately.
    clock += 2_000;
    state.blocks[1]!.processPayload = {
      child: { pid: 5000, name: "zsh" },
      foreground: { pid: 5000, name: "zsh", argv0: "-zsh", cwd: "/srv/app" },
      tty: "/dev/pts/4",
    };
    state.blocks[1]!.programStatusPayload = { records: [] };
    const afterExit = AgentListResultSchema.parse(await client.request("agent.list", {}));
    expect(afterExit.agents).toEqual([]);
    const panesAfterExit = PaneListResultSchema.parse(await client.request("pane.list", {}));
    expect(panesAfterExit.panes.find((p) => p.pane_id === AGENT_PANE)?.agent).toBeNull();

    // Re-launch claude, then test confirmed `--keep-open` child exit (`last_exit: 0`, no foreground) even if `program_status` fails.
    clock += 2_000;
    state.blocks[1]!.processPayload = {
      child: { pid: 5000, name: "zsh" },
      foreground: { pid: 5200, name: "claude", argv0: "claude", argv: ["claude"], cwd: "/srv/app" },
      tty: "/dev/pts/4",
    };
    state.blocks[1]!.programStatusPayload = { records: [{ app: "claude", state: "idle" }] };
    expect(AgentListResultSchema.parse(await client.request("agent.list", {})).agents).toHaveLength(1);

    clock += 2_000;
    state.blocks[1]!.processPayload = { last_exit: 0, child: null, foreground: null };
    state.blockErrors["block:b-claude"] = { program_status: Object.assign(new Error("ssh glitch"), { code: 255 }) };
    expect(AgentListResultSchema.parse(await client.request("agent.list", {})).agents).toEqual([]);

    // 2. Confirmed block disappearance (block closed in `window ls` OR `block call` returns exit code 3 not found).
    clock += 2_000;
    state.blockErrors = {
      "block:b-claude": {
        "*": Object.assign(new Error("block not found"), { code: 3, stderr: "Error: block not found" }),
      },
    };
    const afterNotFound = PaneListResultSchema.parse(await client.request("pane.list", {}));
    expect(afterNotFound.panes.map((p) => p.pane_id)).toEqual([SHELL_PANE]);

    clock += 2_000;
    state.blockErrors = {};
    state.blocks = [state.blocks[0]!];
    const afterClosed = PaneListResultSchema.parse(await client.request("pane.list", {}));
    expect(afterClosed.panes.map((p) => p.pane_id)).toEqual([SHELL_PANE]);
  });

  it("never serves stale data on live (cached: false / omitted) validation, identity, launch, or write paths, and fails on probe errors", async () => {
    const clock = 100_000;
    const { state, execRex } = makeRemoteFixture();
    const client = createRexClient({
      home: dir,
      env: {},
      now: () => clock,
      localCacheTtlMs: 60_000,
      remoteCacheTtlMs: 60_000,
      remoteMaxStaleMs: 120_000,
      hostListCacheTtlMs: 60_000,
      remoteColdWaitMs: 5_000,
      execRex,
    });

    // Warm the cache (claude PID 5100, working; shell PID 4000, zsh).
    await client.request("pane.list", {});

    // Change live PID to 9999 and status to idle while cache is warm (and again after TTL expiry).
    state.blocks[1]!.processPayload = {
      child: { pid: 5000, name: "zsh" },
      foreground: { pid: 9999, name: "claude", argv0: "claude", argv: ["claude"], cwd: "/srv/app" },
      tty: "/dev/pts/4",
    };
    state.blocks[1]!.programStatusPayload = { records: [{ app: "claude", state: "idle" }] };

    // Live paths MUST observe live PID 9999 and live status `idle`, ignoring warm cache PID 5100 / `working`.
    const liveProc = PaneProcessInfoResultSchema.parse(
      await client.request("pane.process_info", { pane_id: AGENT_PANE }),
    );
    expect(liveProc.process_info.foreground_process_group_id).toBe(9999);

    const liveId = PaneProcessIdentityResultSchema.parse(
      await client.request("pane.process_identity", { pane_id: AGENT_PANE, cached: false }),
    );
    expect(liveId.pid).toBe(9999);

    const liveAgent = AgentInfoResultSchema.parse(await client.request("agent.get", { target: AGENT_PANE }));
    expect(liveAgent.agent.agent_status).toBe("idle");
    expect(liveAgent.agent.stale).toBeUndefined();

    // Now break ONLY `block call process` / `program_status` over SSH (`ls` and `window ls` still succeed!).
    // All live paths MUST throw instead of returning stale cached data or empty process info.
    const sshErr = Object.assign(new Error("ssh: connect failed"), { code: 255 });
    state.blockErrors["block:b-claude"] = { process: sshErr, program_status: sshErr };
    state.blockErrors["block:b-shell"] = { process: sshErr };

    await expect(client.request("pane.process_info", { pane_id: AGENT_PANE })).rejects.toThrow(/connect failed/);
    await expect(client.request("pane.process_info", { pane_id: AGENT_PANE, cached: false })).rejects.toThrow(/connect failed/);
    await expect(client.request("pane.process_identity", { pane_id: AGENT_PANE })).rejects.toThrow(/connect failed/);
    await expect(client.request("agent.list", { terminal_id: AGENT_PANE })).rejects.toThrow(/connect failed/);
    await expect(client.request("agent.get", { target: AGENT_PANE })).rejects.toThrow(/connect failed/);

    // `agent.start` on a shell pane whose live `process` read fails MUST throw and send ZERO bytes.
    const callsBeforeStart = state.calls.length;
    await expect(client.startAgent({ kind: "claude", paneId: SHELL_PANE })).rejects.toThrow(/connect failed/);
    const writesDuringStart = state.calls
      .slice(callsBeforeStart)
      .filter((c) => c.rest[0] === "send" || c.rest[0] === "send-key" || (c.rest[0] === "api" && c.rest.includes("block.event")));
    expect(writesDuringStart).toEqual([]);

    // `agent.prompt`: if `agentGet` succeeds (idle) and then live pre-write `program_status` fails, MUST throw with ZERO writes!
    state.blockErrors = {};
    let progStatusCalls = 0;
    const promptClient = createRexClient({
      home: dir,
      env: {},
      now: () => clock,
      localCacheTtlMs: 60_000,
      remoteCacheTtlMs: 60_000,
      hostListCacheTtlMs: 60_000,
      execRex: async (args) => {
        if (args.includes("program_status") && ++progStatusCalls >= 2) {
          throw sshErr;
        }
        return execRex(args);
      },
    });
    const callsBeforePrompt = state.calls.length;
    await expect(
      promptClient.agentPrompt({ target: AGENT_PANE, text: "hello", expectedPid: 9999 }),
    ).rejects.toThrow(/connect failed/);
    const writesDuringPrompt = state.calls
      .slice(callsBeforePrompt)
      .filter((c) => c.rest[0] === "send" || c.rest[0] === "send-key" || (c.rest[0] === "api" && c.rest.includes("block.event")));
    expect(writesDuringPrompt).toEqual([]);

    // Meanwhile, overview `cached: true` STILL returns the warm cached PID (5100) cleanly without failing!
    const overviewCached = PaneProcessInfoResultSchema.parse(
      await client.request("pane.process_info", { pane_id: AGENT_PANE, cached: true }),
    );
    expect(overviewCached.process_info.foreground_process_group_id).toBe(5100);
  });

  it("never triggers finished-unseen markers or notifications from stale agent status (unit + mux.overview integration)", async () => {
    // Part A: Direct unit verification on FinishedUnseenStore & MuxNotifier.
    const store = new FinishedUnseenStore({ now: () => 1_000 });
    const sent: PluginNotificationSendInput[] = [];
    const notifier = createMuxNotifier({
      send: async (input) => {
        sent.push(input);
        return { status: "sent", notificationId: `n-${sent.length}` };
      },
    });

    // Establish fresh `working` baseline.
    expect(
      store.observePane({
        terminalId: AGENT_PANE,
        sessionRef: { kind: "id", value: "s-1" },
        status: "working",
        agentKind: "claude",
        stateChangeSeq: 1,
        observedAt: 1_000,
      }),
    ).toBe(false);
    expect(
      notifier.observePane({
        terminalId: AGENT_PANE,
        paneId: AGENT_PANE,
        sessionRef: { kind: "id", value: "s-1" },
        status: "working",
        agentKind: "claude",
        stateChangeSeq: 1,
        observedAt: 1_000,
        newlyFinishedUnseen: false,
        notificationsEnabled: true,
      }),
    ).toBe(false);

    // Stale `done` and stale `blocked` observations MUST NOT trigger unseen markers or notifications.
    expect(
      store.observePane({
        terminalId: AGENT_PANE,
        sessionRef: { kind: "id", value: "s-1" },
        status: "done",
        completionSeq: 2,
        agentKind: "claude",
        stateChangeSeq: 2,
        observedAt: 2_000,
        stale: true,
      }),
    ).toBe(false);
    expect(store.isUnseen(AGENT_PANE, { kind: "id", value: "s-1" }, "claude")).toBe(false);

    expect(
      notifier.observePane({
        terminalId: AGENT_PANE,
        paneId: AGENT_PANE,
        sessionRef: { kind: "id", value: "s-1" },
        status: "blocked",
        agentKind: "claude",
        stateChangeSeq: 2,
        observedAt: 2_000,
        newlyFinishedUnseen: false,
        notificationsEnabled: true,
        stale: true,
      }),
    ).toBe(false);
    expect(sent).toHaveLength(0);

    // Part B: End-to-end `mux.overview` with real `RexClient` + `FinishedUnseenStore` + `PluginNotifications`.
    let clock = 500_000;
    const { state, execRex } = makeRemoteFixture();
    const rexClient = createRexClient({
      home: dir,
      env: {},
      now: () => clock,
      localCacheTtlMs: 1_500,
      remoteCacheTtlMs: 15_000,
      remoteMaxStaleMs: 60_000,
      hostListCacheTtlMs: 60_000,
      remoteColdWaitMs: 5_000,
      execRex,
    });
    const overviewSent: PluginNotificationSendInput[] = [];
    const notifications: PluginNotifications = {
      send: async (input) => {
        overviewSent.push(input);
        return { status: "sent", notificationId: `ov-${overviewSent.length}` };
      },
    };
    const overviewUnseen = new FinishedUnseenStore({ now: () => clock });
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stop = registerManagementRpcs(
      {
        handle(def: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) {
          handlers.set(def.name, fn);
        },
      } as never,
      {
        harnesses,
        rexClient,
        now: () => clock,
        finishedUnseen: overviewUnseen,
        notifications,
        readSettings: async () => ({
          piEnabled: true,
          backendMode: "rex",
          notificationsEnabled: true,
        }),
        companionStatus: async () => ({ state: "current" }),
        paseoUsageGuard: async () => ({ configPath: "", usageEnabled: false, safe: true, warning: null }),
        cliVersions: async () => ({ backends: { herdrCore: null, rex: "0.9.0", tmux: null }, agents: {} }),
      },
    );

    const paseo = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) } };
    const callOverview = async () =>
      (await handlers.get(muxOverviewRpc.name)!({ noAutoStart: false }, { paseo })) as {
        workspaces: Array<{ tabs: Array<{ agents: Array<{ terminalId: string; plain: boolean; program: string | null; isShell: boolean; status: string; finishedUnseen: boolean }> }> }>;
      };

    try {
      // 1. Initial fresh overview at t=500_000: remote claude is `working`, remote shell is `zsh` (`isShell: true`).
      const ov1 = await callOverview();
      const rows1 = ov1.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents));
      const shellRow1 = rows1.find((r) => r.terminalId === SHELL_PANE);
      const claudeRow1 = rows1.find((r) => r.terminalId === AGENT_PANE);
      expect(shellRow1).toMatchObject({ plain: true, program: "zsh", isShell: true });
      expect(claudeRow1).toMatchObject({ plain: false, status: "working", finishedUnseen: false });

      // 2. Suppose the turn finished while user was viewing (`markTurnCompleted` + seen), so baseline is now `done` & seen.
      overviewUnseen.markTurnCompleted(AGENT_PANE, { kind: "id", value: "11111111-2222-3333-4444-555555555555" });
      overviewUnseen.clearTerminal(AGENT_PANE);
      expect(overviewUnseen.isUnseen(AGENT_PANE, { kind: "id", value: "11111111-2222-3333-4444-555555555555" }, "claude")).toBe(false);

      // 3. TTL expires (clock += 20s) while SSH is stalled: overview serves stale snapshot (`working` for claude, `zsh` for shell).
      //    - Shell row MUST NOT flicker to `program: null` ("Terminal")!
      //    - Stale `working` snapshot MUST NOT roll `overviewUnseen` baseline back from `done` to `working`!
      clock += 20_000;
      let releaseRefresh!: () => void;
      state.remoteGate = new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      });
      state.blocks[1]!.programStatusPayload = { records: [{ app: "claude", state: "done", title: "Finished" }] };

      const ov2 = await callOverview();
      const rows2 = ov2.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents));
      expect(rows2.find((r) => r.terminalId === SHELL_PANE)).toMatchObject({ plain: true, program: "zsh", isShell: true });
      expect(rows2.find((r) => r.terminalId === AGENT_PANE)).toMatchObject({ plain: false, status: "working", finishedUnseen: false });
      expect(overviewSent).toHaveLength(0);

      // 4. Background refresh finishes with `done` (the turn already marked completed & seen in step 2).
      //    Because step 3's stale `working` did NOT roll back the baseline, step 4 MUST NOT raise a false unseen dot or notification!
      state.remoteGate = null;
      releaseRefresh();
      await vi.waitFor(async () => {
        const ov3 = await callOverview();
        const claudeRow3 = ov3.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents)).find((r) => r.terminalId === AGENT_PANE);
        expect(claudeRow3?.status).toBe("done");
        expect(claudeRow3?.finishedUnseen).toBe(false);
      });
      expect(overviewSent).toHaveLength(0);

      // 5. Now start a genuine new turn (`working` -> `done`) on fresh reads -> MUST mark finished-unseen and notify!
      clock += 20_000;
      state.blocks[1]!.programStatusPayload = { records: [{ app: "claude", state: "working", title: "Turn 2" }] };
      await callOverview(); // triggers bg refresh to working
      await vi.waitFor(async () => {
        const ovW = await callOverview();
        const row = ovW.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents)).find((r) => r.terminalId === AGENT_PANE);
        expect(row?.status).toBe("working");
      });

      clock += 20_000;
      state.blocks[1]!.programStatusPayload = { records: [{ app: "claude", state: "done", title: "Turn 2 done" }] };
      await callOverview(); // triggers bg refresh to done
      await vi.waitFor(async () => {
        const ovD = await callOverview();
        const row = ovD.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents)).find((r) => r.terminalId === AGENT_PANE);
        expect(row?.status).toBe("done");
        expect(row?.finishedUnseen).toBe(true);
      });
      expect(overviewSent).toHaveLength(1);
      expect(overviewSent[0]?.title).toContain("finished");
    } finally {
      stop();
      rexClient.dispose();
    }
  });

  it("preserves block state across a single SSH error during observer targeted refresh without emitting fake agent-lost events", async () => {
    let clock = 100_000;
    const { state, execRex } = makeRemoteFixture();
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdout,
      kill: () => true,
    });
    const client = createRexClient({
      home: dir,
      env: {},
      now: () => clock,
      localCacheTtlMs: 1_500,
      remoteCacheTtlMs: 15_000,
      remoteMaxStaleMs: 60_000,
      debounceMs: 10,
      minReconcileIntervalMs: 0,
      safetyReconcileIntervalMs: 0,
      execRex,
      spawnRex: () => child,
    });

    const sub = client.subscribe([
      { type: "pane.agent_detected", pane_id: AGENT_PANE },
      { type: "pane.agent_status_changed", pane_id: AGENT_PANE },
    ]);
    const iter = sub[Symbol.asyncIterator]();
    const received: Array<{ event: string; data: unknown }> = [];
    const pump = (async () => {
      for await (const ev of { [Symbol.asyncIterator]: () => iter }) {
        received.push(ev);
      }
    })();

    try {
      await vi.waitFor(() => {
        expect(received.some((e) => e.event === "observer.connected")).toBe(true);
      });

      // Trigger targeted full block refresh (`scopes: ["all"]`) while `process` + `program_status` fail once over SSH.
      clock += 2_000;
      const sshErr = Object.assign(new Error("ssh: temporary glitch"), { code: 255 });
      state.blockErrors["block:b-claude"] = { process: sshErr, program_status: sshErr };
      stdout.write(
        `${JSON.stringify({
          type: "block_event",
          session_id: "session:s-1",
          block_id: "block:b-claude",
          name: "unknown_state_change",
          payload: {},
        })}\n`,
      );

      // Wait for the targeted `block call process` attempt to run.
      await vi.waitFor(() => {
        const procCalls = state.calls.filter(
          (c) => c.host === REMOTE && c.rest[0] === "block" && c.rest.includes("block:b-claude") && c.rest.includes("process"),
        );
        expect(procCalls.length).toBeGreaterThanOrEqual(2);
      });
      await new Promise((r) => setTimeout(r, 40));

      // MUST NOT have emitted a bogus `pane.agent_detected(agent: null)` or `pane.agent_status_changed(unknown)`!
      expect(received.filter((e) => e.event === "pane.agent_detected" || e.event === "pane.agent_status_changed")).toEqual([]);
    } finally {
      sub.close();
      stdout.end();
      await pump.catch(() => undefined);
      client.dispose();
    }
  });

  it("gates refreshRexBlockState pwd/title/session retention on withinAge for remote and local blocks (#318)", async () => {
    const sshErr = Object.assign(new Error("ssh: connection reset by peer"), { code: 255 });

    const makeHarness = (host: string | null, remoteMaxStaleMs = 60_000) => {
      let clock = 100_000;
      const errors: Partial<Record<string, Error | null>> = {};
      const payloads: Record<string, unknown> = {
        process: {
          child: { pid: 5000, name: "zsh" },
          foreground: { pid: 5100, name: "claude", argv0: "claude", argv: ["claude"], cwd: "/srv/app" },
          tty: "/dev/pts/4",
        },
        program_status: { records: [{ app: "claude", state: "working", title: "Working" }] },
        pwd: { pwd: "file://remote.example.com/srv/app" },
        title: { title: "Claude Title" },
        program_resume_records: {
          records: [{ program: "claude", argv: ["claude", "--resume", "11111111-2222-3333-4444-555555555555"], chosen: true }],
        },
      };
      const config = resolveRexCoreConfig({
        home: dir,
        env: {},
        now: () => clock,
        remoteMaxStaleMs,
        execRex: async (args) => {
          const bIdx = args.indexOf("-b");
          const method = bIdx !== -1 ? args[bIdx + 2] : undefined;
          if (method && errors[method]) throw errors[method];
          if (method && method in payloads) return { stdout: JSON.stringify(payloads[method]), stderr: "" };
          return { stdout: "{}", stderr: "" };
        },
      });
      const scope = new DisposeScope();
      const deps: RexBlockInspectDeps = {
        config,
        transport: new RexTransport({ config, scope }),
        blocks: new RexBlockRegistry(),
      };
      const block: RawRexBlock = {
        host,
        id: "block:b-claude",
        sessionId: "session:s-1",
        windowId: "window:w-1",
        label: "claude",
        index: 0,
        focused: true,
      };
      const initialState = async (): Promise<RexBlockInspectState> => {
        const inspected = await inspectRexBlock(deps, block, {});
        expect(inspected).not.toBeNull();
        return inspected!.state;
      };
      return {
        deps,
        block,
        errors,
        payloads,
        getClock: () => clock,
        setClock: (v: number) => {
          clock = v;
        },
        initialState,
        dispose: () => scope.dispose(new Error("test disposed")),
      };
    };

    for (const host of [REMOTE, null] as const) {
      const h = makeHarness(host);
      try {
        const base = await h.initialState();
        expect(base.pwd).toBe("/srv/app");
        expect(base.titleRaw).toBe("Claude Title");
        expect(base.agentSession?.value).toBe("11111111-2222-3333-4444-555555555555");
        expect(base.lastFreshAt).toBe(100_000);

        // 1. Within remoteMaxStaleMs (age = 10s < 60s): failed pwd/title/program_resume RPCs retain previous values.
        h.setClock(110_000);
        h.errors.pwd = sshErr;
        h.errors.title = sshErr;
        h.errors.program_resume_records = sshErr;

        const withinRes = await refreshRexBlockState(h.deps, base, new Set(["pwd", "title", "program_resume"]), {});
        expect(withinRes).not.toBeNull();
        expect(withinRes!.state.pwd).toBe("/srv/app");
        expect(withinRes!.state.titleRaw).toBe("Claude Title");
        expect(withinRes!.pane.cwd).toBe("/srv/app");
        expect(withinRes!.pane.terminal_title).toBe("Claude Title");
        expect(withinRes!.state.agentSession?.value).toBe("11111111-2222-3333-4444-555555555555");
        expect(withinRes!.state.lastFreshAt).toBe(100_000);

        // 2. Past remoteMaxStaleMs (age = 60s >= 60s): failed pwd/title/program_resume RPCs MUST degrade to null!
        h.setClock(160_000);
        const expiredRes = await refreshRexBlockState(h.deps, base, new Set(["pwd", "title", "program_resume"]), {});
        expect(expiredRes).not.toBeNull();
        expect(expiredRes!.state.pwd).toBeNull();
        expect(expiredRes!.state.titleRaw).toBeNull();
        expect(expiredRes!.pane.cwd).toBeNull();
        expect(expiredRes!.pane.foreground_cwd).toBeNull();
        expect(expiredRes!.pane.terminal_title).toBeNull();
        expect(expiredRes!.state.agentSession).toBeNull();
        expect(expiredRes!.state.lastFreshAt).toBe(100_000);

        // Compare directly against inspectRexBlock at the same expired timestamp: both degrade pwd/title/session to null.
        h.errors.process = null;
        h.errors.program_status = null;
        const inspectedExpired = await inspectRexBlock(h.deps, h.block, {}, { prevState: base });
        expect(inspectedExpired).not.toBeNull();
        expect(inspectedExpired!.state.pwd).toBeNull();
        expect(inspectedExpired!.state.titleRaw).toBeNull();
        expect(inspectedExpired!.state.agentSession).toBeNull();

        // 3. Missing lastFreshAt (undefined): must NOT retain stale pwd/title AND must NOT stamp lastFreshAt = nowMs.
        const noOriginState: RexBlockInspectState = { ...base, lastFreshAt: undefined };
        h.setClock(105_000);
        const noOriginRes = await refreshRexBlockState(h.deps, noOriginState, new Set(["pwd", "title"]), {});
        expect(noOriginRes).not.toBeNull();
        expect(noOriginRes!.state.pwd).toBeNull();
        expect(noOriginRes!.state.titleRaw).toBeNull();
        expect(noOriginRes!.state.lastFreshAt).toBe(0);

        // 4. Backward clock step (now < lastFreshAt): withinAge is false -> degrades to null.
        h.setClock(99_000);
        const backwardRes = await refreshRexBlockState(h.deps, base, new Set(["pwd", "title"]), {});
        expect(backwardRes).not.toBeNull();
        expect(backwardRes!.state.pwd).toBeNull();
        expect(backwardRes!.state.titleRaw).toBeNull();

        // 4b. Null foreground PID on both prev and current state must never match `null === null` to retain sessionRef on resume failure.
        h.setClock(110_000);
        h.errors.program_resume_records = sshErr;
        const noFgState: RexBlockInspectState = {
          ...base,
          proc: { ...base.proc, foreground_process_group_id: null, foreground_processes: [] },
        };
        const noFgRes = await refreshRexBlockState(h.deps, noFgState, new Set(["program_resume"]), {});
        expect(noFgRes).not.toBeNull();
        expect(noFgRes!.state.agentSession).toBeNull();

        // 5. Confirmed child exit (last_exit: 0, empty foreground) + failing program_status clears stale progStatus even withinAge.
        h.setClock(110_000);
        h.errors.pwd = null;
        h.errors.title = null;
        h.errors.process = null;
        h.errors.program_status = sshErr;
        h.payloads.process = { last_exit: 0, child: null, foreground: null };
        const exitedRes = await refreshRexBlockState(h.deps, base, new Set(["process", "program_status"]), {});
        expect(exitedRes).not.toBeNull();
        expect(exitedRes!.state.progStatus).toBeNull();
        expect(exitedRes!.state.agentKind).toBeNull();
        expect(exitedRes!.agent).toBeNull();
        expect(exitedRes!.state.stale).toBe(false);

        // 6. Conflicting agent kind (codex replaced claude) + failing program_status clears claude's stale progStatus even withinAge.
        h.payloads.process = {
          child: { pid: 5000, name: "zsh" },
          foreground: { pid: 5200, name: "codex", argv0: "codex", argv: ["codex"], cwd: "/srv/app" },
          tty: "/dev/pts/4",
        };
        const conflictRes = await refreshRexBlockState(h.deps, base, new Set(["process", "program_status"]), {});
        expect(conflictRes).not.toBeNull();
        expect(conflictRes!.state.agentKind).toBe("codex");
        expect(conflictRes!.state.progStatus).toBeNull();
        expect(conflictRes!.state.stale).toBe(false);
        expect(conflictRes!.state.lastFreshAt).toBe(110_000);
        expect(conflictRes!.state.consecutiveFailures).toBe(0);
      } finally {
        h.dispose();
      }
    }

    // 7. remoteMaxStaleMs = 0 disables stale preservation completely.
    const zeroStale = makeHarness(REMOTE, 0);
    try {
      const base = await zeroStale.initialState();
      zeroStale.setClock(100_001);
      zeroStale.errors.pwd = sshErr;
      zeroStale.errors.title = sshErr;
      const res = await refreshRexBlockState(zeroStale.deps, base, new Set(["pwd", "title"]), {});
      expect(res).not.toBeNull();
      expect(res!.state.pwd).toBeNull();
      expect(res!.state.titleRaw).toBeNull();
    } finally {
      zeroStale.dispose();
    }
  });

  it("degrades stale pwd and title to null during observer targeted block refresh once remoteMaxStaleMs expires (#318)", async () => {
    let clock = 100_000;
    const { state, execRex } = makeRemoteFixture();
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdout,
      kill: () => true,
    });
    const client = createRexClient({
      home: dir,
      env: {},
      now: () => clock,
      localCacheTtlMs: 1_500,
      remoteCacheTtlMs: 15_000,
      remoteMaxStaleMs: 60_000,
      debounceMs: 10,
      minReconcileIntervalMs: 0,
      safetyReconcileIntervalMs: 0,
      execRex,
      spawnRex: () => child,
    });

    const sub = client.subscribe([{ type: "pane.updated", pane_id: AGENT_PANE }]);
    const iter = sub[Symbol.asyncIterator]();
    const received: Array<{ event: string; data: unknown }> = [];
    const pump = (async () => {
      for await (const ev of { [Symbol.asyncIterator]: () => iter }) {
        received.push(ev);
      }
    })();

    try {
      await vi.waitFor(() => {
        expect(received.some((e) => e.event === "observer.connected")).toBe(true);
      });

      // Advance past remoteMaxStaleMs (60s) and fail pwd + title RPCs while pushing payload-less pwd_changed + title_changed
      // events (which route to refreshRexBlockState with scopes = {"pwd", "title"}).
      clock += 65_000;
      const sshErr = Object.assign(new Error("ssh: broken pipe"), { code: 255 });
      state.blockErrors["block:b-claude"] = { pwd: sshErr, title: sshErr };
      stdout.write(
        `${JSON.stringify({
          type: "block_event",
          session_id: "session:s-1",
          block_id: "block:b-claude",
          name: "pwd_changed",
          payload: null,
        })}\n${JSON.stringify({
          type: "block_event",
          session_id: "session:s-1",
          block_id: "block:b-claude",
          name: "title_changed",
          payload: null,
        })}\n`,
      );

      await vi.waitFor(() => {
        const updated = received.filter((e) => e.event === "pane.updated");
        expect(updated.length).toBeGreaterThanOrEqual(1);
        const latest = updated.at(-1)!.data as { pane: { cwd: string | null; terminal_title: string | null } };
        expect(latest.pane.cwd).toBeNull();
        expect(latest.pane.terminal_title).toBeNull();
      });
    } finally {
      sub.close();
      stdout.end();
      await pump.catch(() => undefined);
      client.dispose();
    }
  });
});
