import { appendFile, chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { ProviderEvent, ProviderPrompt, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PI_INPUT_PROTOCOL } from "../harness-extension/pi.js";
import { createAgentProbeTable } from "../server/backend/agent-probes.js";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo, AgentSessionRef, PaneProcessInfo } from "../server/backend/protocol.js";
import { resolveLayeredSessionRef } from "../server/backend/session-ref.js";
import { BackendError } from "../server/backend/types.js";
import { bindingOf, parseBinding } from "../server/binding.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { COMPANION_SHA256 } from "../server/harness/pi/companion-hash.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { discoverPiSessionRef, piInputReachable, type PiInputDeps } from "../server/harness/pi/input.js";
import { createResolver } from "../server/harness/resolve.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { liveChat, type MuxChat } from "../server/rpc-chats.js";
import { createReconnector } from "../server/rpc-reconnect.js";
import { MuxHarnessSession } from "../server/session.js";
import { pendingBinding } from "../server/session-types.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { cleanupPi, startPi, tempBase, waitFor } from "./pi-fake.js";

const PID = process.pid;
const BASE_CONFIG: ProviderSessionConfig = {
  cwd: "/work/pi-project",
  env: { PASEO_AGENT_ID: "paseo-pi-1" },
  mcpServers: {},
  settings: {},
  persist: true,
};
const IMPORT_TITLE_NOTE = "(Title added by the Mux plugin on import. Nothing was sent to the pane.)";
const FALLBACK_CAPABILITIES: BackendCapabilities = {
  closePane: true,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: true,
  ansiScreenRead: false,
};

const sessions: MuxHarnessSession[] = [];
const tempDirs: string[] = [];
const extraServers: Array<{ close: () => Promise<void> }> = [];
const savedXdgRuntimeDir = process.env.XDG_RUNTIME_DIR;

afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  await cleanupPi();
  for (const srv of extraServers.splice(0).reverse()) await srv.close();
  for (const dir of tempDirs.splice(0).reverse()) {
    await rm(dir, { recursive: true, force: true });
  }
  if (savedXdgRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
  else process.env.XDG_RUNTIME_DIR = savedXdgRuntimeDir;
  vi.restoreAllMocks();
});

async function makeRealTempDir(prefix = "pi-zero-turn-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return realpath(dir);
}

/** Short `/tmp` base so `<base>/pi-input-<pid>/sock` stays well below macOS's 104-byte `sun_path` limit. */
async function makeShortSocketBase(): Promise<string> {
  const dir = await mkdtemp(path.join("/tmp", "pmx-z-"));
  tempDirs.push(dir);
  return dir;
}

function rawSocketRequest(socketPath: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection({ path: socketPath });
    let buffer = "";
    conn.setEncoding("utf8");
    conn.on("connect", () => conn.write(`${JSON.stringify(payload)}\n`));
    conn.on("data", (chunk) => { buffer += chunk; });
    conn.on("error", reject);
    conn.on("close", () => {
      try {
        resolve(JSON.parse(buffer.trim()) as Record<string, unknown>);
      } catch (error) {
        reject(new Error(`invalid JSON reply "${buffer}": ${String(error)}`));
      }
    });
  });
}

