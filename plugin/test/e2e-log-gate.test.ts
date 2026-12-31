import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_DAEMON_LOG_ALLOWLIST,
  DEFAULT_HEAVY_WS_REQUEST_THRESHOLDS_MS,
  DEFAULT_WS_SLOW_REQUEST_THRESHOLD_MS,
  assertDaemonLogClean,
  assertPluginLogsClean,
  auditDaemonLogFiles,
  auditDaemonLogText,
  auditPluginLogs,
  createBrowserLogCollector,
  createScopedAgentWriteRefusalAllowlistEntry,
  extractSlowRequests,
  formatLogViolations,
  parseLogTimestampMs,
  summarizeDaemonLogSlowRequests,
  summarizeSlowRequests,
  type ConsoleMessageLike,
  type LogAllowlistEntry,
  type PageLike,
  type ScopedAgentWriteRefusalWindow,
} from "./support/e2e-log-gate.js";

function fakePage(): {
  page: PageLike;
  emitPageError: (err: Error) => void;
  emitConsole: (type: string, text: string, url?: string, lineNumber?: number) => void;
} {
  const pageErrorListeners: Array<(err: Error) => void> = [];
  const consoleListeners: Array<(msg: ConsoleMessageLike) => void> = [];
  const page: PageLike = {
    on(event: "pageerror" | "console", listener: ((err: Error) => void) | ((msg: ConsoleMessageLike) => void)) {
      if (event === "pageerror") pageErrorListeners.push(listener as (err: Error) => void);
      else consoleListeners.push(listener as (msg: ConsoleMessageLike) => void);
    },
  };
  return {
    page,
    emitPageError(err) {
      for (const listener of pageErrorListeners) listener(err);
    },
    emitConsole(type, text, url, lineNumber) {
      const msg: ConsoleMessageLike = {
        type: () => type,
        text: () => text,
        ...(url ? { location: () => ({ url, ...(lineNumber !== undefined ? { lineNumber } : {}) }) } : {}),
      };
      for (const listener of consoleListeners) listener(msg);
    },
  };
}

