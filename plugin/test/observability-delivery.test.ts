import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { BackendError } from "../server/backend/types.js";
import { bindingOf } from "../server/binding.js";
import { buildDiagnostics } from "../server/diagnostics.js";
import { abortPi, steerPiInput, submitPiInput } from "../server/harness/pi/input.js";
import { createTuiPromptSupport } from "../server/harness/tui-prompt.js";
import type { HarnessAdapter, PromptDeliveryContext } from "../server/harness/types.js";
import { resetLogRateLimitsForTests } from "../server/log.js";
import { observability } from "../server/observability.js";
import { classifyPromptDelivery } from "../server/prompt.js";
import { MuxHarnessSession } from "../server/session.js";
import { TurnTracker, type TurnEffect } from "../server/turns.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { auditPluginLogs, type PluginLogEntryLike } from "./support/e2e-log-gate.js";

const TMUX_CAPS: BackendCapabilities = {
  closePane: true,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: true,
  ansiScreenRead: true,
};

const BASE_CONFIG: ProviderSessionConfig = {
  cwd: "/work",
  env: {},
  mcpServers: {},
  settings: {},
  persist: true,
};

const CLAUDE_EMPTY_SCREEN = [
  "Claude Code v2.1",
  "",
  "────────────────────────────────────────────────",
  "❯ ",
  "────────────────────────────────────────────────",
  "  ? for shortcuts",
].join("\n");

const CLAUDE_DRAFT_SCREEN = [
  "Claude Code v2.1",
  "",
  "\x1b[38;5;244m────────────────────────────────────────────────\x1b[39m",
  "\x1b[39m❯\u00a0CANARY_SCREEN_CHARLIE_003\x1b[39m",
  "\x1b[38;5;244m────────────────────────────────────────────────\x1b[39m",
  "  ? for shortcuts",
].join("\n");

const CLAUDE_MISMATCH_SCREEN = [
  "Claude Code v2.1",
  "",
  "────────────────────────────────────────────────",
  "❯ something completely different",
  "────────────────────────────────────────────────",
  "  ? for shortcuts",
].join("\n");

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X7cAAAAASUVORK5CYII=";

function makeIdleTranscript(): FakeTranscript {
  const store = new FakeTranscript();
  store.set([
    { id: "u1", kind: "user", text: "init" },
    { id: "a1", kind: "assistant", text: "ready" },
  ]);
  return store;
}

function paneReadOk(paneId: string, text: string) {
  return { type: "pane_read", read: { pane_id: paneId, text } };
}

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

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "term-obs-1",
    name: "fake-obs",
    agent: FAKE_HARNESS_ID,
    title: "Fake Obs",
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "fake",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "obs-sess-1" },
    workspace_id: "w1",
    tab_id: "t1",
    pane_id: "tmux:%11",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 0,
    cwd: "/work",
    foreground_cwd: "/work",
    revision: 1,
    ...overrides,
  };
}

const tempDirs: string[] = [];

