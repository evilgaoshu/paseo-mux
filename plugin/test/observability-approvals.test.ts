import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HookEventRecord } from "../server/backend/hook-events.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { buildDiagnostics } from "../server/diagnostics.js";
import { createClaudeHookApprovalRuntime } from "../server/harness/claude/hook-approval-decision.js";
import { createClaudeHookApprovalDetailSource } from "../server/harness/claude/hook-approval-detail.js";
import { classifyAllowScopeDegradeReason, type ParsedDialog } from "../server/harness/tui-approval-dialog.js";
import { createTuiApprovalSupport, UNRECOGNIZED_BLIND_CARD_POLLS } from "../server/harness/tui-approvals.js";
import type { ApprovalContext, BackendRequestFn, ConfigTarget } from "../server/harness/types.js";
import { HookDecisionBroker } from "../server/hook-decision-broker.js";
import type { HookDecisionConnection, HookDecisionReply, HookWireRequest } from "../server/hook-decision-protocol.js";
import { HookDecisionServer } from "../server/hook-decision-server.js";
import { resetLogRateLimitsForTests } from "../server/log.js";
import { observability, ObservabilityStore } from "../server/observability.js";
import { MuxHarnessSession } from "../server/session.js";
import { diagnosticsSchema } from "../shared/rpc.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { auditPluginLogs, type PluginLogEntryLike } from "./support/e2e-log-gate.js";

const CANARIES = {
  command: "run-internal-tool --target CANARY_APPROVAL_CMD_001 --mode safe",
  description: "Run internal migration CANARY_APPROVAL_DESC_002",
  prompt: "Please inspect CANARY_APPROVAL_PROMPT_003",
  screen: "INTERNAL_BODY CANARY_APPROVAL_SCREEN_004",
  feedback: "Do not touch CANARY_APPROVAL_FEEDBACK_005",
  opaqueValue: `CANARY_OPAQUE_CRED_APPROVAL_${"006_".repeat(6)}`,
  customTool: "CANARY_APPROVAL_TOOL_007",
} as const;

const CANARY_TOKENS = [
  "CANARY_APPROVAL_CMD_001",
  "CANARY_APPROVAL_DESC_002",
  "CANARY_APPROVAL_PROMPT_003",
  "CANARY_APPROVAL_SCREEN_004",
  "CANARY_APPROVAL_FEEDBACK_005",
  "CANARY_OPAQUE_CRED_APPROVAL_006",
  "CANARY_APPROVAL_TOOL_007",
] as const;

function assertNoCanaries(text: string): void {
  for (const token of CANARY_TOKENS) {
    expect(text).not.toContain(token);
  }
}

interface CapturedLogs {
  readonly entries: PluginLogEntryLike[];
  readonly stdout: string[];
  readonly stderr: string[];
  allText(): string;
}

function captureConsole(): CapturedLogs {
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
  return { entries, stdout, stderr, allText: () => [...stdout, ...stderr].join("\n") };
}

class FakeHookConnection implements HookDecisionConnection {
  readonly replies: HookDecisionReply[] = [];
  isOpen = true;
  hasReplied = false;
  failSendWith: Error | null = null;
  private readonly closeListeners = new Set<() => void>();

  constructor(readonly nonce = "nonce-1") {}

  async send(reply: HookDecisionReply): Promise<void> {
    if (this.hasReplied) throw new Error("already replied");
    this.hasReplied = true;
    if (this.failSendWith) throw this.failSendWith;
    this.replies.push(reply);
    this.isOpen = false;
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  destroy(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    for (const listener of [...this.closeListeners]) listener();
    this.closeListeners.clear();
  }
}

const VALID_CLAUDE_SESSION_ID = "11111111-2222-3333-4444-555555555555";
const PID = 4242;
const INSTANCE_ID = `proc:${PID}:10000`;

function makeHookWireRequest(overrides: Partial<HookWireRequest> = {}): HookWireRequest {
  return {
    v: 1,
    nonce: "n-1",
    agent: "claude",
    event: "PermissionRequest",
    pane: { tmux: "%7" },
    sessionId: VALID_CLAUDE_SESSION_ID,
    ts: 50_000,
    pid: PID,
    ancestors: [PID, 1000],
    toolName: "Bash",
    toolInput: { command: CANARIES.command, description: CANARIES.description },
    raw: {},
    ...overrides,
  };
}

function makeFakeClaudeSession(opts: {
  terminalId?: string;
  paneId?: string;
  pid?: number;
  instanceId?: string;
  sessionId?: string;
  connected?: boolean;
  request?: BackendRequestFn;
} = {}): MuxHarnessSession {
  const terminalId = opts.terminalId ?? "tmux:%7";
  const paneId = opts.paneId ?? terminalId;
  const pid = opts.pid ?? PID;
  const instanceId = opts.instanceId ?? INSTANCE_ID;
  const sessionId = opts.sessionId ?? VALID_CLAUDE_SESSION_ID;
  const req =
    opts.request ??
    mockBackendRequest(async (method) => {
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: paneId,
            foreground_process_group_id: pid,
            tty: "/dev/ttys007",
            foreground_processes: [{ pid, name: "claude" }],
          },
        };
      }
      if (method === "pane.read") {
        return { type: "pane_read", read: { pane_id: paneId, text: "" } };
      }
      return {};
    });
  return {
    isAborted: false,
    paseoAgentId: "paseo-agent-1",
    adapter: { id: "claude", label: "Claude Code" },
    signal: new AbortController().signal,
    approvals: { enabled: "on", wake: vi.fn() },
    observation: {
      terminalId,
      paneId: () => paneId,
      request: req,
    },
    state: {
      outcome: "active",
      connected: opts.connected ?? true,
      binding: {
        terminalId,
        occupant: { pid, instanceId, tty: "/dev/ttys007" },
        sessionRef: { kind: "id", value: sessionId },
      },
    },
  } as unknown as MuxHarnessSession;
}