describe("e2e-log-gate (#192)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "pmx-log-gate-"));
    tempDirs.push(dir);
    return dir;
  }

  describe("auditDaemonLogText", () => {
    it("passes clean supervisor + pino info logs and ignores other plugins' Plugin output", () => {
      const log = [
        JSON.stringify({ level: "info", time: "2026-12-12T10:00:00.000Z", pid: 100, name: "DaemonRunner", msg: "Spawning worker" }),
        JSON.stringify({ level: 30, time: 1700000000000, msg: "Daemon listening" }),
        JSON.stringify({ level: 30, msg: "Plugin output", pluginId: "paseo-mux", stream: "stdout", message: "[paseo] Plugin ready" }),
        // Intentional broken fixture plugin in daemon-e2e.integration.ts must not trip paseo-mux gate.
        JSON.stringify({
          level: 30,
          msg: "Plugin output",
          pluginId: "e2e-broken-plugin",
          stream: "stderr",
          message: "[paseo] Plugin failed to load: server bundle must default export a function",
        }),
        JSON.stringify({
          level: 50,
          pluginId: "e2e-broken-plugin",
          msg: "Failed to start plugin",
          err: { message: "default export a function" },
        }),
      ].join("\n");

      expect(auditDaemonLogText(log, "daemon.log")).toEqual([]);
    });

    it("fails on agent.provider_history.diverged with surrounding context lines", () => {
      const log = [
        JSON.stringify({ level: 30, msg: "line-1" }),
        JSON.stringify({ level: 30, msg: "line-2" }),
        JSON.stringify({ level: 40, agentId: "ag-1", reason: "hash_mismatch", msg: "agent.provider_history.diverged" }),
        JSON.stringify({ level: 30, msg: "line-4" }),
        JSON.stringify({ level: 30, msg: "line-5" }),
      ].join("\n");

      const violations = auditDaemonLogText(log, "daemon.log");
      expect(violations).toHaveLength(1);
      expect(violations[0]).toMatchObject({
        source: "daemon.log",
        rule: "daemon.provider_history_diverged",
        lineNumber: 3,
      });
      expect(violations[0]!.context.map((c) => [c.lineNumber, c.isMatch])).toEqual([
        [1, false],
        [2, false],
        [3, true],
        [4, false],
        [5, false],
      ]);

      const formatted = formatLogViolations(violations);
      expect(formatted).toContain("daemon.provider_history_diverged");
      expect(formatted).toContain(">>> 3 |");
      expect(formatted).toContain("    2 |");
      expect(formatted).toContain("    4 |");
    });

    it("fails on both cancelAgentRun timeout variants (force-canceling and clearing it)", () => {
      const log = [
        JSON.stringify({
          level: 40,
          agentId: "ag-1",
          turnId: "t-1",
          kind: "foreground",
          msg: "cancelAgentRun: acknowledged turn still active after timeout, force-canceling",
        }),
        JSON.stringify({
          level: 40,
          agentId: "ag-2",
          kind: "foreground",
          msg: "cancelAgentRun: acknowledged pending turn still active after timeout, clearing it",
        }),
      ].join("\n");

      const violations = auditDaemonLogText(log, "daemon.log");
      expect(violations).toHaveLength(2);
      expect(violations.map((v) => v.rule)).toEqual([
        "daemon.cancel_agent_run_timeout",
        "daemon.cancel_agent_run_timeout",
      ]);
    });

    it("enforces ws_slow_request threshold boundary (<= threshold passes, > threshold fails) and summarizes stats", () => {
      const log = [
        JSON.stringify({
          level: 40,
          requestType: "plugin.rpc.invoke.request",
          pluginId: "paseo-mux",
          method: "mux.overview",
          durationMs: DEFAULT_WS_SLOW_REQUEST_THRESHOLD_MS,
          msg: "ws_slow_request",
        }),
        JSON.stringify({
          level: 40,
          requestType: "plugin.rpc.invoke.request",
          pluginId: "paseo-mux",
          method: "mux.workspace.create",
          durationMs: DEFAULT_WS_SLOW_REQUEST_THRESHOLD_MS + 1,
          msg: "ws_slow_request",
        }),
      ].join("\n");

      const violations = auditDaemonLogText(log, "daemon.log");
      expect(violations).toHaveLength(1);
      expect(violations[0]).toMatchObject({
        rule: "daemon.ws_slow_request",
        lineNumber: 2,
      });
      expect(violations[0]!.detail).toContain(`durationMs=${DEFAULT_WS_SLOW_REQUEST_THRESHOLD_MS + 1}`);
      expect(violations[0]!.detail).toContain("method=mux.workspace.create");

      // Custom threshold and allowSlowRequests opt-out
      expect(auditDaemonLogText(log, "daemon.log", { slowRequestThresholdMs: 3_000 })).toEqual([]);
      expect(auditDaemonLogText(log, "daemon.log", { allowSlowRequests: true })).toEqual([]);

      const records = extractSlowRequests(log, "daemon.log");
      const summary = summarizeSlowRequests(records);
      expect(summary).toMatchObject({
        count: 2,
        maxDurationMs: DEFAULT_WS_SLOW_REQUEST_THRESHOLD_MS + 1,
        overThresholdCount: 1,
        thresholdMs: DEFAULT_WS_SLOW_REQUEST_THRESHOLD_MS,
      });
    });

    it("applies DEFAULT_HEAVY_WS_REQUEST_THRESHOLDS_MS to heavy ops while keeping interactive requests at 2000ms", () => {
      expect(DEFAULT_HEAVY_WS_REQUEST_THRESHOLDS_MS).toMatchObject({
        "plugin.directory.install.request": 15_000,
        "plugin.reload.request": 15_000,
        "agent.create.request": 15_000,
      });

      const log = [
        JSON.stringify({
          level: 40,
          requestType: "plugin.reload.request",
          durationMs: 2_500,
          msg: "ws_slow_request",
        }),
        JSON.stringify({
          level: 40,
          requestType: "plugin.reload.request",
          durationMs: 16_000,
          msg: "ws_slow_request",
        }),
        JSON.stringify({
          level: 40,
          requestType: "plugin.rpc.invoke.request",
          pluginId: "paseo-mux",
          method: "mux.agent.restart",
          durationMs: 2_500,
          msg: "ws_slow_request",
        }),
        JSON.stringify({
          level: 40,
          requestType: "plugin.rpc.invoke.request",
          pluginId: "paseo-mux",
          method: "mux.overview",
          durationMs: 2_500,
          msg: "ws_slow_request",
        }),
      ].join("\n");

      const violations = auditDaemonLogText(log, "daemon.log");
      expect(violations).toHaveLength(2);
      expect(violations[0]).toMatchObject({
        rule: "daemon.ws_slow_request",
        lineNumber: 2,
      });
      expect(violations[0]!.detail).toContain("durationMs=16000 (> 15000ms)");
      expect(violations[1]).toMatchObject({
        rule: "daemon.ws_slow_request",
        lineNumber: 4,
      });
      expect(violations[1]!.detail).toContain("durationMs=2500 (> 2000ms)");

      // Caller override merges on top of heavy defaults.
      const overridden = auditDaemonLogText(log, "daemon.log", {
        slowRequestThresholdsByType: { "plugin.reload.request": 20_000 },
      });
      expect(overridden).toHaveLength(1);
      expect(overridden[0]!.lineNumber).toBe(4);
    });

    it("gives a metadata update the time of the model switch it waits for, and still fails above that", () => {
      const types = ["set_agent_model_request", "agent.metadata.update.request"];
      const slow = (durationMs: number) =>
        types.map((requestType) => JSON.stringify({ level: 40, requestType, durationMs, msg: "ws_slow_request" })).join("\n");
      expect(auditDaemonLogText(slow(10_000), "daemon.log")).toEqual([]);
      expect(auditDaemonLogText(slow(10_001), "daemon.log")).toHaveLength(2);
    });

    it("allows Paseo speech-runtime SIGTERM download AbortError via DEFAULT_DAEMON_LOG_ALLOWLIST without masking unrelated errors", () => {
      expect(DEFAULT_DAEMON_LOG_ALLOWLIST.some((e) => e.id === "paseo_speech_runtime_shutdown_abort")).toBe(true);

      const speechAbort1 = JSON.stringify({
        level: 50,
        module: "speech-runtime",
        modelId: "parakeet-tdt-0.6b-v2-int8",
        err: { type: "AbortError", code: "ABORT_ERR", message: "The operation was aborted" },
        msg: "Model download failed",
      });
      const speechAbort2 = JSON.stringify({
        level: 50,
        err: { name: "AbortError", message: "aborted" },
        msg: "Background local speech model download failed",
        name: "speech-runtime",
      });
      const unrelatedSpeechError = JSON.stringify({
        level: 50,
        name: "speech-runtime",
        err: { type: "Error", message: "EACCES permission denied" },
        msg: "Model download failed",
      });
      const unrelatedDaemonError = JSON.stringify({
        level: 50,
        name: "daemon",
        err: { message: "unexpected crash" },
        msg: "Unexpected handler failure",
      });

      expect(auditDaemonLogText([speechAbort1, speechAbort2].join("\n"), "daemon.log")).toEqual([]);
      // Opting out of defaults surfaces the speech-runtime errors.
      expect(
        auditDaemonLogText([speechAbort1, speechAbort2].join("\n"), "daemon.log", { includeDefaultAllowlist: false }),
      ).toHaveLength(2);

      // Non-AbortError speech failure and unrelated daemon error still fail.
      const violations = auditDaemonLogText(
        [speechAbort1, unrelatedSpeechError, unrelatedDaemonError].join("\n"),
        "daemon.log",
      );
      expect(violations.map((v) => [v.lineNumber, v.rule])).toEqual([
        [2, "daemon.error_level"],
        [3, "daemon.error_level"],
      ]);
    });

    it("fails on fatal crashes, unhandledRejection, uncaughtException, plugin stderr/errors, and daemon error level", () => {
      const log = [
        JSON.stringify({ level: 60, err: { message: "boom" }, msg: "Unhandled promise rejection — daemon crashing" }),
        JSON.stringify({ level: 60, err: { message: "kaboom" }, msg: "Uncaught exception — daemon crashing" }),
        "node:internal/process/promises: unhandledRejection: Error: raw crash",
        JSON.stringify({
          level: 30,
          msg: "Plugin output",
          pluginId: "paseo-mux",
          stream: "stderr",
          message: "[mux-harness] quota failed: boom",
        }),
        JSON.stringify({
          level: 30,
          msg: "Plugin output",
          pluginId: "paseo-mux",
          stream: "stdout",
          message: '{"level":"error","msg":"plugin structured error"}',
        }),
        JSON.stringify({
          level: 50,
          agentId: "ag-9",
          err: { message: "delivery failed" },
          msg: "Agent message delivery failed",
        }),
      ].join("\n");

      const violations = auditDaemonLogText(log, "daemon.log");
      expect(violations.map((v) => v.rule)).toEqual([
        "daemon.unhandled_crash",
        "daemon.unhandled_crash",
        "daemon.unhandled_crash",
        "daemon.plugin_error_log",
        "daemon.plugin_error_log",
        "daemon.error_level",
      ]);
    });

    it("suppresses matching entries via structured allowlist (even with /g regex flag)", () => {
      const allowlist: LogAllowlistEntry[] = [
        {
          id: "allow-frozen-write-test",
          pattern: /Agent message delivery failed/g,
          reason: "Intentional write to frozen agent in lifecycle test 7",
          issue: "#192",
        },
      ];
      const log = [
        JSON.stringify({ level: 50, msg: "Agent message delivery failed" }),
        JSON.stringify({ level: 50, msg: "Agent message delivery failed" }),
      ].join("\n");

      expect(auditDaemonLogText(log, "daemon.log", { allowlist })).toEqual([]);
    });

    it("scopes intentional replacement/frozen write refusals by exact agentId, timestamp window, code=not_written, and allowSuspended", () => {
      const targetAgentId = "3240a1b1-80ce-49be-af86-0b9d3ab2e1fb";
      const otherAgentId = "99999999-1111-2222-3333-444444444444";
      const suspendedMsg =
        "Input is suspended until the terminal backend and the bound native session are reconciled";
      const readonlyMsg =
        "This conversation is read-only. Open current chat opens what the terminal runs now. If that is not this conversation, continue it with + New → Resume session on the Mux screen.";
      const unavailableMsg = "The bound native agent is unavailable; input was not sent";

      const makeStreamFailed = (time: number | string, agentId: string | undefined, message: string, code = "not_written") =>
        JSON.stringify({
          level: 50,
          time,
          ...(agentId !== undefined ? { agentId } : {}),
          err: { type: "Error", message, code },
          msg: "Agent stream failed",
        });
      const makeSendFailed = (time: number | string, agentId: string | undefined, message: string) =>
        JSON.stringify({
          level: 50,
          time,
          ...(agentId !== undefined ? { agentId } : {}),
          err: { type: "Error", message },
          context: "Failed to send agent message",
          msg: `Failed to send agent message for agent ${agentId ?? "unknown"}`,
        });

      const windows: ScopedAgentWriteRefusalWindow[] = [];
      const scopedEntry = createScopedAgentWriteRefusalAllowlistEntry({
        id: "intentional_frozen_chat_write",
        reason: "Test 6 / 6b scoped write refusal",
        getWindows: () => windows,
      });

      // Exact CI run 50570263154 log pair + subsequent session_frozen line.
      const ciSuspendedPair = [
        makeStreamFailed(1797733604900, targetAgentId, suspendedMsg, "not_written"),
        makeSendFailed(1797733604901, targetAgentId, suspendedMsg),
        JSON.stringify({
          level: 30,
          time: 1797733605282,
          msg: "Plugin output",
          pluginId: "paseo-mux",
          stream: "stdout",
          message: "[paseo-mux:session] level=warn event=session_frozen paneId=tmux:%1 terminalId=tmux:%1 adapter=pi reason=session_changed",
        }),
      ].join("\n");

      // 1. Before any window is recorded (Tests 1-5), nothing is allowlisted — fails the gate.
      expect(auditDaemonLogText(ciSuspendedPair, "daemon.log", { allowlist: [scopedEntry] })).toHaveLength(2);
      expect(
        auditDaemonLogText(
          [makeStreamFailed(1797733601000, targetAgentId, readonlyMsg), makeSendFailed(1797733601001, targetAgentId, readonlyMsg)].join("\n"),
          "daemon.log",
          { allowlist: [scopedEntry] },
        ),
      ).toHaveLength(2);

      // 2. Record Test 6 window (allowSuspended: true) and Test 6b window (allowSuspended: false).
      windows.push(
        { agentId: targetAgentId, startMs: 1797733604850, endMs: 1797733605300, allowSuspended: true },
        { agentId: otherAgentId, startMs: 1797733610000, endMs: 1797733610200, allowSuspended: false },
      );

      // Inside Test 6 window: suspended, unavailable, and read-only all pass cleanly.
      expect(auditDaemonLogText(ciSuspendedPair, "daemon.log", { allowlist: [scopedEntry] })).toEqual([]);
      expect(
        auditDaemonLogText(
          [
            makeStreamFailed(1797733604900, targetAgentId, unavailableMsg),
            makeSendFailed(1797733604901, targetAgentId, unavailableMsg),
            makeStreamFailed(new Date(1797733604950).toISOString(), targetAgentId, readonlyMsg),
            makeSendFailed(new Date(1797733604951).toISOString(), targetAgentId, readonlyMsg),
          ].join("\n"),
          "daemon.log",
          { allowlist: [scopedEntry] },
        ),
      ).toEqual([]);

      // Inside Test 6b window (allowSuspended: false): read-only passes, but suspended STILL FAILS!
      expect(
        auditDaemonLogText(
          [
            makeStreamFailed(1797733610050, otherAgentId, readonlyMsg),
            makeSendFailed(1797733610051, otherAgentId, readonlyMsg),
          ].join("\n"),
          "daemon.log",
          { allowlist: [scopedEntry] },
        ),
      ).toEqual([]);
      expect(
        auditDaemonLogText(
          [
            makeStreamFailed(1797733610050, otherAgentId, suspendedMsg),
            makeSendFailed(1797733610051, otherAgentId, suspendedMsg),
          ].join("\n"),
          "daemon.log",
          { allowlist: [scopedEntry] },
        ),
      ).toHaveLength(2);

      // 3. Unexpected occurrences STILL FAIL the gate:
      const unexpectedCases = [
        // Same agentId BEFORE Test 6 window (e.g. Test 2 or Test 5).
        makeStreamFailed(1797733604849, targetAgentId, suspendedMsg),
        makeSendFailed(1797733604849, targetAgentId, suspendedMsg),
        // Same agentId AFTER Test 6 window.
        makeStreamFailed(1797733605301, targetAgentId, suspendedMsg),
        // Different agentId inside Test 6 window.
        makeStreamFailed(1797733604900, otherAgentId, suspendedMsg),
        makeSendFailed(1797733604901, otherAgentId, suspendedMsg),
        // Non-`not_written` error code on Agent stream failed (must never mask uncertain/partial writes).
        makeStreamFailed(1797733604900, targetAgentId, suspendedMsg, "delivery_uncertain"),
        makeStreamFailed(1797733604900, targetAgentId, unavailableMsg, "written_not_submitted"),
        // Unrelated error message inside Test 6 window.
        makeStreamFailed(1797733604900, targetAgentId, "Unexpected internal boom"),
        // Missing agentId or missing/invalid timestamp fails closed.
        makeStreamFailed(1797733604900, undefined, suspendedMsg),
        JSON.stringify({
          level: 50,
          agentId: targetAgentId,
          err: { type: "Error", message: suspendedMsg, code: "not_written" },
          msg: "Agent stream failed",
        }),
      ];

      const unexpectedViolations = auditDaemonLogText(unexpectedCases.join("\n"), "daemon.log", {
        allowlist: [scopedEntry],
      });
      expect(unexpectedViolations).toHaveLength(unexpectedCases.length);
      expect(unexpectedViolations.map((v) => v.lineNumber)).toEqual(
        unexpectedCases.map((_, idx) => idx + 1),
      );
      expect(parseLogTimestampMs(1797733604900)).toBe(1797733604900);
      expect(parseLogTimestampMs("2026-12-20T03:15:06.319Z")).toBe(Date.parse("2026-12-20T03:15:06.319Z"));
      expect(parseLogTimestampMs("not-a-timestamp")).toBeNull();
      expect(parseLogTimestampMs(undefined)).toBeNull();
    });
  });

  describe("auditDaemonLogFiles", () => {
    it("scans rotated daemon.log files + daemon.out and deduplicates identical teed violations", async () => {
      const dir = await makeTempDir();
      const teedLine = JSON.stringify({ level: 40, agentId: "ag-1", reason: "mismatch", msg: "agent.provider_history.diverged" });
      const outOnlyLine = "Fatal unhandledRejection in supervisor stderr";
      const rotatedLine = JSON.stringify({
        level: 40,
        requestType: "agent.send",
        durationMs: 3500,
        msg: "ws_slow_request",
      });

      await writeFile(join(dir, "daemon.log.1"), `${rotatedLine}\n`, "utf8");
      await writeFile(join(dir, "daemon.log"), `${JSON.stringify({ level: 30, msg: "ok" })}\n${teedLine}\n`, "utf8");
      const daemonOut = join(dir, "daemon.out");
      await writeFile(daemonOut, `${teedLine}\n${outOnlyLine}\n`, "utf8");

      const violations = await auditDaemonLogFiles({ paseoHome: dir, daemonOutPath: daemonOut });
      expect(violations).toHaveLength(3);
      expect(violations.map((v) => [v.source, v.origin, v.rule])).toEqual([
        ["daemon.log", "daemon.log.1", "daemon.ws_slow_request"],
        ["daemon.log", "daemon.log", "daemon.provider_history_diverged"],
        ["daemon.out", "daemon.out", "daemon.unhandled_crash"],
      ]);

      const slowSummary = await summarizeDaemonLogSlowRequests({ paseoHome: dir, daemonOutPath: daemonOut });
      expect(slowSummary.count).toBe(1);
      expect(slowSummary.maxDurationMs).toBe(3500);

      await expect(assertDaemonLogClean({ paseoHome: dir, daemonOutPath: daemonOut })).rejects.toThrow(
        /E2E log gate failed with 3 violations/,
      );
    });
  });

  describe("auditPluginLogs", () => {
    it("passes when Plugin ready is present and no stderr or error-level entries exist", () => {
      const entries = [
        { sequence: 1, timestamp: "2026-12-12T10:00:00Z", stream: "stdout", message: "[paseo] Loading plugin" },
        { sequence: 2, timestamp: "2026-12-12T10:00:01Z", stream: "stdout", message: "[paseo] Plugin ready" },
      ];
      expect(auditPluginLogs(entries)).toEqual([]);
      expect(() => assertPluginLogsClean(entries)).not.toThrow();
    });

    it("fails on missing Plugin ready, stderr output, and error-level stdout messages with context", () => {
      const entries = [
        { sequence: 1, stream: "stdout", message: "[paseo] Loading plugin" },
        { sequence: 2, stream: "stderr", message: "boom on stderr" },
        { sequence: 3, stream: "stdout", message: "TypeError: cannot read properties of undefined" },
        { sequence: 4, stream: "stdout", message: '{"level":"error","msg":"structured failure"}' },
      ];
      const violations = auditPluginLogs(entries);
      expect(violations.map((v) => v.rule)).toEqual([
        "plugin.missing_ready",
        "plugin.stderr",
        "plugin.error_log",
        "plugin.error_log",
      ]);
      expect(violations[1]!.context.some((c) => c.isMatch && c.text.includes("boom on stderr"))).toBe(true);
      expect(() => assertPluginLogsClean(entries)).toThrow(/plugin\.stderr/);

      // Allowlist suppresses specific stderr noise when documented.
      const cleanWithAllow = auditPluginLogs(
        [
          { sequence: 1, stream: "stdout", message: "[paseo] Plugin ready" },
          { sequence: 2, stream: "stderr", message: "benign warning" },
        ],
        {
          allowlist: [{ id: "benign", pattern: /benign warning/, reason: "Expected during test" }],
        },
      );
      expect(cleanWithAllow).toEqual([]);
    });
  });

  describe("createBrowserLogCollector", () => {
    it("passes benign console.log and non-blacklisted console.warning, and fails on pageerror, console.error, and blacklisted console.warning", () => {
      const collector = createBrowserLogCollector();
      const mock = fakePage();
      collector.attachPage(mock.page, "desktop-1280");

      mock.emitConsole("log", "Connected to daemon");
      mock.emitConsole("warning", "Deprecated shadow* style prop (benign RNW warning)");
      expect(collector.getViolations()).toEqual([]);

      mock.emitPageError(new Error("Uncaught TypeError: boom"));
      mock.emitConsole("error", "Failed to render sheet", "http://127.0.0.1:41234/app.js", 88);
      mock.emitConsole(
        "warning",
        "Blocked aria-hidden on an element because its descendant retained focus.",
      );
      mock.emitConsole("warning", "RPC failed requestType=plugin.rpc.invoke.request code=handler_error");

      const violations = collector.getViolations();
      expect(violations.map((v) => [v.source, v.origin, v.rule])).toEqual([
        ["browser.pageerror", "desktop-1280", "browser.pageerror"],
        ["browser.console.error", "desktop-1280", "browser.console_error"],
        ["browser.console.warning", "desktop-1280", "browser.console_warning.blocked_aria_hidden"],
        ["browser.console.warning", "desktop-1280", "browser.console_warning.raw_rpc_error_leak"],
      ]);

      // Context lines include adjacent browser messages with `>>>` marker.
      const formatted = formatLogViolations(violations);
      expect(formatted).toContain("desktop-1280");
      expect(formatted).toContain(">>> 3 | [desktop-1280] [pageerror] Uncaught TypeError: boom");
      expect(formatted).toContain("Blocked aria-hidden");

      expect(() => collector.assertClean()).toThrow(/E2E log gate failed with 4 violations/);
    });

    it("supports explicit allowlists for browser errors and warnings", () => {
      const collector = createBrowserLogCollector({
        allowErrorList: [{ id: "expected-404", pattern: /favicon\.ico/, reason: "No favicon in test UI" }],
        allowWarningList: [{ id: "known-aria", pattern: /Blocked aria-hidden/, reason: "Tracked in #999", issue: "#999" }],
      });
      const mock = fakePage();
      collector.attachPage(mock.page, "mobile-393");

      mock.emitConsole("error", "Failed to load resource: /favicon.ico 404");
      mock.emitConsole("warning", "Blocked aria-hidden on an element");
      expect(collector.getViolations()).toEqual([]);
      expect(() => collector.assertClean()).not.toThrow();
    });
  });
});