async function makeFakePiEndpoint(
  pid: number,
  respond: (req: Record<string, unknown>, socket: net.Socket) => Record<string, unknown> | null,
) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "pmx-pi-obs-"));
  tempDirs.push(base);
  const dir = path.join(base, `pi-input-${pid}`);
  await fs.mkdir(dir, { mode: 0o700 });
  const sockPath = path.join(dir, "sock");
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("data", (chunk) => {
      const req = JSON.parse(chunk.toString("utf8")) as Record<string, unknown>;
      const reply = respond(req, socket);
      if (reply) socket.end(`${JSON.stringify(reply)}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  await fs.chmod(sockPath, 0o600);
  return {
    deps: { socketBases: [base], processIdentity: async () => "proc-start-1", timeoutMs: 80 },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  resetLogRateLimitsForTests();
  observability.reset();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("prompt delivery observability (#304 Area 1)", () => {
  it("logs and counts not_written failures for admission gate, pre-send guards, and DEFINITE_PRE_WRITE_ERRORS", async () => {
    const logs = captureConsole();
    const store = makeIdleTranscript();
    const agent = makeAgent();
    let currentAgent = agent;
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(store),
      submitPrompt: async () =>
        classifyPromptDelivery(
          undefined,
          new BackendError("agent_blocked", "blocked in terminal"),
          { terminalId: agent.terminal_id, sessionRef: null, accepts: (k) => k === FAKE_HARNESS_ID },
        ),
    };
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("obs-not-written", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [currentAgent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: {
          pane_id: agent.pane_id,
          foreground_process_group_id: 200,
          tty: "/dev/pts/1",
          foreground_processes: [{ pid: 200, name: "fake" }],
        },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (e) => events.push(e),
    });

    try {
      await session.open(BASE_CONFIG, "replay");

      // 1. Admission gate: empty prompt -> not_written (reason=empty_prompt)
      await session.prompt({
        clientMessageId: "c-empty",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "   " }] },
      });

      // 2. Admission gate: agent_blocked -> not_written (reason=agent_blocked)
      currentAgent = makeAgent({ agent_status: "blocked" });
      await session.prompt({
        clientMessageId: "c-blocked-gate",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "hello" }] },
      });

      // 3. DEFINITE_PRE_WRITE_ERRORS via classifyPromptDelivery -> not_written + backendErrorCode=agent_blocked
      currentAgent = makeAgent({ agent_status: "idle" });
      await session.prompt({
        clientMessageId: "c-definite-err",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "hello" }] },
      });
    } finally {
      session.close();
    }

    // 4. Pre-send draft & lexical guards in tui-prompt.ts
    const tui = createTuiPromptSupport({ harness: "claude", label: "Claude Code", nativeKind: "claude" });
    const baseTarget = {
      pid: 200,
      ref: null,
      instanceId: "inst-1",
      paneId: "tmux:%11",
      terminalId: "term-obs-1",
    };
    const makeCtx = (req: PromptDeliveryContext["request"]): PromptDeliveryContext => ({
      delivery: "auto",
      capabilities: () => TMUX_CAPS,
      promptSettleMs: 1,
      signal: new AbortController().signal,
      request: req,
    });

    const draftRes = await tui.submitPrompt(
      baseTarget,
      "run checks",
      makeCtx(mockBackendRequest(async () => paneReadOk("tmux:%11", CLAUDE_DRAFT_SCREEN))),
    );
    expect(draftRes.type).toBe("rejected");

    const lexicalRes = await tui.submitPrompt(
      baseTarget,
      "check @canary_file",
      makeCtx(mockBackendRequest(async () => paneReadOk("tmux:%11", CLAUDE_EMPTY_SCREEN))),
    );
    expect(lexicalRes.type).toBe("rejected");

    // 5. verifyOccupantBeforeWrite mismatch reasons (pid_mismatch, foreground_unknown, not_occupant)
    const pidMismatchRes = await tui.submitPrompt(
      baseTarget,
      "hello",
      makeCtx(
        mockBackendRequest(async (method) => {
          if (method === "pane.read") return paneReadOk("tmux:%11", CLAUDE_EMPTY_SCREEN);
          if (method === "agent.get") return { type: "agent_info", agent: makeAgent({ agent: "claude" }) };
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: "tmux:%11",
                foreground_process_group_id: 999,
                tty: "/dev/pts/1",
                foreground_processes: [{ pid: 999, name: "claude" }],
              },
            };
          }
          return {};
        }),
      ),
    );
    expect(pidMismatchRes.type).toBe("rejected");

    const fgUnknownRes = await tui.submitPrompt(
      baseTarget,
      "hello",
      makeCtx(
        mockBackendRequest(async (method) => {
          if (method === "pane.read") return paneReadOk("tmux:%11", CLAUDE_EMPTY_SCREEN);
          if (method === "agent.get") return { type: "agent_info", agent: makeAgent({ agent: "claude" }) };
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: "tmux:%11",
                foreground_process_group_id: null,
                foreground_unknown: true,
                tty: "/dev/pts/1",
                foreground_processes: [],
              },
            };
          }
          return {};
        }),
      ),
    );
    expect(fgUnknownRes.type).toBe("rejected");

    const notOccupantRes = await tui.submitPrompt(
      baseTarget,
      "hello",
      makeCtx(
        mockBackendRequest(async (method) => {
          if (method === "pane.read") return paneReadOk("tmux:%11", CLAUDE_EMPTY_SCREEN);
          if (method === "agent.get") return { type: "agent_info", agent: makeAgent({ agent: "codex" }) };
          return {};
        }),
      ),
    );
    expect(notOccupantRes.type).toBe("rejected");

    const snap = observability.snapshot();
    expect(snap?.delivery).toMatchObject({
      accepted: 0,
      notWritten: 3,
      writtenNotSubmitted: 0,
      deliveryUncertain: 0,
      byReason: {
        empty_prompt: 1,
        agent_blocked: 1,
        adapter_rejected: 1,
      },
    });

    const out = logs.stdout.join("\n");
    expect(out).toContain("[paseo-mux:prompt] level=warn event=delivery_failed");
    expect(out).toContain("code=not_written reason=empty_prompt");
    expect(out).toContain("code=not_written reason=agent_blocked");
    expect(out).toContain("event=classify_delivery_error terminalId=term-obs-1 backendErrorCode=agent_blocked outcome=rejected");
    expect(out).toContain("event=pre_send_guard_rejected paneId=tmux:%11 adapter=claude phase=pre_send preParsedKind=draft");
    expect(out).toContain("event=pre_send_lexical_rejected paneId=tmux:%11 adapter=claude phase=pre_send lexicalHazardKind=trailing_mention");
    expect(out).toContain("event=occupant_check_failed paneId=tmux:%11 adapter=claude phase=process_info reason=pid_mismatch");
    expect(out).toContain("event=occupant_check_failed paneId=tmux:%11 adapter=claude phase=process_info reason=foreground_unknown");
    expect(out).toContain("event=occupant_check_failed paneId=tmux:%11 adapter=claude phase=agent_get reason=not_occupant");
    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...logs.entries])).toEqual([]);
  });

  it("logs and counts written_not_submitted for post-paste readVisibleScreen errors, verifyPastedInput failure, and guarded_send_keys rejections", async () => {
    const logs = captureConsole();
    const tui = createTuiPromptSupport({ harness: "claude", label: "Claude Code", nativeKind: "claude" });
    const target = {
      pid: 300,
      ref: null,
      instanceId: "inst-2",
      paneId: "tmux:%22",
      terminalId: "term-obs-2",
    };

    const runTuiCase = async (opts: {
      postReadError?: unknown;
      postReadText?: string;
      guardedRejectCode?: "screen_changed" | "process_changed" | "unavailable";
    }) => {
      let readCount = 0;
      return tui.submitPrompt(target, "ship it", {
        delivery: "auto",
        capabilities: () => TMUX_CAPS,
        promptSettleMs: 1,
        signal: new AbortController().signal,
        request: mockBackendRequest(async (method) => {
          if (method === "pane.read") {
            readCount += 1;
            if (readCount === 1) return paneReadOk("tmux:%22", CLAUDE_EMPTY_SCREEN);
            if (opts.postReadError) throw opts.postReadError;
            return paneReadOk("tmux:%22", opts.postReadText ?? CLAUDE_EMPTY_SCREEN);
          }
          if (method === "agent.get") return { type: "agent_info", agent: makeAgent({ pane_id: "tmux:%22", agent: "claude" }) };
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: "tmux:%22",
                foreground_process_group_id: 300,
                tty: "/dev/pts/2",
                foreground_processes: [{ pid: 300, name: "claude" }],
              },
            };
          }
          if (method === "pane.send_text") return { type: "ok" };
          if (method === "pane.guarded_send_keys") {
            return opts.guardedRejectCode
              ? { type: "rejected", mode: "best-effort", code: opts.guardedRejectCode, message: "changed" }
              : { type: "ok", mode: "best-effort" };
          }
          return {};
        }),
      });
    };

    // 1. Post-paste readVisibleScreen throws BackendError -> logs backendErrorCode!
    const readErrRes = await runTuiCase({
      postReadError: new BackendError("hc_timeout", "timed out reading screen"),
    });
    expect(readErrRes.type).toBe("written_not_submitted");

    // 2. Post-paste verifyPastedInput fails with mismatch
    const mismatchRes = await runTuiCase({ postReadText: CLAUDE_MISMATCH_SCREEN });
    expect(mismatchRes.type).toBe("written_not_submitted");

    // 3. guarded_send_keys rejected with screen_changed and process_changed
    const pastedScreen = CLAUDE_EMPTY_SCREEN.replace("❯ ", "❯ ship it");
    const screenChangedRes = await runTuiCase({ postReadText: pastedScreen, guardedRejectCode: "screen_changed" });
    expect(screenChangedRes.type).toBe("written_not_submitted");
    const processChangedRes = await runTuiCase({ postReadText: pastedScreen, guardedRejectCode: "process_changed" });
    expect(processChangedRes.type).toBe("written_not_submitted");

    // 4. Verify PromptController records written_not_submitted in observability.delivery
    const store = makeIdleTranscript();
    const agent = makeAgent({ pane_id: "tmux:%22", terminal_id: "term-obs-2" });
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(store),
      submitPrompt: async () => ({ type: "written_not_submitted", message: "text sitting in input" }),
    };
    const session = new MuxHarnessSession("obs-wns", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: {
          pane_id: agent.pane_id,
          foreground_process_group_id: 300,
          tty: "/dev/pts/2",
          foreground_processes: [{ pid: 300, name: "fake" }],
        },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: () => {},
    });
    try {
      await session.open(BASE_CONFIG, "replay");
      await session.prompt({
        clientMessageId: "c-wns-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "ship it" }] },
      });
    } finally {
      session.close();
    }

    const snap = observability.snapshot();
    expect(snap?.delivery).toMatchObject({
      writtenNotSubmitted: 1,
      byReason: { adapter_written_not_submitted: 1 },
    });

    const out = logs.stdout.join("\n");
    expect(out).toContain(
      "[paseo-mux:prompt] level=warn event=screen_read_failed phase=post_paste paneId=tmux:%22 adapter=claude backendErrorCode=hc_timeout",
    );
    expect(out).toContain(
      "[paseo-mux:prompt] level=warn event=post_paste_verify_failed paneId=tmux:%22 adapter=claude verifyReason=unrecognised",
    );
    expect(out).toContain(
      "[paseo-mux:prompt] level=warn event=post_paste_verify_failed paneId=tmux:%22 adapter=claude verifyReason=mismatch",
    );
    expect(out).toContain(
      "[paseo-mux:prompt] level=warn event=guarded_enter_rejected paneId=tmux:%22 adapter=claude guardedCode=screen_changed",
    );
    expect(out).toContain(
      "[paseo-mux:prompt] level=warn event=guarded_enter_rejected paneId=tmux:%22 adapter=claude guardedCode=process_changed",
    );
    expect(out).toContain("event=delivery_failed paneId=tmux:%22 terminalId=term-obs-2");
    expect(out).toContain("code=written_not_submitted reason=adapter_written_not_submitted");
    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...logs.entries])).toEqual([]);
  });

  it("logs and counts delivery_uncertain for hc_timeout, classifyPromptDelivery mismatches, TurnTracker.failUncertainReservation, and endedTurnReplay", async () => {
    const logs = captureConsole();

    // 1. classifyPromptDelivery mismatch reasons + hc_timeout
    const expectTarget = {
      terminalId: "term-obs-3",
      sessionRef: { kind: "id" as const, value: "sess-expected" },
      accepts: (kind: string | null | undefined) => kind === FAKE_HARNESS_ID,
    };
    expect(classifyPromptDelivery(undefined, new BackendError("hc_timeout", "request timed out"), expectTarget).type).toBe("uncertain");
    expect(classifyPromptDelivery({ bad: true }, undefined, expectTarget).type).toBe("uncertain");
    expect(classifyPromptDelivery({ type: "agent_prompted", agent: makeAgent({ terminal_id: "other-term" }) }, undefined, expectTarget).type).toBe("uncertain");
    expect(classifyPromptDelivery({ type: "agent_prompted", agent: makeAgent({ terminal_id: "term-obs-3", agent: "other" }) }, undefined, expectTarget).type).toBe("uncertain");
    expect(classifyPromptDelivery({ type: "agent_prompted", agent: makeAgent({ terminal_id: "term-obs-3", agent_session: { source: "herdr:fake", agent: FAKE_HARNESS_ID, kind: "id", value: "sess-wrong" } }) }, undefined, expectTarget).type).toBe("uncertain");

    // 2. TurnTracker.failUncertainReservation + cancelUncertain + failDisconnectedTurnIfExpired + unknown_status_expired
    let now = 1_000;
    const effects: TurnEffect[] = [];
    const tracker = new TurnTracker({
      mode: "transcript",
      now: () => now,
      meta: { terminalId: "term-obs-3", adapter: "fake", paneId: () => "tmux:%33" },
      onEffect: (e) => effects.push(e),
    });
    tracker.reservePending({ turnId: "turn-u1", clientMessageId: "cm-u1" });
    tracker.pendingUncertain("timeout");
    expect(tracker.settleUncertain({ nativeIdle: true, foreignUserEntry: true })).toBe(true);

    tracker.reservePending({ turnId: "turn-u2", clientMessageId: "cm-u2" });
    tracker.pendingUncertain("timeout");
    expect(tracker.settleUncertain({ nativeIdle: true, foreignUserEntry: false })).toBe(false);
    now += 15_000;
    expect(tracker.settleUncertain({ nativeIdle: true, foreignUserEntry: false })).toBe(true);

    tracker.reservePending({ turnId: "turn-u3", clientMessageId: "cm-u3" });
    tracker.pendingUncertain("timeout");
    expect(tracker.cancelUncertain("canceled")).toBe(true);

    tracker.reservePending({ turnId: "turn-d1", clientMessageId: "cm-d1" });
    tracker.acceptPending();
    tracker.observeConnectivityLost("socket closed");
    now += 61_000;
    tracker.tickConnectivity();

    tracker.observeStatus("unknown");
    now += 31_000;
    tracker.observeStatus("unknown");

    // 3. Live PromptController hc_timeout uncertain delivery + endedTurnReplay
    const store = makeIdleTranscript();
    const agent = makeAgent({ pane_id: "tmux:%33", terminal_id: "term-obs-3" });
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(store),
      submitPrompt: async () =>
        classifyPromptDelivery(
          undefined,
          new BackendError("hc_timeout", "timed out after write"),
          { terminalId: agent.terminal_id, sessionRef: null, accepts: (k) => k === FAKE_HARNESS_ID },
        ),
    };
    const session = new MuxHarnessSession("obs-uncertain", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: {
          pane_id: agent.pane_id,
          foreground_process_group_id: 400,
          tty: "/dev/pts/3",
          foreground_processes: [{ pid: 400, name: "fake" }],
        },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: () => {},
    });
    try {
      await session.open(BASE_CONFIG, "replay");
      await session.prompt({
        clientMessageId: "cm-hc-timeout",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "run build" }] },
      });
      // Force the uncertain turn to settle failed via foreignUserEntry, then replay the same clientMessageId -> endedTurnReplay!
      session.state.tracker.settleUncertain({ nativeIdle: true, foreignUserEntry: true });
      await session.prompt({
        clientMessageId: "cm-hc-timeout",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "run build" }] },
      });
    } finally {
      session.close();
    }

    const snap = observability.snapshot();
    expect(snap?.delivery?.deliveryUncertain).toBeGreaterThanOrEqual(4);
    expect(snap?.delivery?.byReason).toMatchObject({
      uncertain_reservation_expired: 3,
      adapter_uncertain: 1,
      ended_turn_replay: 1,
    });

    const out = logs.stdout.join("\n");
    expect(out).toContain("event=classify_delivery_error terminalId=term-obs-3 backendErrorCode=hc_timeout outcome=uncertain");
    expect(out).toContain("event=classify_delivery_mismatch terminalId=term-obs-3 reason=schema_invalid outcome=uncertain");
    expect(out).toContain("event=classify_delivery_mismatch terminalId=term-obs-3 reason=terminal_mismatch outcome=uncertain");
    expect(out).toContain("event=classify_delivery_mismatch terminalId=term-obs-3 reason=agent_kind_mismatch outcome=uncertain");
    expect(out).toContain("event=classify_delivery_mismatch terminalId=term-obs-3 reason=session_ref_mismatch outcome=uncertain");
    expect(out).toContain("event=pending_uncertain paneId=tmux:%33 terminalId=term-obs-3 adapter=fake mode=transcript turnId=turn-u1");
    expect(out).toContain("event=uncertain_reservation_failed paneId=tmux:%33 terminalId=term-obs-3 adapter=fake mode=transcript turnId=turn-u1 reason=foreign_user_entry code=delivery_uncertain");
    expect(out).toContain("event=uncertain_reservation_failed paneId=tmux:%33 terminalId=term-obs-3 adapter=fake mode=transcript turnId=turn-u2 reason=idle_settled code=delivery_uncertain");
    expect(out).toContain("event=uncertain_reservation_canceled paneId=tmux:%33 terminalId=term-obs-3 adapter=fake mode=transcript turnId=turn-u3");
    expect(out).toContain("event=disconnected_turn_expired paneId=tmux:%33 terminalId=term-obs-3 adapter=fake mode=transcript turnId=turn-d1");
    expect(out).toContain("event=unknown_status_expired paneId=tmux:%33 terminalId=term-obs-3 adapter=fake mode=transcript");
    expect(out).toContain("event=delivery_uncertain paneId=tmux:%33 terminalId=term-obs-3");
    expect(out).toContain("event=ended_turn_replay paneId=tmux:%33 terminalId=term-obs-3");
    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...logs.entries])).toEqual([]);
  });

  it("logs image paste fallback, partial failure, guarded enter rejection, and interrupt downgrade/errors", async () => {
    const logs = captureConsole();
    const store = makeIdleTranscript();
    const agent = makeAgent({ pane_id: "tmux:%44", terminal_id: "term-obs-4" });
    let currentAgent = agent;
    let sendTextCalls = 0;
    let mode: "fallback" | "partial" | "guarded_reject" = "fallback";
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(store),
      imagePasteMode: "bracketed-each",
      interruptKeys: ["esc"],
      submitPrompt: async () => ({ type: "accepted" }),
    };

    let interruptMode: "downgrade" | "still_working" | "send_keys_error" = "downgrade";
    const session = new MuxHarnessSession("obs-img-int", bindingOf(agent, adapter), {
      adapter,
      imagePasteSettleMs: 1,
      interruptConfirmMs: 15,
      interruptPollMs: 10,
      capabilities: () => ({ ...TMUX_CAPS, nativeInterrupt: true }),
      listAgents: async () => [currentAgent],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: agent.pane_id,
              foreground_process_group_id: 500,
              tty: "/dev/pts/4",
              foreground_processes: [{ pid: 500, name: "fake" }],
            },
          };
        }
        if (method === "pane.send_text") {
          sendTextCalls += 1;
          if (mode === "fallback") throw new BackendError("hc_unsupported", "no bracketed paste");
          if (mode === "partial" && sendTextCalls === 2) throw new BackendError("hc_timeout", "second image timed out");
          return { type: "ok" };
        }
        if (method === "pane.read") return paneReadOk(agent.pane_id, "visible");
        if (method === "pane.guarded_send_keys") {
          return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "screen changed" };
        }
        if (method === "pane.interrupt") {
          if (interruptMode === "downgrade") throw new BackendError("unknown_method", "not implemented");
          if (interruptMode === "still_working") return { type: "pane_interrupted", outcome: "still_working", key: "esc" };
          throw new BackendError("unknown_method", "not implemented");
        }
        if (method === "pane.send_keys") {
          if (interruptMode === "send_keys_error") throw new BackendError("hc_unavailable", "backend gone");
          return { type: "ok" };
        }
        return {};
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: () => {},
    });

    try {
      await session.open(BASE_CONFIG, "replay");

      // 1. Image paste fallback (hc_unsupported) -> accepted
      mode = "fallback";
      await session.prompt({
        clientMessageId: "img-fallback",
        delivery: "auto",
        input: { type: "message", content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }] },
      });

      // Reset turn via native end for next prompt
      session.state.tracker.observeNativeTurnEnd("completed");

      // 2. Pure-image guarded Enter rejected (screen_changed) -> written_not_submitted
      mode = "guarded_reject";
      sendTextCalls = 0;
      await session.prompt({
        clientMessageId: "img-guarded",
        delivery: "auto",
        input: { type: "message", content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }] },
      });

      // 3. Partial image paste failure (2nd image throws hc_timeout) -> delivery_uncertain
      mode = "partial";
      sendTextCalls = 0;
      await session.prompt({
        clientMessageId: "img-partial",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
            { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
          ],
        },
      });

      // 4. Interrupt: nativeInterrupt still_working, unknown_method downgrade, and send_keys error
      session.state.tracker.acceptPending();
      currentAgent = makeAgent({ pane_id: "tmux:%44", terminal_id: "term-obs-4", agent_status: "working" });
      interruptMode = "still_working";
      await session.interrupt("req-int-1");

      interruptMode = "downgrade";
      await session.interrupt("req-int-2");

      interruptMode = "send_keys_error";
      await session.interrupt("req-int-3");
    } finally {
      session.close();
    }

    const out = logs.stdout.join("\n");
    expect(out).toContain("event=image_paste_fallback paneId=tmux:%44 terminalId=term-obs-4");
    expect(out).toContain("backendErrorCode=hc_unsupported");
    expect(out).toContain("event=image_paste_guarded_enter_rejected paneId=tmux:%44 terminalId=term-obs-4");
    expect(out).toContain("guardedCode=screen_changed pastedCount=1 outcome=written_not_submitted");
    expect(out).toContain("event=image_paste_partial_failed paneId=tmux:%44 terminalId=term-obs-4");
    expect(out).toContain("backendErrorCode=hc_timeout pastedCount=1 outcome=uncertain");
    expect(out).toContain("event=interrupt_still_working paneId=tmux:%44 terminalId=term-obs-4");
    expect(out).toContain("event=native_interrupt_downgraded paneId=tmux:%44 terminalId=term-obs-4");
    expect(out).toContain("event=interrupt_failed paneId=tmux:%44 terminalId=term-obs-4");
    expect(out).toContain("phase=send_keys backendErrorCode=hc_unavailable");
    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...logs.entries])).toEqual([]);
  });

  it("logs Pi companion submitPiInput, steerPiInput, and abortPi CallFailureKind, wrote flag, and refusal codes", async () => {
    const logs = captureConsole();
    const pid = process.pid;
    const ref = { kind: "path" as const, value: "/tmp/pi-sess.jsonl" };
    const instanceId = "proc-start-1|comp-handle-001";

    // 1. no_socket (wrote=false)
    const emptyBase = await fs.mkdtemp(path.join(os.tmpdir(), "pmx-pi-empty-"));
    tempDirs.push(emptyBase);
    const noSock = await submitPiInput(pid, ref, instanceId, "hello", undefined, {
      socketBases: [emptyBase],
      processIdentity: async () => "proc-start-1",
      timeoutMs: 80,
    });
    expect(noSock.type).toBe("rejected");

    // 2. timeout after write (wrote=true)
    const timeoutEp = await makeFakePiEndpoint(pid, () => null);
    try {
      const timedOut = await steerPiInput(pid, ref, instanceId, "steer now", undefined, timeoutEp.deps);
      expect(timedOut.type).toBe("uncertain");
    } finally {
      await timeoutEp.close();
    }

    // 3. companion refusal with code (wrote=true)
    const refuseEp = await makeFakePiEndpoint(pid, (req) => ({
      v: 1,
      nonce: req.nonce,
      pid,
      instanceId: "comp-handle-001",
      type: "rejected",
      code: "draft_present",
      message: "Pi has a draft",
    }));
    try {
      const refused = await submitPiInput(pid, ref, instanceId, "hello", undefined, refuseEp.deps);
      expect(refused.type).toBe("rejected");
    } finally {
      await refuseEp.close();
    }

    // 4. abortPi malformed_reply (wrote=true)
    const badEp = await makeFakePiEndpoint(pid, () => ({ v: 1, bad: true }));
    try {
      const badAbort = await abortPi(pid, ref, instanceId, undefined, badEp.deps);
      expect(badAbort.type).toBe("uncertain");
    } finally {
      await badEp.close();
    }

    const out = logs.stdout.join("\n");
    expect(out).toContain(`event=pi_companion_call_failed adapter=pi op=submit pid=${pid} failureKind=no_socket wrote=false outcome=rejected`);
    expect(out).toContain(`event=pi_companion_call_failed adapter=pi op=steer pid=${pid} failureKind=timeout wrote=true outcome=uncertain`);
    expect(out).toContain(`event=pi_companion_refused adapter=pi op=submit pid=${pid} refusalCode=draft_present wrote=true outcome=rejected`);
    expect(out).toContain(`event=pi_companion_call_failed adapter=pi op=abort pid=${pid} failureKind=malformed_reply wrote=true outcome=uncertain`);
    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...logs.entries])).toEqual([]);
  });

  it("never leaks prompt text, @mentions, terminal drafts, raw error messages, or companion identifiers into logs or diagnostics", async () => {
    const logs = captureConsole();

    const CANARY_PROMPT = "CANARY_PROMPT_ALPHA_001";
    const CANARY_MENTION = "@CANARY_MENTION_BRAVO_002";
    const CANARY_SCREEN = "CANARY_SCREEN_CHARLIE_003";
    const CANARY_COMMAND = "CANARY_CMD_DELTA_004";
    const CANARY_PI_HANDLE = "CANARY_PI_ECHO_005";
    const ALL_CANARIES = [
      CANARY_PROMPT,
      CANARY_MENTION,
      CANARY_SCREEN,
      CANARY_COMMAND,
      CANARY_PI_HANDLE,
    ];

    // 1. Through PromptController with canary prompt & canary BackendError.message
    const store = makeIdleTranscript();
    const agent = makeAgent({ pane_id: "tmux:%55", terminal_id: "term-obs-5" });
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(store),
      submitPrompt: async () =>
        classifyPromptDelivery(
          undefined,
          new BackendError("hc_timeout", `leaked ${CANARY_COMMAND} while sending ${CANARY_PROMPT}`),
          { terminalId: agent.terminal_id, sessionRef: null, accepts: (k) => k === FAKE_HARNESS_ID },
        ),
    };
    const session = new MuxHarnessSession("obs-privacy", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: {
          pane_id: agent.pane_id,
          foreground_process_group_id: 600,
          tty: "/dev/pts/5",
          foreground_processes: [{ pid: 600, name: "fake" }],
        },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: () => {},
    });
    try {
      await session.open(BASE_CONFIG, "replay");
      await session.prompt({
        clientMessageId: "c-priv-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: `${CANARY_PROMPT} ${CANARY_MENTION}` }] },
      });
    } finally {
      session.close();
    }

    // 2. Through tui-prompt.ts: draft screen, @mention hazard, post-paste read error, guarded_send_keys reject
    const tui = createTuiPromptSupport({ harness: "claude", label: "Claude Code", nativeKind: "claude" });
    const target = { pid: 600, ref: null, instanceId: "inst-priv", paneId: "tmux:%55", terminalId: "term-obs-5" };
    await tui.submitPrompt(target, CANARY_PROMPT, {
      delivery: "auto",
      capabilities: () => TMUX_CAPS,
      promptSettleMs: 1,
      signal: new AbortController().signal,
      request: mockBackendRequest(async () => paneReadOk("tmux:%55", CLAUDE_DRAFT_SCREEN)),
    });
    await tui.submitPrompt(target, `check ${CANARY_MENTION}`, {
      delivery: "auto",
      capabilities: () => TMUX_CAPS,
      promptSettleMs: 1,
      signal: new AbortController().signal,
      request: mockBackendRequest(async () => paneReadOk("tmux:%55", CLAUDE_EMPTY_SCREEN)),
    });
    let reads = 0;
    await tui.submitPrompt(target, CANARY_PROMPT, {
      delivery: "auto",
      capabilities: () => TMUX_CAPS,
      promptSettleMs: 1,
      signal: new AbortController().signal,
      request: mockBackendRequest(async (method) => {
        if (method === "pane.read") {
          reads += 1;
          if (reads === 1) return paneReadOk("tmux:%55", CLAUDE_EMPTY_SCREEN);
          throw new BackendError("hc_timeout", `screen leaked ${CANARY_SCREEN} ${CANARY_COMMAND}`);
        }
        if (method === "agent.get") return { type: "agent_info", agent: makeAgent({ pane_id: "tmux:%55", agent: "claude" }) };
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "tmux:%55",
              foreground_process_group_id: 600,
              tty: "/dev/pts/5",
              foreground_processes: [{ pid: 600, name: "claude" }],
            },
          };
        }
        return { type: "ok" };
      }),
    });

    // 3. Through pi/input.ts with canary prompt, canary error message, and canary companion handle
    const pid = process.pid;
    const piRef = { kind: "path" as const, value: `/tmp/${CANARY_COMMAND}/pi.jsonl` };
    const piInstance = `proc-start-1|${CANARY_PI_HANDLE}`;
    const ep = await makeFakePiEndpoint(pid, (req) => ({
      v: 1,
      nonce: req.nonce,
      pid,
      instanceId: CANARY_PI_HANDLE,
      type: "rejected",
      code: "busy",
      message: `refused ${CANARY_PROMPT} with ${CANARY_PI_HANDLE}`,
    }));
    try {
      await submitPiInput(pid, piRef, piInstance, CANARY_PROMPT, undefined, ep.deps);
      await steerPiInput(pid, piRef, piInstance, CANARY_PROMPT, undefined, ep.deps);
      await abortPi(pid, piRef, `wrong-start|${CANARY_PI_HANDLE}`, undefined, ep.deps);
    } finally {
      await ep.close();
    }

    const diag = buildDiagnostics({
      pluginVersion: "0.4.0",
      piEnabled: true,
      backend: { connected: true, version: "1.0.0", error: null },
      companion: { state: "current" },
      agents: [],
      observability: observability.snapshot(),
    });

    const combinedLogs = logs.allText();
    const serializedDiag = JSON.stringify(diag);
    expect(combinedLogs.length).toBeGreaterThan(0);
    for (const canary of ALL_CANARIES) {
      expect(combinedLogs).not.toContain(canary);
      expect(serializedDiag).not.toContain(canary);
    }
    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...logs.entries])).toEqual([]);
  });
});