async function startCustomCompanionServer(
  base: string,
  targetPid: number,
  respond: (req: Record<string, unknown>) => Record<string, unknown> | null,
): Promise<{ socketPath: string; requests: () => number; close: () => Promise<void> }> {
  const dir = path.join(base, `pi-input-${targetPid}`);
  await mkdir(dir, { mode: 0o700, recursive: true });
  await chmod(dir, 0o700);
  const socketPath = path.join(dir, "sock");
  let count = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((conn) => {
    sockets.add(conn);
    conn.on("error", () => conn.destroy());
    conn.once("close", () => sockets.delete(conn));
    let buf = "";
    conn.setEncoding("utf8");
    conn.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      count++;
      const req = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
      const reply = respond(req);
      if (reply) conn.end(`${JSON.stringify(reply)}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  await chmod(socketPath, 0o600);
  const handle = {
    socketPath,
    requests: () => count,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  extraServers.push(handle);
  return handle;
}

function makePiAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "hc:t1",
    pane_id: "hc:t1",
    agent: "pi",
    name: "pi-zero",
    cwd: BASE_CONFIG.cwd,
    foreground_cwd: BASE_CONFIG.cwd,
    title: null,
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "pi",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: null,
    workspace_id: "hc:ws:1",
    tab_id: "hc:tab:1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 0,
    revision: 1,
    ...overrides,
  };
}

function piProcessInfo(paneId: string, pid: number, tty = "/dev/ttys001"): PaneProcessInfo {
  return {
    pane_id: paneId,
    shell_pid: 1,
    foreground_process_group_id: pid,
    tty,
    foreground_processes: [{ pid, name: "node", argv0: "pi", argv: ["pi"] }],
  };
}

function piHeaderLine(sessionId: string, cwd: string): string {
  return JSON.stringify({
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: "2026-12-12T10:00:00.000Z",
    cwd,
  });
}

function piUserLine(id: string, parentId: string | null, text: string, ts = "2026-12-12T10:00:01.000Z"): string {
  return JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: ts,
    message: { role: "user", timestamp: Date.parse(ts), content: [{ type: "text", text }] },
  });
}

function piAssistantLine(id: string, parentId: string, text: string, ts = "2026-12-12T10:00:02.000Z"): string {
  return JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: ts,
    message: {
      role: "assistant",
      timestamp: Date.parse(ts),
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-x",
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      content: [{ type: "text", text }],
    },
  });
}

function textPrompt(clientMessageId: string, text: string): ProviderPrompt {
  return {
    clientMessageId,
    delivery: "auto",
    input: { type: "message", content: [{ type: "text", text }] },
  };
}

const emptySubscribe = async () => ({
  [Symbol.asyncIterator]: async function* () {},
  close() {},
});

const noticesOf = (events: ProviderEvent[]) =>
  events.filter((e): e is Extract<ProviderEvent, { type: "session.notice" }> => e.type === "session.notice");

const timelineItemsOf = (events: ProviderEvent[]) =>
  events.filter((e): e is Extract<ProviderEvent, { type: "timeline.item" }> => e.type === "timeline.item");

const promptResultsOf = (events: ProviderEvent[], clientMessageId?: string) =>
  events.filter(
    (e): e is Extract<ProviderEvent, { type: "session.prompt_result" }> =>
      e.type === "session.prompt_result" &&
      (clientMessageId === undefined || e.clientMessageId === clientMessageId),
  );

// ---------------------------------------------------------------------------
// 1. Companion 0-turn discovery & safety
// ---------------------------------------------------------------------------
describe("1. Companion 0-turn discovery & safety", () => {
  it("allows read-only inspect without ref before .jsonl exists, while rejecting wrong ref and all mutating ops without/wrong ref", async () => {
    const dir = await makeRealTempDir("pi-0turn-disc-");
    const missingSessionFile = path.join(dir, "2026-12-12T10-00-00_0199-zero.jsonl");
    const started = await startPi({}, (pi) => {
      pi.sessionFile = missingSessionFile;
      pi.sessionId = "0199-zero";
      pi.leafId = null;
    });
    await waitFor(() => piInputReachable(PID, started.deps));

    // Read-only discovery inspect (ref omitted) succeeds even when .jsonl does not exist on disk yet.
    const discovered = await rawSocketRequest(started.socket, {
      v: PI_INPUT_PROTOCOL,
      op: "inspect",
      nonce: "n-discover",
      pid: PID,
      models: false,
    });
    expect(discovered).toMatchObject({
      type: "inspected",
      v: PI_INPUT_PROTOCOL,
      nonce: "n-discover",
      pid: PID,
      mode: "tui",
      sessionFile: missingSessionFile,
      sessionId: "0199-zero",
      leafId: null,
      idle: true,
      companionSha256: COMPANION_SHA256,
    });
    const instanceId = discovered.instanceId as string;
    expect(typeof instanceId).toBe("string");

    // inspect WITH explicit ref: null or a wrong ref MUST still refuse ref_mismatch.
    const nullInspect = await rawSocketRequest(started.socket, {
      v: PI_INPUT_PROTOCOL,
      op: "inspect",
      nonce: "n-null",
      pid: PID,
      ref: null,
      models: false,
    });
    expect(nullInspect).toMatchObject({ type: "rejected", code: "ref_mismatch" });

    // inspect WITH a wrong ref MUST still refuse ref_mismatch.
    const wrongInspectPath = await rawSocketRequest(started.socket, {
      v: PI_INPUT_PROTOCOL,
      op: "inspect",
      nonce: "n-wrong-path",
      pid: PID,
      ref: { kind: "path", value: path.join(dir, "other.jsonl") },
    });
    expect(wrongInspectPath).toMatchObject({ type: "rejected", code: "ref_mismatch" });

    const wrongInspectId = await rawSocketRequest(started.socket, {
      v: PI_INPUT_PROTOCOL,
      op: "inspect",
      nonce: "n-wrong-id",
      pid: PID,
      ref: { kind: "id", value: "0199-different" },
    });
    expect(wrongInspectId).toMatchObject({ type: "rejected", code: "ref_mismatch" });

    // ALL mutating ops WITHOUT ref or WITH wrong ref MUST still refuse ref_mismatch (zero safety relaxation).
    const wrongRef = { kind: "path", value: path.join(dir, "wrong.jsonl") };
    const mutatingRequests: Array<Record<string, unknown>> = [
      { op: "submit", text: "hi" },
      { op: "steer", text: "steer me" },
      { op: "configure", thinkingLevel: "high" },
      { op: "abort" },
    ];
    for (const req of mutatingRequests) {
      const noRefReply = await rawSocketRequest(started.socket, {
        v: PI_INPUT_PROTOCOL,
        nonce: `no-ref-${String(req.op)}`,
        pid: PID,
        instanceId,
        ...req,
      });
      expect(noRefReply, `${String(req.op)} without ref`).toMatchObject({ type: "rejected", code: "ref_mismatch" });

      const wrongRefReply = await rawSocketRequest(started.socket, {
        v: PI_INPUT_PROTOCOL,
        nonce: `wrong-ref-${String(req.op)}`,
        pid: PID,
        instanceId,
        ref: wrongRef,
        ...req,
      });
      expect(wrongRefReply, `${String(req.op)} with wrong ref`).toMatchObject({ type: "rejected", code: "ref_mismatch" });
    }
    expect(started.pi.sent).toEqual([]);
    expect(started.pi.setModelCalls).toBe(0);
    expect(started.pi.aborts).toBe(0);
    expect(started.pi.thinking).toBe("medium");
  });

  it("discoverPiSessionRef returns { kind: 'path', value } before .jsonl exists on disk", async () => {
    const dir = await makeRealTempDir("pi-discover-ok-");
    const missingSessionFile = path.join(dir, "2026-12-12_0199-new.jsonl");
    const started = await startPi({}, (pi) => {
      pi.sessionFile = missingSessionFile;
      pi.sessionId = "0199-new";
      pi.leafId = null;
    });
    await waitFor(() => piInputReachable(PID, started.deps));

    const ref = await discoverPiSessionRef(PID, undefined, started.deps);
    expect(ref).toEqual({ kind: "path", value: missingSessionFile });
  });

  it("discoverPiSessionRef returns null when socket absent, PID reused, companion outdated, non-TUI, or --no-session", async () => {
    // (a) Companion socket absent
    const emptyBase = await tempBase();
    const absentDeps: PiInputDeps = {
      socketBases: [emptyBase],
      processIdentity: async (p) => `${p}@boot`,
    };
    expect(await discoverPiSessionRef(PID, undefined, absentDeps)).toBeNull();

    // (b) processIdentity changes between pre- and post-handshake (PID reuse)
    const dir = await makeRealTempDir("pi-discover-null-");
    const sessionFile = path.join(dir, "session.jsonl");
    const started = await startPi({}, (pi) => { pi.sessionFile = sessionFile; });
    await waitFor(() => piInputReachable(PID, started.deps));
    let idCalls = 0;
    const reusedPidDeps: PiInputDeps = {
      socketBases: started.deps.socketBases,
      processIdentity: async (_p, opts) => {
        idCalls++;
        return opts?.fresh ? `${PID}@reused-later` : `${PID}@original`;
      },
    };
    expect(await discoverPiSessionRef(PID, undefined, reusedPidDeps)).toBeNull();
    expect(idCalls).toBe(2);
    await cleanupPi();

    // (c) companionSha256 is outdated
    const outdatedBase = await tempBase();
    await startCustomCompanionServer(outdatedBase, PID, (req) => ({
      v: PI_INPUT_PROTOCOL,
      nonce: req.nonce,
      pid: PID,
      instanceId: "inst.1",
      generation: 1,
      companionSha256: "0000000000000000000000000000000000000000000000000000000000000000",
      type: "inspected",
      mode: "tui",
      sessionFile,
      sessionId: "0199-outdated",
    }));
    expect(
      await discoverPiSessionRef(PID, undefined, {
        socketBases: [outdatedBase],
        processIdentity: async (p) => `${p}@boot`,
      }),
    ).toBeNull();

    // (d) mode !== "tui"
    const nonTuiBase = await tempBase();
    await startCustomCompanionServer(nonTuiBase, PID, (req) => ({
      v: PI_INPUT_PROTOCOL,
      nonce: req.nonce,
      pid: PID,
      instanceId: "inst.1",
      generation: 1,
      companionSha256: COMPANION_SHA256,
      type: "inspected",
      mode: "rpc",
      sessionFile,
      sessionId: "0199-rpc",
    }));
    expect(
      await discoverPiSessionRef(PID, undefined, {
        socketBases: [nonTuiBase],
        processIdentity: async (p) => `${p}@boot`,
      }),
    ).toBeNull();

    // (e) sessionFile is missing (--no-session)
    const noSessionBase = await tempBase();
    await startCustomCompanionServer(noSessionBase, PID, (req) => ({
      v: PI_INPUT_PROTOCOL,
      nonce: req.nonce,
      pid: PID,
      instanceId: "inst.1",
      generation: 1,
      companionSha256: COMPANION_SHA256,
      type: "inspected",
      mode: "tui",
      sessionFile: null,
      sessionId: "0199-ephemeral",
    }));
    expect(
      await discoverPiSessionRef(PID, undefined, {
        socketBases: [noSessionBase],
        processIdentity: async (p) => `${p}@boot`,
      }),
    ).toBeNull();
  });

  it("resolveLayeredSessionRef Layer 3 resolves kind: 'path' via readPidSessionRef for herdr-core, rex, and tmux", async () => {
    const dir = await makeRealTempDir("pi-layer3-");
    const sessionFile = path.join(dir, "2026-12-12_0199-layer3.jsonl");
    const started = await startPi({}, (pi) => {
      pi.sessionFile = sessionFile;
      pi.sessionId = "0199-layer3";
    });
    await waitFor(() => piInputReachable(PID, started.deps));

    const probes = createAgentProbeTable([
      {
        kind: "pi",
        isProcess: (proc) => piAdapter.isOccupant(proc),
        readPidSessionRef: (targetPid) => discoverPiSessionRef(targetPid, undefined, started.deps),
      },
    ]);

    const cases: Array<{ argvSourcePrefix: string; pidSourcePrefix?: string; expectedSource: string }> = [
      { argvSourcePrefix: "hc", pidSourcePrefix: "herdr-core", expectedSource: "herdr-core:pi-pid" },
      { argvSourcePrefix: "rex", expectedSource: "rex:pi-pid" },
      { argvSourcePrefix: "tmux", expectedSource: "tmux:pi-pid" },
    ];
    for (const c of cases) {
      const resolved = await resolveLayeredSessionRef({
        agentKind: "pi",
        argvSourcePrefix: c.argvSourcePrefix,
        ...(c.pidSourcePrefix ? { pidSourcePrefix: c.pidSourcePrefix } : {}),
        isLocal: true,
        proc: piProcessInfo("p1", PID),
        probes,
      });
      expect(resolved).toEqual({
        source: c.expectedSource,
        agent: "pi",
        kind: "path",
        value: sessionFile,
      });

      // Even after Turn 1 emits OSC 7577 `readLiveResume` with `kind: "id"`, the live companion
      // `readPidSessionRef` (`kind: "path"`) MUST keep winning so `binding.sessionRef` never flips kind!
      const withLiveResume = await resolveLayeredSessionRef({
        agentKind: "pi",
        argvSourcePrefix: c.argvSourcePrefix,
        ...(c.pidSourcePrefix ? { pidSourcePrefix: c.pidSourcePrefix } : {}),
        isLocal: true,
        proc: piProcessInfo("p1", PID),
        probes,
        readLiveResume: async () => ({
          kind: "ref",
          info: { source: `${c.argvSourcePrefix}:pi`, agent: "pi", kind: "id", value: "0199-layer3" },
        }),
      });
      expect(withLiveResume).toEqual({
        source: c.expectedSource,
        agent: "pi",
        kind: "path",
        value: sessionFile,
      });
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Zero-turn Pi WITHOUT companion (sessionRef: null, degraded backend fallback)
// ---------------------------------------------------------------------------
describe("2. Zero-turn Pi without companion (degraded backend fallback)", () => {
  it("stays active on bind/open, emits degraded notice, delivers Turn 1 with expected_pid, preserves clientMessageId dedup, adopts ref, graduates to transcript mode, and completes Turn 2 cleanly", async () => {
    const dir = await makeRealTempDir("pi-degraded-");
    const emptySocketBase = await makeRealTempDir("pi-empty-sock-");
    process.env.XDG_RUNTIME_DIR = emptySocketBase;

    const sessionFile = path.join(dir, "2026-12-12_0199-degraded.jsonl");
    let agent = makePiAgent({ terminal_id: "hc:t1", pane_id: "hc:t1", agent_session: null, agent_status: "idle", completion_seq: 0, state_change_seq: 1 });
    let rejectPromptOnce = false;
    const promptCalls: Array<{ text: string; expectedPid?: number }> = [];
    const events: ProviderEvent[] = [];

    const session = new MuxHarnessSession("s-pi-degraded", bindingOf(agent, piAdapter), {
      adapter: piAdapter,
      capabilities: () => FALLBACK_CAPABILITIES,
      listAgents: async () => [structuredClone(agent)],
      request: mockBackendRequest(async (method, params) => {
        if (method === "pane.process_info") {
          return { type: "pane_process_info", process_info: piProcessInfo("hc:t1", PID) };
        }
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: "hc:t1", text: "────────────────\n\n────────────────" } };
        }
        if (method === "agent.prompt") {
          const text = String(params?.text ?? "");
          const expectedPid = typeof params?.expected_pid === "number" ? params.expected_pid : undefined;
          promptCalls.push({ text, expectedPid });
          if (rejectPromptOnce) {
            rejectPromptOnce = false;
            throw new BackendError("agent_not_ready", "Pane busy");
          }
          return { type: "agent_prompted", agent: structuredClone(agent) };
        }
        return { type: "ok" };
      }),
      subscribe: emptySubscribe,
      emit: (event) => events.push(event),
      bindHistoryDelayMs: 0,
    });
    sessions.push(session);

    await session.bind(BASE_CONFIG, "req-bind");
    session.flushHistory();

    // Active (NOT frozen "History unavailable"), tracker in status mode, degraded notice emitted.
    expect(session.state.outcome).toBe("active");
    expect(session.state.binding.sessionRef).toBeNull();
    expect(session.state.reader).toBeNull();
    expect(session.state.tracker.evidenceMode).toBe("status");
    expect(noticesOf(events).map((n) => n.notice.id)).not.toContain("history-or-agent-unavailable");
    expect(noticesOf(events).some((n) => n.notice.id === "degraded-input")).toBe(true);

    // Pre-write rejection keeps clientMessageId retryable.
    rejectPromptOnce = true;
    await session.prompt(textPrompt("msg-retry", "Hello Turn 1"));
    expect(promptResultsOf(events, "msg-retry")).toEqual([
      expect.objectContaining({
        clientMessageId: "msg-retry",
        result: expect.objectContaining({ type: "failed", error: expect.objectContaining({ code: "not_written" }) }),
      }),
    ]);

    // Retry the SAME clientMessageId: succeeds and passes expected_pid.
    await session.prompt(textPrompt("msg-retry", "Hello Turn 1"));
    expect(promptCalls).toEqual([
      { text: "Hello Turn 1", expectedPid: PID },
      { text: "Hello Turn 1", expectedPid: PID },
    ]);
    const acceptedTurn1 = promptResultsOf(events, "msg-retry").at(-1);
    expect(acceptedTurn1?.result.type).toBe("turn");

    // Duplicate send with the already-accepted clientMessageId does NOT resend to backend.
    await session.prompt(textPrompt("msg-retry", "Hello Turn 1"));
    expect(promptCalls).toHaveLength(2);

    // Pi runs Turn 1: writes v3 JSONL on disk and backend reports agent_session + completion_seq advance from same PID.
    await writeFile(
      sessionFile,
      [
        piHeaderLine("0199-degraded", BASE_CONFIG.cwd),
        piUserLine("u1", null, "Hello Turn 1"),
        piAssistantLine("a1", "u1", "Reply 1"),
      ].join("\n") + "\n",
    );
    agent = {
      ...agent,
      agent_session: { source: "hc:pi", agent: "pi", kind: "path", value: sessionFile },
      agent_status: "idle",
      state_change_seq: 3,
      completion_seq: 1,
    };

    await session.live.reconcile();

    // Ref adopted, transcript reader attached lazily, Turn 1 user message correlated with clientMessageId,
    // and tracker graduated from "status" to "transcript".
    expect(session.state.outcome).toBe("active");
    expect(session.state.binding.sessionRef).toEqual({ kind: "path", value: sessionFile });
    expect(session.state.reader).not.toBeNull();
    expect(session.state.tracker.evidenceMode).toBe("transcript");
    expect(session.state.tracker.activeTurn).toBeNull();

    const turn1Users = timelineItemsOf(events).filter((e) => e.item.type === "user_message");
    const turn1Assistants = timelineItemsOf(events).filter((e) => e.item.type === "assistant_message");
    expect(turn1Users).toHaveLength(1);
    expect(turn1Users[0]!.item).toMatchObject({ type: "user_message", text: "Hello Turn 1", clientMessageId: "msg-retry" });
    expect(turn1Assistants).toHaveLength(1);
    expect(turn1Assistants[0]!.item).toMatchObject({ type: "assistant_message", text: "Reply 1" });

    // Turn 2 runs cleanly in transcript evidence mode.
    await session.prompt(textPrompt("msg-2", "Hello Turn 2"));
    expect(promptCalls).toHaveLength(3);
    expect(promptCalls[2]).toEqual({ text: "Hello Turn 2", expectedPid: PID });
    expect(session.state.tracker.activeTurn).not.toBeNull();

    await appendFile(
      sessionFile,
      [
        piUserLine("u2", "a1", "Hello Turn 2", "2026-12-12T10:00:05.000Z"),
        piAssistantLine("a2", "u2", "Reply 2", "2026-12-12T10:00:06.000Z"),
      ].join("\n") + "\n",
    );
    agent = { ...agent, agent_status: "idle", state_change_seq: 5, completion_seq: 2 };
    await session.live.reconcile();

    expect(session.state.tracker.activeTurn).toBeNull();
    const allUsers = timelineItemsOf(events).filter((e) => e.item.type === "user_message");
    const allAssistants = timelineItemsOf(events).filter((e) => e.item.type === "assistant_message");
    expect(allUsers.map((u) => [u.item.type === "user_message" ? u.item.text : "", u.item.type === "user_message" ? u.item.clientMessageId : ""])).toEqual([
      ["Hello Turn 1", "msg-retry"],
      ["Hello Turn 2", "msg-2"],
    ]);
    expect(allAssistants.map((a) => (a.item.type === "assistant_message" ? a.item.text : ""))).toEqual(["Reply 1", "Reply 2"]);
  });
});

// ---------------------------------------------------------------------------
// 3. Zero-turn Pi WITH companion (real FakePi + real companion UDS socket)
// ---------------------------------------------------------------------------
describe("3. Zero-turn Pi with companion (real FakePi + real UDS socket)", () => {
  it("opens with discovered missing sessionFile, reads live config, submits Turn 1 via companion, and attaches history cleanly once written", async () => {
    const dir = await makeRealTempDir("pi-comp-0turn-");
    const socketBase = await makeShortSocketBase();
    process.env.XDG_RUNTIME_DIR = socketBase;

    const missingSessionFile = path.join(dir, "2026-12-12_0199-comp.jsonl");
    const started = await startPi({ socketBases: [socketBase], env: { HC_TERMINAL_ID: "hc:t1" } }, (pi) => {
      pi.sessionFile = missingSessionFile;
      pi.sessionId = "0199-comp";
      pi.leafId = null;
      pi.onSend = (text) => {
        setImmediate(() => {
          pi.emit("agent_start", { type: "agent_start" });
          pi.emit("message_start", { message: { role: "user", content: [{ type: "text", text }] } });
        });
      };
    });
    await waitFor(() => piInputReachable(PID, { socketBases: [socketBase], processIdentity: async (p) => `${p}@ok` }));

    // Discover session ref at Turn 0 before .jsonl exists on disk.
    const discoveredRef = await discoverPiSessionRef(PID);
    expect(discoveredRef).toEqual({ kind: "path", value: missingSessionFile });

    let agent = makePiAgent({
      terminal_id: "hc:t1",
      pane_id: "hc:t1",
      agent_session: { source: "herdr-core:pi-pid", agent: "pi", ...discoveredRef! },
      agent_status: "idle",
    });
    const backendPrompts: unknown[] = [];
    const events: ProviderEvent[] = [];

    const session = new MuxHarnessSession("s-pi-comp", bindingOf(agent, piAdapter), {
      adapter: piAdapter,
      listAgents: async () => [structuredClone(agent)],
      request: mockBackendRequest(async (method, params) => {
        if (method === "pane.process_info") {
          return { type: "pane_process_info", process_info: piProcessInfo("hc:t1", PID) };
        }
        if (method === "agent.prompt") {
          backendPrompts.push(params);
          return { type: "agent_prompted", agent: structuredClone(agent) };
        }
        return { type: "ok" };
      }),
      subscribe: emptySubscribe,
      emit: (event) => events.push(event),
      bindHistoryDelayMs: 0,
    });
    sessions.push(session);

    await session.bind(BASE_CONFIG, "req-comp-bind");
    session.flushHistory();

    // Active, NO degraded notice, transcript reader already open on missing file, live config read via companion.
    expect(session.state.outcome).toBe("active");
    expect(session.state.reader).not.toBeNull();
    expect(noticesOf(events).map((n) => n.notice.id)).not.toContain("degraded-input");
    expect(noticesOf(events).map((n) => n.notice.id)).not.toContain("history-or-agent-unavailable");

    const configEvent = events.find((e): e is Extract<ProviderEvent, { type: "session.config" }> => e.type === "session.config");
    expect(configEvent?.config).toMatchObject({
      model: "anthropic/claude-x",
      thinkingOption: "medium",
    });
    expect(session.config.cache.models?.map((m) => m.id)).toContain("anthropic/claude-x");

    // Submit Turn 1: goes through companion (FakePi.sent), NOT backend agent.prompt!
    await session.prompt(textPrompt("comp-msg-1", "Hello via companion"));
    expect(backendPrompts).toEqual([]);
    expect(started.pi.sent).toEqual([{ text: "Hello via companion", options: { expandPromptTemplates: false } }]);
    expect(promptResultsOf(events, "comp-msg-1")).toEqual([
      expect.objectContaining({ clientMessageId: "comp-msg-1", result: expect.objectContaining({ type: "turn" }) }),
    ]);

    // Pi writes the .jsonl file for the first time on Turn 1 and updates leafId.
    started.pi.leafId = "a1";
    await writeFile(
      missingSessionFile,
      [
        piHeaderLine("0199-comp", BASE_CONFIG.cwd),
        piUserLine("u1", null, "Hello via companion"),
        piAssistantLine("a1", "u1", "Companion reply"),
      ].join("\n") + "\n",
    );
    agent = { ...agent, agent_status: "idle" };

    await session.live.reconcile();

    expect(session.state.tracker.activeTurn).toBeNull();
    const users = timelineItemsOf(events).filter((e) => e.item.type === "user_message");
    const assistants = timelineItemsOf(events).filter((e) => e.item.type === "assistant_message");
    expect(users).toHaveLength(1);
    expect(users[0]!.item).toMatchObject({ type: "user_message", text: "Hello via companion", clientMessageId: "comp-msg-1" });
    expect(assistants).toHaveLength(1);
    expect(assistants[0]!.item).toMatchObject({ type: "assistant_message", text: "Companion reply" });
  });

  it("throws actionable version-mismatch error when outdated companion is reachable at 0-turn (ref: null)", async () => {
    const outdatedBase = await makeShortSocketBase();
    process.env.XDG_RUNTIME_DIR = outdatedBase;

    await startCustomCompanionServer(outdatedBase, PID, (req) => ({
      v: PI_INPUT_PROTOCOL,
      nonce: req.nonce,
      pid: PID,
      instanceId: "old.1",
      generation: 1,
      companionSha256: "deadbeef".repeat(8),
      type: "rejected",
      code: "ref_mismatch",
      message: "The Pi session changed; reconnect before continuing.",
    }));

    await expect(
      piAdapter.inspectInput(
        {
          pid: PID,
          ref: null,
          pane: { paneId: "hc:t1", terminalId: "hc:t1", process: piProcessInfo("hc:t1", PID) },
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/differs from this plugin's version/);
  });

  it("degrades cleanly to backend fallback when a stale unlistening socket exists at 0-turn (ref: null)", async () => {
    const staleBase = await makeShortSocketBase();
    process.env.XDG_RUNTIME_DIR = staleBase;
    const staleDir = path.join(staleBase, `pi-input-${PID}`);
    await mkdir(staleDir, { mode: 0o700, recursive: true });
    await chmod(staleDir, 0o700);
    const staleSock = path.join(staleDir, "sock");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    await promisify(execFile)(process.execPath, [
      "-e",
      'const fs=require("node:fs"),net=require("node:net");const s=net.createServer();s.listen(process.argv[1],()=>{fs.chmodSync(process.argv[1],0o600);process.exit(0);});',
      staleSock,
    ]);

    const identity = await piAdapter.inspectInput(
      {
        pid: PID,
        ref: null,
        pane: { paneId: "hc:t1", terminalId: "hc:t1", process: piProcessInfo("hc:t1", PID) },
        capabilities: FALLBACK_CAPABILITIES,
      },
      new AbortController().signal,
    );
    expect(identity.pid).toBe(PID);
    expect(identity.instanceId).toMatch(/^backend:/);
    expect(identity.degraded).toBeDefined();
  });

  it("recovers from startup race when companion becomes ready between listAgents and inspectInput during validateAgent", async () => {
    const dir = await makeRealTempDir("pi-race-");
    const socketBase = await makeShortSocketBase();
    process.env.XDG_RUNTIME_DIR = socketBase;
    const missingFile = path.join(dir, "2026-12-12_race.jsonl");

    await startPi({ socketBases: [socketBase], env: { HC_TERMINAL_ID: "hc:race" } }, (pi) => {
      pi.sessionFile = missingFile;
      pi.sessionId = "0199-race";
      pi.leafId = null;
    });
    await waitFor(() => piInputReachable(PID, { socketBases: [socketBase], processIdentity: async (p) => `${p}@ok` }));

    const agent = makePiAgent({ terminal_id: "hc:race", pane_id: "hc:race", agent_session: null });
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s-race", bindingOf(agent, piAdapter), {
      adapter: piAdapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") return { type: "pane_process_info", process_info: piProcessInfo("hc:race", PID) };
        throw new Error(`unexpected ${method}`);
      }),
      subscribe: emptySubscribe,
      emit: (e) => events.push(e),
      bindHistoryDelayMs: 0,
    });
    sessions.push(session);

    await session.bind({ cwd: dir, env: {}, mcpServers: {}, settings: {}, persist: true });
    expect(session.state.outcome).toBe("active");
    expect(session.state.binding.sessionRef).toEqual({ kind: "path", value: missingFile });
    expect(session.state.binding.occupant?.instanceId).not.toMatch(/^backend:/);
  });

  it("validateAgent passes newly arrived reportedRef (not null) to adapter.inspectInput on the adoption tick", async () => {
    const dir = await makeRealTempDir("pi-adopt-order-");
    const sessionFile = path.join(dir, "session.jsonl");
    const seenRefs: Array<AgentSessionRef | null> = [];
    const adapter: HarnessAdapter = {
      ...piAdapter,
      inspectInput: async ({ pid, ref }) => {
        seenRefs.push(ref);
        return { pid, instanceId: "backend:pid-1" };
      },
    };

    let agent = makePiAgent({ terminal_id: "hc:t1", pane_id: "hc:t1", agent_session: null });
    const session = new MuxHarnessSession("s-adopt-order", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [structuredClone(agent)],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") return { type: "pane_process_info", process_info: piProcessInfo("hc:t1", PID) };
        return { type: "ok" };
      }),
      subscribe: emptySubscribe,
      emit: () => {},
    });
    sessions.push(session);

    await session.open(BASE_CONFIG, "skip");
    await session.live.reconcile();
    expect(seenRefs.every((r) => r === null)).toBe(true);
    expect(session.state.binding.sessionRef).toBeNull();

    // Backend now reports the native ref on the adoption tick while binding.sessionRef is still null.
    seenRefs.length = 0;
    agent = { ...agent, agent_session: { source: "herdr-core:pi-pid", agent: "pi", kind: "path", value: sessionFile } };
    await session.validateAgent();

    expect(seenRefs).toEqual([{ kind: "path", value: sessionFile }]);
    expect(session.state.binding.sessionRef).toEqual({ kind: "path", value: sessionFile });
  });
});

// ---------------------------------------------------------------------------
// 4. + New (session.create) for Pi
// ---------------------------------------------------------------------------
describe("4. + New (session.create) for Pi", () => {
  it("without companion (launched.sessionRef: null): stays active, delivers Turn 1, and adopts ref", async () => {
    const dir = await makeRealTempDir("pi-create-nocomp-");
    const emptySocketBase = await makeRealTempDir("pi-create-empty-");
    process.env.XDG_RUNTIME_DIR = emptySocketBase;

    const sessionFile = path.join(dir, "created-nocomp.jsonl");
    let agent = makePiAgent({ terminal_id: "hc:new-1", pane_id: "hc:new-1", name: "paseo-pi-new", agent_session: null });
    const delivered: Array<{ text: string; expectedPid?: number }> = [];
    const events: ProviderEvent[] = [];

    const session = new MuxHarnessSession("s-create-nocomp", pendingBinding(piAdapter, BASE_CONFIG.cwd), {
      adapter: piAdapter,
      capabilities: () => FALLBACK_CAPABILITIES,
      listAgents: async () => [structuredClone(agent)],
      request: mockBackendRequest(async (method, params) => {
        if (method === "pane.process_info") return { type: "pane_process_info", process_info: piProcessInfo("hc:new-1", PID) };
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:new-1", text: "────────\n\n────────" } };
        if (method === "agent.prompt") {
          delivered.push({ text: String(params?.text), expectedPid: Number(params?.expected_pid) });
          return { type: "agent_prompted", agent: structuredClone(agent) };
        }
        return { type: "ok" };
      }),
      subscribe: emptySubscribe,
      emit: (event) => events.push(event),
      launch: async () => ({
        agentName: "paseo-pi-new",
        terminalId: "hc:new-1",
        paneId: "hc:new-1",
        tabId: "hc:tab:1",
        workspaceId: "hc:ws:1",
        createdWorkspace: false,
        cwd: BASE_CONFIG.cwd,
        sessionRef: null,
      }),
    });
    sessions.push(session);

    await session.create(BASE_CONFIG, "skip", "req-create-1");
    expect(session.state.outcome).toBe("active");
    expect(noticesOf(events).map((n) => n.notice.id)).not.toContain("history-or-agent-unavailable");
    const attachNotice = noticesOf(events).find((n) => n.notice.id === "attach");
    expect(attachNotice?.notice.description).not.toContain("read-only");

    // Deliver Turn 1 and adopt ref.
    await session.prompt(textPrompt("new-msg-1", "First prompt after +New"));
    expect(delivered).toEqual([{ text: "First prompt after +New", expectedPid: PID }]);

    await writeFile(
      sessionFile,
      [
        piHeaderLine("0199-created", BASE_CONFIG.cwd),
        piUserLine("u1", null, "First prompt after +New"),
        piAssistantLine("a1", "u1", "Done"),
      ].join("\n") + "\n",
    );
    agent = { ...agent, agent_session: { source: "hc:pi", agent: "pi", kind: "path", value: sessionFile }, completion_seq: 1 };
    await session.live.reconcile();

    expect(session.state.binding.sessionRef).toEqual({ kind: "path", value: sessionFile });
    expect(session.state.reader).not.toBeNull();
    expect(session.state.tracker.evidenceMode).toBe("transcript");
  });

  it("with companion (launched.sessionRef from Layer 3 before file exists): stays active and delivers Turn 1 through companion", async () => {
    const dir = await makeRealTempDir("pi-create-comp-");
    const socketBase = await makeShortSocketBase();
    process.env.XDG_RUNTIME_DIR = socketBase;

    const missingSessionFile = path.join(dir, "created-comp.jsonl");
    const started = await startPi({ socketBases: [socketBase], env: { HC_TERMINAL_ID: "hc:new-2" } }, (pi) => {
      pi.sessionFile = missingSessionFile;
      pi.sessionId = "0199-created-comp";
      pi.leafId = null;
    });
    await waitFor(() => piInputReachable(PID, { socketBases: [socketBase], processIdentity: async (p) => `${p}@ok` }));

    const discovered = await discoverPiSessionRef(PID);
    expect(discovered).toEqual({ kind: "path", value: missingSessionFile });

    const agent = makePiAgent({
      terminal_id: "hc:new-2",
      pane_id: "hc:new-2",
      name: "paseo-pi-comp",
      agent_session: { source: "herdr-core:pi-pid", agent: "pi", ...discovered! },
    });
    const events: ProviderEvent[] = [];
    const backendPrompts: unknown[] = [];

    const session = new MuxHarnessSession("s-create-comp", pendingBinding(piAdapter, BASE_CONFIG.cwd), {
      adapter: piAdapter,
      listAgents: async () => [structuredClone(agent)],
      request: mockBackendRequest(async (method, params) => {
        if (method === "pane.process_info") return { type: "pane_process_info", process_info: piProcessInfo("hc:new-2", PID) };
        if (method === "agent.prompt") {
          backendPrompts.push(params);
          return { type: "agent_prompted", agent: structuredClone(agent) };
        }
        return { type: "ok" };
      }),
      subscribe: emptySubscribe,
      emit: (event) => events.push(event),
      launch: async () => ({
        agentName: "paseo-pi-comp",
        terminalId: "hc:new-2",
        paneId: "hc:new-2",
        tabId: "hc:tab:1",
        workspaceId: "hc:ws:1",
        createdWorkspace: false,
        cwd: BASE_CONFIG.cwd,
        sessionRef: discovered,
      }),
    });
    sessions.push(session);

    await session.create(BASE_CONFIG, "skip", "req-create-2");
    expect(session.state.outcome).toBe("active");
    expect(session.state.reader).not.toBeNull();
    expect(noticesOf(events).map((n) => n.notice.id)).not.toContain("degraded-input");

    await session.prompt(textPrompt("new-comp-1", "Hello from +New companion"));
    expect(backendPrompts).toEqual([]);
    expect(started.pi.sent).toEqual([{ text: "Hello from +New companion", options: { expandPromptTemplates: false } }]);
  });
});

// ---------------------------------------------------------------------------
// 5. Two zero-turn Pi panes in the SAME cwd
// ---------------------------------------------------------------------------
describe("5. Two zero-turn Pi panes in the same cwd", () => {
  it("with companion: two distinct PIDs/sockets in the same cwd discover their own distinct sessionFile and never cross-bind", async () => {
    const sharedCwdDir = await makeRealTempDir("pi-shared-cwd-");
    const socketBase = await makeShortSocketBase();
    const fileA = path.join(sharedCwdDir, "2026-12-12_0199-pane-a.jsonl");
    const fileB = path.join(sharedCwdDir, "2026-12-12_0199-pane-b.jsonl");
    const pidA = 41001;
    const pidB = 41002;

    await startCustomCompanionServer(socketBase, pidA, (req) => ({
      v: PI_INPUT_PROTOCOL,
      nonce: req.nonce,
      pid: pidA,
      instanceId: "inst-a.1",
      generation: 1,
      companionSha256: COMPANION_SHA256,
      type: "inspected",
      mode: "tui",
      sessionFile: fileA,
      sessionId: "0199-pane-a",
      leafId: null,
      idle: true,
    }));
    await startCustomCompanionServer(socketBase, pidB, (req) => ({
      v: PI_INPUT_PROTOCOL,
      nonce: req.nonce,
      pid: pidB,
      instanceId: "inst-b.1",
      generation: 1,
      companionSha256: COMPANION_SHA256,
      type: "inspected",
      mode: "tui",
      sessionFile: fileB,
      sessionId: "0199-pane-b",
      leafId: null,
      idle: true,
    }));

    const deps: PiInputDeps = {
      socketBases: [socketBase],
      processIdentity: async (p) => `${p}@shared-cwd`,
    };
    const probes = createAgentProbeTable([
      {
        kind: "pi",
        isProcess: (proc) => piAdapter.isOccupant(proc),
        readPidSessionRef: (targetPid) => discoverPiSessionRef(targetPid, undefined, deps),
      },
    ]);

    const [refA, refB] = await Promise.all([
      resolveLayeredSessionRef({ agentKind: "pi", argvSourcePrefix: "hc", pidSourcePrefix: "herdr-core", isLocal: true, proc: piProcessInfo("hc:a", pidA), probes }),
      resolveLayeredSessionRef({ agentKind: "pi", argvSourcePrefix: "hc", pidSourcePrefix: "herdr-core", isLocal: true, proc: piProcessInfo("hc:b", pidB), probes }),
    ]);

    expect(refA).toEqual({ source: "herdr-core:pi-pid", agent: "pi", kind: "path", value: fileA });
    expect(refB).toEqual({ source: "herdr-core:pi-pid", agent: "pi", kind: "path", value: fileB });
    expect(refA!.value).not.toBe(refB!.value);
  });

  it("without companion: two MuxHarnessSessions in the same cwd adopt ONLY their own terminal's ref and freeze if another process takes over", async () => {
    const dir = await makeRealTempDir("pi-two-nocomp-");
    const fileA = path.join(dir, "pane-a.jsonl");
    const fileB = path.join(dir, "pane-b.jsonl");
    const pidA = 51001;
    const pidB = 51002;
    let procB = piProcessInfo("hc:b", pidB, "/dev/ttys002");

    const adapter: HarnessAdapter = {
      ...piAdapter,
      inspectInput: async ({ pid }) => ({ pid, instanceId: `backend:${pid}@boot` }),
    };

    let agentA = makePiAgent({ terminal_id: "hc:a", pane_id: "hc:a", cwd: dir, foreground_cwd: dir, agent_session: null });
    let agentB = makePiAgent({ terminal_id: "hc:b", pane_id: "hc:b", cwd: dir, foreground_cwd: dir, agent_session: null });

    const request = mockBackendRequest(async (method, params) => {
      if (method === "pane.process_info") {
        const paneId = String(params?.pane_id);
        return {
          type: "pane_process_info",
          process_info: paneId === "hc:a" ? piProcessInfo("hc:a", pidA, "/dev/ttys001") : procB,
        };
      }
      return { type: "ok" };
    });

    const eventsA: ProviderEvent[] = [];
    const eventsB: ProviderEvent[] = [];
    const sessionA = new MuxHarnessSession("s-a", bindingOf(agentA, adapter), {
      adapter,
      listAgents: async () => [structuredClone(agentA), structuredClone(agentB)],
      request,
      subscribe: emptySubscribe,
      emit: (e) => eventsA.push(e),
    });
    const sessionB = new MuxHarnessSession("s-b", bindingOf(agentB, adapter), {
      adapter,
      listAgents: async () => [structuredClone(agentA), structuredClone(agentB)],
      request,
      subscribe: emptySubscribe,
      emit: (e) => eventsB.push(e),
    });
    sessions.push(sessionA, sessionB);

    await Promise.all([
      sessionA.open({ ...BASE_CONFIG, cwd: dir }, "skip"),
      sessionB.open({ ...BASE_CONFIG, cwd: dir }, "skip"),
    ]);
    expect(sessionA.state.outcome).toBe("active");
    expect(sessionB.state.outcome).toBe("active");

    // Only terminal A completes Turn 1 and gets a ref; terminal B must stay null (never cross-bind to A's ref).
    agentA = { ...agentA, agent_session: { source: "hc:pi", agent: "pi", kind: "path", value: fileA } };
    await Promise.all([sessionA.live.reconcile(), sessionB.live.reconcile()]);
    expect(sessionA.state.binding.sessionRef).toEqual({ kind: "path", value: fileA });
    expect(sessionB.state.binding.sessionRef).toBeNull();

    // Terminal B gets its own ref; each holds its own distinct ref.
    agentB = { ...agentB, agent_session: { source: "hc:pi", agent: "pi", kind: "path", value: fileB } };
    await sessionB.live.reconcile();
    expect(sessionB.state.binding.sessionRef).toEqual({ kind: "path", value: fileB });

    // If another process takes over terminal B, sessionB freezes while sessionA stays active.
    procB = piProcessInfo("hc:b", 59999, "/dev/ttys002");
    await Promise.all([sessionA.live.reconcile(), sessionB.live.reconcile()]);
    expect(sessionA.state.outcome).toBe("active");
    expect(sessionB.state.outcome).toBe("readonly");
    expect(noticesOf(eventsB).at(-1)?.notice.title).toBe("The bound agent was replaced");
  });
});

// ---------------------------------------------------------------------------
// 6. Edge cases during 0-turn wait & existing sessions
// ---------------------------------------------------------------------------
describe("6. Edge cases during 0-turn wait & existing sessions", () => {
  it("process exit during 0-turn wait freezes 'Pi agent unavailable' and refuses input", async () => {
    const adapter: HarnessAdapter = {
      ...piAdapter,
      inspectInput: async ({ pid }) => ({ pid, instanceId: `backend:${pid}@boot` }),
    };
    let present = true;
    const agent = makePiAgent({ terminal_id: "hc:exit", pane_id: "hc:exit", agent_session: null });
    const events: ProviderEvent[] = [];
    const promptRequests: unknown[] = [];

    const session = new MuxHarnessSession("s-exit", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => (present ? [structuredClone(agent)] : []),
      request: mockBackendRequest(async (method, params) => {
        if (method === "pane.process_info") return { type: "pane_process_info", process_info: piProcessInfo("hc:exit", 61001) };
        if (method === "agent.prompt") promptRequests.push(params);
        return { type: "ok" };
      }),
      subscribe: emptySubscribe,
      emit: (e) => events.push(e),
    });
    sessions.push(session);

    await session.open(BASE_CONFIG, "skip");
    expect(session.state.outcome).toBe("active");

    // Process/pane disappears during 0-turn wait.
    present = false;
    await session.live.reconcile();
    expect(session.state.outcome).toBe("readonly");
    expect(noticesOf(events).at(-1)?.notice.title).toBe("Pi agent unavailable");

    await session.prompt(textPrompt("after-exit", "hello?"));
    expect(promptRequests).toEqual([]);
    expect(promptResultsOf(events, "after-exit")).toEqual([
      expect.objectContaining({ result: expect.objectContaining({ type: "failed" }) }),
    ]);
  });

  it("process replaced (new PID or new processInstanceId) during 0-turn wait freezes 'The bound agent was replaced' and refuses input", async () => {
    // Case A: new PID
    {
      const adapter: HarnessAdapter = {
        ...piAdapter,
        inspectInput: async ({ pid }) => ({ pid, instanceId: `backend:${pid}@boot` }),
      };
      let currentPid = 62001;
      const agent = makePiAgent({ terminal_id: "hc:rep-pid", pane_id: "hc:rep-pid", agent_session: null });
      const events: ProviderEvent[] = [];
      const promptRequests: unknown[] = [];
      const session = new MuxHarnessSession("s-rep-pid", bindingOf(agent, adapter), {
        adapter,
        listAgents: async () => [structuredClone(agent)],
        request: mockBackendRequest(async (method, params) => {
          if (method === "pane.process_info") return { type: "pane_process_info", process_info: piProcessInfo("hc:rep-pid", currentPid) };
          if (method === "agent.prompt") promptRequests.push(params);
          return { type: "ok" };
        }),
        subscribe: emptySubscribe,
        emit: (e) => events.push(e),
      });
      sessions.push(session);

      await session.open(BASE_CONFIG, "skip");
      expect(session.state.outcome).toBe("active");

      currentPid = 62002;
      await session.live.reconcile();
      expect(session.state.outcome).toBe("readonly");
      expect(noticesOf(events).at(-1)?.notice.title).toBe("The bound agent was replaced");

      await session.prompt(textPrompt("after-rep-pid", "blocked"));
      expect(promptRequests).toEqual([]);
    }

    // Case B: same PID, new processInstanceId (PID reuse)
    {
      let instanceTag = "boot-1";
      const adapter: HarnessAdapter = {
        ...piAdapter,
        inspectInput: async ({ pid }) => ({ pid, instanceId: `backend:${pid}@${instanceTag}` }),
      };
      const agent = makePiAgent({ terminal_id: "hc:rep-inst", pane_id: "hc:rep-inst", agent_session: null });
      const events: ProviderEvent[] = [];
      const session = new MuxHarnessSession("s-rep-inst", bindingOf(agent, adapter), {
        adapter,
        listAgents: async () => [structuredClone(agent)],
        request: mockBackendRequest(async (method) => {
          if (method === "pane.process_info") return { type: "pane_process_info", process_info: piProcessInfo("hc:rep-inst", 62003) };
          return { type: "ok" };
        }),
        subscribe: emptySubscribe,
        emit: (e) => events.push(e),
      });
      sessions.push(session);

      await session.open(BASE_CONFIG, "skip");
      expect(session.state.outcome).toBe("active");

      instanceTag = "boot-2";
      await session.live.reconcile();
      expect(session.state.outcome).toBe("readonly");
      expect(noticesOf(events).at(-1)?.notice.title).toBe("The bound agent was replaced");
    }
  });

  it("/new in Pi during 0-turn wait with companion freezes with 'The native session changed' or 'The bound agent was replaced'", async () => {
    const dir = await makeRealTempDir("pi-slash-new-");
    const socketBase = await makeShortSocketBase();
    process.env.XDG_RUNTIME_DIR = socketBase;

    const firstFile = path.join(dir, "2026-12-12_first.jsonl");
    const secondFile = path.join(dir, "2026-12-12_second.jsonl");

    // Subcase A: backend reports the new sessionFile after /new -> "The native session changed"
    {
      const started = await startPi({ socketBases: [socketBase], env: { HC_TERMINAL_ID: "hc:new-a" } }, (pi) => {
        pi.sessionFile = firstFile;
        pi.sessionId = "0199-first";
        pi.leafId = null;
      });
      await waitFor(() => piInputReachable(PID, { socketBases: [socketBase], processIdentity: async (p) => `${p}@ok` }));

      let agent = makePiAgent({
        terminal_id: "hc:new-a",
        pane_id: "hc:new-a",
        agent_session: { source: "herdr-core:pi-pid", agent: "pi", kind: "path", value: firstFile },
      });
      const events: ProviderEvent[] = [];
      const session = new MuxHarnessSession("s-slash-new-a", bindingOf(agent, piAdapter), {
        adapter: piAdapter,
        listAgents: async () => [structuredClone(agent)],
        request: mockBackendRequest(async (method) => {
          if (method === "pane.process_info") return { type: "pane_process_info", process_info: piProcessInfo("hc:new-a", PID) };
          return { type: "ok" };
        }),
        subscribe: emptySubscribe,
        emit: (e) => events.push(e),
      });
      sessions.push(session);

      await session.open(BASE_CONFIG, "skip");
      expect(session.state.outcome).toBe("active");

      // User runs /new in Pi terminal: session_start(reason: "new") rotates file & generation.
      started.pi.sessionFile = secondFile;
      started.pi.sessionId = "0199-second";
      started.pi.emit("session_start", { reason: "new" });
      await waitFor(() => piInputReachable(PID, { socketBases: [socketBase], processIdentity: async (p) => `${p}@ok` }));
      agent = { ...agent, agent_session: { source: "herdr-core:pi-pid", agent: "pi", kind: "path", value: secondFile } };

      await session.live.reconcile();
      expect(session.state.outcome).toBe("readonly");
      expect(noticesOf(events).at(-1)?.notice.title).toBe("The native session changed");
      await cleanupPi();
    }

    // Subcase B: companion increments generation on session_start(reason: "new") while sessionFile stays same -> "The bound agent was replaced"
    {
      const started = await startPi({ socketBases: [socketBase], env: { HC_TERMINAL_ID: "hc:new-b" } }, (pi) => {
        pi.sessionFile = firstFile;
        pi.sessionId = "0199-same";
        pi.leafId = null;
      });
      await waitFor(() => piInputReachable(PID, { socketBases: [socketBase], processIdentity: async (p) => `${p}@ok` }));

      const agent = makePiAgent({
        terminal_id: "hc:new-b",
        pane_id: "hc:new-b",
        agent_session: { source: "herdr-core:pi-pid", agent: "pi", kind: "path", value: firstFile },
      });
      const events: ProviderEvent[] = [];
      const session = new MuxHarnessSession("s-slash-new-b", bindingOf(agent, piAdapter), {
        adapter: piAdapter,
        listAgents: async () => [structuredClone(agent)],
        request: mockBackendRequest(async (method) => {
          if (method === "pane.process_info") return { type: "pane_process_info", process_info: piProcessInfo("hc:new-b", PID) };
          return { type: "ok" };
        }),
        subscribe: emptySubscribe,
        emit: (e) => events.push(e),
      });
      sessions.push(session);

      await session.open(BASE_CONFIG, "skip");
      expect(session.state.outcome).toBe("active");

      started.pi.emit("session_start", { reason: "new" });
      await waitFor(() => piInputReachable(PID, { socketBases: [socketBase], processIdentity: async (p) => `${p}@ok` }));

      await session.live.reconcile();
      expect(session.state.outcome).toBe("readonly");
      expect(noticesOf(events).at(-1)?.notice.title).toBe("The bound agent was replaced");
    }
  });

  it("transient timeout / backend error during 0-turn wait marks disconnected without freezing and recovers on next reconcile", async () => {
    const adapter: HarnessAdapter = {
      ...piAdapter,
      inspectInput: async ({ pid }) => ({ pid, instanceId: `backend:${pid}@boot` }),
    };
    let failBackend = false;
    const agent = makePiAgent({ terminal_id: "hc:flaky", pane_id: "hc:flaky", agent_session: null });
    const events: ProviderEvent[] = [];

    const session = new MuxHarnessSession("s-flaky", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => {
        if (failBackend) throw new Error("Request timed out");
        return [structuredClone(agent)];
      },
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") return { type: "pane_process_info", process_info: piProcessInfo("hc:flaky", 63001) };
        return { type: "ok" };
      }),
      subscribe: emptySubscribe,
      emit: (e) => events.push(e),
    });
    sessions.push(session);

    await session.open(BASE_CONFIG, "skip");
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(true);

    // Transient backend timeout: MUST NOT freeze, only mark disconnected.
    failBackend = true;
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(false);
    expect(noticesOf(events).map((n) => n.notice.id)).not.toContain("history-or-agent-unavailable");

    // Recovers cleanly on the next reconcile.
    failBackend = false;
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(true);
  });

  it("existing Pi with conversation history replays history and stays active unchanged", async () => {
    const dir = await makeRealTempDir("pi-existing-");
    const sessionFile = path.join(dir, "existing.jsonl");
    await writeFile(
      sessionFile,
      [
        piHeaderLine("0199-existing", dir),
        piUserLine("u1", null, "Earlier user question"),
        piAssistantLine("a1", "u1", "Earlier assistant answer"),
      ].join("\n") + "\n",
    );

    const adapter: HarnessAdapter = {
      ...piAdapter,
      inspectInput: async ({ pid }) => ({ pid, instanceId: `backend:${pid}@boot` }),
    };
    const agent = makePiAgent({
      terminal_id: "hc:existing",
      pane_id: "hc:existing",
      cwd: dir,
      agent_session: { source: "hc:pi", agent: "pi", kind: "path", value: sessionFile },
    });
    const events: ProviderEvent[] = [];

    const session = new MuxHarnessSession("s-existing", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [structuredClone(agent)],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") return { type: "pane_process_info", process_info: piProcessInfo("hc:existing", 64001) };
        return { type: "ok" };
      }),
      subscribe: emptySubscribe,
      emit: (e) => events.push(e),
    });
    sessions.push(session);

    await session.open({ ...BASE_CONFIG, cwd: dir }, "replay");
    expect(session.state.outcome).toBe("active");
    expect(session.state.tracker.evidenceMode).toBe("transcript");
    const items = timelineItemsOf(events).map((e) => e.item);
    expect(items).toEqual([
      expect.objectContaining({ type: "user_message", text: "Earlier user question" }),
      expect.objectContaining({ type: "assistant_message", text: "Earlier assistant answer" }),
    ]);
  });
});

// ---------------------------------------------------------------------------
// 7. agent.provider_history.diverged root-cause guards
// ---------------------------------------------------------------------------
describe("7. agent.provider_history.diverged root-cause guards", () => {
  it("create() and bind() persist importTitled: true without importTitle, so reopening after a pre-occupant freeze never synthesizes mux-import-title", async () => {
    const adapter: HarnessAdapter = {
      ...piAdapter,
      inspectInput: async () => {
        throw new Error("companion unavailable before occupant");
      },
    };

    // (a) create() freezes before occupant validation -> persists importTitled: true, no importTitle.
    {
      const createEvents: ProviderEvent[] = [];
      const created = new MuxHarnessSession("s-create-freeze", pendingBinding(adapter, BASE_CONFIG.cwd), {
        adapter,
        listAgents: async () => [],
        request: mockBackendRequest(async () => ({ type: "ok" })),
        subscribe: emptySubscribe,
        emit: (e) => createEvents.push(e),
        launch: async () => ({
          agentName: "paseo-pi-created",
          terminalId: "hc:create-freeze",
          paneId: "hc:create-freeze",
          tabId: "t",
          workspaceId: "w",
          createdWorkspace: false,
          cwd: BASE_CONFIG.cwd,
          sessionRef: null,
        }),
      });
      sessions.push(created);
      await created.create(BASE_CONFIG, "skip");

      const opened = createEvents.find((e): e is Extract<ProviderEvent, { type: "session.opened" }> => e.type === "session.opened");
      expect(opened?.persistence).toBeDefined();
      const persisted = parseBinding(opened!.persistence!, adapter);
      expect(persisted.occupant).toBeUndefined();
      expect(persisted.importTitled).toBe(true);
      expect(persisted.importTitle).toBeUndefined();

      // Reopen with history: "replay" -> MUST NOT synthesize a mux-import-title row.
      const reopenEvents: ProviderEvent[] = [];
      const reopened = new MuxHarnessSession("s-create-reopen", persisted, {
        adapter,
        listAgents: async () => [],
        request: mockBackendRequest(async () => ({ type: "ok" })),
        subscribe: emptySubscribe,
        emit: (e) => reopenEvents.push(e),
      });
      sessions.push(reopened);
      await reopened.open(BASE_CONFIG, "replay");
      expect(timelineItemsOf(reopenEvents)).toEqual([]);
    }

    // (b) bind() freezes before occupant validation -> persists importTitled: true, no importTitle.
    {
      const agent = makePiAgent({ terminal_id: "hc:bind-freeze", pane_id: "hc:bind-freeze", agent_session: null });
      const bindEvents: ProviderEvent[] = [];
      const bound = new MuxHarnessSession("s-bind-freeze", bindingOf(agent, adapter), {
        adapter,
        listAgents: async () => [],
        request: mockBackendRequest(async () => ({ type: "ok" })),
        subscribe: emptySubscribe,
        emit: (e) => bindEvents.push(e),
        bindHistoryDelayMs: 0,
      });
      sessions.push(bound);
      await bound.bind(BASE_CONFIG);

      const opened = bindEvents.find((e): e is Extract<ProviderEvent, { type: "session.opened" }> => e.type === "session.opened");
      const persisted = parseBinding(opened!.persistence!, adapter);
      expect(persisted.occupant).toBeUndefined();
      expect(persisted.importTitled).toBe(true);
      expect(persisted.importTitle).toBeUndefined();

      // Reopen with history: "replay" -> MUST NOT synthesize a mux-import-title row.
      const reopenEvents: ProviderEvent[] = [];
      const reopened = new MuxHarnessSession("s-bind-reopen", persisted, {
        adapter,
        listAgents: async () => [],
        request: mockBackendRequest(async () => ({ type: "ok" })),
        subscribe: emptySubscribe,
        emit: (e) => reopenEvents.push(e),
      });
      sessions.push(reopened);
      await reopened.open(BASE_CONFIG, "replay");
      expect(timelineItemsOf(reopenEvents)).toEqual([]);
    }
  });

  it("genuine Import Picker import persists importTitle and deterministically re-emits exact { id, text } at 0 turns AND after Turn 1+ with zero extra listAgents calls", async () => {
    const dir = await makeRealTempDir("pi-import-title-");
    const sessionFile = path.join(dir, "imported.jsonl");
    const adapter: HarnessAdapter = {
      ...piAdapter,
      inspectInput: async ({ pid }) => ({ pid, instanceId: `backend:${pid}@boot` }),
    };

    let liveTitle = "Initial Terminal Title";
    let listAgentsCalls = 0;
    const makeLiveAgent = () =>
      makePiAgent({
        terminal_id: "hc:imp-1",
        pane_id: "hc:imp-1",
        cwd: dir,
        terminal_title: liveTitle,
        terminal_title_stripped: liveTitle,
        agent_session: { source: "herdr-core:pi-pid", agent: "pi", kind: "path", value: sessionFile },
      });

    // 1. Initial genuine Import Picker open (0 turns: missing .jsonl, no occupant, no importTitled).
    const firstEvents: ProviderEvent[] = [];
    const first = new MuxHarnessSession("s-imp-1", bindingOf(makeLiveAgent(), adapter), {
      adapter,
      listAgents: async () => {
        listAgentsCalls++;
        return [makeLiveAgent()];
      },
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") return { type: "pane_process_info", process_info: piProcessInfo("hc:imp-1", 65001) };
        return { type: "ok" };
      }),
      subscribe: emptySubscribe,
      emit: (e) => firstEvents.push(e),
    });
    sessions.push(first);
    await first.open({ ...BASE_CONFIG, cwd: dir }, "replay");

    const expectedTitleItem = {
      id: "mux-import-title:hc:imp-1",
      type: "user_message" as const,
      text: `Initial Terminal Title\n${IMPORT_TITLE_NOTE}`,
    };
    expect(timelineItemsOf(firstEvents).map((e) => e.item)).toEqual([expectedTitleItem]);

    const persistedEvent = firstEvents.filter((e): e is Extract<ProviderEvent, { type: "session.persistence" }> => e.type === "session.persistence").at(-1);
    const persisted = parseBinding(persistedEvent!.persistence, adapter);
    expect(persisted.importTitled).toBe(true);
    expect(persisted.importTitle).toEqual({ id: expectedTitleItem.id, text: expectedTitleItem.text });
    first.close();

    // 2. Subsequent history: "replay" open still at 0 turns (even after terminal title changes!):
    // MUST re-emit exact identical { id, text } with ZERO listAgents calls during replay (before session.opened).
    liveTitle = "Changed Terminal Title Later";
    listAgentsCalls = 0;
    let callsBeforeOpenedAt0Turns = -1;
    const secondEvents: ProviderEvent[] = [];
    const second = new MuxHarnessSession("s-imp-2", persisted, {
      adapter,
      listAgents: async () => {
        listAgentsCalls++;
        return [makeLiveAgent()];
      },
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") return { type: "pane_process_info", process_info: piProcessInfo("hc:imp-1", 65001) };
        return { type: "ok" };
      }),
      subscribe: emptySubscribe,
      emit: (e) => {
        if (e.type === "session.opened") callsBeforeOpenedAt0Turns = listAgentsCalls;
        secondEvents.push(e);
      },
    });
    sessions.push(second);
    await second.open({ ...BASE_CONFIG, cwd: dir }, "replay");
    expect(callsBeforeOpenedAt0Turns).toBe(0);
    expect(timelineItemsOf(secondEvents).map((e) => e.item)).toEqual([expectedTitleItem]);
    second.close();

    // 3. Subsequent history: "replay" open AFTER Turn 1+ messages exist in transcript:
    // MUST still emit the exact persisted importTitle row first, followed by transcript messages, with ZERO extra listAgents calls!
    await writeFile(
      sessionFile,
      [
        piHeaderLine("0199-imp", dir),
        piUserLine("u1", null, "First real turn"),
        piAssistantLine("a1", "u1", "First real reply"),
      ].join("\n") + "\n",
    );
    listAgentsCalls = 0;
    let callsBeforeOpenedAfterTurn1 = -1;
    const thirdEvents: ProviderEvent[] = [];
    const third = new MuxHarnessSession("s-imp-3", persisted, {
      adapter,
      listAgents: async () => {
        listAgentsCalls++;
        return []; // pane gone -> validateAgent runs once, freezes, no live.start()
      },
      request: mockBackendRequest(async () => ({ type: "ok" })),
      subscribe: emptySubscribe,
      emit: (e) => {
        if (e.type === "session.opened") callsBeforeOpenedAfterTurn1 = listAgentsCalls;
        thirdEvents.push(e);
      },
    });
    sessions.push(third);
    await third.open({ ...BASE_CONFIG, cwd: dir }, "replay");

    expect(callsBeforeOpenedAfterTurn1).toBe(0);
    expect(timelineItemsOf(thirdEvents).map((e) => e.item)).toEqual([
      expectedTitleItem,
      expect.objectContaining({ type: "user_message", text: "First real turn" }),
      expect.objectContaining({ type: "assistant_message", text: "First real reply" }),
    ]);
    // Exactly 1 listAgents call total (validateAgent); persisted importTitle never calls listAgents.
    expect(listAgentsCalls).toBe(1);
  });

  it("liveChat rejects a non-lazy native-ref chat with sessionRef: null even when live pane also has agent_session: null", () => {
    const nonLazyAdapter: HarnessAdapter = {
      ...makeFakeAdapter(new FakeTranscript()),
      id: "strict-native",
      nativeKinds: ["strict-native"],
      binding: "native-ref",
      sessionRefTiming: "immediate",
    };
    const resolver = createResolver([nonLazyAdapter, piAdapter]);

    const strictAgent = makePiAgent({
      terminal_id: "hc:strict",
      pane_id: "hc:strict",
      agent: "strict-native",
      agent_session: null,
    });
    const strictChat: MuxChat = {
      agentId: "chat-strict",
      terminalId: "hc:strict",
      harness: nonLazyAdapter.label,
      harnessId: nonLazyAdapter.id,
      sessionRef: null,
      title: "Strict",
      cwd: BASE_CONFIG.cwd,
      lastActivityAt: "2026-12-12T10:00:00.000Z",
    };
    const live = new Map<string, AgentInfo>([["hc:strict", strictAgent]]);

    // Non-lazy native-ref chat with sessionRef: null MUST be rejected (must NOT match via sameRef(null, null)).
    expect(liveChat(strictChat, live, resolver)).toBeUndefined();

    // By contrast, a lazy native-ref chat (piAdapter) with sessionRef: null IS live while awaiting its lazy ref.
    const piLiveAgent = makePiAgent({ terminal_id: "hc:pi-lazy", pane_id: "hc:pi-lazy", agent: "pi", agent_session: null });
    const piChat: MuxChat = {
      agentId: "chat-pi-lazy",
      terminalId: "hc:pi-lazy",
      harness: piAdapter.label,
      harnessId: piAdapter.id,
      sessionRef: null,
      title: "Pi lazy",
      cwd: BASE_CONFIG.cwd,
      lastActivityAt: "2026-12-12T10:00:00.000Z",
    };
    live.set("hc:pi-lazy", piLiveAgent);
    expect(liveChat(piChat, live, resolver)).toBe(piLiveAgent);
  });

  it("createReconnector skips already-open readonly sessions on non-forced auto-reconnect, while still allowing force: true manual reconnect", async () => {
    const openSessions = new OpenSessions();
    openSessions.add({ isAborted: false, paseoAgentId: "chat-readonly", state: { outcome: "readonly" } } as never);
    openSessions.add({ isAborted: false, paseoAgentId: "chat-active", state: { outcome: "active" } } as never);

    let clock = 100_000;
    const reloaded: string[] = [];
    const paseo = {
      agents: {
        list: vi.fn(),
        ref: vi.fn((id: string) => ({
          reload: async () => { reloaded.push(id); },
        })),
      },
    };

    const reconnector = createReconnector({
      deps: {
        openSessions,
        harnesses: [piAdapter],
        readSettings: async () => ({ backendMode: "auto" }),
        reconnectCooldownMs: 20_000,
      } as never,
      now: () => clock,
      isStopped: () => false,
    });

    // Non-forced auto-reconnect skips BOTH active and already-open readonly sessions (no 20s reload loop!).
    expect(reconnector.shouldSkip("chat-readonly")).toBe(true);
    expect(reconnector.shouldSkip("chat-active")).toBe(true);
    expect(await reconnector.candidates(paseo as never, ["chat-readonly", "chat-active"])).toEqual({
      reconnected: [],
      skipped: ["chat-readonly", "chat-active"],
      skipReasons: { "chat-readonly": "already_connected", "chat-active": "already_connected" },
    });
    expect(reloaded).toEqual([]);

    // Even after advancing past the 20s cooldown, non-forced auto-reconnect STILL skips the open readonly session.
    clock += 60_000;
    expect(await reconnector.candidates(paseo as never, ["chat-readonly"])).toEqual({
      reconnected: [],
      skipped: ["chat-readonly"],
      skipReasons: { "chat-readonly": "already_connected" },
    });
    expect(reloaded).toEqual([]);

    // Manual force: true reconnect IS allowed for the readonly session, while still skipping the active session.
    expect(reconnector.shouldSkip("chat-readonly", { force: true })).toBe(false);
    expect(reconnector.shouldSkip("chat-active", { force: true })).toBe(true);
    expect(await reconnector.candidates(paseo as never, ["chat-readonly", "chat-active"], [], { force: true })).toEqual({
      reconnected: ["chat-readonly"],
      skipped: ["chat-active"],
      skipReasons: { "chat-active": "already_connected" },
    });
    expect(reloaded).toEqual(["chat-readonly"]);
  });
});


