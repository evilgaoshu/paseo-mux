import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { buildDiagnostics, type DiagnosticsInput } from "../server/diagnostics.js";
import { createLogger, extractErrorCode, resetLogRateLimitsForTests, type LogLevel } from "../server/log.js";
import { observability, ObservabilityStore } from "../server/observability.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const SENTINELS = {
  prompt: "Please deploy CANARY_PROMPT_ALPHA_001 to production now",
  command: "run-internal-tool --target CANARY_CMD_BRAVO_002 --mode safe",
  screen: "\u001b[32m> CANARY_SCREEN_CHARLIE_003\u001b[0m\nAllow once?",
  transcript: '{"role":"assistant","text":"CANARY_TRANSCRIPT_DELTA_004"}',
  toolInput: '{"command":"rm -rf /tmp/CANARY_TOOL_ECHO_005"}',
  secretToken: `CANARY_OPAQUE_CRED_FOXTROT_${"006_".repeat(8)}`,
} as const;

const SENTINEL_TOKENS = [
  "CANARY_PROMPT_ALPHA_001",
  "CANARY_CMD_BRAVO_002",
  "CANARY_SCREEN_CHARLIE_003",
  "CANARY_TRANSCRIPT_DELTA_004",
  "CANARY_TOOL_ECHO_005",
  "CANARY_OPAQUE_CRED_FOXTROT_006",
] as const;

function assertContainsNoSentinels(haystack: string): void {
  for (const token of SENTINEL_TOKENS) {
    expect(haystack).not.toContain(token);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  resetLogRateLimitsForTests();
  observability.reset();
});

