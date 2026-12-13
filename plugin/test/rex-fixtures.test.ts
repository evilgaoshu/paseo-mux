import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AgentListResultSchema,
  AgentStartedResultSchema,
  PaneListResultSchema,
  PaneProcessInfoResultSchema,
  PaneReadResultSchema,
  PingResultSchema,
  TabCreatedResultSchema,
  TabListResultSchema,
  WorkspaceCreatedResultSchema,
  WorkspaceListResultSchema,
} from "../server/backend/protocol.js";
import {
  createRexClient,
  mapRexProgramStatus,
  parseRexFileUrl,
  parseRexHostsJson,
  parseRexVersionJson,
  REX_BLOCK_EVENT_ARGV_MAX_BYTES,
  rexFocusArgs,
} from "../server/rex/client.js";
import { isRelevantRexEvent } from "../server/rex/observer.js";
import { extractResumeArgvs, parseProcessPayload, parseProgramStatusPayload } from "../server/rex/parse-inspect.js";
import {
  createNormalizationContext,
  main as runRecordRexFixtures,
  normalizeRexText,
  recordRexFixtures,
} from "../scripts/record-rex-fixtures.mjs";
import {
  createFixtureExecRex,
  hasRecordedRexFixtures,
  loadRexFixtureBundle,
  type RexFixtureBundle,
} from "./fixtures/rex/replay.js";

/**
 * Create a self-contained stub `rex` executable in `dir` for end-to-end testing of
 * `plugin/scripts/record-rex-fixtures.mjs` (never checked in as a real golden fixture).
 */