function makeScreenCtx(
  paneId: string,
  handler: (method: string, params: unknown) => Promise<unknown>,
  status: ApprovalContext["status"] = "blocked",
): ApprovalContext {
  return {
    status,
    pane: {
      terminalId: paneId,
      paneId: () => paneId,
      request: mockBackendRequest(handler),
      signal: new AbortController().signal,
    },
  };
}

const VALID_CLAUDE_ONCE_SCREEN = [
  "────────────────────────────────────────────",
  " Bash command",
  `   ${CANARIES.command}`,
  " Do you want to proceed?",
  " ❯ 1. Yes",
  "   2. Yes, and don't ask again for this session",
  "   3. No",
  " Esc to cancel",
].join("\n");

const CUTOFF_CLAUDE_SCREEN = [
  `   ${CANARIES.command}`,
  "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
  " Do you want to proceed?",
  " ❯ 1. Yes",
  "   2. No",
  " ↑ 20 more lines",
  " Esc to cancel",
].join("\n");

const BEYOND_ONCE_ONLY_SCREEN = [
  "────────────────────────────────────────────",
  " Bash command",
  `   ${CANARIES.command}`,
  " Do you want to proceed?",
  " ❯ 1. Yes, allow for the rest of this session",
  "   2. No",
  " Esc to cancel",
].join("\n");

const UNRECOGNIZED_OPTIONS_SCREEN = [
  "────────────────────────────────────────────",
  `   ${CANARIES.screen}`,
  " Do you want to proceed?",
  " ❯ 1. Frobnicate silently",
  "   2. Cancel",
  " Esc to cancel",
].join("\n");

const CARD_TRUNCATED_SCREEN = [
  "────────────────────────────────────────────",
  " Bash command",
  `   ${CANARIES.command} ${"x".repeat(1300)}`,
  " Do you want to proceed?",
  " ❯ 1. Yes",
  "   2. No",
  " Esc to cancel",
].join("\n");

const AMBIGUOUS_CURSOR_SCREEN = [
  "────────────────────────────────────────────",
  " Bash command",
  `   ${CANARIES.command}`,
  " Do you want to proceed?",
  " ❯ 1. Yes",
  " ❯ 2. No",
  " Esc to cancel",
].join("\n");

const SESSION_SELECTED_SCREEN = [
  "────────────────────────────────────────────",
  " Bash command",
  `   ${CANARIES.command}`,
  " Do you want to proceed?",
  "   1. Yes",
  " ❯ 2. Yes, and don't ask again for this session",
  "   3. No",
  " Esc to cancel",
].join("\n");

const SUPERSEDED_ANCHOR_SCREEN = [
  "Do you want to proceed?",
  "❯ 1. Yes",
  "  2. No",
  "────────────────────────────────────────────",
  "❯ ",
  `Output ${CANARIES.screen}`,
].join("\n");

const UNCLEAR_ANCHOR_SCREEN = [
  "Do you want to proceed?",
  "❯ 1. Yes",
  "  2. No",
  "Unexplained line 1",
  "Unexplained line 2",
  "Unexplained line 3",
  "Unexplained line 4",
  "Unexplained line 5",
  `Unexplained ${CANARIES.screen}`,
].join("\n");

afterEach(() => {
  vi.restoreAllMocks();
  resetLogRateLimitsForTests();
  observability.reset();
});