describe("observability privacy guarantees (#304)", () => {
  it("redacts every forbidden field key across all log levels and key variants", () => {
    const lines: string[] = [];
    const log = createLogger("privacy-test", {
      sink: (_level, line) => lines.push(line),
      isDebugEnabled: () => true,
    });

    const levels: LogLevel[] = ["debug", "info", "warn", "error"];
    for (const level of levels) {
      log.log(level, "privacy_check", {
        prompt: SENTINELS.prompt,
        userPrompt: SENTINELS.prompt,
        text: SENTINELS.prompt,
        body: SENTINELS.prompt,
        content: SENTINELS.transcript,
        screen: SENTINELS.screen,
        snapshot: SENTINELS.screen,
        output: SENTINELS.screen,
        command: SENTINELS.command,
        toolInput: SENTINELS.toolInput,
        argv: SENTINELS.command,
        cmdline: SENTINELS.command,
        transcript: SENTINELS.transcript,
        excerpt: SENTINELS.transcript,
        title: SENTINELS.prompt,
        description: SENTINELS.prompt,
        message: SENTINELS.prompt,
        token: SENTINELS.secretToken,
        secret: SENTINELS.secretToken,
        SecretToken: SENTINELS.secretToken,
        password: SENTINELS.secretToken,
        raw: SENTINELS.screen,
        rawOutput: SENTINELS.screen,
        safeCode: "not_written",
      });
    }

    expect(lines).toHaveLength(4);
    for (const line of lines) {
      assertContainsNoSentinels(line);
      expect(line).toContain("prompt=[redacted]");
      expect(line).toContain("toolInput=[redacted]");
      expect(line).toContain("SecretToken=[redacted]");
      expect(line).toContain("safeCode=not_written");
    }
  });

  it("never leaks sentinels through extractErrorCode from Error.message or unsafe err.code", () => {
    const errors = [
      new Error(SENTINELS.prompt),
      new TypeError(SENTINELS.secretToken),
      Object.assign(new Error(SENTINELS.command), { code: SENTINELS.command }),
      Object.assign(new Error(SENTINELS.screen), { code: SENTINELS.secretToken }),
      Object.assign(new Error(SENTINELS.transcript), { code: SENTINELS.toolInput }),
    ];

    for (const err of errors) {
      const code = extractErrorCode(err);
      assertContainsNoSentinels(code);
      expect(code).toBe("unknown_error");
    }
  });

  it("rejects or ignores unsafe reason, adapter, and paneId strings in ObservabilityStore", () => {
    const store = new ObservabilityStore();
    store.recordDelivery("not_written", SENTINELS.prompt);
    store.recordDelivery("delivery_uncertain", SENTINELS.secretToken);
    store.recordDelivery("written_not_submitted", "screen_changed");
    store.recordFreeze({
      paneId: SENTINELS.screen,
      adapter: SENTINELS.command,
      reason: SENTINELS.toolInput,
      at: SENTINELS.transcript,
    });
    store.recordFreeze({
      paneId: SENTINELS.secretToken,
      adapter: SENTINELS.secretToken,
      reason: SENTINELS.secretToken,
    });
    store.recordSessionRefMiss(SENTINELS.transcript);
    store.recordSessionRefMiss(SENTINELS.secretToken);
    store.recordSessionRefMiss("no_match");
    store.recordApprovalDegraded(SENTINELS.screen, true);
    store.recordApprovalDegraded("screen_cutoff", false);
    store.recordApprovalScreenRefusal(SENTINELS.command);
    store.recordApprovalScreenRefusal("unsafe_selection");
    store.recordApprovalHookFallback(SENTINELS.toolInput);
    store.recordApprovalHookFallback("no_active_viewer");
    store.recordHookStatusApplied();
    store.recordHookStatusFallback(SENTINELS.prompt);
    store.recordHookStatusFallback("sessionMismatch");
    store.recordHookValidationRejection(SENTINELS.toolInput);
    store.recordHookValidationRejection("session_mismatch");
    store.recordHookSustainedDisagreement(SENTINELS.screen);
    store.recordHookSustainedDisagreement("hookWorkingScreenIdle");

    const snap = store.snapshot();
    expect(snap).toBeDefined();
    const serialized = JSON.stringify(snap);
    assertContainsNoSentinels(serialized);
    expect(snap?.delivery?.byReason).toEqual({ screen_changed: 1 });
    expect(snap?.sessionRef?.misses).toEqual({ no_match: 1 });
    expect(snap?.approvals?.blindCards).toBe(1);
    expect(snap?.approvals?.degradedByReason).toEqual({ screen_cutoff: 1 });
    expect(snap?.approvals?.screenRefusals).toEqual({ total: 2, byCode: { unsafe_selection: 1 } });
    expect(snap?.approvals?.hookFallbacks).toEqual({ total: 2, byReason: { no_active_viewer: 1 } });
    expect(snap?.hookStatus).toEqual({
      applied: 1,
      fallbacks: 2,
      fallbacksByReason: { sessionMismatch: 1 },
      validationRejections: { session_mismatch: 1 },
      sustainedDisagreements: { hookWorkingScreenIdle: 1 },
    });
    expect(snap?.sessions?.freezes).toBe(2);
    expect(snap?.sessions?.recentFreezes?.[0]).toMatchObject({
      paneId: "unknown",
      adapter: "unknown",
      reason: "unknown",
    });
  });

  it("strips unknown and malicious sentinel fields from buildDiagnostics across top-level, agents, and observability", () => {
    const malicious = {
      pluginVersion: "0.4.0",
      piEnabled: true,
      backend: { connected: true, version: "1.0.0", error: null },
      companion: { state: "current" as const },
      prompt: SENTINELS.prompt,
      secretToken: SENTINELS.secretToken,
      agents: [
        {
          paneId: "tmux:%1",
          inputReady: true,
          inputMode: "companion" as const,
          agent: SENTINELS.command,
          status: SENTINELS.prompt,
          tty: `/dev/../tmp/${SENTINELS.secretToken}`,
          sessionRefLayer: SENTINELS.toolInput,
          rawScreen: SENTINELS.screen,
          transcriptLine: SENTINELS.transcript,
        },
      ],
      observability: {
        secretTop: SENTINELS.secretToken,
        delivery: {
          accepted: 1,
          notWritten: 1,
          writtenNotSubmitted: 0,
          deliveryUncertain: 0,
          byReason: {
            draft_present: 1,
            [SENTINELS.prompt]: 5,
            [SENTINELS.secretToken]: 3,
          },
          leakedPrompt: SENTINELS.prompt,
        },
        sessions: {
          active: 1,
          readonly: 0,
          connected: 1,
          disconnected: 0,
          freezes: 1,
          transientDisconnects: 0,
          recentFreezes: [
            {
              at: "2026-12-13T12:00:00.000Z",
              paneId: "tmux:%1",
              adapter: "fake",
              reason: "session_changed",
              leaked: SENTINELS.transcript,
            },
            {
              at: SENTINELS.prompt,
              paneId: SENTINELS.screen,
              adapter: SENTINELS.command,
              reason: SENTINELS.toolInput,
            },
          ],
          leakedCmd: SENTINELS.command,
        },
        sessionRef: {
          resolvedByLayer: { hook: 1, pidRef: 0, liveResume: 0, argv: 0, pidId: 0, fallback: 0 },
          misses: {
            [SENTINELS.command]: 2,
            no_match: 1,
          },
          leakedTool: SENTINELS.toolInput,
        },
        approvals: {
          blindCards: 2,
          degradedByReason: {
            screen_cutoff: 1,
            [SENTINELS.screen]: 4,
          },
          screenRefusals: {
            total: 2,
            byCode: {
              unsafe_selection: 1,
              [SENTINELS.command]: 3,
            },
            leakedScreen: SENTINELS.screen,
          },
          hookRequests: 3,
          hookDecisions: { allow: 1, deny: 1, uncertain: 0, leakedPrompt: SENTINELS.prompt },
          hookFallbacks: {
            total: 2,
            byReason: {
              no_active_viewer: 1,
              [SENTINELS.toolInput]: 5,
            },
            leakedToken: SENTINELS.secretToken,
          },
          hookConfirmations: { confirmed: 1, unconfirmed: 0, contradicted: 0, leakedCmd: SENTINELS.command },
          leakedToolInput: SENTINELS.toolInput,
        },
        hookStatus: {
          applied: 3,
          fallbacks: 2,
          fallbacksByReason: {
            expired: 1,
            [SENTINELS.prompt]: 7,
          },
          validationRejections: {
            parse_error: 2,
            [SENTINELS.toolInput]: 9,
          },
          sustainedDisagreements: {
            hookBlockedScreenIdle: 1,
            [SENTINELS.screen]: 4,
          },
          leakedToolInput: SENTINELS.toolInput,
        },
      },
      hookStatusResolution: {
        total: 999,
        hookHit: 3,
        fallback: 999,
        leakedPrompt: SENTINELS.prompt,
        leakedToken: SENTINELS.secretToken,
        fallbackReasons: {
          noEvents: 1,
          expired: 0,
          sessionMismatch: 0,
          ancestorsMismatch: 0,
          processStartMismatch: 0,
          idOrAgentMismatch: 0,
          parseOrReadError: 0,
          timeout: 0,
          missingSessionId: 0,
          foregroundUnknown: 0,
          stalePane: 0,
          remotePane: 0,
          fallbackBlockedGuard: 0,
          staleWorkingFallbackIdle: 0,
          staleBlockedFallbackIdle: 0,
          derivedUnknown: 0,
          [SENTINELS.command]: 5,
          leakedScreen: SENTINELS.screen,
        },
        byBackend: {
          tmux: { hookHit: 3, fallback: 1, leakedTranscript: SENTINELS.transcript },
          [SENTINELS.toolInput]: { hookHit: 9, fallback: 9 },
        },
      },
    } as unknown as DiagnosticsInput;

    const out = buildDiagnostics(malicious);
    const serialized = JSON.stringify(out);
    assertContainsNoSentinels(serialized);
    expect(out.agents).toEqual([{ paneId: "tmux:%1", inputReady: true, inputMode: "companion" }]);
    expect(out.observability?.delivery?.byReason).toEqual({ draft_present: 1 });
    expect(out.observability?.sessions?.recentFreezes).toEqual([
      {
        at: "2026-12-13T12:00:00.000Z",
        paneId: "tmux:%1",
        adapter: "fake",
        reason: "session_changed",
      },
    ]);
    expect(out.observability?.sessionRef?.misses).toEqual({ no_match: 1 });
    expect(out.hookStatusResolution).toEqual({
      total: 4,
      hookHit: 3,
      fallback: 1,
      fallbackReasons: {
        noEvents: 1,
        expired: 0,
        sessionMismatch: 0,
        ancestorsMismatch: 0,
        processStartMismatch: 0,
        idOrAgentMismatch: 0,
        parseOrReadError: 0,
        timeout: 0,
        missingSessionId: 0,
        foregroundUnknown: 0,
        stalePane: 0,
        remotePane: 0,
        fallbackBlockedGuard: 0,
        staleWorkingFallbackIdle: 0,
        staleBlockedFallbackIdle: 0,
        derivedUnknown: 0,
      },
      byBackend: {
        tmux: { hookHit: 3, fallback: 1 },
      },
    });
    expect(out.observability?.approvals).toEqual({
      blindCards: 2,
      degradedByReason: { screen_cutoff: 1 },
      screenRefusals: { total: 2, byCode: { unsafe_selection: 1 } },
      hookRequests: 3,
      hookDecisions: { allow: 1, deny: 1, uncertain: 0 },
      hookFallbacks: { total: 2, byReason: { no_active_viewer: 1 } },
      hookConfirmations: { confirmed: 1, unconfirmed: 0, contradicted: 0 },
    });
    expect(out.observability?.hookStatus).toEqual({
      applied: 3,
      fallbacks: 2,
      fallbacksByReason: { expired: 1 },
      validationRejections: { parse_error: 2 },
      sustainedDisagreements: { hookBlockedScreenIdle: 1 },
    });
  });

  it("emits zero sentinels to console.* or buildDiagnostics during a live MuxHarnessSession open, prompt, transcript, and freeze flow", async () => {
    const consoleCalls: string[] = [];
    const recordConsole = (...args: unknown[]) => {
      consoleCalls.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
    };
    vi.spyOn(console, "log").mockImplementation(recordConsole);
    vi.spyOn(console, "info").mockImplementation(recordConsole);
    vi.spyOn(console, "warn").mockImplementation(recordConsole);
    vi.spyOn(console, "error").mockImplementation(recordConsole);
    vi.spyOn(console, "debug").mockImplementation(recordConsole);

    const store = new FakeTranscript();
    store.set([
      { id: "u1", kind: "user", text: SENTINELS.prompt },
      { id: "a1", kind: "assistant", text: SENTINELS.transcript },
    ]);
    const adapter = {
      ...makeFakeAdapter(store),
      submitPrompt: async () => ({ type: "accepted" as const }),
    };

    let currentAgent: AgentInfo = {
      terminal_id: "term-1",
      name: "fake-demo",
      agent: FAKE_HARNESS_ID,
      title: SENTINELS.prompt,
      terminal_title: SENTINELS.screen,
      terminal_title_stripped: SENTINELS.prompt,
      display_agent: "fake",
      agent_status: "idle",
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "fake-sess-1" },
      workspace_id: "w1",
      tab_id: "t1",
      pane_id: "pane-1",
      focused: true,
      launch_pending: false,
      interactive_ready: true,
      state_change_seq: 1,
      completion_seq: 0,
      cwd: "/work",
      foreground_cwd: "/work",
      revision: 1,
    };

    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("privacy-live", bindingOf(currentAgent, adapter), {
      adapter,
      listAgents: async () => [currentAgent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: {
          pane_id: "pane-1",
          foreground_process_group_id: 100,
          tty: "/dev/pts/1",
          foreground_processes: [{ pid: 100, name: "fake" }],
        },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });

    const config: ProviderSessionConfig = {
      cwd: "/work",
      env: {},
      mcpServers: {},
      settings: {},
      persist: true,
    };

    try {
      await session.open(config, "replay");
      await session.prompt({
        clientMessageId: "c-privacy-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: SENTINELS.prompt }] },
      });

      // Trigger a native session change freeze.
      currentAgent = {
        ...currentAgent,
        agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "fake-sess-2" },
      };
      await session.live.reconcile();
      expect(session.state.outcome).toBe("readonly");
    } finally {
      session.close();
    }

    const diag = buildDiagnostics({
      pluginVersion: "0.4.0",
      piEnabled: false,
      backend: { connected: true, version: "1.0.0", error: null },
      companion: { state: "current" },
      observability: observability.snapshot(),
      agents: [
        {
          paneId: currentAgent.pane_id,
          inputReady: false,
          inputMode: "readonly",
          agent: currentAgent.agent,
          status: currentAgent.agent_status,
          plain: false,
          pid: 100,
          tty: "/dev/pts/1",
        },
      ],
    });

    assertContainsNoSentinels(consoleCalls.join("\n"));
    assertContainsNoSentinels(JSON.stringify(diag));
  });
});