async function createStubRexBin(dir: string, logPath: string): Promise<string> {
  const binPath = join(dir, "stub-rex");
  const script = `#!${process.execPath}
const fs = require("node:fs");
const crypto = require("node:crypto");

const args = process.argv.slice(2);
const env = process.env;
const logPath = ${JSON.stringify(logPath)};
const stdinBuf = fs.readFileSync(0, "utf8");

fs.appendFileSync(logPath, JSON.stringify({ args, stdinBytes: Buffer.byteLength(stdinBuf, "utf8"), autostart: env.REX_AUTOSTART }) + "\\n");

const mode = env.STUB_MODE || "superlogical";
const version = env.STUB_VERSION || "1.0.1";
const stdinSupported = env.STUB_STDIN_SUPPORTED !== "0";
const dashKeySupported = env.STUB_DASH_KEY_SUPPORTED !== "0";
const driftProcess = env.STUB_DRIFT_PROCESS === "1";
const failWindowLs = env.STUB_FAIL_WINDOW_LS === "1";
const fakeHome = env.STUB_FAKE_HOME || env.HOME || "/Users/tester";
const fakeHost = env.STUB_FAKE_HOST || require("node:os").hostname();

if (mode === "perl") {
  process.stdout.write("Rex 1.14.0 (Perl)\\n");
  process.exit(0);
}

if (args[0] === "--version") {
  process.stderr.write("Error: unknown flag: --version\\n");
  process.exit(2);
}

if (args[0] === "version" && args.length === 1) {
  process.stdout.write("rex " + version + "\\ncommit: abcdef1234\\n");
  process.exit(0);
}

if (args[0] === "version" && args[1] === "--json") {
  process.stdout.write(JSON.stringify({ rex_version: version, api_version: 31 }) + "\\n");
  process.exit(0);
}

if (args[0] !== "--autostart=false") {
  process.stderr.write("missing --autostart=false\\n");
  process.exit(2);
}
if (env.REX_AUTOSTART !== "0") {
  process.stderr.write("missing REX_AUTOSTART=0\\n");
  process.exit(2);
}

const rest = args.slice(1);

if (mode === "unreachable") {
  process.stderr.write("rex server unreachable (not running)\\n");
  process.exit(4);
}

if (rest[0] === "server" && rest[1] === "status") {
  process.stdout.write(JSON.stringify({
    rex_version: version,
    pid: process.pid,
    uptime_secs: Math.floor(Date.now() / 1000) % 10000,
    started_at: new Date().toISOString(),
    session_count: 3,
    block_count: 5,
  }) + "\\n");
  process.exit(0);
}

if (rest[0] === "hosts" && rest[1] === "list") {
  process.stdout.write(JSON.stringify({
    hosts: [
      { host: { label: "secret@10.99.88.77", endpoints: ["ssh://secret@10.99.88.77"] } },
    ],
  }) + "\\n");
  process.exit(0);
}

// State file inside stub dir so multi-command runs share generated dynamic IDs.
const statePath = logPath + ".state.json";
const loadState = () => {
  try { return JSON.parse(fs.readFileSync(statePath, "utf8")); } catch { return {}; }
};
const saveState = (s) => fs.writeFileSync(statePath, JSON.stringify(s), "utf8");

if (rest[0] === "new") {
  const cwdIdx = rest.indexOf("--cwd");
  const cwd = cwdIdx !== -1 ? rest[cwdIdx + 1] : fakeHome;
  const tag = crypto.randomBytes(4).toString("hex");
  const s = {
    sessionId: "session:dyn-s-" + tag,
    windowId: "window:dyn-w-" + tag,
    blockId: "block:dyn-b-" + tag,
    cwd,
  };
  saveState(s);
  if (failWindowLs) {
    process.stdout.write(JSON.stringify({ session_id: s.sessionId }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({
      session_id: s.sessionId,
      initial_windows: [{ window_id: s.windowId, block_ids: [s.blockId], revision: 1 }],
    }) + "\\n");
  }
  process.exit(0);
}

if (rest[0] === "ls") {
  const s = loadState();
  const sessions = [
    { session_id: "session:personal-secret-1", label: "secret-work-session" },
  ];
  if (s.sessionId) {
    sessions.push({ session_id: s.sessionId, label: "pmx-fixture-session" });
  }
  process.stdout.write(JSON.stringify({ sessions }) + "\\n");
  process.exit(0);
}

if (rest[0] === "window" && rest[1] === "ls") {
  const sIdx = rest.indexOf("-s");
  const sid = sIdx !== -1 ? rest[sIdx + 1] : "";
  const s = loadState();
  if (sid !== s.sessionId) {
    process.stderr.write("session not found: " + sid + "\\n");
    process.exit(1);
  }
  if (failWindowLs) {
    process.stdout.write(JSON.stringify({ windows: [] }) + "\\n");
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({
    revision: 1,
    session_id: s.sessionId,
    label: "pmx-fixture-session",
    active_window_id: s.windowId,
    windows: [{
      window_id: s.windowId,
      label: "Main",
      focused_block_id: s.blockId,
      layers: [{
        blocks: [{
          block_id: s.blockId,
          label: "shell",
          creator_name: "com.superlogical.terminal",
          placement: "placed",
        }],
      }],
    }],
  }) + "\\n");
  process.exit(0);
}

if (rest[0] === "block" && rest[1] === "ls") {
  const s = loadState();
  if (failWindowLs) {
    process.stdout.write(JSON.stringify({ blocks: [] }) + "\\n");
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({
    blocks: [{
      block_id: s.blockId,
      window_id: s.windowId,
      creator_name: "com.superlogical.terminal",
      label: "shell",
      placement: "placed",
    }],
  }) + "\\n");
  process.exit(0);
}

if (rest[0] === "block" && rest[1] === "call") {
  const bIdx = rest.indexOf("-b");
  const bid = bIdx !== -1 ? rest[bIdx + 1] : "";
  const method = bIdx !== -1 ? rest[bIdx + 2] : "";
  const s = loadState();
  if (bid !== s.blockId) {
    process.stderr.write("block not found: " + bid + "\\n");
    process.exit(1);
  }
  if (method === "process") {
    process.stdout.write(JSON.stringify({
      child: { pid: process.pid, name: driftProcess ? "fish" : "zsh" },
      tty: "/dev/pts/42",
      foreground: {
        pid: process.pid + 1,
        name: driftProcess ? "fish" : "zsh",
        argv0: driftProcess ? "-fish" : "-zsh",
        cwd: s.cwd,
      },
    }) + "\\n");
    process.exit(0);
  }
  if (method === "pwd") {
    process.stdout.write(JSON.stringify({ pwd: "file://" + fakeHost + s.cwd }) + "\\n");
    process.exit(0);
  }
  if (method === "title") {
    process.stdout.write(JSON.stringify({ title: "shell@" + fakeHost + ":" + fakeHome }) + "\\n");
    process.exit(0);
  }
  if (method === "program_status") {
    process.stdout.write(JSON.stringify({ records: [] }) + "\\n");
    process.exit(0);
  }
  if (method === "program_resume_records") {
    process.stdout.write(JSON.stringify({ records: [] }) + "\\n");
    process.exit(0);
  }
  process.stderr.write("unknown block method: " + method + "\\n");
  process.exit(1);
}

if (rest[0] === "send") {
  process.stdout.write("");
  process.exit(0);
}

if (rest[0] === "send-key") {
  if (rest.includes("--") && !dashKeySupported) {
    process.stderr.write("unexpected argument '--'\\n");
    process.exit(2);
  }
  process.stdout.write("");
  process.exit(0);
}

if (rest[0] === "api" && rest[1] === "call") {
  const sIdx = rest.indexOf("-s");
  const method = rest[sIdx + 2];
  const paramArg = rest[sIdx + 3];
  if (method !== "block.event") {
    process.stderr.write("unknown api method: " + method + "\\n");
    process.exit(1);
  }
  if (paramArg === "-") {
    if (!stdinSupported) {
      process.stderr.write("invalid JSON params: -\\n");
      process.exit(2);
    }
    const parsed = JSON.parse(stdinBuf);
    process.stdout.write(JSON.stringify({ ok: true, bytes: Buffer.byteLength(parsed.event.payload.text, "utf8") }) + "\\n");
    process.exit(0);
  }
  JSON.parse(paramArg);
  process.stdout.write(JSON.stringify({ ok: true }) + "\\n");
  process.exit(0);
}

if (rest[0] === "capture") {
  const isVt = rest.includes("--format=vt");
  const s = loadState();
  process.stdout.write(isVt ? "\\x1b[32mpmx-fixture-ok\\x1b[0m in " + s.cwd + "\\n" : "pmx-fixture-ok in " + s.cwd + "\\n");
  process.exit(0);
}

if (rest[0] === "block" && rest[1] === "focus") {
  process.stdout.write("");
  process.exit(0);
}

if (rest[0] === "window" && rest[1] === "new") {
  const s = loadState();
  const tag = crypto.randomBytes(4).toString("hex");
  s.window2Id = "window:dyn-w2-" + tag;
  s.block2Id = "block:dyn-b2-" + tag;
  saveState(s);
  process.stdout.write(JSON.stringify({ window_id: s.window2Id, block_ids: [s.block2Id] }) + "\\n");
  process.exit(0);
}

if (rest[0] === "run") {
  const s = loadState();
  const tag = crypto.randomBytes(4).toString("hex");
  s.window3Id = "window:dyn-w3-" + tag;
  s.block3Id = "block:dyn-b3-" + tag;
  saveState(s);
  process.stdout.write(JSON.stringify({ window_id: s.window3Id, block_ids: [s.block3Id] }) + "\\n");
  process.exit(0);
}

if (rest[0] === "events") {
  const s = loadState();
  process.stdout.write(JSON.stringify({ type: "session_event", payload: { session_id: "session:personal-secret-1", event: { type: "title_changed" } } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "block_event", session_id: s.sessionId, block_id: s.blockId, name: "program_status_changed", timestamp: new Date().toISOString() }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "client_joined", session_id: s.sessionId, timestamp: new Date().toISOString() }) + "\\n");
  const timer = setInterval(() => {}, 1000);
  process.on("SIGTERM", () => {
    clearInterval(timer);
    process.exit(0);
  });
  return;
}

if ((rest[0] === "block" && rest[1] === "close") || (rest[0] === "window" && rest[1] === "close") || rest[0] === "kill") {
  process.stdout.write("");
  process.exit(0);
}

process.stderr.write("unhandled stub args: " + JSON.stringify(args) + "\\n");
process.exit(1);
`;
  await writeFile(binPath, script, { mode: 0o755 });
  await chmod(binPath, 0o755);
  return binPath;
}