describe("Area 6 observability: approvals & hook decision lifecycle (#304)", () => {
  it("logs hook decision lifecycle (arrival, wait, allow/deny/deny_interrupt/uncertain, confirmations, external cancel) with zero canary leakage", async () => {
    const logs = captureConsole();
    let nowMs = 50_000;
    let lifecycleEvents: HookEventRecord[] = [];
    let lifecycleReadable = true;
    const broker = new HookDecisionBroker({ now: () => nowMs });
    const openSessions = new OpenSessions();
    const session = makeFakeClaudeSession();
    openSessions.add(session);

    const runtime = createClaudeHookApprovalRuntime({
      broker,
      openSessions,
      hasActiveViewer: () => true,
      getWaitSeconds: async () => 30,
      now: () => nowMs,
      confirmWindowMs: 5_000,
      readProcessInstanceId: async () => INSTANCE_ID,
      readProcessStartTimeMs: async () => 10_000,
      readHookEvents: async () => (lifecycleReadable ? lifecycleEvents : null),
    });

    const target: ConfigTarget = {
      pid: PID,
      instanceId: INSTANCE_ID,
      ref: { kind: "id", value: VALID_CLAUDE_SESSION_ID },
    };
    const ctx = makeScreenCtx("tmux:%7", async (method) => {
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: "tmux:%7",
            foreground_process_group_id: PID,
            tty: "/dev/ttys007",
            foreground_processes: [{ pid: PID, name: "claude" }],
          },
        };
      }
      return { type: "pane_read", read: { pane_id: "tmux:%7", text: "" } };
    });

    try {
      // 1. Allow + confirmed via PostToolUse
      const connAllow = new FakeHookConnection("n-allow");
      await runtime.handleRequest(makeHookWireRequest({ nonce: "n-allow", ts: nowMs }), connAllow);
      const snap1 = await runtime.approvalSupport.snapshotApprovals!(target, null, undefined, ctx);
      expect(snap1 !== "unsupported" && snap1.pending).toHaveLength(1);
      const allowId = snap1 !== "unsupported" ? snap1.pending[0]!.id : "";

      nowMs += 100;
      const allowRes = await runtime.approvalSupport.resolveApproval!(target, allowId, { type: "allow" }, undefined, ctx);
      expect(allowRes.type).toBe("resolved");

      nowMs += 200;
      lifecycleEvents = [
        {
          v: 1,
          id: "ev-post",
          event: "PostToolUse",
          agent: "claude",
          sessionId: VALID_CLAUDE_SESSION_ID,
          toolName: "Bash",
          ts: nowMs,
          pid: PID,
          ancestors: [PID],
          fileName: "ev-post.json",
        },
      ];
      await runtime.approvalSupport.snapshotApprovals!(target, null, undefined, ctx);

      // 2. Deny + unconfirmed (unreadable lifecycle store past confirm window)
      nowMs += 1_000;
      lifecycleEvents = [];
      const connDeny = new FakeHookConnection("n-deny");
      await runtime.handleRequest(makeHookWireRequest({ nonce: "n-deny", ts: nowMs }), connDeny);
      const snap2 = await runtime.approvalSupport.snapshotApprovals!(target, null, undefined, ctx);
      const denyId = snap2 !== "unsupported" ? snap2.pending[0]!.id : "";
      const denyRes = await runtime.approvalSupport.resolveApproval!(
        target,
        denyId,
        { type: "deny", feedback: CANARIES.feedback },
        undefined,
        ctx,
      );
      expect(denyRes.type).toBe("resolved");
      lifecycleReadable = false;
      nowMs += 6_000;
      await runtime.approvalSupport.snapshotApprovals!(target, null, undefined, { ...ctx, status: "idle" });

      // 3. Deny + interrupt via interruptPendingHookApprovals -> contradicted when PostToolUse fires anyway
      lifecycleReadable = true;
      nowMs += 1_000;
      const connInt = new FakeHookConnection("n-int");
      await runtime.handleRequest(makeHookWireRequest({ nonce: "n-int", ts: nowMs }), connInt);
      const intRes = await runtime.approvalSupport.interruptPendingHookApprovals!(target, undefined, ctx);
      expect(intRes.type).toBe("interrupted");
      nowMs += 200;
      lifecycleEvents = [
        {
          v: 1,
          id: "ev-contradict",
          event: "PostToolUse",
          agent: "claude",
          sessionId: VALID_CLAUDE_SESSION_ID,
          toolName: "Bash",
          ts: nowMs,
          pid: PID,
          ancestors: [PID],
          fileName: "ev-contradict.json",
        },
      ];
      await runtime.approvalSupport.snapshotApprovals!(target, null, undefined, ctx);

      // 4. Uncertain delivery (socket error during write)
      lifecycleEvents = [];
      nowMs += 1_000;
      const connUnc = new FakeHookConnection("n-unc");
      connUnc.failSendWith = Object.assign(new Error(CANARIES.opaqueValue), { code: "EPIPE" });
      await runtime.handleRequest(makeHookWireRequest({ nonce: "n-unc", ts: nowMs }), connUnc);
      const snap4 = await runtime.approvalSupport.snapshotApprovals!(target, null, undefined, ctx);
      const uncId = snap4 !== "unsupported" ? snap4.pending[0]!.id : "";
      const uncRes = await runtime.approvalSupport.resolveApproval!(target, uncId, { type: "allow" }, undefined, ctx);
      expect(uncRes.type).toBe("uncertain");

      // 5. External cancellation via Stop lifecycle event
      nowMs += 1_000;
      const connExt = new FakeHookConnection("n-ext");
      await runtime.handleRequest(makeHookWireRequest({ nonce: "n-ext", ts: nowMs }), connExt);
      nowMs += 100;
      lifecycleEvents = [
        {
          v: 1,
          id: "ev-stop",
          event: "Stop",
          agent: "claude",
          sessionId: VALID_CLAUDE_SESSION_ID,
          ts: nowMs,
          pid: PID,
          ancestors: [PID],
          fileName: "ev-stop.json",
        },
      ];
      await runtime.approvalSupport.snapshotApprovals!(target, null, undefined, ctx);
    } finally {
      runtime.stop?.();
      await broker.stop();
    }

    const all = logs.allText();
    expect(all).toContain("[paseo-mux:hook-decision] level=info event=request_received adapter=claude tool=Bash isSubagent=false inputTruncated=false");
    expect(all).toContain("[paseo-mux:hook-decision] level=info event=wait_started");
    expect(all).toContain("event=decision_delivered");
    expect(all).toContain("action=allow");
    expect(all).toContain("action=deny");
    expect(all).toContain("action=deny_interrupt");
    expect(all).toContain("event=decision_uncertain");
    expect(all).toContain("errorCode=EPIPE");
    expect(all).toContain("event=confirmation_pending");
    expect(all).toContain("event=confirmation_settled");
    expect(all).toContain("confirmation=confirmed");
    expect(all).toContain("confirmation=unconfirmed");
    expect(all).toContain("confirmation=contradicted");
    expect(all).toContain("event=hook_interrupt adapter=claude paneId=tmux:%7 outcome=interrupted count=1");
    expect(all).toContain("event=cancelled_external adapter=claude");
    expect(all).toContain("source=Stop");

    const snap = observability.snapshot();
    expect(snap?.approvals?.hookRequests).toBe(5);
    expect(snap?.approvals?.hookDecisions).toEqual({ allow: 1, deny: 2, uncertain: 1 });
    expect(snap?.approvals?.hookConfirmations).toEqual({ confirmed: 1, unconfirmed: 1, contradicted: 1 });

    const diag = buildDiagnostics({
      pluginVersion: "0.4.0",
      piEnabled: false,
      backend: { connected: true, version: "1.0.0", error: null },
      companion: { state: "current" },
      observability: snap,
      agents: [],
    });
    expect(diagnosticsSchema.parse(diag)).toEqual(diag);
    assertNoCanaries(all);
    assertNoCanaries(JSON.stringify(diag));
    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...logs.entries])).toEqual([]);
  });

  it("logs hook decision fallbacks (no_active_viewer, unsupported_tool, session_not_bound, session_disconnected, session_mismatch, identity_mismatch, remote_pane, protocol_error, timeout)", async () => {
    const logs = captureConsole();
    const nowMs = 50_000;
    let viewerActive = false;
    let liveInstance = INSTANCE_ID;
    const broker = new HookDecisionBroker({ now: () => nowMs, defaultWaitMs: 30 });
    const openSessions = new OpenSessions();

    const runtime = createClaudeHookApprovalRuntime({
      broker,
      openSessions,
      hasActiveViewer: () => viewerActive,
      getWaitSeconds: async () => 30,
      now: () => nowMs,
      readProcessInstanceId: async () => liveInstance,
      readProcessStartTimeMs: async () => 10_000,
    });

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pmx-obs-hk-"));
    const sockPath = path.join(tmpDir, "s");
    const server = new HookDecisionServer({
      socketPath: sockPath,
      onRequest: (req, conn) => runtime.handleRequest(req, conn),
    });

    try {
      const started = await server.start();
      expect(started.ok).toBe(true);

      // 1. protocol_error over real Unix socket
      await new Promise<void>((resolve, reject) => {
        const client = net.connect({ path: sockPath });
        let buf = "";
        client.on("connect", () => client.write(`{bad json ${CANARIES.opaqueValue}\n`));
        client.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          if (buf.includes("\n")) {
            expect(JSON.parse(buf.trim())).toMatchObject({ action: "fallback", reason: "malformed_json" });
            client.end();
            resolve();
          }
        });
        client.on("error", reject);
      });

      // 2. unsupported_tool (with canary in unknown toolName -> must collapse to tool=other!)
      await runtime.handleRequest(makeHookWireRequest({ toolName: CANARIES.customTool }), new FakeHookConnection("n1"));

      // 3. remote_pane
      await runtime.handleRequest(makeHookWireRequest({ pane: { hc: "remote-box/pane-1" } }), new FakeHookConnection("n2"));

      // 4. session_not_bound
      await runtime.handleRequest(makeHookWireRequest(), new FakeHookConnection("n3"));

      // 5. session_disconnected
      const disconnSession = makeFakeClaudeSession({ connected: false });
      openSessions.add(disconnSession);
      await runtime.handleRequest(makeHookWireRequest(), new FakeHookConnection("n4"));
      openSessions.delete(disconnSession);

      // 6. session_mismatch
      const session = makeFakeClaudeSession();
      openSessions.add(session);
      await runtime.handleRequest(
        makeHookWireRequest({ sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" }),
        new FakeHookConnection("n5"),
      );

      // 7. no_active_viewer
      viewerActive = false;
      await runtime.handleRequest(makeHookWireRequest(), new FakeHookConnection("n6"));

      // 8. identity_mismatch
      viewerActive = true;
      liveInstance = `proc:${PID}:99999`;
      await runtime.handleRequest(makeHookWireRequest(), new FakeHookConnection("n7"));

      // 9. wait_timeout
      liveInstance = INSTANCE_ID;
      const connTimeout = new FakeHookConnection("n8");
      await runtime.handleRequest(makeHookWireRequest({ maxWaitMs: 25 }), connTimeout);
      await new Promise((r) => setTimeout(r, 60));
    } finally {
      runtime.stop?.();
      await broker.stop();
      await server.stop();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }

    const all = logs.allText();
    expect(all).toContain("[paseo-mux:hook-decision] level=info event=server_started source=explicit");
    expect(all).toContain("[paseo-mux:hook-decision] level=warn event=protocol_error reason=malformed_json");
    expect(all).toContain("event=request_fallback adapter=claude reason=unsupported_tool tool=other");
    expect(all).toContain("event=request_fallback adapter=claude reason=remote_pane");
    expect(all).toContain("event=request_fallback adapter=claude reason=session_not_bound");
    expect(all).toContain("event=request_fallback adapter=claude reason=session_disconnected");
    expect(all).toContain("event=request_fallback adapter=claude reason=session_mismatch");
    expect(all).toContain("event=request_fallback adapter=claude reason=no_active_viewer");
    expect(all).toContain("event=request_fallback adapter=claude reason=identity_mismatch");
    expect(all).toContain("event=wait_timeout");

    const snap = observability.snapshot();
    expect(snap?.approvals?.hookFallbacks.byReason).toMatchObject({
      protocol_error: 1,
      unsupported_tool: 1,
      remote_pane: 1,
      session_not_bound: 1,
      session_disconnected: 1,
      session_mismatch: 1,
      no_active_viewer: 1,
      identity_mismatch: 1,
      timeout: 1,
    });
    assertNoCanaries(all);
    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...logs.entries])).toEqual([]);
  });

  it("logs rate-limited Claude hook detail enrichment skip reasons without leaking tool_input commands", async () => {
    const logs = captureConsole();
    const tmpState = await fs.mkdtemp(path.join(os.tmpdir(), "pmx-obs-detail-"));
    const eventsDir = path.join(tmpState, "tmux-events");
    await fs.mkdir(eventsDir, { recursive: true, mode: 0o700 });

    const detailSource = createClaudeHookApprovalDetailSource({
      defaultHost: { home: tmpState, env: { PASEO_MUX_TMUX_EVENTS_DIR: eventsDir } },
      readProcessStartTimeMs: async () => 1_000,
      now: () => 50_000,
      isHookInstalled: async () => true,
    });

    const baseTarget: ConfigTarget = {
      pid: PID,
      instanceId: INSTANCE_ID,
      ref: { kind: "id", value: VALID_CLAUDE_SESSION_ID },
    };

    try {
      // remote_pane
      await detailSource.readPendingCommand({
        paneId: "hc:remote-host/p1",
        terminalId: "hc:remote-host/p1",
        target: baseTarget,
        livePids: new Set([PID]),
      });

      // session_mismatch (placeholder ref)
      await detailSource.readPendingCommand({
        paneId: "tmux:%7",
        terminalId: "tmux:%7",
        target: { ...baseTarget, ref: { kind: "id", value: "pending:tmux:%7" } },
        livePids: new Set([PID]),
      });

      // pid_mismatch (empty livePids)
      await detailSource.readPendingCommand({
        paneId: "tmux:%7",
        terminalId: "tmux:%7",
        target: baseTarget,
        livePids: new Set(),
      });

      // non_bash event on disk
      const nonBashFile = path.join(eventsDir, "pane-7-49000-perm-4242-00000001.json");
      await fs.writeFile(
        nonBashFile,
        JSON.stringify({
          v: 1,
          id: "ev-non-bash",
          paneId: "%7",
          agent: "claude",
          event: "PermissionRequest",
          sessionId: VALID_CLAUDE_SESSION_ID,
          ts: 49_000,
          pid: PID,
          ancestors: [PID],
          toolName: "Edit",
          toolInput: { file_path: "/tmp/a", old_string: CANARIES.command },
        }),
        { mode: 0o600 },
      );
      await detailSource.readPendingCommand({
        paneId: "tmux:%7",
        terminalId: "tmux:%7",
        target: baseTarget,
        livePids: new Set([PID]),
      });
      await fs.rm(nonBashFile);

      // tool_input_truncated event on disk + rate limiting check (call 8 times, expect <= 3 logs)
      const truncFile = path.join(eventsDir, "pane-7-49500-perm-4242-00000002.json");
      await fs.writeFile(
        truncFile,
        JSON.stringify({
          v: 1,
          id: "ev-trunc",
          paneId: "%7",
          agent: "claude",
          event: "PermissionRequest",
          sessionId: VALID_CLAUDE_SESSION_ID,
          ts: 49_500,
          pid: PID,
          ancestors: [PID],
          toolName: "Bash",
          toolInputTruncated: true,
          toolInput: { command: CANARIES.command },
        }),
        { mode: 0o600 },
      );
      for (let i = 0; i < 8; i++) {
        await detailSource.readPendingCommand({
          paneId: "tmux:%7",
          terminalId: "tmux:%7",
          target: baseTarget,
          livePids: new Set([PID]),
        });
      }
      await fs.rm(truncFile);

      // multiple_pending (ambiguous)
      const amb1 = path.join(eventsDir, "pane-7-49600-perm-4242-00000003.json");
      const amb2 = path.join(eventsDir, "pane-7-49650-perm-4242-00000004.json");
      await fs.writeFile(
        amb1,
        JSON.stringify({
          v: 1,
          id: "ev-amb-1",
          paneId: "%7",
          agent: "claude",
          event: "PermissionRequest",
          sessionId: VALID_CLAUDE_SESSION_ID,
          ts: 49_600,
          pid: PID,
          ancestors: [PID],
          toolName: "Bash",
          toolInput: { command: CANARIES.command },
        }),
        { mode: 0o600 },
      );
      await fs.writeFile(
        amb2,
        JSON.stringify({
          v: 1,
          id: "ev-amb-2",
          paneId: "%7",
          agent: "claude",
          event: "PermissionRequest",
          sessionId: VALID_CLAUDE_SESSION_ID,
          ts: 49_650,
          pid: PID,
          ancestors: [PID],
          toolName: "Bash",
          toolInput: { command: CANARIES.command },
        }),
        { mode: 0o600 },
      );
      await detailSource.readPendingCommand({
        paneId: "tmux:%7",
        terminalId: "tmux:%7",
        target: baseTarget,
        livePids: new Set([PID]),
      });
      await fs.rm(amb1);
      await fs.rm(amb2);

      // command_not_on_screen via createTuiApprovalSupport
      const mismatchFile = path.join(eventsDir, "pane-7-49800-perm-4242-00000005.json");
      await fs.writeFile(
        mismatchFile,
        JSON.stringify({
          v: 1,
          id: "ev-mismatch",
          paneId: "%7",
          agent: "claude",
          event: "PermissionRequest",
          sessionId: VALID_CLAUDE_SESSION_ID,
          ts: 49_800,
          pid: PID,
          ancestors: [PID],
          toolName: "Bash",
          toolInput: { command: `different-cmd ${CANARIES.command}` },
        }),
        { mode: 0o600 },
      );
      const tui = createTuiApprovalSupport({
        label: "Claude Code",
        harness: "claude",
        hookDetailSource: detailSource,
        hookWaitDelaysMs: [],
      });
      await tui.snapshotApprovals!(
        baseTarget,
        null,
        undefined,
        makeScreenCtx("tmux:%7", async (method) => {
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%7", text: VALID_CLAUDE_ONCE_SCREEN } };
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: "tmux:%7",
                foreground_process_group_id: PID,
                tty: "/dev/ttys007",
                foreground_processes: [{ pid: PID, name: "claude" }],
              },
            };
          }
          return {};
        }),
      );
    } finally {
      await fs.rm(tmpState, { recursive: true, force: true });
    }

    const all = logs.allText();
    expect(all).toContain("event=hook_detail_skipped paneId=hc:remote-host/p1 adapter=claude detailStatus=unavailable reason=remote_pane");
    expect(all).toContain("event=hook_detail_skipped paneId=tmux:%7 adapter=claude detailStatus=unavailable reason=session_mismatch");
    expect(all).toContain("event=hook_detail_skipped paneId=tmux:%7 adapter=claude detailStatus=unavailable reason=pid_mismatch");
    expect(all).toContain("event=hook_detail_skipped paneId=tmux:%7 adapter=claude detailStatus=unavailable reason=non_bash");
    expect(all).toContain("event=hook_detail_skipped paneId=tmux:%7 adapter=claude detailStatus=unavailable reason=tool_input_truncated");
    expect(all).toContain("event=hook_detail_skipped paneId=tmux:%7 adapter=claude detailStatus=ambiguous reason=multiple_pending count=2");
    expect(all).toContain("event=hook_detail_skipped paneId=tmux:%7 adapter=claude detailStatus=unavailable reason=command_not_on_screen");

    const truncLines = logs.stdout.filter((l) => l.includes("reason=tool_input_truncated"));
    expect(truncLines.length).toBe(3);

    assertNoCanaries(all);
    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...logs.entries])).toEqual([]);
  });

  it("logs screen approval degradation reasons once per dialog change (no poll spam) and tracks blindCards/degradedByReason", async () => {
    const logs = captureConsole();
    const target: ConfigTarget = {
      pid: PID,
      instanceId: INSTANCE_ID,
      ref: { kind: "id", value: "sess-1" },
    };

    const runCase = async (paneId: string, harness: "claude" | "codex" | "agy", label: string, screen: string, polls = 5) => {
      const support = createTuiApprovalSupport({ label, harness });
      const ctx = makeScreenCtx(paneId, async (method) => {
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: paneId, text: screen } };
        return {};
      });
      for (let i = 0; i < polls; i++) {
        await support.snapshotApprovals!(target, null, undefined, ctx);
      }
    };

    // 1. anchor_none blind card (polled 5 times -> emitted once at poll 3, never spammed on polls 4-5)
    await runCase("tmux:%10", "claude", "Claude Code", `waiting ${CANARIES.screen}`, UNRECOGNIZED_BLIND_CARD_POLLS + 3);
    // 2. anchor_superseded blind card
    await runCase("tmux:%11", "codex", "Codex", SUPERSEDED_ANCHOR_SCREEN, UNRECOGNIZED_BLIND_CARD_POLLS + 2);
    // 2b. anchor_unclear blind card
    await runCase("tmux:%18", "codex", "Codex", UNCLEAR_ANCHOR_SCREEN, UNRECOGNIZED_BLIND_CARD_POLLS + 2);
    // 3. screen_cutoff
    await runCase("tmux:%12", "claude", "Claude Code", CUTOFF_CLAUDE_SCREEN, 4);
    // 4. grants_beyond_once
    await runCase("tmux:%13", "claude", "Claude Code", BEYOND_ONCE_ONLY_SCREEN, 4);
    // 5. unrecognized_options
    await runCase("tmux:%14", "agy", "Antigravity", UNRECOGNIZED_OPTIONS_SCREEN, 4);
    // 6. card_truncated
    await runCase("tmux:%15", "claude", "Claude Code", CARD_TRUNCATED_SCREEN, 4);
    // 6b. mixed_once_and_trust classifier check
    const mixedDialog: ParsedDialog = {
      title: "Mixed",
      preview: "",
      contextPreview: "",
      fingerprint: "fp",
      key: "mixed-key",
      highlighted: "Yes",
      options: [
        { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: true, readOnly: false },
        { index: 2, scope: "persistent", label: "Yes, I trust this folder", keySequence: ["2"], highlighted: false, readOnly: false, workspaceTrust: true },
      ],
      highlightedOption: null,
      truncated: false,
    };
    expect(classifyAllowScopeDegradeReason(mixedDialog)).toBe("mixed_once_and_trust");
    // 7. ambiguous_cursor
    await runCase("tmux:%16", "claude", "Claude Code", AMBIGUOUS_CURSOR_SCREEN, 4);

    // 8. screen_read_failed (rate-limited)
    const errSupport = createTuiApprovalSupport({ label: "Claude Code", harness: "claude" });
    const errCtx = makeScreenCtx("tmux:%17", async () => {
      throw Object.assign(new Error(CANARIES.opaqueValue), { code: "pane_read_timeout" });
    });
    for (let i = 0; i < 8; i++) {
      await errSupport.snapshotApprovals!(target, null, undefined, errCtx);
    }

    const all = logs.allText();
    expect(all).toContain("event=card_degraded paneId=tmux:%10 adapter=claude channel=screen");
    expect(all).toContain("reason=anchor_none");
    expect(all).toContain("paneId=tmux:%11 adapter=codex channel=screen");
    expect(all).toContain("reason=anchor_superseded");
    expect(all).toContain("paneId=tmux:%18 adapter=codex channel=screen");
    expect(all).toContain("reason=anchor_unclear");
    expect(all).toContain("paneId=tmux:%12 adapter=claude channel=screen");
    expect(all).toContain("reason=screen_cutoff truncationReason=screen_cutoff");
    expect(all).toContain("paneId=tmux:%13 adapter=claude channel=screen");
    expect(all).toContain("reason=grants_beyond_once");
    expect(all).toContain("paneId=tmux:%14 adapter=agy channel=screen");
    expect(all).toContain("reason=unrecognized_options");
    expect(all).toContain("paneId=tmux:%15 adapter=claude channel=screen");
    expect(all).toContain("reason=card_truncated truncationReason=card_truncated");
    expect(all).toContain("event=card_ambiguous_cursor paneId=tmux:%16 adapter=claude channel=screen");
    expect(all).toContain("event=screen_read_failed paneId=tmux:%17 adapter=claude phase=snapshot errorCode=pane_read_timeout");

    // Verify zero poll spam: each single-dialog pane emitted exactly 1 card_degraded line despite 4-6 polls.
    expect(logs.stdout.filter((l) => l.includes("event=card_degraded paneId=tmux:%10"))).toHaveLength(1);
    expect(logs.stdout.filter((l) => l.includes("event=card_degraded paneId=tmux:%12"))).toHaveLength(1);
    expect(logs.stdout.filter((l) => l.includes("event=screen_read_failed paneId=tmux:%17"))).toHaveLength(5);

    const snap = observability.snapshot();
    expect(snap?.approvals?.blindCards).toBe(4); // %10, %11, %18, and %17 (after 3 failed reads -> empty screen blind card)
    expect(snap?.approvals?.degradedByReason).toMatchObject({
      anchor_none: 2,
      anchor_superseded: 1,
      anchor_unclear: 1,
      screen_cutoff: 1,
      grants_beyond_once: 1,
      unrecognized_options: 1,
      card_truncated: 1,
    });

    assertNoCanaries(all);
    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...logs.entries])).toEqual([]);
  });

  it("logs screen resolve refusals, guarded_send_keys rejections, uncertain outcomes, and ApprovalController snapshot_failed", async () => {
    const logs = captureConsole();
    const target: ConfigTarget = {
      pid: PID,
      instanceId: INSTANCE_ID,
      ref: { kind: "id", value: "sess-1" },
    };

    const makeSupport = async (
      paneId: string,
      screenOnSnap: string,
      resolveHandler: (method: string, params: unknown) => Promise<unknown>,
    ) => {
      const support = createTuiApprovalSupport({
        label: "Claude Code",
        harness: "claude",
        readProcessInstanceId: async () => INSTANCE_ID,
      });
      const snapCtx = makeScreenCtx(paneId, async (method) => {
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: paneId, text: screenOnSnap } };
        return {};
      });
      const snap = await support.snapshotApprovals!(target, null, undefined, snapCtx);
      const id = snap !== "unsupported" ? snap.pending[0]!.id : "";
      const resCtx = makeScreenCtx(paneId, resolveHandler);
      return { support, id, resCtx };
    };

    const blockedAgent = {
      agent: {
        terminal_id: "tmux:%20",
        name: "claude",
        agent: "claude",
        title: "Claude",
        terminal_title: null,
        terminal_title_stripped: null,
        display_agent: "Claude",
        agent_status: "blocked",
        screen_detection_skipped: false,
        state_labels: {},
        tokens: {},
        agent_session: null,
        workspace_id: "w1",
        tab_id: "t1",
        pane_id: "tmux:%20",
        focused: true,
        launch_pending: false,
        interactive_ready: true,
        state_change_seq: 1,
        completion_seq: 0,
        cwd: "/work",
        foreground_cwd: "/work",
        revision: 1,
      },
    };
    const matchingProc = {
      type: "pane_process_info",
      process_info: {
        pane_id: "tmux:%20",
        foreground_process_group_id: PID,
        tty: "/dev/ttys020",
        foreground_processes: [{ pid: PID, name: "claude" }],
      },
    };

    // 1. unsafe_selection (session option selected)
    {
      const { support, id, resCtx } = await makeSupport("tmux:%20", VALID_CLAUDE_ONCE_SCREEN, async (method) => {
        if (method === "agent.get") return blockedAgent;
        if (method === "pane.process_info") return matchingProc;
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%20", text: SESSION_SELECTED_SCREEN } };
        return {};
      });
      const res = await support.resolveApproval!(target, id, { type: "allow" }, undefined, resCtx);
      expect(res).toMatchObject({ type: "rejected", code: "unsafe_selection" });
    }

    // 2. truncated_dialog
    {
      const { support, id, resCtx } = await makeSupport("tmux:%21", CUTOFF_CLAUDE_SCREEN, async (method) => {
        if (method === "agent.get") return blockedAgent;
        if (method === "pane.process_info") return matchingProc;
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%21", text: CUTOFF_CLAUDE_SCREEN } };
        return {};
      });
      const res = await support.resolveApproval!(target, id, { type: "allow" }, undefined, resCtx);
      expect(res).toMatchObject({ type: "rejected", code: "truncated_dialog" });
    }

    // 3. guarded_send_keys -> screen_changed => dialog_changed
    {
      const { support, id, resCtx } = await makeSupport("tmux:%22", VALID_CLAUDE_ONCE_SCREEN, async (method) => {
        if (method === "agent.get") return blockedAgent;
        if (method === "pane.process_info") return matchingProc;
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%22", text: VALID_CLAUDE_ONCE_SCREEN } };
        if (method === "pane.guarded_send_keys") {
          return { type: "rejected", code: "screen_changed", mode: "best-effort", message: "changed" };
        }
        return {};
      });
      const res = await support.resolveApproval!(target, id, { type: "allow" }, undefined, resCtx);
      expect(res).toMatchObject({ type: "rejected", code: "dialog_changed" });
    }

    // 4. guarded_send_keys -> process_changed => identity_mismatch
    {
      const { support, id, resCtx } = await makeSupport("tmux:%23", VALID_CLAUDE_ONCE_SCREEN, async (method) => {
        if (method === "agent.get") return blockedAgent;
        if (method === "pane.process_info") return matchingProc;
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%23", text: VALID_CLAUDE_ONCE_SCREEN } };
        if (method === "pane.guarded_send_keys") {
          return { type: "rejected", code: "process_changed", mode: "best-effort", message: "pid changed" };
        }
        return {};
      });
      const res = await support.resolveApproval!(target, id, { type: "allow" }, undefined, resCtx);
      expect(res).toMatchObject({ type: "rejected", code: "identity_mismatch" });
    }

    // 5. guarded_send_keys -> throws => uncertain
    {
      const { support, id, resCtx } = await makeSupport("tmux:%24", VALID_CLAUDE_ONCE_SCREEN, async (method) => {
        if (method === "agent.get") return blockedAgent;
        if (method === "pane.process_info") return matchingProc;
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%24", text: VALID_CLAUDE_ONCE_SCREEN } };
        if (method === "pane.guarded_send_keys") {
          throw Object.assign(new Error(CANARIES.opaqueValue), { code: "hc_timeout" });
        }
        return {};
      });
      const res = await support.resolveApproval!(target, id, { type: "allow" }, undefined, resCtx);
      expect(res.type).toBe("uncertain");
    }

    // 6. already_resolved
    {
      const { support, id, resCtx } = await makeSupport("tmux:%25", VALID_CLAUDE_ONCE_SCREEN, async (method) => {
        if (method === "agent.get") return { agent: { ...blockedAgent.agent, agent_status: "idle" } };
        return {};
      });
      const res = await support.resolveApproval!(target, id, { type: "allow" }, undefined, resCtx);
      expect(res).toMatchObject({ type: "rejected", code: "already_resolved" });
    }

    // 7. screen_resolve_ok (Deny with secret feedback -> feedback must never leak!)
    {
      const { support, id, resCtx } = await makeSupport("tmux:%26", VALID_CLAUDE_ONCE_SCREEN, async (method) => {
        if (method === "agent.get") return blockedAgent;
        if (method === "pane.process_info") return matchingProc;
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%26", text: VALID_CLAUDE_ONCE_SCREEN } };
        if (method === "pane.guarded_send_keys") return { type: "ok", mode: "best-effort" };
        return {};
      });
      const res = await support.resolveApproval!(target, id, { type: "deny", feedback: CANARIES.feedback }, undefined, resCtx);
      expect(res.type).toBe("resolved");
    }

    // 8. ApprovalController.pollNow swallowed snapshot error -> logs snapshot_failed cleanly
    {
      const transcript = new FakeTranscript();
      const adapter = {
        ...makeFakeAdapter(transcript),
        snapshotApprovals: async () => {
          throw Object.assign(new Error(CANARIES.opaqueValue), { code: "snapshot_boom" });
        },
        resolveApproval: async () => ({ type: "rejected" as const, code: "unavailable", message: "nope" }),
      };
      const agent: AgentInfo = {
        ...blockedAgent.agent,
        terminal_id: "tmux:%27",
        pane_id: "tmux:%27",
        agent: FAKE_HARNESS_ID,
        agent_status: "idle",
        agent_session: { source: "fake", agent: FAKE_HARNESS_ID, kind: "id", value: "fake-s1" },
      };
      const events: ProviderEvent[] = [];
      const session = new MuxHarnessSession("obs-snap-fail", bindingOf(agent, adapter), {
        adapter,
        listAgents: async () => [agent],
        request: mockBackendRequest(async () => ({
          type: "pane_process_info",
          process_info: {
            pane_id: "tmux:%27",
            foreground_process_group_id: PID,
            tty: "/dev/ttys027",
            foreground_processes: [{ pid: PID, name: "fake" }],
          },
        })),
        subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
        emit: (ev) => events.push(ev),
      });
      const cfg: ProviderSessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
      try {
        await session.open(cfg, "replay");
      } finally {
        session.close();
      }
    }

    const all = logs.allText();
    expect(all).toContain("event=screen_resolve_refused paneId=tmux:%20 adapter=claude channel=screen");
    expect(all).toContain("code=unsafe_selection reason=grants_beyond_once");
    expect(all).toContain("code=truncated_dialog reason=screen_cutoff");
    expect(all).toContain("code=dialog_changed guardedCode=screen_changed");
    expect(all).toContain("code=identity_mismatch guardedCode=process_changed");
    expect(all).toContain("event=screen_resolve_uncertain paneId=tmux:%24 adapter=claude channel=screen");
    expect(all).toContain("reason=guarded_send_error errorCode=hc_timeout");
    expect(all).toContain("code=already_resolved reason=not_blocked");
    expect(all).toContain("event=screen_resolve_ok paneId=tmux:%26 adapter=claude channel=screen");
    expect(all).toContain("event=snapshot_failed paneId=tmux:%27");
    expect(all).toContain("errorCode=snapshot_boom");

    const snap = observability.snapshot();
    expect(snap?.approvals?.screenRefusals.total).toBe(6);
    expect(snap?.approvals?.screenRefusals.byCode).toEqual({
      unsafe_selection: 1,
      truncated_dialog: 1,
      dialog_changed: 1,
      identity_mismatch: 1,
      uncertain: 1,
      already_resolved: 1,
    });

    assertNoCanaries(all);
    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...logs.entries])).toEqual([]);
  });

  it("caps observability.approvals bounded maps at 32 keys and omits approvals when empty", () => {
    const store = new ObservabilityStore();
    expect(store.snapshot()).toBeUndefined();

    for (let i = 0; i < 40; i++) {
      store.recordApprovalDegraded(`degrade_${i}`, i === 0);
      store.recordApprovalScreenRefusal(`refusal_${i}`);
      store.recordApprovalHookFallback(`fallback_${i}`);
    }
    const diag = buildDiagnostics({
      pluginVersion: "0.4.0",
      piEnabled: false,
      backend: { connected: true, version: "1.0.0", error: null },
      companion: { state: "current" },
      observability: store.snapshot(),
      agents: [],
    });
    expect(diagnosticsSchema.parse(diag)).toEqual(diag);
    expect(Object.keys(diag.observability?.approvals?.degradedByReason ?? {})).toHaveLength(32);
    expect(Object.keys(diag.observability?.approvals?.screenRefusals.byCode ?? {})).toHaveLength(32);
    expect(Object.keys(diag.observability?.approvals?.hookFallbacks.byReason ?? {})).toHaveLength(32);
    expect(diag.observability?.approvals?.blindCards).toBe(1);
    expect(diag.observability?.approvals?.screenRefusals.total).toBe(40);
    expect(diag.observability?.approvals?.hookFallbacks.total).toBe(40);

    store.reset();
    expect(store.snapshot()).toBeUndefined();
  });
});
