import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HOOK_EVENT_MAX_FUTURE_SKEW_MS,
  HOOK_EVENT_TTL_MS,
  MAX_HOOK_EVENT_FILE_BYTES,
  readValidatedHookEvents,
} from "../server/backend/hook-events.js";
import { buildDiagnostics } from "../server/diagnostics.js";
import { resetLogRateLimitsForTests } from "../server/log.js";
import { observability, ObservabilityStore } from "../server/observability.js";
import { auditPluginLogs, type PluginLogEntryLike } from "./support/e2e-log-gate.js";

const SESSION_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SESSION_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const BASE_NOW_MS = 1_770_000_000_000;
const PROC_START_MS = BASE_NOW_MS - 60_000;

const CANARIES = {
  toolInput: `CANARY_HOOK_TOOLINPUT_ALPHA_${"001_".repeat(4)}`,
  prompt: `CANARY_HOOK_PROMPT_CHARLIE_${"003_".repeat(4)}`,
  sessionId: "11111111-2222-4333-8444-555555555555",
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

let dir: string;
const prevDebug = process.env.PASEO_MUX_DEBUG;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "obs-hook-status-"));
  resetLogRateLimitsForTests();
  observability.reset();
});

afterEach(async () => {
  if (prevDebug === undefined) delete process.env.PASEO_MUX_DEBUG;
  else process.env.PASEO_MUX_DEBUG = prevDebug;
  vi.restoreAllMocks();
  resetLogRateLimitsForTests();
  observability.reset();
  await rm(dir, { recursive: true, force: true });
});

describe("observability: hook event validation rejections and rate-limiting (#304)", () => {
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

    const read = (from: string) =>
      readValidatedHookEvents({
        eventsDir: from,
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

    // Run 5 repeated polls (with pruneStaleFiles: false) to verify strict 1/min rate-limiting per pane+reason
    for (let i = 0; i < 5; i++) {
      expect(await read(eventsDir)).toEqual([]);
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
    expect(await read(notADir)).toEqual([]);
    expect(logs.stdout.some((l) => l.includes("event=hook_events_dir_read_failed") && l.includes("errorCode=ENOTDIR"))).toBe(true);

    const beforeReadFailed = observability.snapshot()?.hookStatus?.validationRejections?.read_failed ?? 0;
    expect(await read(join(dir, "does-not-exist-dir"))).toEqual([]);
    expect(observability.snapshot()?.hookStatus?.validationRejections?.read_failed).toBe(beforeReadFailed);

    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...logs.entries])).toEqual([]);
  });
});

describe("observability: hookStatus diagnostics allowlist & privacy canaries (#304)", () => {
  it("caps observability.hookStatus.validationRejections at 32 keys", () => {
    const store = new ObservabilityStore();
    for (let i = 0; i < 40; i++) store.recordHookValidationRejection(`rej_reason_${i}`);
    const diag = buildDiagnostics({
      pluginVersion: "0.4.0",
      piEnabled: false,
      backend: { connected: true, version: "1.0.0", error: null },
      companion: { state: "current" },
      observability: store.snapshot(),
      agents: [],
    });
    expect(Object.keys(diag.observability?.hookStatus?.validationRejections ?? {})).toHaveLength(32);
  });

  it("leaks zero canary markers from toolInput, prompt, or sessionId into logs or diagnostics", async () => {
    process.env.PASEO_MUX_DEBUG = "hook-status";
    const logs = captureConsole();
    const eventsDir = join(dir, "priv-events");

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

    const events = await readValidatedHookEvents({
      eventsDir,
      filePrefix: "pane-7",
      idField: "paneId",
      expectedId: "%7",
      expectedAgent: "claude",
      expectedSessionId: CANARIES.sessionId,
      livePids: new Set([4200]),
      isLocal: true,
      readProcessStartTimeMs: async () => PROC_START_MS,
      now: () => BASE_NOW_MS,
      pruneStaleFiles: false,
      paneId: "tmux:%7",
    });
    expect(events.map((ev) => ev.event)).toEqual(["PermissionRequest"]);

    const diag = buildDiagnostics({
      pluginVersion: "0.4.0",
      piEnabled: false,
      backend: { connected: true, version: "1.0.0", error: null },
      companion: { state: "current" },
      observability: observability.snapshot(),
      agents: [],
    });

    const allLogs = logs.allText();
    const diagJson = JSON.stringify(diag);
    expect(allLogs).toContain("event=hook_event_rejected");

    for (const marker of Object.values(CANARIES)) {
      expect(allLogs).not.toContain(marker);
      expect(diagJson).not.toContain(marker);
    }

    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...logs.entries])).toEqual([]);
  });
});
