import { chmod, mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { BoundSessions } from "../server/bound-sessions.js";
import { buildDiagnostics } from "../server/diagnostics.js";
import { FileTail } from "../server/file-tail.js";
import { clearClaudeProjectScanCache, resolveClaudeSessionFile } from "../server/harness/claude/paths.js";
import { clearCodexRolloutPathCache, findCodexRolloutFile } from "../server/harness/codex/paths.js";
import { openJsonlTranscript, parseJsonlRecords } from "../server/harness/jsonl-tail.js";
import { MAX_PI_TRANSCRIPT_BYTES, piAgentDir, resolvePiSession } from "../server/harness/pi/session-path.js";
import { openPiTranscript } from "../server/harness/pi/transcript-reader.js";
import { hashShort, resetLogRateLimitsForTests } from "../server/log.js";
import { observability } from "../server/observability.js";
import type { ManagementContext } from "../server/rpc-context.js";
import { registerChatReadyRpc } from "../server/rpc-reconnect.js";
import { MuxHarnessSession } from "../server/session.js";
import { BIND_HISTORY_FALLBACK_MS } from "../server/session-types.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { auditPluginLogs, type PluginLogEntryLike } from "./support/e2e-log-gate.js";

const CANARIES = {
  jsonl: "CANARY_MALFORMED_JSONL_ALPHA_001",
  symlinkPath: "CANARY_SYMLINK_PATH_BRAVO_002",
  errorMsg: "CANARY_ERR_MESSAGE_CHARLIE_003",
} as const;

const CANARY_LIST = Object.values(CANARIES);

const tempDirs: string[] = [];

async function makeTempDir(prefix = "obs-transcript-"): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

interface CapturedLogs {
  stdout: string[];
  stderr: string[];
  all: string[];
  toPluginLogEntries(): PluginLogEntryLike[];
}

function spyConsoleLogs(): CapturedLogs {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const all: string[] = [];
  const push = (stream: "stdout" | "stderr", args: unknown[]) => {
    const line = args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" ");
    if (stream === "stdout") stdout.push(line);
    else stderr.push(line);
    all.push(line);
  };
  vi.spyOn(console, "log").mockImplementation((...args) => push("stdout", args));
  vi.spyOn(console, "info").mockImplementation((...args) => push("stdout", args));
  vi.spyOn(console, "warn").mockImplementation((...args) => push("stdout", args));
  vi.spyOn(console, "debug").mockImplementation((...args) => push("stdout", args));
  vi.spyOn(console, "error").mockImplementation((...args) => push("stderr", args));
  return {
    stdout,
    stderr,
    all,
    toPluginLogEntries() {
      const entries: PluginLogEntryLike[] = [
        { sequence: 1, stream: "stdout", message: "[paseo] Plugin ready" },
      ];
      let seq = 2;
      for (const line of stdout) entries.push({ sequence: seq++, stream: "stdout", message: line });
      for (const line of stderr) entries.push({ sequence: seq++, stream: "stderr", message: line });
      return entries;
    },
  };
}

function assertNoCanaries(haystack: string): void {
  for (const canary of CANARY_LIST) {
    expect(haystack).not.toContain(canary);
  }
}

function fakeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "term-obs-1",
    name: "fake-agent",
    agent: FAKE_HARNESS_ID,
    title: "Fake Agent",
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
    pane_id: "pane-obs-1",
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

