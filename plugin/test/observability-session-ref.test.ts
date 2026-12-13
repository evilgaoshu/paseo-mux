import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentProbeTable } from "../server/backend/agent-probes.js";
import { MAX_HOOK_FILE_BYTES, readHookSessionRecord } from "../server/backend/hook-store.js";
import type { AgentSessionInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import {
  clearSessionRefLayerCacheForTests,
  resolveDiagnosticsSessionRefLayer,
  resolveLayeredSessionRef,
} from "../server/backend/session-ref.js";
import { buildDiagnostics } from "../server/diagnostics.js";
import { execLsofDarwin } from "../server/harness/agy/paths.js";
import { readClaudePidSessionId } from "../server/harness/claude/paths.js";
import { listOpenFilesDarwin } from "../server/harness/codex/paths.js";
import { COMPANION_SHA256 } from "../server/harness/pi/companion-hash.js";
import { discoverPiSessionRef, type PiInputDeps } from "../server/harness/pi/input.js";
import { readHcPersistedResumeState } from "../server/herdr-core/session-resolve.js";
import { resetLogRateLimitsForTests } from "../server/log.js";
import { observability } from "../server/observability.js";
import { resolveBlockSessionRef } from "../server/rex/block-session-ref.js";
import { RexBlockRegistry, type RexCoreConfig, type RexTransport } from "../server/rex/core.js";
import { readTmuxSessionHook } from "../server/tmux/hooks.js";
import { muxDiagnosticsRpc, diagnosticsSchema, type Diagnostics } from "../shared/rpc.js";
import { FakeBackend } from "./fake-backend.js";
import { auditPluginLogs, type PluginLogEntryLike } from "./support/e2e-log-gate.js";
import { registerSocketRpcs } from "./support/socket-backend.js";

const CANARIES = {
  argv: "CANARY_ARGV_ALPHA_001",
  hookValue: "CANARY_HOOK_BRAVO_002",
  companionInstance: `CANARY_COMPANION_CHARLIE_${"003_".repeat(4)}`,
  errorMessage: "CANARY_ERROR_DELTA_004",
  filePath: "CANARY_PATH_ECHO_005",
} as const;

const ALL_CANARIES = Object.values(CANARIES);

function auditCaptured(entries: readonly PluginLogEntryLike[]) {
  return auditPluginLogs([{ stream: "stdout", message: "Plugin ready" }, ...entries]);
}

function assertNoCanaries(haystack: string): void {
  for (const canary of ALL_CANARIES) {
    expect(haystack).not.toContain(canary);
  }
}

function makeProc(overrides: Partial<PaneProcessInfo> = {}): PaneProcessInfo {
  return {
    pane_id: "tmux:%1",
    shell_pid: 100,
    foreground_process_group_id: 200,
    tty: "/dev/ttys001",
    foreground_processes: [{ pid: 200, name: "claude" }],
    ...overrides,
  };
}

async function startMockPiCompanionSocket(
  socketBase: string,
  pid: number,
  buildReply: (req: Record<string, unknown>) => Record<string, unknown> | string,
): Promise<{ close: () => Promise<void>; socketPath: string }> {
  const dir = join(socketBase, `pi-input-${pid}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const socketPath = join(dir, "sock");
  const server = net.createServer((conn) => {
    conn.setEncoding("utf8");
    let buf = "";
    conn.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
      const reply = buildReply(req);
      const line = typeof reply === "string" ? reply : `${JSON.stringify(reply)}\n`;
      conn.end(line);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  await chmod(socketPath, 0o600);
  return {
    socketPath,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

let tempDirs: string[] = [];
let capturedLogs: PluginLogEntryLike[] = [];
const prevDebugEnv = process.env.PASEO_MUX_DEBUG;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  tempDirs = [];
  capturedLogs = [];
  resetLogRateLimitsForTests();
  observability.reset();
  clearSessionRefLayerCacheForTests();
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    capturedLogs.push({ stream: "stdout", message: args.map(String).join(" ") });
  });
  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    capturedLogs.push({ stream: "stdout", message: args.map(String).join(" ") });
  });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    capturedLogs.push({ stream: "stderr", message: args.map(String).join(" ") });
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (prevDebugEnv === undefined) delete process.env.PASEO_MUX_DEBUG;
  else process.env.PASEO_MUX_DEBUG = prevDebugEnv;
  resetLogRateLimitsForTests();
  observability.reset();
  clearSessionRefLayerCacheForTests();
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("session-ref resolution observability (#304 Area 3)", () => {
  it("tracks all 6 layers, live-resume suppression, unresolved misses, diagnostics layer attribution, and rate limiting", async () => {
    process.env.PASEO_MUX_DEBUG = "session-ref";

    const piProbe = createAgentProbeTable([
      {
        kind: "pi",
        isProcess: () => true,
        readPidSessionRef: async () => ({ kind: "path", value: `/tmp/${CANARIES.filePath}/session.jsonl` }),
      },
    ]);
    const claudeProbe = createAgentProbeTable([
      {
        kind: "claude",
        isProcess: () => true,
        readPidSessionId: async () => "claude-pid-1234",
      },
    ]);

    // Layer 1: hook
    const r1 = await resolveLayeredSessionRef({
      paneId: "tmux:%1",
      agentKind: "claude",
      argvSourcePrefix: "tmux",
      isLocal: true,
      readHook: async () => ({ source: "tmux:claude", agent: "claude", kind: "id", value: "hook-sess-1" }),
    });
    expect(r1?.value).toBe("hook-sess-1");
    expect(resolveDiagnosticsSessionRefLayer("tmux:%1", r1)).toBe("hook");

    // Layer 2: pidRef
    const r2 = await resolveLayeredSessionRef({
      paneId: "hc:t2",
      agentKind: "pi",
      argvSourcePrefix: "hc",
      pidSourcePrefix: "herdr-core",
      isLocal: true,
      pid: 222,
      probes: piProbe,
    });
    expect(r2?.kind).toBe("path");
    expect(resolveDiagnosticsSessionRefLayer("hc:t2", r2)).toBe("pidRef");

    // Layer 3: liveResume
    const r3 = await resolveLayeredSessionRef({
      paneId: "rex:block:b3",
      agentKind: "codex",
      argvSourcePrefix: "rex",
      isLocal: true,
      readLiveResume: async () => ({
        kind: "ref",
        info: { source: "rex:resume:codex", agent: "codex", kind: "id", value: "live-sess-3" },
      }),
    });
    expect(r3?.value).toBe("live-sess-3");
    expect(resolveDiagnosticsSessionRefLayer("rex:block:b3", r3)).toBe("liveResume");

    // Layer 4: argv (with canary in non-session flag to verify privacy!)
    const r4 = await resolveLayeredSessionRef({
      paneId: "tmux:%4",
      agentKind: "claude",
      argvSourcePrefix: "tmux",
      isLocal: true,
      foregroundArgv: ["claude", "--prompt", CANARIES.argv, "--resume", "argv-sess-4"],
    });
    expect(r4?.value).toBe("argv-sess-4");
    expect(resolveDiagnosticsSessionRefLayer("tmux:%4", r4)).toBe("argv");

    // Layer 5: pidId
    const r5 = await resolveLayeredSessionRef({
      paneId: "tmux:%5",
      agentKind: "claude",
      argvSourcePrefix: "tmux",
      isLocal: true,
      pid: 555,
      probes: claudeProbe,
    });
    expect(r5?.value).toBe("claude-pid-1234");
    expect(resolveDiagnosticsSessionRefLayer("tmux:%5", r5)).toBe("pidId");

    // Layer 6: fallback
    const r6 = await resolveLayeredSessionRef({
      paneId: "hc:t6",
      agentKind: "claude",
      argvSourcePrefix: "hc",
      isLocal: true,
      readFallback: async () => ({ source: "hc:claude", agent: "claude", kind: "id", value: "fallback-sess-6" }),
    });
    expect(r6?.value).toBe("fallback-sess-6");
    expect(resolveDiagnosticsSessionRefLayer("hc:t6", r6)).toBe("fallback");

    const emptyProbes = createAgentProbeTable([]);

    // Layer 3 cleared -> suppresses argv -> falls through to unresolved
    const rCleared = await resolveLayeredSessionRef({
      paneId: "hc:t7",
      agentKind: "codex",
      argvSourcePrefix: "hc",
      isLocal: true,
      readLiveResume: async () => ({ kind: "cleared" }),
      foregroundArgv: ["codex", "resume", "stale-id-777", "--prompt", CANARIES.argv],
      pid: 707,
      probes: emptyProbes,
    });
    expect(rCleared).toBeNull();
    expect(resolveDiagnosticsSessionRefLayer("hc:t7", null)).toBeNull();

    // Layer 3 ambiguous -> returns null immediately without double-counting unresolved
    const rAmbig = await resolveLayeredSessionRef({
      paneId: "hc:t8",
      agentKind: "codex",
      argvSourcePrefix: "hc",
      isLocal: true,
      readLiveResume: async () => ({ kind: "ambiguous" }),
      foregroundArgv: ["codex", "resume", "ignored-id-888"],
      probes: emptyProbes,
    });
    expect(rAmbig).toBeNull();

    // Rate limiting check: poll unresolved 6 times on the same pane -> max 3 log lines emitted
    for (let i = 0; i < 6; i++) {
      await resolveLayeredSessionRef({
        paneId: "tmux:%99",
        agentKind: "claude",
        argvSourcePrefix: "tmux",
        isLocal: true,
        pid: 999,
        probes: emptyProbes,
      });
    }

    const snap = observability.snapshot();
    expect(snap?.sessionRef).toEqual({
      resolvedByLayer: {
        hook: 1,
        pidRef: 1,
        liveResume: 1,
        argv: 1,
        pidId: 1,
        fallback: 1,
      },
      misses: {
        osc_cleared: 1,
        osc_ambiguous: 1,
        unresolved: 7,
      },
    });

    const lines = capturedLogs.map((entry) => entry.message);
    expect(lines.some((l) => l.includes("event=session_ref_resolved") && l.includes("layer=hook"))).toBe(true);
    expect(lines.some((l) => l.includes("event=session_ref_resolved") && l.includes("layer=pidRef") && l.includes("refKind=path"))).toBe(true);
    expect(lines.some((l) => l.includes("event=session_ref_resolved") && l.includes("layer=liveResume"))).toBe(true);
    expect(lines.some((l) => l.includes("event=session_ref_resolved") && l.includes("layer=argv"))).toBe(true);
    expect(lines.some((l) => l.includes("event=session_ref_resolved") && l.includes("layer=pidId"))).toBe(true);
    expect(lines.some((l) => l.includes("event=session_ref_resolved") && l.includes("layer=fallback"))).toBe(true);
    expect(lines.some((l) => l.includes("level=info event=session_ref_live_resume_suppressed") && l.includes("reason=osc_cleared"))).toBe(true);
    expect(lines.some((l) => l.includes("level=info event=session_ref_live_resume_suppressed") && l.includes("reason=osc_ambiguous"))).toBe(true);

    const unresolvedPane99Lines = lines.filter(
      (l) => l.includes("event=session_ref_unresolved") && l.includes("paneId=tmux:%99"),
    );
    expect(unresolvedPane99Lines).toHaveLength(3);

    assertNoCanaries(lines.join("\n"));
    expect(auditCaptured(capturedLogs)).toEqual([]);
  });

  it("logs and counts readHookSessionRecord rejections while keeping ENOENT silent", async () => {
    const dir = await makeTempDir("hook-obs-");

    // 1. Missing file (ENOENT) -> completely quiet, 0 logs, 0 misses
    const missing = await readHookSessionRecord({
      filePath: join(dir, "pane-missing.json"),
      idField: "paneId",
      expectedId: "%1",
      sourcePrefix: "tmux",
      expectedAgent: "claude",
    });
    expect(missing).toBeNull();
    expect(capturedLogs).toHaveLength(0);
    expect(observability.snapshot()).toBeUndefined();

    // 2. Symlink -> hook_unsafe_or_oversized
    const targetFile = join(dir, `${CANARIES.filePath}-real.json`);
    await writeFile(targetFile, JSON.stringify({ paneId: "%2", agent: "claude", kind: "id", value: CANARIES.hookValue }));
    const linkFile = join(dir, "pane-link.json");
    await symlink(targetFile, linkFile);
    expect(
      await readHookSessionRecord({
        filePath: linkFile,
        idField: "paneId",
        expectedId: "%2",
        sourcePrefix: "tmux",
        expectedAgent: "claude",
      }),
    ).toBeNull();

    // 3. Oversized (>64 KiB) -> hook_unsafe_or_oversized
    const bigFile = join(dir, "pane-big.json");
    await writeFile(bigFile, "x".repeat(MAX_HOOK_FILE_BYTES + 16));
    expect(
      await readHookSessionRecord({
        filePath: bigFile,
        idField: "paneId",
        expectedId: "%3",
        sourcePrefix: "tmux",
        expectedAgent: "claude",
      }),
    ).toBeNull();

    // 4. Invalid JSON -> hook_invalid_json
    const badJsonFile = join(dir, "pane-badjson.json");
    await writeFile(badJsonFile, `{ invalid ${CANARIES.hookValue}`);
    expect(
      await readHookSessionRecord({
        filePath: badJsonFile,
        idField: "paneId",
        expectedId: "%4",
        sourcePrefix: "tmux",
        expectedAgent: "claude",
      }),
    ).toBeNull();

    // 5. Target mismatch (idField / agent) -> hook_target_mismatch
    const mismatchFile = join(dir, "pane-mismatch.json");
    await writeFile(
      mismatchFile,
      JSON.stringify({ paneId: "%999", agent: "claude", kind: "id", value: CANARIES.hookValue }),
    );
    expect(
      await readHookSessionRecord({
        filePath: mismatchFile,
        idField: "paneId",
        expectedId: "%5",
        sourcePrefix: "tmux",
        expectedAgent: "claude",
      }),
    ).toBeNull();

    // 6. Ancestors mismatch -> hook_ancestors_mismatch
    const staleAncestorsFile = join(dir, "pane-stale.json");
    await writeFile(
      staleAncestorsFile,
      JSON.stringify({
        paneId: "%6",
        agent: "claude",
        kind: "id",
        value: CANARIES.hookValue,
        ancestors: [1111, 2222],
      }),
    );
    expect(
      await readHookSessionRecord({
        filePath: staleAncestorsFile,
        idField: "paneId",
        expectedId: "%6",
        sourcePrefix: "tmux",
        expectedAgent: "claude",
        livePids: new Set([9999]),
      }),
    ).toBeNull();

    // 7. Invalid value -> hook_invalid_value
    const badValFile = join(dir, "pane-badval.json");
    await writeFile(
      badValFile,
      JSON.stringify({ paneId: "%7", agent: "claude", kind: "id", value: CANARIES.hookValue }),
    );
    expect(
      await readHookSessionRecord({
        filePath: badValFile,
        idField: "paneId",
        expectedId: "%7",
        sourcePrefix: "tmux",
        expectedAgent: "claude",
        validateValue: () => null,
      }),
    ).toBeNull();

    // 8. Non-ENOENT fs error (ENAMETOOLONG) -> hook_read_error
    expect(
      await readHookSessionRecord({
        filePath: join(dir, "a".repeat(300)),
        idField: "paneId",
        expectedId: "%8",
        sourcePrefix: "tmux",
        expectedAgent: "claude",
      }),
    ).toBeNull();

    const snap = observability.snapshot();
    expect(snap?.sessionRef?.misses).toEqual({
      hook_unsafe_or_oversized: 2,
      hook_invalid_json: 1,
      hook_target_mismatch: 1,
      hook_ancestors_mismatch: 1,
      hook_invalid_value: 1,
      hook_read_error: 1,
    });

    const joined = capturedLogs.map((e) => e.message).join("\n");
    expect(joined).toContain("level=warn event=hook_session_rejected reason=hook_unsafe_or_oversized");
    expect(joined).toContain("level=warn event=hook_session_rejected reason=hook_invalid_json");
    expect(joined).toContain("level=warn event=hook_session_rejected reason=hook_target_mismatch");
    expect(joined).toContain("level=warn event=hook_session_rejected reason=hook_ancestors_mismatch");
    expect(joined).toContain("level=warn event=hook_session_rejected reason=hook_invalid_value");
    expect(joined).toContain("level=warn event=hook_session_rejected reason=hook_read_error");
    expect(joined).toContain("errno=ENAMETOOLONG");
    assertNoCanaries(joined);
    expect(auditCaptured(capturedLogs)).toEqual([]);
  });

  it("logs herdr-core terminals.json failures / resume state and Rex resume record outcomes without leaking paths or errors", async () => {
    process.env.PASEO_MUX_DEBUG = "session-ref";
    const hcDir = await makeTempDir("hc-obs-");

    // 1. Missing terminals.json -> silent
    expect(await readHcPersistedResumeState("t1", "codex", 100, { hcStateDir: hcDir })).toEqual({ kind: "absent" });
    expect(capturedLogs).toHaveLength(0);

    // 2. Corrupt terminals.json -> warn invalid_json
    const terminalsPath = join(hcDir, "terminals.json");
    await writeFile(terminalsPath, `{ broken ${CANARIES.filePath}`);
    expect(await readHcPersistedResumeState("t1", "codex", 100, { hcStateDir: hcDir })).toEqual({ kind: "absent" });

    // 3. Valid terminals.json with cleared, stale (foregroundPid match), and ambiguous (with stale entry)
    await writeFile(
      terminalsPath,
      JSON.stringify({
        terminals: {
          t1: { resume: { words: { "100": { record: null }, "101": { gone_since: "2026-01-01T00:00:00Z", argv: ["codex", "resume", "stale-101"] } } } },
          t2: {
            resume: {
              words: {
                "10": { gone_since: "2026-01-01T00:00:00Z", argv: ["codex", "resume", "old-id"] },
                "20": { argv: ["codex", "resume", "sess-aaa"] },
                "30": { argv: ["codex", "resume", "sess-bbb"] },
              },
            },
          },
        },
      }),
    );
    expect(await readHcPersistedResumeState("t1", "codex", 100, { hcStateDir: hcDir })).toEqual({ kind: "cleared" });
    expect(await readHcPersistedResumeState("t1", "codex", 101, { hcStateDir: hcDir })).toEqual({ kind: "absent" });
    expect(await readHcPersistedResumeState("t2", "codex", null, { hcStateDir: hcDir })).toEqual({ kind: "ambiguous" });
    expect(observability.snapshot()?.sessionRef?.misses?.hc_terminals_unreadable).toBe(1);

    // 4. Rex sibling: unsupported, failed (with secret message + code), cleared, ambiguous
    const rexConfig: RexCoreConfig = {
      hookOpts: { hookStateDir: join(hcDir, "no-hooks") },
      getProbes: () => createAgentProbeTable([]),
      readProcArgv: async () => null,
      readProcTty: async () => null,
    } as unknown as RexCoreConfig;
    const blocks = new RexBlockRegistry();
    const block = { id: "block:b1", sessionId: "s1", host: null } as unknown as Parameters<
      typeof resolveBlockSessionRef
    >[1];
    const proc = makeProc({ pane_id: "rex:block:b1" });

    let mode: "unsupported" | "failed" | "cleared" | "ambiguous" = "unsupported";
    const transport: RexTransport = {
      runServerFor: async () => {
        if (mode === "unsupported") {
          throw Object.assign(new Error(`method_not_found ${CANARIES.errorMessage}`), { stderr: "method_not_found" });
        }
        if (mode === "failed") {
          throw Object.assign(new Error(`boom ${CANARIES.errorMessage}`), { code: "ETIMEDOUT" });
        }
        if (mode === "cleared") {
          return { stdout: JSON.stringify([]), stderr: "" };
        }
        return {
          stdout: JSON.stringify([
            { program: "codex", argv: ["codex", "resume", "rex-id-1"], chosen: false, owner_pid: 200 },
            { program: "codex", argv: ["codex", "resume", "rex-id-2"], chosen: false, owner_pid: 200 },
          ]),
          stderr: "",
        };
      },
    } as unknown as RexTransport;

    mode = "unsupported";
    await resolveBlockSessionRef({ config: rexConfig, transport, blocks }, block, "codex", proc, {});

    mode = "failed";
    await resolveBlockSessionRef({ config: rexConfig, transport, blocks }, block, "codex", proc, {});

    mode = "cleared";
    await resolveBlockSessionRef({ config: rexConfig, transport, blocks }, block, "codex", proc, {}, undefined, {
      explicitResumeEvent: true,
    });

    mode = "ambiguous";
    await resolveBlockSessionRef({ config: rexConfig, transport, blocks }, block, "codex", proc, {});

    const joined = capturedLogs.map((e) => e.message).join("\n");
    expect(joined).toContain("level=warn event=hc_terminals_file_unreadable reason=invalid_json");
    expect(joined).toContain("level=debug event=hc_resume_state paneId=hc:t1 agent=codex state=cleared stale=false");
    expect(joined).toContain("level=debug event=hc_resume_state paneId=hc:t1 agent=codex state=stale stale=true");
    expect(joined).toContain("level=debug event=hc_resume_state paneId=hc:t2 agent=codex state=ambiguous stale=true");
    expect(joined).toContain("level=debug event=rex_resume_records paneId=rex:block:b1 agent=codex reason=unsupported");
    expect(joined).toContain("level=debug event=rex_resume_records paneId=rex:block:b1 agent=codex reason=failed backendErrorCode=ETIMEDOUT");
    expect(joined).toContain("level=debug event=rex_resume_records paneId=rex:block:b1 agent=codex reason=cleared");
    expect(joined).toContain("level=debug event=rex_resume_records paneId=rex:block:b1 agent=codex reason=ambiguous");
    assertNoCanaries(joined);
    expect(auditCaptured(capturedLogs)).toEqual([]);
  });

  it("logs Pi discoverPiSessionRef companion_sha_mismatch (warn) and other misses without leaking tokens or socket paths", async () => {
    process.env.PASEO_MUX_DEBUG = "session-ref";
    // Keep socket path short (<104 chars on macOS)
    const sockBase = await mkdtemp(join("/tmp", `pmx-pi-`));
    tempDirs.push(sockBase);
    const pid = 42424;

    let replyMode: "sha_mismatch" | "non_tui" | "valid" | "malformed" = "sha_mismatch";
    const srv = await startMockPiCompanionSocket(sockBase, pid, (req) => {
      if (replyMode === "malformed") return "not-json\n";
      return {
        v: 1,
        type: "inspected",
        nonce: req.nonce,
        pid,
        instanceId: CANARIES.companionInstance,
        companionSha256: replyMode === "sha_mismatch" ? "outdated-sha-0000" : COMPANION_SHA256,
        mode: replyMode === "non_tui" ? "print" : "tui",
        sessionFile: `/tmp/${CANARIES.filePath}/pi-session.jsonl`,
      };
    });

    try {
      let identityCalls = 0;
      let identityMode: "stable" | "throw" | "change" = "stable";
      const deps: PiInputDeps = {
        socketBases: [sockBase],
        processIdentity: async () => {
          identityCalls += 1;
          if (identityMode === "throw") {
            throw Object.assign(new Error(`ps failed ${CANARIES.errorMessage}`), { code: "ESRCH" });
          }
          if (identityMode === "change" && identityCalls % 2 === 0) {
            return "different-start-time";
          }
          return "2026-12-13T10:00:00Z";
        },
      };

      // 1. companion_sha_mismatch -> warn + counter
      replyMode = "sha_mismatch";
      expect(await discoverPiSessionRef(pid, undefined, deps)).toBeNull();

      // 2. non_tui_mode -> debug + counter
      replyMode = "non_tui";
      expect(await discoverPiSessionRef(pid, undefined, deps)).toBeNull();

      // 3. pid_mismatch (post-handshake process replaced) -> warn + counter
      replyMode = "valid";
      identityMode = "change";
      identityCalls = 0;
      expect(await discoverPiSessionRef(pid, undefined, deps)).toBeNull();

      // 4. process_identity_error -> debug + counter
      identityMode = "throw";
      expect(await discoverPiSessionRef(pid, undefined, deps)).toBeNull();

      // 5. socket_unavailable (malformed reply) -> debug + counter
      identityMode = "stable";
      replyMode = "malformed";
      expect(await discoverPiSessionRef(pid, undefined, deps)).toBeNull();
    } finally {
      await srv.close();
    }

    const snap = observability.snapshot();
    expect(snap?.sessionRef?.misses).toEqual({
      companion_sha_mismatch: 1,
      non_tui_mode: 1,
      pid_mismatch: 1,
      process_identity_error: 1,
      socket_unavailable: 1,
    });

    const joined = capturedLogs.map((e) => e.message).join("\n");
    expect(joined).toContain(`level=warn event=pi_session_ref_miss pid=${pid} reason=companion_sha_mismatch`);
    expect(joined).toContain(`level=debug event=pi_session_ref_miss pid=${pid} reason=non_tui_mode`);
    expect(joined).toContain(`level=warn event=pi_session_ref_miss pid=${pid} reason=pid_mismatch`);
    expect(joined).toContain(`level=debug event=pi_session_ref_miss pid=${pid} reason=process_identity_error errno=ESRCH`);
    expect(joined).toContain(`level=debug event=pi_session_ref_miss pid=${pid} reason=socket_unavailable failureKind=malformed_reply`);
    expect(joined).not.toContain(sockBase);
    assertNoCanaries(joined);
    expect(auditCaptured(capturedLogs)).toEqual([]);
  });

  it("logs Claude PID session rejections (ignoring ENOENT) and Codex/Agy lsof timeouts without leaking paths or stdout", async () => {
    const dir = await makeTempDir("pid-obs-");
    const sessionsDir = join(dir, "sessions");
    await mkdir(sessionsDir, { recursive: true });
    const ctx = { env: { CLAUDE_CONFIG_DIR: dir } };

    // 1. Claude ENOENT -> silent
    expect(await readClaudePidSessionId(1001, ctx)).toBeNull();
    expect(capturedLogs).toHaveLength(0);

    // 2. Claude symlink -> unsafe_or_oversized
    const realFile = join(dir, `${CANARIES.filePath}.json`);
    await writeFile(realFile, JSON.stringify({ pid: 1002, sessionId: "valid-sess-1002" }));
    await symlink(realFile, join(sessionsDir, "1002.json"));
    expect(await readClaudePidSessionId(1002, ctx)).toBeNull();

    // 3. Claude pid_mismatch
    await writeFile(join(sessionsDir, "1003.json"), JSON.stringify({ pid: 9999, sessionId: "valid-sess-1003" }));
    expect(await readClaudePidSessionId(1003, ctx)).toBeNull();

    // 4. Claude invalid_session_id
    await writeFile(join(sessionsDir, "1004.json"), JSON.stringify({ pid: 1004, sessionId: `../${CANARIES.filePath}` }));
    expect(await readClaudePidSessionId(1004, ctx)).toBeNull();

    // 5. Claude corrupt JSON -> read_error
    await writeFile(join(sessionsDir, "1005.json"), `{ bad ${CANARIES.errorMessage}`);
    expect(await readClaudePidSessionId(1005, ctx)).toBeNull();

    // 6. Codex lsof timeout (killed/SIGTERM) + non-timeout error (EACCES)
    const timeoutErr = Object.assign(new Error(`lsof timeout ${CANARIES.errorMessage} /tmp/${CANARIES.filePath}`), {
      killed: true,
      signal: "SIGTERM",
      stdout: `n/tmp/${CANARIES.filePath}/rollout.jsonl\n`,
    });
    const permErr = Object.assign(new Error(`lsof denied ${CANARIES.errorMessage}`), {
      code: "EACCES",
      stdout: `n/tmp/${CANARIES.filePath}/presence.lock\n`,
    });

    expect(await listOpenFilesDarwin(2001, async () => { throw timeoutErr; })).toBeNull();
    expect(await listOpenFilesDarwin(2002, async () => { throw permErr; })).toBeNull();

    // 7. Agy lsof timeout (ETIMEDOUT) + numeric exit code
    const etimedoutErr = Object.assign(new Error(`agy lsof timeout ${CANARIES.errorMessage}`), {
      code: "ETIMEDOUT",
    });
    const exitErr = Object.assign(new Error(`agy lsof exited ${CANARIES.errorMessage}`), {
      code: 1,
    });
    expect(await execLsofDarwin(3001, async () => { throw etimedoutErr; })).toBeNull();
    expect(await execLsofDarwin(3002, async () => { throw exitErr; })).toBeNull();

    const snap = observability.snapshot();
    expect(snap?.sessionRef?.misses).toEqual({
      claude_pid_unsafe_or_oversized: 1,
      claude_pid_pid_mismatch: 1,
      claude_pid_invalid_session_id: 1,
      claude_pid_read_error: 1,
      lsof_timeout: 2,
      lsof_error: 2,
    });

    // Build diagnostics with observability snapshot and verify zero canary leakage
    const diag = buildDiagnostics({
      pluginVersion: "0.4.0",
      piEnabled: true,
      backend: { connected: true, version: "1.0.0", error: null },
      companion: { state: "current" },
      observability: snap,
      agents: [
        {
          paneId: "tmux:%1",
          inputReady: true,
          inputMode: "companion",
          sessionRefLayer: "hook",
        },
      ],
    });
    expect(diag.observability?.sessionRef?.misses).toEqual(snap?.sessionRef?.misses);
    assertNoCanaries(JSON.stringify(diag));

    const joined = capturedLogs.map((e) => e.message).join("\n");
    expect(joined).toContain("level=warn event=claude_pid_session_rejected reason=unsafe_or_oversized pid=1002");
    expect(joined).toContain("level=warn event=claude_pid_session_rejected reason=pid_mismatch pid=1003");
    expect(joined).toContain("level=warn event=claude_pid_session_rejected reason=invalid_session_id pid=1004");
    expect(joined).toContain("level=warn event=claude_pid_session_rejected reason=read_error pid=1005 errno=invalid_json");
    expect(joined).toContain("level=warn event=lsof_failed adapter=codex pid=2001 reason=lsof_timeout errno=SIGTERM");
    expect(joined).toContain("level=warn event=lsof_failed adapter=codex pid=2002 reason=lsof_error errno=EACCES");
    expect(joined).toContain("level=warn event=lsof_failed adapter=agy pid=3001 reason=lsof_timeout errno=ETIMEDOUT");
    expect(joined).toContain("level=warn event=lsof_failed adapter=agy pid=3002 reason=lsof_error errno=exit_1");
    assertNoCanaries(joined);
    expect(auditCaptured(capturedLogs)).toEqual([]);
  });

  it("infers sessionRefLayer from source when pane was not resolved locally", () => {
    const pidPath: AgentSessionInfo = { source: "herdr-core:pi-pid", agent: "pi", kind: "path", value: "/tmp/s.jsonl" };
    const pidId: AgentSessionInfo = { source: "tmux:claude-pid", agent: "claude", kind: "id", value: "abc-1234" };
    const rexResume: AgentSessionInfo = { source: "rex:resume:codex", agent: "codex", kind: "id", value: "xyz-9999" };
    const ambiguous: AgentSessionInfo = { source: "hc:claude", agent: "claude", kind: "id", value: "abc-1234" };

    expect(resolveDiagnosticsSessionRefLayer("hc:t99", pidPath)).toBe("pidRef");
    expect(resolveDiagnosticsSessionRefLayer("tmux:%99", pidId)).toBe("pidId");
    expect(resolveDiagnosticsSessionRefLayer("rex:block:b99", rexResume)).toBe("liveResume");
    expect(resolveDiagnosticsSessionRefLayer("hc:t100", ambiguous)).toBeUndefined();
    expect(resolveDiagnosticsSessionRefLayer("hc:t100", null)).toBeUndefined();
  });

  it("logs tmux hook expectedAgent mismatch and exposes sessionRef + sessionRefLayer via mux.diagnostics alongside dedup metadata", async () => {
    const stateDir = await makeTempDir("tmux-hook-obs-");
    await writeFile(
      join(stateDir, "pane-1.json"),
      JSON.stringify({ paneId: "%1", agent: "codex", kind: "id", value: CANARIES.hookValue }),
    );
    expect(await readTmuxSessionHook("%1", { stateDir }, null, "claude")).toBeNull();
    expect(observability.snapshot()?.sessionRef?.misses?.hook_target_mismatch).toBe(1);

    const resolved = await resolveLayeredSessionRef({
      paneId: "tmux:%1",
      agentKind: "claude",
      argvSourcePrefix: "tmux",
      isLocal: true,
      foregroundArgv: ["claude", "--resume", "diag-sess-1"],
    });
    expect(resolved?.value).toBe("diag-sess-1");

    // Non-allowlisted layer strings are stripped by buildDiagnostics even when syntactically safe
    const stripped = buildDiagnostics({
      pluginVersion: "0.4.0",
      piEnabled: true,
      backend: { connected: true, version: "1.0.0", error: null },
      companion: { state: "current" },
      agents: [
        { paneId: "tmux:%1", inputReady: null, sessionRefLayer: "not_a_real_layer" },
        { paneId: "tmux:%2", inputReady: null, sessionRefLayer: "argv" },
      ],
    });
    expect(stripped.agents[0]!.sessionRefLayer).toBeUndefined();
    expect(stripped.agents[1]!.sessionRefLayer).toBe("argv");

    // End-to-end mux.diagnostics RPC wiring preserves #368 metadata (agent/status/plain/pid/tty) AND adds sessionRefLayer + observability.sessionRef
    const fake = await FakeBackend.create();
    try {
      fake.reply("agent.list", {
        type: "agent_list",
        agents: [
          {
            terminal_id: "tmux:%1",
            name: null,
            agent: "claude",
            agent_status: "idle",
            workspace_id: "tmux:$0",
            tab_id: "tmux:@0",
            pane_id: "tmux:%1",
            focused: true,
            agent_session: resolved,
            revision: 1,
          },
        ],
      });
      fake.reply("pane.process_info", {
        type: "pane_process_info",
        process_info: {
          pane_id: "tmux:%1",
          shell_pid: 100,
          foreground_process_group_id: 200,
          tty: "/dev/ttys001",
          foreground_processes: [{ pid: 200, name: "claude" }],
        },
      });
      const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      registerSocketRpcs(
        { handle: ((c: { name: string }, h: (input: unknown, ctx: unknown) => Promise<unknown>) => { handlers.set(c.name, h); }) as never },
        {
          socketPath: fake.socketPath,
          readSettings: async () => ({ piEnabled: true }),
          connect: async () => ({ version: "1.0.0" }),
          harnesses: [],
          companionStatus: async () => ({ state: "missing" }),
          paseoUsageGuard: async () => ({ configPath: "/tmp/cfg.json", usageEnabled: false, safe: true, warning: null }),
          env: { PATH: "/nonexistent" },
          readObservabilityDiagnostics: () => observability.snapshot(),
        },
      );
      const diag = diagnosticsSchema.parse(
        await handlers.get(muxDiagnosticsRpc.name)!({}, {
          paseo: { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) } },
        }),
      ) as Diagnostics;
      expect(diag.agents).toEqual([
        {
          paneId: "tmux:%1",
          inputReady: null,
          inputMode: null,
          agent: "claude",
          status: "idle",
          plain: false,
          finishedUnseen: false,
          pid: 200,
          tty: "/dev/ttys001",
          sessionRefLayer: "argv",
        },
      ]);
      expect(diag.observability?.sessionRef).toEqual({
        resolvedByLayer: { hook: 0, pidRef: 0, liveResume: 0, argv: 1, pidId: 0, fallback: 0 },
        misses: { hook_target_mismatch: 1 },
      });
      assertNoCanaries(JSON.stringify(diag));
    } finally {
      await fake.close();
    }
    const joined = capturedLogs.map((e) => e.message).join("\n");
    expect(joined).toContain("level=warn event=hook_session_rejected reason=hook_target_mismatch");
    assertNoCanaries(joined);
    expect(auditCaptured(capturedLogs)).toEqual([]);
  });
});