/**
 * Replay every recorded fixture in `bundle` through both standalone `rex` parsers and `createRexClient`.
 */
async function replayBundleThroughParsersAndClient(bundle: RexFixtureBundle, workDir: string): Promise<void> {
  // 1. Validate meta and direct parsers on every recorded fixture.
  expect(bundle.meta.schemaVersion).toBe(1);
  expect(bundle.meta.rexVersion.length).toBeGreaterThan(0);
  expect(bundle.cases.length).toBeGreaterThan(0);

  const versionJson = bundle.byId.get("version-json");
  expect(versionJson).toBeDefined();
  expect(parseRexVersionJson(versionJson!.stdout)).toBe(bundle.meta.rexVersion);

  const hostsList = bundle.byId.get("hosts-list");
  if (hostsList && hostsList.exitCode === 0) {
    const hosts = parseRexHostsJson(hostsList.stdout);
    expect(Array.isArray(hosts)).toBe(true);
  }

  const blockProc = bundle.byId.get("block-call-process");
  if (blockProc && blockProc.exitCode === 0 && blockProc.parsed !== null) {
    const proc = parseProcessPayload("rex:block:fixture-b1", blockProc.parsed, null);
    expect(proc.pane_id).toBe("rex:block:fixture-b1");
  }

  const blockPwd = bundle.byId.get("block-call-pwd");
  if (blockPwd && blockPwd.exitCode === 0) {
    const rawPwd =
      typeof blockPwd.parsed === "string"
        ? blockPwd.parsed
        : blockPwd.parsed && typeof blockPwd.parsed === "object"
          ? ((blockPwd.parsed as Record<string, unknown>).pwd as string | undefined)
          : blockPwd.stdout.trim();
    if (rawPwd) {
      expect(() => parseRexFileUrl(rawPwd)).not.toThrow();
    }
  }

  const blockStatus = bundle.byId.get("block-call-program-status");
  if (blockStatus && blockStatus.exitCode === 0) {
    const st = parseProgramStatusPayload(blockStatus.parsed);
    expect(["unknown", "idle", "working", "blocked", "done"]).toContain(mapRexProgramStatus(st));
  }

  const blockResume = bundle.byId.get("block-call-program-resume-records");
  if (blockResume && blockResume.exitCode === 0) {
    expect(Array.isArray(extractResumeArgvs(blockResume.parsed))).toBe(true);
  }

  const eventsCase = bundle.byId.get("events-stream");
  if (eventsCase && Array.isArray(eventsCase.parsed)) {
    for (const ev of eventsCase.parsed) {
      expect(typeof isRelevantRexEvent(ev)).toBe("boolean");
    }
  }

  // 2. End-to-end replay through `createRexClient`.
  const handle = createFixtureExecRex(bundle);
  const client = createRexClient({
    home: workDir,
    hookStateDir: join(workDir, "hooks"),
    env: {},
    includeRemoteHosts: false,
    promptEnterDelayMs: 0,
    readProcArgv: async () => null,
    execRex: handle.execRex,
  });

  try {
    const status = await client.rexStatus();
    expect(status.installed).toBe(true);
    expect(status.running).toBe(true);
    expect(status.version).toBe(bundle.meta.rexVersion);

    const pong = PingResultSchema.parse(await client.ping());
    expect(pong.type).toBe("pong");

    if (bundle.meta.mode === "full") {
      const workspaces = WorkspaceListResultSchema.parse(await client.request("workspace.list"));
      expect(workspaces.workspaces.map((w) => w.workspace_id)).toContain("rex:session:fixture-s1");

      const tabs = TabListResultSchema.parse(await client.request("tab.list"));
      expect(tabs.tabs.map((t) => t.tab_id)).toContain("rex:window:fixture-w1");

      const panes = PaneListResultSchema.parse(await client.request("pane.list"));
      expect(panes.panes.map((p) => p.pane_id)).toContain("rex:block:fixture-b1");

      const agents = AgentListResultSchema.parse(await client.request("agent.list"));
      expect(Array.isArray(agents.agents)).toBe(true);

      const procInfo = PaneProcessInfoResultSchema.parse(
        await client.request("pane.process_info", { pane_id: "rex:block:fixture-b1" }),
      );
      expect(procInfo.process_info.pane_id).toBe("rex:block:fixture-b1");

      const textRead = PaneReadResultSchema.parse(
        await client.request("pane.read", { pane_id: "rex:block:fixture-b1", strip_ansi: true }),
      );
      expect(textRead.read.pane_id).toBe("rex:block:fixture-b1");

      const vtRead = PaneReadResultSchema.parse(
        await client.request("pane.read", { pane_id: "rex:block:fixture-b1", strip_ansi: false }),
      );
      expect(vtRead.read.pane_id).toBe("rex:block:fixture-b1");

      // Plain stdin text send
      await expect(
        client.request("pane.send_text", { pane_id: "rex:block:fixture-b1", text: "echo pmx-fixture-ok" }),
      ).resolves.toEqual({ type: "ok" });

      // Small positional `api call block.event`
      await expect(
        client.request("pane.send_text", { pane_id: "rex:block:fixture-b1", text: "pmx-small-paste", bracketed: true }),
      ).resolves.toEqual({ type: "ok" });

      // Large (>100 KiB) `api call block.event -` via stdin
      const largeText = "x".repeat(REX_BLOCK_EVENT_ARGV_MAX_BYTES + 4096);
      if (bundle.meta.stdinSupported && bundle.meta.stdinLargeSupported) {
        await expect(
          client.request("pane.send_text", { pane_id: "rex:block:fixture-b1", text: largeText, bracketed: true }),
        ).resolves.toEqual({ type: "ok" });
      } else {
        await expect(
          client.request("pane.send_text", { pane_id: "rex:block:fixture-b1", text: largeText, bracketed: true }),
        ).rejects.toMatchObject({ code: "payload_too_large" });
      }

      // Key sending (single enter, mapped list, dash-prefixed with `--` separator)
      await expect(
        client.request("pane.send_keys", { pane_id: "rex:block:fixture-b1", keys: ["enter"] }),
      ).resolves.toEqual({ type: "ok" });
      await expect(
        client.request("pane.send_keys", { pane_id: "rex:block:fixture-b1", keys: ["esc", "pgup", "del", "ctrl+c"] }),
      ).resolves.toEqual({ type: "ok" });
      if (bundle.meta.sendKeyDashSeparatorSupported) {
        await expect(
          client.request("pane.send_keys", { pane_id: "rex:block:fixture-b1", keys: ["-"] }),
        ).resolves.toEqual({ type: "ok" });
      } else {
        await expect(
          client.request("pane.send_keys", { pane_id: "rex:block:fixture-b1", keys: ["-"] }),
        ).rejects.toThrow();
      }

      // Focus argv matches recorded `block-focus` argv
      const focusCase = bundle.byId.get("block-focus");
      if (focusCase) {
        expect(rexFocusArgs("rex:block:fixture-b1", "rex:session:fixture-s1")).toEqual(focusCase.argv);
      }

      // Workspace/tab/agent creation & teardown
      const wsCreated = WorkspaceCreatedResultSchema.parse(
        await client.request("workspace.create", { cwd: "<TMP_CWD>", label: "pmx-fixture-session" }),
      );
      expect(wsCreated.workspace.workspace_id).toBe("rex:session:fixture-s1");

      const tabCreated = TabCreatedResultSchema.parse(
        await client.request("tab.create", { workspace_id: "rex:session:fixture-s1", cwd: "<TMP_CWD>", label: "pmx-fixture-tab" }),
      );
      expect(tabCreated.tab.tab_id).toBe("rex:window:fixture-w2");

      const agentStarted = AgentStartedResultSchema.parse(
        await client.request("agent.start", {
          workspace_id: "rex:session:fixture-s1",
          kind: "claude",
          cwd: "<TMP_CWD>",
        }),
      );
      expect(agentStarted.agent.pane_id).toBe("rex:block:fixture-b3");

      const blockClose = bundle.byId.get("block-close");
      if (blockClose && blockClose.exitCode === 0) {
        await expect(client.request("pane.close", { pane_id: "rex:block:fixture-b1" })).resolves.toEqual({ type: "ok" });
      }
      const winClose = bundle.byId.get("window-close");
      if (winClose && winClose.exitCode === 0) {
        await expect(client.request("tab.close", { tab_id: "rex:window:fixture-w1" })).resolves.toEqual({ type: "ok" });
      }
      const wsClose = bundle.byId.get("workspace-close");
      if (wsClose && wsClose.exitCode === 0) {
        await expect(client.request("workspace.close", { workspace_id: "rex:session:fixture-s1" })).resolves.toEqual({
          type: "ok",
        });
      }
    }

    expect(handle.unmatchedCalls).toEqual([]);
  } finally {
    client.dispose();
  }
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rex-fixtures-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("record-rex-fixtures.mjs end-to-end (temporary stub executable)", () => {
  it("fails cleanly with a clear message when rex binary is not found, Perl rex is found, or server is unreachable", async () => {
    const outDir = join(dir, "out");
    const emptyBinDir = join(dir, "empty-path");
    await mkdir(emptyBinDir, { recursive: true });

    // 1. Missing binary on PATH
    const missingErrors: string[] = [];
    const missingCode = await runRecordRexFixtures(["--rex-bin", "pmx-nonexistent-rex", "--out", outDir], {
      env: { PATH: emptyBinDir },
      homeDir: dir,
      error: (line) => missingErrors.push(line),
    });
    expect(missingCode).toBe(1);
    expect(missingErrors.join("\n")).toContain("rex binary not found");

    // 2. Perl (R)?ex binary collision rejected
    const logPath = join(dir, "perl.log");
    const stubBin = await createStubRexBin(dir, logPath);
    const perlErrors: string[] = [];
    const perlCode = await runRecordRexFixtures(["--rex-bin", stubBin, "--out", outDir], {
      env: { ...process.env, STUB_MODE: "perl" },
      homeDir: dir,
      error: (line) => perlErrors.push(line),
    });
    expect(perlCode).toBe(1);
    expect(perlErrors.join("\n")).toContain("did not return valid Superlogical Rex JSON");

    // 3. Server unreachable (exit code 4) fails cleanly without autostarting
    const unreachErrors: string[] = [];
    const unreachCode = await runRecordRexFixtures(["--rex-bin", stubBin, "--out", outDir], {
      env: { ...process.env, STUB_MODE: "unreachable" },
      homeDir: dir,
      error: (line) => unreachErrors.push(line),
    });
    expect(unreachCode).toBe(1);
    expect(unreachErrors.join("\n")).toContain("Rex server is not running or unreachable");
  });

  it("records read-only probes by default without mutating sessions and anonymizes pre-existing sessions/hosts", async () => {
    const outDir = join(dir, "ro-out");
    const logPath = join(dir, "ro.log");
    const stubBin = await createStubRexBin(dir, logPath);
    const logs: string[] = [];
    const errors: string[] = [];

    const code = await runRecordRexFixtures(["--rex-bin", stubBin, "--out", outDir], {
      env: { ...process.env, STUB_FAKE_HOME: join(dir, "fake-home") },
      homeDir: join(dir, "fake-home"),
      log: (l) => logs.push(l),
      error: (l) => errors.push(l),
    });
    expect(errors).toEqual([]);
    expect(code).toBe(0);

    const bundle = await loadRexFixtureBundle(outDir);
    expect(bundle).not.toBeNull();
    expect(bundle!.meta.mode).toBe("read-only");
    expect(bundle!.meta.stdinSupported).toBeNull();
    expect(bundle!.meta.stdinProbeDetail).toContain("--allow-mutating");
    expect(bundle!.cases.map((c) => c.id)).toEqual([
      "version-flag",
      "version-text",
      "version-json",
      "server-status",
      "hosts-list",
      "error-missing-session",
      "session-ls",
    ]);

    // Pre-existing user session and private host IP must be redacted.
    const rawSessions = await readFile(join(outDir, "cases", "session-ls.json"), "utf8");
    expect(rawSessions).not.toContain("secret-work-session");
    expect(rawSessions).not.toContain("personal-secret-1");
    expect(rawSessions).toContain("redacted-session-1");

    const rawHosts = await readFile(join(outDir, "cases", "hosts-list.json"), "utf8");
    expect(rawHosts).not.toContain("10.99.88.77");
    expect(rawHosts).toContain("fixture-host-1.example");

    // Replay read-only bundle through RexClient
    await replayBundleThroughParsersAndClient(bundle!, dir);
  });

  it(
    "records full mutating fixtures with stdin supported, normalizes paths/IDs/PIDs/hosts, detects --diff determinism & drift, and replays through RexClient",
    async () => {
    const fakeHome = join(dir, "home-alice");
    await mkdir(fakeHome, { recursive: true });
    const outDir = join(dir, "full-out");
    const logPath = join(dir, "full.log");
    const stubBin = await createStubRexBin(dir, logPath);
    const logs: string[] = [];
    const errors: string[] = [];

    const recCode = await runRecordRexFixtures(["--allow-mutating", "--rex-bin", stubBin, "--out", outDir], {
      env: { ...process.env, STUB_FAKE_HOME: fakeHome, STUB_STDIN_SUPPORTED: "1" },
      homeDir: fakeHome,
      log: (l) => logs.push(l),
      error: (l) => errors.push(l),
    });
    expect(errors).toEqual([]);
    expect(recCode).toBe(0);

    const bundle = await loadRexFixtureBundle(outDir);
    expect(bundle).not.toBeNull();
    expect(bundle!.meta.mode).toBe("full");
    expect(bundle!.meta.rexVersion).toBe("1.0.1");
    expect(bundle!.meta.stdinSupported).toBe(true);
    expect(bundle!.meta.stdinLargeSupported).toBe(true);
    expect(bundle!.meta.sendKeyDashSeparatorSupported).toBe(true);
    expect(bundle!.meta.stdinProbeDetail).toContain("supported:");

    // Verify large (>100 KiB) stdin fixture was recorded without dumping 105 KiB verbatim into JSON.
    const largeCase = bundle!.byId.get("api-call-block-event-stdin-large");
    expect(largeCase).toBeDefined();
    expect(largeCase!.stdinBytes).toBeGreaterThan(REX_BLOCK_EVENT_ARGV_MAX_BYTES);
    expect(largeCase!.exitCode).toBe(0);
    expect(largeCase!.stdinPreview).toContain("bytes total");
    expect(largeCase!.stdinSha256).toMatch(/^[0-9a-f]{64}$/);

    // Verify every recorded file is scrubbed of fakeHome, private session, private IP, dynamic UUIDs, and raw /dev/pts/42.
    const allFiles = [join(outDir, "meta.json"), ...bundle!.meta.fixtures.map((f) => join(outDir, f.file))];
    for (const filePath of allFiles) {
      const content = await readFile(filePath, "utf8");
      expect(content).not.toContain(fakeHome);
      expect(content).not.toContain("secret-work-session");
      expect(content).not.toContain("personal-secret-1");
      expect(content).not.toContain("10.99.88.77");
      expect(content).not.toContain("dyn-s-");
      expect(content).not.toContain("dyn-w-");
      expect(content).not.toContain("dyn-b-");
      expect(content).not.toContain("/dev/pts/42");
    }

    // Verify events-stream dropped the unrelated user session event and normalized the ephemeral event.
    const eventsCase = bundle!.byId.get("events-stream");
    expect(eventsCase).toBeDefined();
    expect(Array.isArray(eventsCase!.parsed)).toBe(true);
    const events = eventsCase!.parsed as Array<Record<string, unknown>>;
    expect(events.length).toBe(2);
    expect(events[0]?.session_id).toBe("session:fixture-s1");
    expect(events[0]?.timestamp).toBe("<TIMESTAMP>");

    // Verify every recorded fixture replays cleanly through RexClient and parsers.
    await replayBundleThroughParsersAndClient(bundle!, dir);

    // `--diff` against the same stub (which generates brand-new dynamic UUIDs and PIDs!) must exit 0 (no false drift).
    const diffOkLogs: string[] = [];
    const diffOkErrors: string[] = [];
    const diffOkCode = await runRecordRexFixtures(["--allow-mutating", "--diff", "--rex-bin", stubBin, "--out", outDir], {
      env: { ...process.env, STUB_FAKE_HOME: fakeHome, STUB_STDIN_SUPPORTED: "1" },
      homeDir: fakeHome,
      log: (l) => diffOkLogs.push(l),
      error: (l) => diffOkErrors.push(l),
    });
    expect(diffOkErrors).toEqual([]);
    expect(diffOkCode).toBe(0);
    expect(diffOkLogs.join("\n")).toContain("No drift detected");

    // `--diff` without `--allow-mutating` against a `full` fixture set must refuse cleanly, while `--read-only` succeeds.
    const diffRefusedErrors: string[] = [];
    const diffRefusedCode = await runRecordRexFixtures(["--diff", "--rex-bin", stubBin, "--out", outDir], {
      env: { ...process.env, STUB_FAKE_HOME: fakeHome },
      homeDir: fakeHome,
      error: (l) => diffRefusedErrors.push(l),
    });
    expect(diffRefusedCode).toBe(1);
    expect(diffRefusedErrors.join("\n")).toContain("--allow-mutating");

    const diffRoCode = await runRecordRexFixtures(["--diff", "--read-only", "--rex-bin", stubBin, "--out", outDir], {
      env: { ...process.env, STUB_FAKE_HOME: fakeHome },
      homeDir: fakeHome,
    });
    expect(diffRoCode).toBe(0);

    // `--diff` with upstream protocol drift (changed process shell + rex version) must exit 1 and report structured + line diff.
    const driftErrors: string[] = [];
    const driftCode = await runRecordRexFixtures(["--allow-mutating", "--diff", "--rex-bin", stubBin, "--out", outDir], {
      env: { ...process.env, STUB_FAKE_HOME: fakeHome, STUB_VERSION: "1.1.0", STUB_DRIFT_PROCESS: "1" },
      homeDir: fakeHome,
      error: (l) => driftErrors.push(l),
    });
    expect(driftCode).toBe(1);
    const driftOutput = driftErrors.join("\n");
    expect(driftOutput).toContain("meta.json drifted");
    expect(driftOutput).toContain("changed case: block-call-process");
    expect(driftOutput).toContain("changed case: version-json");
    expect(driftOutput).toContain("--- expected/cases/block-call-process.json");
    expect(driftOutput).toContain("+++ recorded/cases/block-call-process.json");
  }, 15_000);

  it("accurately detects and records when `rex api call ... -` via stdin is NOT supported and replays `payload_too_large`", async () => {
    const fakeHome = join(dir, "home-nostdin");
    await mkdir(fakeHome, { recursive: true });
    const outDir = join(dir, "nostdin-out");
    const logPath = join(dir, "nostdin.log");
    const stubBin = await createStubRexBin(dir, logPath);

    const code = await runRecordRexFixtures(["--allow-mutating", "--rex-bin", stubBin, "--out", outDir], {
      env: { ...process.env, STUB_FAKE_HOME: fakeHome, STUB_STDIN_SUPPORTED: "0", STUB_DASH_KEY_SUPPORTED: "0" },
      homeDir: fakeHome,
    });
    expect(code).toBe(0);

    const bundle = await loadRexFixtureBundle(outDir);
    expect(bundle).not.toBeNull();
    expect(bundle!.meta.stdinSupported).toBe(false);
    expect(bundle!.meta.stdinLargeSupported).toBe(false);
    expect(bundle!.meta.sendKeyDashSeparatorSupported).toBe(false);
    expect(bundle!.meta.stdinProbeDetail).toContain("unsupported:");
    expect(bundle!.byId.get("api-call-block-event-stdin-probe")?.exitCode).toBe(2);
    expect(bundle!.byId.has("api-call-block-event-stdin-large")).toBe(false);

    // Replaying this bundle verifies small paste succeeds and >100 KiB paste throws `payload_too_large`.
    await replayBundleThroughParsersAndClient(bundle!, dir);
  });

  it("always kills the ephemeral Rex session in finally even when a mid-run step fails", async () => {
    const outDir = join(dir, "fail-out");
    const logPath = join(dir, "fail.log");
    const stubBin = await createStubRexBin(dir, logPath);

    await expect(
      recordRexFixtures({
        outDir,
        rexBin: stubBin,
        allowMutating: true,
        env: { ...process.env, STUB_FAIL_WINDOW_LS: "1" },
        homeDir: dir,
      }),
    ).rejects.toThrow(/did not yield an initial window\/block ID/);

    const logLines = (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { args: string[] });
    const killCall = logLines.find((entry) => entry.args.includes("kill"));
    expect(killCall).toBeDefined();
    expect(killCall!.args[0]).toBe("--autostart=false");
    expect(killCall!.args[2]).toMatch(/^session:dyn-s-/);
  });

  it("normalizes home, temp, hostname, username, and TTY tokens deterministically", async () => {
    const ctx = await createNormalizationContext({
      homeDir: "/Users/alice",
      tmpDir: "/var/tmp",
      tempCwd: "/var/tmp/pmx-rex-fixture-abc",
      hostname: "devbox.local",
      username: "alice",
    });
    expect(
      normalizeRexText("alice@devbox.local file://devbox.local/var/tmp/pmx-rex-fixture-abc /Users/alice/.config /dev/pts/19", ctx),
    ).toBe("<USER>@<HOST> file://<HOST><TMP_CWD> <HOME>/.config /dev/pts/0");
  });
});

// Automatically runs whenever genuine golden fixtures recorded on a host with real `rex` exist at `plugin/test/fixtures/rex/meta.json`.
describe.runIf(hasRecordedRexFixtures())("Checked-in real Rex golden fixtures replay", () => {
  it("replays every recorded real Rex golden fixture through parsers and RexClient", async () => {
    const bundle = await loadRexFixtureBundle();
    expect(bundle).not.toBeNull();
    await replayBundleThroughParsersAndClient(bundle!, dir);
  });

  it("takes the idle shell under macOS `/usr/bin/login` as the block's shell", async () => {
    const bundle = await loadRexFixtureBundle();
    const parsed = bundle?.byId.get("block-call-process")?.parsed as { child?: { name?: string; pid?: number } } | null;
    // Only a macOS recording has the login wrapper; the checked-in one does (`meta.platform` darwin-arm64).
    if (parsed?.child?.name !== "login") return;
    const proc = parseProcessPayload("rex:block:fixture-b1", parsed, null);
    expect(proc.shell_pid).not.toBe(parsed.child.pid);
    expect(proc.shell_pid).toBe(proc.foreground_process_group_id);
  });
});