const baseConfig: ProviderSessionConfig = {
  cwd: "/work",
  env: {},
  mcpServers: {},
  settings: {},
  persist: true,
};

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetLogRateLimitsForTests();
  observability.reset();
  clearClaudeProjectScanCache();
  clearCodexRolloutPathCache();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("observability Area 5: transcript reading, scan caps, and bind history fallback (#304)", () => {
  it("FileTail logs transcript_unusable and increments counters once per unsafe / oversized transition", async () => {
    const logs = spyConsoleLogs();
    const dir = await makeTempDir();

    // 1. Unsafe symlink path containing canary segment — must never leak path, only fileHash.
    const realTarget = join(dir, "target.jsonl");
    await writeFile(realTarget, '{"ok":true}\n', "utf8");
    const linkPath = join(dir, `${CANARIES.symlinkPath}.jsonl`);
    await symlink(realTarget, linkPath);

    const unsafeTail = new FileTail(linkPath);
    try {
      const r1 = await unsafeTail.read();
      const r2 = await unsafeTail.read();
      expect(r1.unusable).toBe("unsafe");
      expect(r2.unusable).toBe("unsafe");
      expect(observability.snapshot()?.transcript?.unusableUnsafe).toBe(1);
      const unsafeLogs = logs.stdout.filter((l) => l.includes("event=transcript_unusable") && l.includes("reason=unsafe"));
      expect(unsafeLogs).toHaveLength(1);
      expect(unsafeLogs[0]).toContain("[paseo-mux:transcript]");
      expect(unsafeLogs[0]).toContain("level=warn");
      expect(unsafeLogs[0]).toContain("cause=not_regular_file");
      expect(unsafeLogs[0]).toContain(`fileHash=${hashShort(linkPath)}`);
    } finally {
      unsafeTail.close();
    }

    // 2. Oversized by maxLineBytes — sticky appends must NOT double-count or double-log.
    const longLinePath = join(dir, "long-line.jsonl");
    await writeFile(longLinePath, `${"x".repeat(120)}\n`, "utf8");
    const lineTail = new FileTail(longLinePath, { maxLineBytes: 64 });
    try {
      const r1 = await lineTail.read();
      expect(r1.unusable).toBe("oversized");
      expect(observability.snapshot()?.transcript?.unusableOversized).toBe(1);
      // Repeated poll without change and append while already oversized: still 1.
      await lineTail.read();
      await writeFile(longLinePath, `${"x".repeat(120)}\n{"more":true}\n`, "utf8");
      const r2 = await lineTail.read();
      expect(r2.unusable).toBe("oversized");
      expect(observability.snapshot()?.transcript?.unusableOversized).toBe(1);
      const lineLogs = logs.stdout.filter((l) => l.includes("event=transcript_unusable") && l.includes("cause=max_line_bytes"));
      expect(lineLogs).toHaveLength(1);
      expect(lineLogs[0]).toContain("reason=oversized");
      expect(lineLogs[0]).toContain(`fileHash=${hashShort(longLinePath)}`);
    } finally {
      lineTail.close();
    }

    // 3. Oversized by maxBytes.
    const bigFilePath = join(dir, "big-file.jsonl");
    await writeFile(bigFilePath, `${"a".repeat(200)}\n`, "utf8");
    const bytesTail = new FileTail(bigFilePath, { maxBytes: 100 });
    try {
      const r1 = await bytesTail.read();
      const r2 = await bytesTail.read();
      expect(r1.unusable).toBe("oversized");
      expect(r2.unusable).toBe("oversized");
      expect(observability.snapshot()?.transcript?.unusableOversized).toBe(2);
      const bytesLogs = logs.stdout.filter((l) => l.includes("event=transcript_unusable") && l.includes("cause=max_bytes"));
      expect(bytesLogs).toHaveLength(1);
      expect(bytesLogs[0]).toContain("bytes=201");
    } finally {
      bytesTail.close();
    }

    // 4. Read error (EACCES on open) logs transcript_read_failed without leaking path or err.message.
    if (process.getuid?.() !== 0) {
      const noAccessPath = join(dir, `no-access-${CANARIES.symlinkPath}.jsonl`);
      await writeFile(noAccessPath, '{"ok":true}\n', "utf8");
      await chmod(noAccessPath, 0o000);
      const errTail = new FileTail(noAccessPath);
      try {
        await expect(errTail.read()).rejects.toThrow();
        const readErrLogs = logs.stdout.filter((l) => l.includes("event=transcript_read_failed"));
        expect(readErrLogs).toHaveLength(1);
        expect(readErrLogs[0]).toContain("[paseo-mux:transcript]");
        expect(readErrLogs[0]).toContain("level=warn");
        expect(readErrLogs[0]).toContain("phase=open");
        expect(readErrLogs[0]).toContain("errno=EACCES");
        expect(readErrLogs[0]).toContain(`fileHash=${hashShort(noAccessPath)}`);
      } finally {
        errTail.close();
        await chmod(noAccessPath, 0o600);
      }
    }

    assertNoCanaries(logs.all.join("\n"));
    expect(auditPluginLogs(logs.toPluginLogEntries())).toEqual([]);
  });

  it("openPiTranscript logs transcript_unusable and increments counters once per unsafe / oversized transition", async () => {
    const logs = spyConsoleLogs();
    const dir = await makeTempDir();
    const header = `${JSON.stringify({ type: "session", version: 3, id: "pi-reader-obs", timestamp: "2026-12-13T00:00:00.000Z", cwd: dir })}\n`;

    // 1. Unsafe symlink path containing canary.
    const realFile = join(dir, "real-pi.jsonl");
    await writeFile(realFile, header, "utf8");
    const linkPath = join(dir, `pi-reader-${CANARIES.symlinkPath}.jsonl`);
    await symlink(realFile, linkPath);
    const unsafeReader = openPiTranscript({ path: linkPath, nativeSessionKey: "pi-reader-obs" });
    try {
      const s1 = await unsafeReader.snapshot();
      const s2 = await unsafeReader.snapshot();
      expect(s1.unreadable).toBe("unsafe");
      expect(s2.unreadable).toBe("unsafe");
      expect(observability.snapshot()?.transcript?.unusableUnsafe).toBe(1);
      const unsafeLogs = logs.stdout.filter(
        (l) => l.includes("event=transcript_unusable") && l.includes("adapter=pi") && l.includes("reason=unsafe"),
      );
      expect(unsafeLogs).toHaveLength(1);
      expect(unsafeLogs[0]).toContain("cause=unsafe_path");
      expect(unsafeLogs[0]).toContain(`fileHash=${hashShort(linkPath)}`);
    } finally {
      unsafeReader.close();
    }

    // 2. Oversized Pi transcript (> MAX_PI_TRANSCRIPT_BYTES) counted once across repeated reads.
    const bigPath = join(dir, "big-pi.jsonl");
    await writeFile(bigPath, header, "utf8");
    await truncate(bigPath, MAX_PI_TRANSCRIPT_BYTES + 1);
    const bigReader = openPiTranscript({ path: bigPath, nativeSessionKey: "pi-reader-big" });
    try {
      const s1 = await bigReader.snapshot();
      const s2 = await bigReader.snapshot();
      expect(s1.unreadable).toBe("oversized");
      expect(s2.unreadable).toBe("oversized");
      expect(observability.snapshot()?.transcript?.unusableOversized).toBe(1);
      const bigLogs = logs.stdout.filter(
        (l) => l.includes("event=transcript_unusable") && l.includes("adapter=pi") && l.includes("reason=oversized"),
      );
      expect(bigLogs).toHaveLength(1);
      expect(bigLogs[0]).toContain("cause=max_bytes");
      expect(bigLogs[0]).toContain(`fileHash=${hashShort(bigPath)}`);
    } finally {
      bigReader.close();
      await rm(bigPath);
    }

    assertNoCanaries(logs.all.join("\n"));
    expect(auditPluginLogs(logs.toPluginLogEntries())).toEqual([]);
  });

  it("parseJsonlRecords logs count and increments parseErrors without leaking malformed line content, and discoverTimer logs non-ENOENT failures", async () => {
    const logs = spyConsoleLogs();

    const parsed = parseJsonlRecords([
      '{"ok":1}',
      `{not-valid-json ${CANARIES.jsonl}`,
      `truncated:${CANARIES.jsonl}`,
      '{"ok":2}',
    ]);
    expect(parsed).toHaveLength(2);
    expect(observability.snapshot()?.transcript?.parseErrors).toBe(2);

    const parseLogs = logs.stdout.filter((l) => l.includes("event=transcript_jsonl_parse_errors"));
    expect(parseLogs).toHaveLength(1);
    expect(parseLogs[0]).toContain("[paseo-mux:transcript]");
    expect(parseLogs[0]).toContain("level=warn");
    expect(parseLogs[0]).toContain("count=2");

    // openJsonlTranscript discoverTimer catch: ignores ENOENT, logs non-ENOENT error code without err.message.
    vi.useFakeTimers();
    let attempt = 0;
    const reader = openJsonlTranscript({
      pollMs: 50,
      resolvePath: async () => {
        attempt++;
        if (attempt === 1) {
          throw Object.assign(new Error(CANARIES.errorMsg), { code: "ENOENT" });
        }
        throw Object.assign(new Error(CANARIES.errorMsg), { code: "EACCES" });
      },
      parseSnapshot: () => ({ items: [], timestamps: {}, chainHead: null, chainIds: [], turnState: "idle" }),
    });
    const unsub = reader.subscribe(() => {});
    try {
      await vi.advanceTimersByTimeAsync(50);
      expect(logs.stdout.filter((l) => l.includes("event=transcript_discover_failed"))).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(50);
      const discoverLogs = logs.stdout.filter((l) => l.includes("event=transcript_discover_failed"));
      expect(discoverLogs).toHaveLength(1);
      expect(discoverLogs[0]).toContain("level=warn");
      expect(discoverLogs[0]).toContain("errno=EACCES");
    } finally {
      unsub();
      reader.close();
      vi.useRealTimers();
    }

    assertNoCanaries(logs.all.join("\n"));
    expect(auditPluginLogs(logs.toPluginLogEntries())).toEqual([]);
  });

  it("logs transcript_scan_budget_hit and increments scanBudgetHits for Claude, Codex, and Pi, plus Pi unsafe/oversized/duplicate errors", async () => {
    const logs = spyConsoleLogs();
    const dir = await makeTempDir();

    // 1. Claude scan budget hit (> MAX_PROJECT_SCAN = 2048 entries under projects/).
    const claudeHome = join(dir, "claude-home");
    const claudeProjects = join(claudeHome, ".claude", "projects");
    await mkdir(claudeProjects, { recursive: true });
    // Creating 2050 small files triggers `++scanned > MAX_PROJECT_SCAN` (checked before isDirectory).
    for (let batch = 0; batch < 21; batch++) {
      await Promise.all(
        Array.from({ length: 100 }, (_, j) =>
          writeFile(join(claudeProjects, `p-${batch}-${j}`), "", "utf8"),
        ),
      );
    }
    const claudeResult = await resolveClaudeSessionFile(
      { kind: "id", value: "11111111-2222-3333-4444-555555555555" },
      { cwd: "/nonexistent/cwd", home: claudeHome, env: {} },
    );
    expect(claudeResult).toBeNull();
    expect(observability.snapshot()?.transcript?.scanBudgetHits).toBe(1);
    expect(
      logs.stdout.some(
        (l) => l.includes("event=transcript_scan_budget_hit") && l.includes("adapter=claude") && l.includes("limit=2048"),
      ),
    ).toBe(true);

    // 2. Codex scan budget hit (> MAX_SCANNED_DIRS = 400 date dirs).
    const codexRoot = join(dir, "codex-home");
    // 14 months x 30 days = 420 day dirs (> 400).
    const dayPaths: string[] = [];
    for (const year of ["2026", "2025"]) {
      const monthCount = year === "2026" ? 12 : 2;
      for (let m = 1; m <= monthCount; m++) {
        const mm = String(m).padStart(2, "0");
        for (let d = 1; d <= 30; d++) {
          dayPaths.push(join(codexRoot, "sessions", year, mm, String(d).padStart(2, "0")));
        }
      }
    }
    for (let i = 0; i < dayPaths.length; i += 50) {
      await Promise.all(dayPaths.slice(i, i + 50).map((p) => mkdir(p, { recursive: true })));
    }
    const codexResult = await findCodexRolloutFile("01a236f5-d757-7942-b0d8-da27ca53d755", {
      home: codexRoot,
      env: { CODEX_HOME: codexRoot },
    });
    expect(codexResult).toBeNull();
    expect(observability.snapshot()?.transcript?.scanBudgetHits).toBe(2);
    expect(
      logs.stdout.some(
        (l) => l.includes("event=transcript_scan_budget_hit") && l.includes("adapter=codex") && l.includes("limit=400"),
      ),
    ).toBe(true);

    // 3. Pi: unsafe path (symlink with canary), unsafe session root, oversized, duplicate session ID, and scan budget hit.
    const piHome = join(dir, "pi-home");
    const piCwd = join(dir, "pi-work");
    const piDir = join(piHome, "sessions-custom");
    await mkdir(piCwd, { recursive: true });
    await mkdir(piDir, { recursive: true });
    const piCtx = { cwd: piCwd, home: piHome, env: {}, argv: ["--session-dir", piDir] };
    const piHeader = `${JSON.stringify({ type: "session", version: 3, id: "pi-sess-id-1", timestamp: "2026-12-13T00:00:00.000Z", cwd: piCwd })}\n`;
    const piRealFile = join(piDir, "real.jsonl");
    await writeFile(piRealFile, piHeader, "utf8");

    // 3a. Unsafe file path (symlink containing canary).
    const piSymlink = join(piDir, `${CANARIES.symlinkPath}.jsonl`);
    await symlink(piRealFile, piSymlink);
    expect(await resolvePiSession({ kind: "path", value: piSymlink, source: "tmux:pi", agent: "pi" }, piCtx)).toBeNull();
    expect(observability.snapshot()?.transcript?.unusableUnsafe).toBe(1);
    expect(
      logs.stdout.some(
        (l) => l.includes("event=transcript_path_unsafe") && l.includes("adapter=pi") && l.includes("reason=unsafe_file_path"),
      ),
    ).toBe(true);

    // 3b. Unsafe session root (symlinked session dir).
    const piSymlinkDir = join(piHome, `root-${CANARIES.symlinkPath}`);
    await symlink(piDir, piSymlinkDir);
    expect(
      await resolvePiSession(
        { kind: "id", value: "pi-sess-id-1", source: "tmux:pi", agent: "pi" },
        { cwd: piCwd, home: piHome, env: {}, argv: ["--session-dir", piSymlinkDir] },
      ),
    ).toBeNull();
    expect(observability.snapshot()?.transcript?.unusableUnsafe).toBe(2);
    expect(
      logs.stdout.some(
        (l) => l.includes("event=transcript_path_unsafe") && l.includes("adapter=pi") && l.includes("reason=unsafe_session_root"),
      ),
    ).toBe(true);

    // 3c. Oversized Pi transcript.
    const piBig = join(piDir, "oversized.jsonl");
    await writeFile(piBig, piHeader, "utf8");
    await truncate(piBig, MAX_PI_TRANSCRIPT_BYTES + 1);
    expect(await resolvePiSession({ kind: "path", value: piBig, source: "tmux:pi", agent: "pi" }, piCtx)).toBeNull();
    expect(observability.snapshot()?.transcript?.unusableOversized).toBe(1);
    expect(logs.stdout.some((l) => l.includes("event=transcript_oversized") && l.includes("adapter=pi"))).toBe(true);
    await rm(piBig);

    // 3d. Duplicate session ID.
    const piDup = join(piDir, "dup.jsonl");
    await writeFile(piDup, piHeader, "utf8");
    expect(await resolvePiSession({ kind: "id", value: "pi-sess-id-1", source: "tmux:pi", agent: "pi" }, piCtx)).toBeNull();
    expect(
      logs.stdout.some(
        (l) =>
          l.includes("event=transcript_resolve_failed") &&
          l.includes("adapter=pi") &&
          l.includes("reason=duplicate_session_id"),
      ),
    ).toBe(true);
    await rm(piDup);

    // 3e. Pi scan budget hit (max_ms via performance.now spy).
    await mkdir(join(piAgentDir(piCtx), "sessions"), { recursive: true });
    let perfCall = 0;
    const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => {
      perfCall++;
      return perfCall === 1 ? 1000 : 5000;
    });
    expect(await resolvePiSession({ kind: "id", value: "pi-sess-id-1", source: "tmux:pi", agent: "pi" }, piCtx)).toBeNull();
    perfSpy.mockRestore();
    expect(observability.snapshot()?.transcript?.scanBudgetHits).toBe(3);
    expect(
      logs.stdout.some(
        (l) => l.includes("event=transcript_scan_budget_hit") && l.includes("adapter=pi") && l.includes("reason=max_ms"),
      ),
    ).toBe(true);

    assertNoCanaries(logs.all.join("\n"));
    expect(auditPluginLogs(logs.toPluginLogEntries())).toEqual([]);
  });

  it("attachDeferredReader logs deferred_reader_attach_failed and increments deferredAttachFailures for lazy_ref and pane modes", async () => {
    const logs = spyConsoleLogs();
    const store = new FakeTranscript();

    // 1. lazy_ref mode: open with null sessionRef, then adopt ref whose resolveTranscript throws.
    let currentAgent = fakeAgent({ agent_session: null });
    const lazyAdapter = {
      ...makeFakeAdapter(store),
      sessionRefTiming: "lazy" as const,
      resolveTranscript: async (ref: { kind: "id" | "path"; value: string } | null) => {
        if (!ref) return null;
        throw Object.assign(new Error(CANARIES.errorMsg), { code: "EACCES" });
      },
    };
    const lazySession = new MuxHarnessSession("obs-lazy", bindingOf(currentAgent, lazyAdapter), {
      adapter: lazyAdapter,
      listAgents: async () => [currentAgent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: {
          pane_id: "pane-obs-1",
          foreground_process_group_id: 200,
          tty: "/dev/pts/1",
          foreground_processes: [{ pid: 200, name: "fake" }],
        },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: () => {},
    });
    try {
      await lazySession.open(baseConfig, "replay");
      currentAgent = fakeAgent({
        agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "lazy-1" },
      });
      await lazySession.live.reconcile();
      expect(observability.snapshot()?.transcript?.deferredAttachFailures).toBe(1);
      const lazyLog = logs.stdout.find(
        (l) => l.includes("event=deferred_reader_attach_failed") && l.includes("mode=lazy_ref"),
      );
      expect(lazyLog).toBeDefined();
      expect(lazyLog).toContain("paneId=pane-obs-1");
      expect(lazyLog).toContain("terminalId=term-obs-1");
      expect(lazyLog).toContain(`adapter=${FAKE_HARNESS_ID}`);
      expect(lazyLog).toContain("backendErrorCode=EACCES");
    } finally {
      lazySession.close();
    }

    // 2. pane-bound mode: initial open disconnected, then reconcile validates pane and resolveTranscript throws.
    let listOnline = false;
    const paneAgent = fakeAgent({ terminal_id: "term-obs-pane", pane_id: "pane-obs-2", agent_session: null });
    const paneAdapter = {
      ...makeFakeAdapter(store),
      binding: "pane" as const,
      turnEvidence: "status" as const,
      resolveTranscript: async () => {
        throw Object.assign(new Error(CANARIES.errorMsg), { code: "hc_timeout" });
      },
    };
    const paneSession = new MuxHarnessSession("obs-pane", bindingOf(paneAgent, paneAdapter), {
      adapter: paneAdapter,
      listAgents: async () => {
        if (!listOnline) throw Object.assign(new Error("offline"), { code: "hc_unavailable" });
        return [paneAgent];
      },
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: {
          pane_id: "pane-obs-2",
          foreground_process_group_id: 201,
          tty: "/dev/pts/2",
          foreground_processes: [{ pid: 201, name: "fake" }],
        },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: () => {},
    });
    try {
      await paneSession.open(baseConfig, "replay");
      listOnline = true;
      await paneSession.live.reconcile();
      expect(observability.snapshot()?.transcript?.deferredAttachFailures).toBe(2);
      const paneLog = logs.stdout.find(
        (l) => l.includes("event=deferred_reader_attach_failed") && l.includes("mode=pane"),
      );
      expect(paneLog).toBeDefined();
      expect(paneLog).toContain("paneId=pane-obs-2");
      expect(paneLog).toContain("terminalId=term-obs-pane");
      expect(paneLog).toContain("backendErrorCode=hc_timeout");
    } finally {
      paneSession.close();
    }

    assertNoCanaries(logs.all.join("\n"));
    expect(auditPluginLogs(logs.toPluginLogEntries())).toEqual([]);
  });

  it("distinguishes mux.chat.ready (bind_history_ready) from BIND_HISTORY_FALLBACK_MS fallback flush (bind_history_fallback_flushed)", async () => {
    const logs = spyConsoleLogs();
    const store = new FakeTranscript();
    store.set([
      { id: "u1", kind: "user", text: "hello" },
      { id: "a1", kind: "assistant", text: "world" },
    ]);
    const adapter = makeFakeAdapter(store);

    // 1. mux.chat.ready flushes before fallback timer -> logs bind_history_ready, does NOT increment bindFallbackFlushes.
    const readyAgent = fakeAgent({ terminal_id: "term-ready", pane_id: "pane-ready" });
    const readyEvents: ProviderEvent[] = [];
    const boundSessions = new BoundSessions();
    const readySession = new MuxHarnessSession("obs-bind-ready", bindingOf(readyAgent, adapter), {
      adapter,
      listAgents: async () => [readyAgent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: {
          pane_id: "pane-ready",
          foreground_process_group_id: 300,
          tty: "/dev/pts/3",
          foreground_processes: [{ pid: 300, name: "fake" }],
        },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => readyEvents.push(event),
    });
    boundSessions.add(readySession);

    const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
    registerChatReadyRpc(
      {
        handle: ((contract: { name: string }, handler: (input: unknown) => Promise<unknown>) => {
          handlers.set(contract.name, handler);
        }) as never,
      },
      { deps: { boundSessions } } as unknown as ManagementContext,
    );

    try {
      await readySession.bind(baseConfig, "req-ready");
      expect(readyEvents.filter((e) => e.type === "timeline.item")).toHaveLength(0);
      const res = await handlers.get("mux.chat.ready")!({ terminalId: "term-ready" });
      expect(res).toEqual({ flushed: 1 });
      expect(readyEvents.filter((e) => e.type === "timeline.item")).toHaveLength(2);
      expect(observability.snapshot()?.transcript?.bindFallbackFlushes).toBeUndefined();
      expect(
        logs.stdout.some(
          (l) =>
            l.includes("[paseo-mux:transcript]") &&
            l.includes("level=info") &&
            l.includes("event=bind_history_ready") &&
            l.includes("terminalId=term-ready") &&
            l.includes("flushed=1"),
        ),
      ).toBe(true);
      expect(logs.stdout.some((l) => l.includes("event=bind_history_fallback_flushed"))).toBe(false);
    } finally {
      readySession.close();
    }

    // 2. Client never sends mux.chat.ready -> BIND_HISTORY_FALLBACK_MS fires -> logs bind_history_fallback_flushed & increments bindFallbackFlushes.
    vi.useFakeTimers();
    const fallbackAgent = fakeAgent({ terminal_id: "term-fallback", pane_id: "pane-fallback" });
    const fallbackEvents: ProviderEvent[] = [];
    const fallbackSession = new MuxHarnessSession("obs-bind-fallback", bindingOf(fallbackAgent, adapter), {
      adapter,
      listAgents: async () => [fallbackAgent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: {
          pane_id: "pane-fallback",
          foreground_process_group_id: 301,
          tty: "/dev/pts/4",
          foreground_processes: [{ pid: 301, name: "fake" }],
        },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => fallbackEvents.push(event),
    });

    try {
      await fallbackSession.bind(baseConfig, "req-fallback");
      expect(fallbackEvents.filter((e) => e.type === "timeline.item")).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(BIND_HISTORY_FALLBACK_MS);
      expect(fallbackEvents.filter((e) => e.type === "timeline.item")).toHaveLength(2);
      expect(observability.snapshot()?.transcript?.bindFallbackFlushes).toBe(1);
      const fallbackLog = logs.stdout.find((l) => l.includes("event=bind_history_fallback_flushed"));
      expect(fallbackLog).toBeDefined();
      expect(fallbackLog).toContain("[paseo-mux:transcript]");
      expect(fallbackLog).toContain("level=warn");
      expect(fallbackLog).toContain("paneId=pane-fallback");
      expect(fallbackLog).toContain("terminalId=term-fallback");
      expect(fallbackLog).toContain(`adapter=${FAKE_HARNESS_ID}`);
      expect(fallbackLog).toContain(`delayMs=${BIND_HISTORY_FALLBACK_MS}`);
    } finally {
      fallbackSession.close();
      vi.useRealTimers();
    }

    const diag = buildDiagnostics({
      pluginVersion: "0.4.0",
      piEnabled: false,
      backend: { connected: true, version: "1.0.0", error: null },
      companion: { state: "current" },
      agents: [],
      observability: observability.snapshot(),
    });
    expect(diag.observability?.transcript?.bindFallbackFlushes).toBe(1);
    assertNoCanaries(logs.all.join("\n"));
    assertNoCanaries(JSON.stringify(diag));
    expect(auditPluginLogs(logs.toPluginLogEntries())).toEqual([]);
  });
});
