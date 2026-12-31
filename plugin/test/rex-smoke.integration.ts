import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  OkResultSchema,
  PaneListResultSchema,
  PaneProcessIdentityResultSchema,
  PaneProcessInfoResultSchema,
  PaneReadResultSchema,
  PingResultSchema,
  TabCreatedResultSchema,
  TabListResultSchema,
  WorkspaceCreatedResultSchema,
  WorkspaceListResultSchema,
  subscriptionEventSchema,
} from "../server/backend/protocol.js";
import type { SubscriptionEventEnvelope } from "../server/backend/types.js";
import { createAgentProbeTable } from "../server/backend/agent-probes.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { resetAgentInPane } from "../server/reset.js";
import { RestartError, restartAgent } from "../server/restart.js";
import { isPlainShellForeground } from "../server/shell.js";
import { createRexClient, type RexClient } from "../server/rex/client.js";
import { expectNothingTypedOnceOnlyTheScriptIsLeft } from "./support/launch-script-smoke.js";
import { createDirtyModeFakeCodex } from "./support/dirty-mode-fake-agent.js";
import { prepareIsolatedRexShellEnv } from "./support/e2e-sandbox.js";
import { expectGuardedShiftTab } from "./support/shift-tab-smoke.js";
import { REX_LEAVE_DIRTY_MODES_COMMAND } from "../server/rex/agents.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { parseRexModesPayload, parseRexVersionJson } from "../server/rex/parse.js";
import { REX_BLOCK_EVENT_ARGV_MAX_BYTES } from "../server/rex/transport.js";
import { parseRexPaneId, parseRexWorkspaceId, toRexPaneId } from "../server/rex/ids.js";
import { owning } from "./support/origin-owner.js";

/**
 * Real Superlogical `rex` integration smoke (`npm run test:rex-smoke`).
 *
 * Starts a private `rex server run` whose socket, state, config and home all live under one `/tmp/pmx-rx-*` root
 * (`REX_RUNTIME_DIR` picks the socket directory; `XDG_RUNTIME_DIR` alone does NOT move it off `/run/user/<uid>/rex`),
 * drives it through `RexClient`, and tears it down. The user's own Rex server is never contacted.
 * Skips cleanly when no Superlogical `rex` is on `PATH` (Debian/Fedora ship an unrelated Perl `rex`), unless
 * `PASEO_MUX_E2E_REQUIRED=1` (CI), which turns the skip into a failure.
 */

const execFileAsync = promisify(execFile);

const REX_BIN = "rex";

function detectSuperlogicalRex(): boolean {
  const res = spawnSync(REX_BIN, ["--autostart=false", "version", "--json"], {
    encoding: "utf8",
    env: { ...process.env, REX_AUTOSTART: "0" },
    timeout: 5000,
  });
  return res.error === undefined && res.status === 0 && parseRexVersionJson(res.stdout ?? "") !== null;
}

const hasRex = detectSuperlogicalRex();
if (process.env.PASEO_MUX_E2E_REQUIRED === "1" && !hasRex) {
  throw new Error("PASEO_MUX_E2E_REQUIRED=1 but no Superlogical rex (`rex version --json`) is on PATH");
}

const LEAKY_ENV_PREFIXES = ["REX_", "TMUX"];

async function waitFor<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await read();
  while (!done(last) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    last = await read();
  }
  return last;
}

async function waitForEvent(
  iter: AsyncIterator<SubscriptionEventEnvelope>,
  predicate: (ev: SubscriptionEventEnvelope) => boolean,
  timeoutMs = 10_000,
): Promise<SubscriptionEventEnvelope> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(50, deadline - Date.now());
    const next = await Promise.race([
      iter.next(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), remaining)),
    ]);
    if (next === null) break;
    if (next.done) throw new Error("rex observer stream ended unexpectedly");
    if (predicate(next.value)) return next.value;
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for matching rex observer event`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Raw-mode stdin reader that reports what arrived between the bracketed-paste markers. */
const RECV_PASTE_SCRIPT = [
  'process.stdin.setRawMode(true);',
  'process.stdin.setEncoding("utf8");',
  'let buf = "";',
  'const timer = setTimeout(() => process.exit(1), 15000);',
  'process.stdin.on("data", (chunk) => {',
  '  buf += chunk;',
  '  const end = buf.indexOf("\\x1b[201~");',
  '  if (end !== -1) {',
  '    clearTimeout(timer);',
  '    process.stdin.setRawMode(false);',
  '    const start = buf.indexOf("\\x1b[200~");',
  '    const body = start === -1 ? null : buf.slice(start + 6, end);',
  '    const summary = body !== null && body.length > 64',
  '      ? "LEN=" + body.length + ",UNIFORM=" + (/^x+$/.test(body) ? 1 : 0)',
  '      : JSON.stringify(buf);',
  '    process.stdout.write("GOT_PASTE:" + summary + "\\n");',
  '    process.exit(0);',
  '  }',
  '});',
  // Turn on bracketed-paste mode (DECSET 2004) so Rex frames `paste` events, then signal readiness.
  'process.stdout.write("\\x1b[?2004hPASTE_READY\\n");',
].join("\n");

/** Foreground process with a known argv that stays up until Ctrl-C (or the session's SIGHUP). */
const HOLD_SCRIPT = [
  'const timer = setTimeout(() => process.exit(0), 30000);',
  'process.on("SIGINT", () => { clearTimeout(timer); process.exit(0); });',
  'process.stdout.write("HOLD_READY\\n");',
].join("\n");

const ARGV_MARKER = "PASEO_REX_ARGV_MARKER";

describe.skipIf(!hasRex)("RexClient real rex integration smoke", () => {
  let rexRoot: string;
  let homeDir: string;
  let binDir: string;
  let workDir: string;
  let rexEnv: NodeJS.ProcessEnv;
  let serverProc: ChildProcess | null = null;
  let client: RexClient;
  const trackedPids = new Set<number>();

  async function rexJson(args: string[]): Promise<Record<string, unknown>> {
    const { stdout } = await execFileAsync(REX_BIN, ["--autostart=false", ...args], { env: rexEnv, timeout: 10_000 });
    return JSON.parse(stdout) as Record<string, unknown>;
  }

  async function readText(paneId: string, stripAnsi = true): Promise<string> {
    const read = PaneReadResultSchema.parse(await client.readPane(paneId, { source: "recent", lines: 200, stripAnsi }));
    return read.read.text;
  }

  async function waitForText(paneId: string, needle: string, timeoutMs = 10_000, stripAnsi = true): Promise<string> {
    return waitFor(() => readText(paneId, stripAnsi), (text) => text.includes(needle), timeoutMs);
  }

  async function runInPane(paneId: string, command: string): Promise<void> {
    expect(OkResultSchema.parse(await client.sendText(paneId, command, {}, false))).toEqual({ type: "ok" });
    expect(OkResultSchema.parse(await client.paneSendKeys(paneId, ["Enter"]))).toEqual({ type: "ok" });
  }

  beforeAll(async () => {
    // Keep the root short: Unix socket paths are capped at 104 bytes on macOS (`sun_path`).
    rexRoot = await realpath(await mkdtemp("/tmp/pmx-rx-"));
    homeDir = join(rexRoot, "h");
    binDir = join(rexRoot, "bin");
    const configDir = join(rexRoot, "c");
    const stateDir = join(rexRoot, "s");
    const runtimeDir = join(rexRoot, "r");
    const dataDir = join(rexRoot, "d");
    const cacheDir = join(rexRoot, "k");
    workDir = join(rexRoot, "w");
    await Promise.all(
      [homeDir, binDir, configDir, stateDir, runtimeDir, dataDir, cacheDir, workDir].map((dir) =>
        mkdir(dir, { recursive: true }),
      ),
    );
    await symlink(process.execPath, join(workDir, "node-bin"));
    await writeFile(join(workDir, "recv-paste.mjs"), RECV_PASTE_SCRIPT, "utf8");
    await writeFile(join(workDir, "hold.mjs"), HOLD_SCRIPT, "utf8");
    const probeBin = join(binDir, "paseo-rex-path-probe");
    await writeFile(probeBin, "#!/bin/sh\nprintf 'SANDBOX_PROBE_OK\\n'\n", "utf8");
    await chmod(probeBin, 0o755);

    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (LEAKY_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) delete env[key];
    }
    rexEnv = await prepareIsolatedRexShellEnv({
      baseEnv: {
        ...env,
        XDG_CONFIG_HOME: configDir,
        XDG_STATE_HOME: stateDir,
        XDG_RUNTIME_DIR: runtimeDir,
        XDG_DATA_HOME: dataDir,
        XDG_CACHE_HOME: cacheDir,
        REX_RUNTIME_DIR: runtimeDir,
        REX_AUTOSTART: "0",
        SHELL: "/bin/sh",
      },
      homeDir,
      zdotDir: join(rexRoot, "zdot"),
      pathPrefixDirs: [binDir],
    });

    // Refuse to start unless the client resolves to the sandbox socket: a server on the default
    // `/run/user/<uid>/rex` endpoint would be the user's own (or would land there and leak).
    const probe = spawnSync(REX_BIN, ["--autostart=false", "server", "status", "--json"], {
      encoding: "utf8",
      env: rexEnv,
      timeout: 5000,
    });
    expect(probe.status).not.toBe(0);
    expect(`${probe.stderr}`).toContain(join(runtimeDir, "server.sock"));

    const logFd = openSync(join(rexRoot, "server.log"), "a");
    try {
      serverProc = spawn(
        REX_BIN,
        ["server", "run", "--restore=false", "--no-fs", "--state-dir", join(stateDir, "rex-server")],
        { env: rexEnv, cwd: workDir, stdio: ["ignore", logFd, logFd] },
      );
    } finally {
      closeSync(logFd);
    }
    if (serverProc.pid) trackedPids.add(serverProc.pid);

    const status = await waitFor(
      async () => {
        try {
          return await rexJson(["server", "status", "--json"]);
        } catch {
          return null;
        }
      },
      (value) => value !== null,
      10_000,
    );
    expect(status).not.toBeNull();
    expect(status?.endpoint).toBe(`unix://${join(runtimeDir, "server.sock")}`);
    if (typeof status?.pid === "number") trackedPids.add(status.pid);

    client = createRexClient({
      rexBin: REX_BIN,
      home: homeDir,
      env: rexEnv,
      hookStateDir: join(stateDir, "paseo-mux", "rex-sessions"),
      localCacheTtlMs: 0,
      observerPollMs: 50,
    });
  }, 20_000);

  afterAll(async () => {
    client?.dispose();

    if (rexEnv) {
      try {
        const listed = await rexJson(["ls", "--json"]);
        const sessions = Array.isArray(listed.sessions) ? (listed.sessions as Array<{ session_id?: string }>) : [];
        for (const session of sessions) {
          if (typeof session.session_id === "string") {
            await execFileAsync(REX_BIN, ["--autostart=false", "kill", session.session_id], {
              env: rexEnv,
              timeout: 5000,
            }).catch(() => undefined);
          }
        }
      } catch {
        // Server may already be stopped.
      }
      await execFileAsync(REX_BIN, ["--autostart=false", "server", "stop"], { env: rexEnv, timeout: 10_000 }).catch(
        () => undefined,
      );
    }

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && [...trackedPids].some(isPidAlive)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const survivors = [...trackedPids].filter(isPidAlive);
    for (const pid of survivors) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Exited between check and kill.
      }
    }

    if (rexRoot) {
      await rm(rexRoot, { recursive: true, force: true });
    }
    expect(survivors, "rex server must exit on `rex server stop`").toEqual([]);
  }, 20_000);

  it("exercises session/window/block lifecycle, text/paste/key I/O, process inspection and the observer", async () => {
    // 1. Version/health probe against the isolated, empty server
    const status = await client.rexStatus();
    expect(status).toMatchObject({ installed: true, running: true, sessions: 0, blocks: 0 });
    expect(status.version).toBeTruthy();

    const ping = PingResultSchema.parse(await client.ping());
    expect(ping.type).toBe("pong");
    expect(ping.capabilities).toMatchObject({ backend: "rex", running: true, sessions: 0, blocks: 0 });
    expect(PaneListResultSchema.parse(await client.listPanes()).panes).toEqual([]);
    expect((await client.agentList()).agents).toEqual([]);

    // 2. Workspace = Rex session (`rex new --json`)
    const createdWs = WorkspaceCreatedResultSchema.parse(await client.createWorkspace({ cwd: workDir, label: "smoke" }));
    const workspaceId = createdWs.workspace.workspace_id;
    const rootPaneId = createdWs.root_pane.pane_id;
    expect(workspaceId).toMatch(/^rex:session:[0-9a-f-]{36}$/);
    expect(createdWs.tab.tab_id).toMatch(/^rex:window:[0-9a-f-]{36}$/);
    expect(rootPaneId).toMatch(/^rex:block:[0-9a-f-]{36}$/);

    const workspaces = WorkspaceListResultSchema.parse(await client.listWorkspaces());
    expect(workspaces.workspaces).toHaveLength(1);
    expect(workspaces.workspaces[0]).toMatchObject({ workspace_id: workspaceId, label: "smoke" });

    // 3. Tab = Rex window (`rex window new`)
    const createdTab = TabCreatedResultSchema.parse(
      await client.createTab({ workspaceId, cwd: workDir, label: "second" }),
    );
    const secondTabId = createdTab.tab.tab_id;
    const secondPaneId = createdTab.root_pane.pane_id;
    expect(createdTab.tab.workspace_id).toBe(workspaceId);
    expect(secondTabId).not.toBe(createdWs.tab.tab_id);

    const tabs = TabListResultSchema.parse(await client.listTabs());
    expect(tabs.tabs.map((t) => t.tab_id).sort()).toEqual([createdWs.tab.tab_id, secondTabId].sort());
    const panes = PaneListResultSchema.parse(await client.listPanes());
    expect(panes.panes.map((p) => p.pane_id).sort()).toEqual([rootPaneId, secondPaneId].sort());

    // 4. Literal text via `rex send` (stdin, punctuation verbatim) + Enter via `rex send-key`, read back via `rex capture`
    await runInPane(rootPaneId, "printf '%s%s\\n' PASEO_REX_ LITERAL_OK");
    expect(await waitForText(rootPaneId, "PASEO_REX_LITERAL_OK")).toContain("PASEO_REX_LITERAL_OK");

    // 5. VT capture (`--format=vt`) keeps SGR attributes and expands cursor-forward gaps when stripAnsi is false;
    // the text read drops ANSI escapes.
    // Rex re-encodes the colour it stored, so SGR 31 comes back as 256-colour index 1 (`38;5;1`).
    await runInPane(rootPaneId, "printf '\\033[31m%s\\033[0m\\033[3C%s\\n' PASEO_REX_RED GAP_OK");
    const vt = await waitForText(rootPaneId, "GAP_OK", 10_000, false);
    expect(vt).toMatch(/\u001b\[(?:[0-9;]*;)?(?:31|38;5;1)m(?:\u001b\[[0-9;]*m)*PASEO_REX_RED/);
    expect(stripAnsi(vt)).toContain("PASEO_REX_RED   GAP_OK");
    expect(await readText(rootPaneId)).not.toContain("\u001b[");

    // 6. Bracketed paste via `rex api call block.event <json>` (argv path)
    await runInPane(rootPaneId, "./node-bin recv-paste.mjs");
    expect(await waitForText(rootPaneId, "PASTE_READY")).toContain("PASTE_READY");
    expect(OkResultSchema.parse(await client.sendText(rootPaneId, "PASEO_REX_BRACKET_OK", {}, true))).toEqual({
      type: "ok",
    });
    const bracketed = await waitForText(rootPaneId, "GOT_PASTE:");
    expect(bracketed).toContain('GOT_PASTE:"\\u001b[200~PASEO_REX_BRACKET_OK\\u001b[201~"');

    // 7. Bracketed paste above REX_BLOCK_EVENT_ARGV_MAX_BYTES goes through `block.event -` + stdin
    const bigLength = REX_BLOCK_EVENT_ARGV_MAX_BYTES + 8 * 1024;
    await runInPane(secondPaneId, "./node-bin recv-paste.mjs");
    expect(await waitForText(secondPaneId, "PASTE_READY")).toContain("PASTE_READY");
    expect(OkResultSchema.parse(await client.sendText(secondPaneId, "x".repeat(bigLength), {}, true))).toEqual({
      type: "ok",
    });
    expect(await waitForText(secondPaneId, "GOT_PASTE:", 15_000)).toContain(`GOT_PASTE:LEN=${bigLength},UNIFORM=1`);

    // 8. Real OS process inspection (`block call process`) and process identity.
    // Rex's `process` payload carries no tty and only argv0, so both come from the plugin's own local lookup (`/proc`
    // on Linux, the shared `ps` table on macOS). A null tty silently disables cross-backend dedup
    // (`sameProcessIdentity` needs one on both sides), so compare it with what the pane's own `tty` prints.
    await runInPane(rootPaneId, "printf 'PASEO_REX_%s=%s\\n' TTY \"$(tty)\"");
    const ttyMatch = /PASEO_REX_TTY=(\/dev\/\S+)/.exec(await waitForText(rootPaneId, "PASEO_REX_TTY=/dev/"));
    if (!ttyMatch) throw new Error("the Rex pane's shell did not print its tty");
    const paneTty = ttyMatch[1]!;

    const proc = await waitFor(
      async () => PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(rootPaneId)),
      (p) => p.process_info.foreground_process_group_id === p.process_info.shell_pid,
      5000,
    );
    if (proc.process_info.foreground_process_group_id !== proc.process_info.shell_pid) {
      // Show what Rex itself reported so a platform-specific payload shape is visible in the CI log.
      const sessionId = parseRexWorkspaceId(workspaceId);
      const blockId = parseRexPaneId(rootPaneId);
      const raw = await rexJson(["block", "call", "-s", `${sessionId}`, "-b", `${blockId}`, "process"]).catch(
        (error: unknown) => String(error),
      );
      throw new Error(
        `shell never became the foreground of the idle pane: ${JSON.stringify(proc.process_info)}; raw: ${JSON.stringify(raw)}`,
      );
    }
    expect(proc.process_info.pane_id).toBe(rootPaneId);
    const shellPid = proc.process_info.shell_pid;
    if (typeof shellPid !== "number") throw new Error("rex `block call process` returned no shell pid");
    expect(shellPid).toBeGreaterThan(0);
    expect(proc.process_info.foreground_process_group_id).toBe(shellPid);
    expect(proc.process_info.tty).toBe(paneTty);
    expect(isPidAlive(shellPid)).toBe(true);
    trackedPids.add(shellPid);

    const identity = PaneProcessIdentityResultSchema.parse(await client.inspectProcessIdentity(rootPaneId));
    expect(identity.supported).toBe(true);
    expect(identity.remote).toBe(false);
    expect(identity.pid).toBe(proc.process_info.foreground_process_group_id);
    expect(identity.instanceId).toBeTruthy();
    expect(identity.tty).toBe(paneTty);

    // 8b. A non-shell foreground process: its full argv (agent detection reads it) and the pane tty.
    await runInPane(rootPaneId, `./node-bin hold.mjs ${ARGV_MARKER}`);
    expect(await waitForText(rootPaneId, "HOLD_READY")).toContain("HOLD_READY");
    const held = await waitFor(
      async () => PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(rootPaneId)),
      (p) => p.process_info.foreground_processes[0]?.argv?.includes(ARGV_MARKER) === true,
      5000,
    );
    const heldFg = held.process_info.foreground_processes[0];
    if (!heldFg) throw new Error(`no foreground process while hold.mjs runs: ${JSON.stringify(held.process_info)}`);
    trackedPids.add(heldFg.pid);
    expect(heldFg.pid).not.toBe(shellPid);
    expect(held.process_info.foreground_process_group_id).toBe(heldFg.pid);
    expect(heldFg.argv).toEqual(expect.arrayContaining(["hold.mjs", ARGV_MARKER]));
    expect(heldFg.cmdline).toContain(ARGV_MARKER);
    expect(held.process_info.tty).toBe(paneTty);

    const heldIdentity = PaneProcessIdentityResultSchema.parse(await client.inspectProcessIdentity(rootPaneId));
    expect(heldIdentity).toMatchObject({ supported: true, remote: false, pid: heldFg.pid, tty: paneTty });
    expect(heldIdentity.instanceId).toBeTruthy();
    expect(heldIdentity.instanceId).not.toBe(identity.instanceId);

    expect(OkResultSchema.parse(await client.paneSendKeys(rootPaneId, ["ctrl+c"]))).toEqual({ type: "ok" });
    const backToShell = await waitFor(
      async () => PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(rootPaneId)),
      (p) => p.process_info.foreground_process_group_id === shellPid,
      5000,
    );
    expect(backToShell.process_info.foreground_process_group_id).toBe(shellPid);

    // 9. Observer (polls the snapshot): connect, then a terminal title change in a new window is reported as
    // `pane.updated` (the poll observer reports pane changes, not panes that merely appeared).
    const third = TabCreatedResultSchema.parse(await client.createTab({ workspaceId, cwd: workDir, label: "third" }));
    const thirdPaneId = third.root_pane.pane_id;
    const sub = client.subscribe([{ type: "pane.updated" }]);
    try {
      const iter = sub[Symbol.asyncIterator]();
      const connected = await waitForEvent(iter, (ev) => ev.event === "observer.connected");
      expect(connected.event).toBe("observer.connected");

      await runInPane(thirdPaneId, "printf '\\033]0;%s\\007' PASEO_REX_TITLE");
      const updated = await waitForEvent(iter, (ev) => {
        const pane = (ev.data as { pane?: { pane_id?: string; title?: string | null } } | undefined)?.pane;
        return ev.event === "pane.updated" && pane?.pane_id === thirdPaneId && Boolean(pane.title?.includes("PASEO_REX_TITLE"));
      });
      expect(subscriptionEventSchema.parse(updated).event).toBe("pane.updated");

      // `rex block close` on the window's only block
      expect(OkResultSchema.parse(await client.closePane(thirdPaneId))).toEqual({ type: "ok" });
      const afterClose = await waitFor(
        async () => PaneListResultSchema.parse(await client.listPanes()).panes.map((p) => p.pane_id),
        (ids) => !ids.includes(thirdPaneId),
        5000,
      );
      expect(afterClose).not.toContain(thirdPaneId);
    } finally {
      sub.close();
    }

    // 10. Close the second window, then the session
    expect(OkResultSchema.parse(await client.closeTab(secondTabId))).toEqual({ type: "ok" });
    expect(PaneListResultSchema.parse(await client.listPanes()).panes.map((p) => p.pane_id)).toEqual([rootPaneId]);

    expect(OkResultSchema.parse(await client.closeWorkspace(workspaceId))).toEqual({ type: "ok" });
    expect(PaneListResultSchema.parse(await client.listPanes()).panes).toEqual([]);
    expect(await client.rexStatus()).toMatchObject({ running: true, sessions: 0, blocks: 0 });
  }, 60_000);

  it("delivers one guarded shift+tab as a back-tab, and none for a stale screen or another PID (#589)", async () => {
    await expectGuardedShiftTab(client, workDir);
  }, 30_000);

  // Linux only: how a shebang script is named on macOS has not been checked.
  it.runIf(process.platform === "linux")("types nothing once only the script that ran the agent is left (#657)", async () => {
    await expectNothingTypedOnceOnlyTheScriptIsLeft(client, workDir);
  }, 40_000);

  it("refuses restartAgent on a direct-launch Rex block while keeping the process and pane alive", async () => {
    const claudeDir = join(workDir, "claude");
    await mkdir(claudeDir, { recursive: true });
    const fakeAgentPath = join(claudeDir, "cli.mjs");
    await writeFile(
      fakeAgentPath,
      [
        'const rule = "─".repeat(60);',
        'process.stdout.write("\\x1b]7501;app=claude:state=idle\\x1b\\\\");',
        'process.stdout.write(["Fake Direct Rex Claude", "", rule, "❯ ", rule, "  ? for shortcuts"].join("\\n") + "\\n");',
        "setInterval(() => {}, 10_000);",
      ].join("\n") + "\n",
      "utf8",
    );

    const sessionUuid = "33333333-4444-4555-8666-777777777777";
    const directClient = createRexClient({
      rexBin: REX_BIN,
      home: join(rexRoot, "h"),
      env: rexEnv,
      hookStateDir: join(rexRoot, "s", "paseo-mux", "rex-sessions-direct"),
      localCacheTtlMs: 0,
      observerPollMs: 50,
      probes: createAgentProbeTable([
        {
          kind: "claude",
          appHints: ["claude-code"],
          isProcess: (proc) => claudeAdapter.isOccupant(proc),
        },
      ]),
    });

    const createdWs = WorkspaceCreatedResultSchema.parse(
      await directClient.createWorkspace({ cwd: workDir, label: "direct-restart" }),
    );
    const workspaceId = createdWs.workspace.workspace_id;
    const sessionId = parseRexWorkspaceId(workspaceId);
    if (!sessionId) throw new Error(`unexpected Rex workspace id: ${workspaceId}`);

    try {
      // Launch a genuine direct-command Rex block (`rex run -- ...`) so the agent process itself is the block's
      // root child with no outer shell (`shell_pid === fgPid`) on both Linux and macOS (avoiding `/usr/bin/login`).
      const createdBlock = await rexJson([
        "run",
        "-s",
        sessionId,
        "--cwd",
        workDir,
        "--keep-open",
        "--focus=false",
        "--json",
        "--",
        process.execPath,
        fakeAgentPath,
        "--resume",
        sessionUuid,
      ]);
      const directBlockId =
        typeof createdBlock.block_id === "string"
          ? createdBlock.block_id
          : Array.isArray(createdBlock.block_ids) && typeof createdBlock.block_ids[0] === "string"
            ? createdBlock.block_ids[0]
            : null;
      if (!directBlockId) {
        throw new Error(`unexpected 'rex run --json' output: ${JSON.stringify(createdBlock)}`);
      }
      const paneId = toRexPaneId(directBlockId);

      let directPid = 0;
      let lastAgent: unknown = null;
      let lastProc: unknown = null;
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const listed = await directClient.agentList();
        const agent = listed.agents.find((a) => a.pane_id === paneId);
        const proc = await directClient
          .paneProcessInfo(paneId)
          .then((r) => PaneProcessInfoResultSchema.parse(r).process_info)
          .catch(() => null);
        lastAgent = agent ?? null;
        lastProc = proc;
        if (
          agent?.agent === "claude" &&
          agent.agent_status === "idle" &&
          agent.agent_session?.value === sessionUuid &&
          proc?.shell_pid &&
          proc.shell_pid === proc.foreground_process_group_id
        ) {
          directPid = proc.foreground_process_group_id;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      if (directPid <= 0) {
        const screen = await readText(paneId).catch((e: unknown) => `<read failed: ${String(e)}>`);
        throw new Error(
          `direct-launch Rex block never became ready idle claude agent (shell_pid === fgPid): agent=${JSON.stringify(lastAgent)}; proc=${JSON.stringify(lastProc)}; screen=${JSON.stringify(screen)}`,
        );
      }
      trackedPids.add(directPid);

      const err = await restartAgent(
        { request: directClient.request.bind(directClient) },
        claudeAdapter,
        { terminalId: paneId, paneId },
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RestartError);
      expect(String(err)).toMatch(/running directly as the pane's root process.*close the pane/);

      // Process and pane MUST still be alive!
      expect(isPidAlive(directPid)).toBe(true);
      expect((await directClient.listPanes()).panes.some((p) => p.pane_id === paneId)).toBe(true);
    } finally {
      directClient.dispose();
      await client.closeWorkspace(workspaceId).catch(() => undefined);
    }
  }, 30_000);

  it("restarts and /clear-resets a dirty-mode agent cleanly in /bin/sh on Rex (clearing alternate screen + Kitty + bracketed paste) with stale shell buffer and quoted/spaced args (#498, #501)", async () => {
    // Rex keeps the stopped agent's `idle` status record, so a relaunched process looks ready before it has touched
    // the terminal. The delay makes that window certain: `waitForCodexPid` must wait for the new process's own modes.
    const fakeCodex = await createDirtyModeFakeCodex(workDir, { startupDelayMs: 500 });
    const sessionUuid = "66666666-7777-4888-8999-aaaaaaaaaaaa";
    const codexClient = createRexClient({
      rexBin: REX_BIN,
      home: join(rexRoot, "h"),
      env: rexEnv,
      hookStateDir: join(rexRoot, "s", "paseo-mux", "rex-sessions-dirty"),
      localCacheTtlMs: 0,
      observerPollMs: 50,
      probes: createAgentProbeTable([
        {
          kind: "codex",
          appHints: ["codex"],
          isProcess: (proc) => codexAdapter.isOccupant(proc),
        },
      ]),
    });

    const createdWs = WorkspaceCreatedResultSchema.parse(
      await codexClient.createWorkspace({ cwd: workDir, label: "dirty-sh-rex" }),
    );
    const workspaceId = createdWs.workspace.workspace_id;
    const paneId = createdWs.root_pane.pane_id;
    const sessionId = parseRexWorkspaceId(workspaceId)!;
    const blockId = parseRexPaneId(paneId)!;

    const waitForCodexPid = async (excludePid = 0, expectSession?: string): Promise<number> => {
      const deadline = Date.now() + 12_000;
      let lastAgent: unknown = null;
      let lastProc: unknown = null;
      let lastModes: unknown = null;
      while (Date.now() < deadline) {
        const listed = await codexClient.agentList({}, paneId, true);
        const agent = listed.agents.find((a) => a.pane_id === paneId);
        const proc = await codexClient
          .paneProcessInfo(paneId)
          .then((r) => PaneProcessInfoResultSchema.parse(r).process_info)
          .catch(() => null);
        lastAgent = agent ?? null;
        lastProc = proc;
        const modes = await rexJson(["block", "call", "-s", sessionId, "-b", blockId, "modes"])
          .then(parseRexModesPayload)
          .catch(() => null);
        lastModes = modes;
        const pid = proc?.foreground_process_group_id ?? 0;
        if (
          modes?.screen === "alternate" &&
          modes.bracketedPaste === true &&
          agent?.agent === "codex" &&
          agent.agent_status === "idle" &&
          pid > 0 &&
          pid !== excludePid &&
          proc &&
          codexAdapter.isOccupant(proc) &&
          (!expectSession || agent.agent_session?.value === expectSession)
        ) {
          return pid;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      const screen = await readText(paneId).catch(() => "");
      throw new Error(`Timed out waiting for fake codex on ${paneId}: agent=${JSON.stringify(lastAgent)}; proc=${JSON.stringify(lastProc)}; modes=${JSON.stringify(lastModes)}; screen=${JSON.stringify(screen)}`);
    };

    try {
      // Wait for initial shell prompt to be live, then exec into /bin/sh so even macOS `/usr/bin/login`
      // panes deterministically run POSIX `/bin/sh` (bash 3.2) without user rc hooks.
      const initShell = await waitFor(
        () => codexClient.paneProcessInfo(paneId).then((r) => PaneProcessInfoResultSchema.parse(r).process_info).catch(() => null),
        (proc) => Boolean(proc && !proc.foreground_unknown && isPlainShellForeground(proc)),
        8_000,
      );
      expect(initShell).not.toBeNull();

      await codexClient.sendText(paneId, `export PATH='${fakeCodex.binDir}':"$PATH"; exec /bin/sh`, {}, false);
      await codexClient.paneSendKeys(paneId, ["Enter"]);
      const shProc = await waitFor(
        () => codexClient.paneProcessInfo(paneId).then((r) => PaneProcessInfoResultSchema.parse(r).process_info).catch(() => null),
        (proc) =>
          Boolean(
            proc &&
              !proc.foreground_unknown &&
              isPlainShellForeground(proc) &&
              proc.foreground_processes.some((p) => /(?:^|\/)sh$/.test(p.name) || /(?:^|\/)sh$/.test(p.argv?.[0] ?? "")),
          ),
        8_000,
      );
      expect(shProc).not.toBeNull();

      // Fill the scrollback (well past one screen) so a terminal reset that wipes history is caught.
      const SCROLL_LINES = 150;
      await codexClient.sendText(
        paneId,
        `i=1; while [ $i -le ${SCROLL_LINES} ]; do echo SCROLL_MARK_$i; i=$((i+1)); done`,
        {},
        false,
      );
      await codexClient.paneSendKeys(paneId, ["Enter"]);
      await waitFor(
        () => codexClient.readPane(paneId, { source: "recent", lines: 2000, stripAnsi: true }).then((r) => PaneReadResultSchema.parse(r).read.text),
        (text) => text.includes(`SCROLL_MARK_${SCROLL_LINES}`),
        8_000,
      );
      const expectScrollbackIntact = async (when: string): Promise<void> => {
        const text = PaneReadResultSchema.parse(
          await codexClient.readPane(paneId, { source: "recent", lines: 2000, stripAnsi: true }),
        ).read.text;
        const lines = new Set(text.split("\n").map((l) => l.trim()));
        const missing: number[] = [];
        for (let n = 1; n <= SCROLL_LINES; n += 1) if (!lines.has(`SCROLL_MARK_${n}`)) missing.push(n);
        expect(missing, `scrollback lines lost ${when}`).toEqual([]);
      };
      const waitForShell = () =>
        waitFor(
          () => codexClient.paneProcessInfo(paneId).then((r) => PaneProcessInfoResultSchema.parse(r).process_info).catch(() => null),
          (proc) => Boolean(proc && !proc.foreground_unknown && isPlainShellForeground(proc)),
          6_000,
        );
      // While an agent holds the alternate screen only that screen is readable, so to measure what a Restart or
      // /clear did to the scrollback: stop the agent, leave the alternate screen from the test (not the code under
      // test) and read the history back.
      const stopAgentAndExpectScrollback = async (pid: number, when: string): Promise<void> => {
        process.kill(pid, "SIGTERM");
        await waitForShell();
        // Raw bytes (`rex send`), because `send-key enter` is Kitty-encoded while the dead agent's modes are on.
        const sent = spawnSync(REX_BIN, ["--autostart=false", "send", "-s", sessionId, "-b", blockId], {
          env: rexEnv,
          input: `\x05\x15${REX_LEAVE_DIRTY_MODES_COMMAND}\r`,
          timeout: 10_000,
        });
        expect(sent.status, String(sent.stderr)).toBe(0);
        await waitFor(
          () => rexJson(["block", "call", "-s", sessionId, "-b", blockId, "modes"]).then(parseRexModesPayload),
          (modes) => modes?.screen === "primary",
          6_000,
        );
        await expectScrollbackIntact(when);
      };
      const relaunchCodex = async (excludePid: number): Promise<number> => {
        await codexClient.sendText(paneId, `codex --no-daemon resume ${sessionUuid}`, {}, false);
        await codexClient.paneSendKeys(paneId, ["Enter"]);
        const pid = await waitForCodexPid(excludePid, sessionUuid);
        trackedPids.add(pid);
        return pid;
      };

      await expectScrollbackIntact("baseline before any agent");

      await codexClient.sendText(paneId, `codex --no-daemon resume ${sessionUuid}`, {}, false);
      await codexClient.paneSendKeys(paneId, ["Enter"]);
      const pid1 = await waitForCodexPid(0, sessionUuid);
      trackedPids.add(pid1);

      // Confirm Rex reports alternate screen + bracketed_paste before SIGTERM.
      const dirtyModes = parseRexModesPayload(await rexJson(["block", "call", "-s", sessionId, "-b", blockId, "modes"]));
      expect(dirtyModes).toMatchObject({ screen: "alternate", bracketedPaste: true });

      // Control: launching and stopping a dirty-mode agent by hand keeps the history (proves the probe works).
      await stopAgentAndExpectScrollback(pid1, "after a manual launch and SIGTERM (control)");
      const pid1b = await relaunchCodex(pid1);

      // 1. Restart via `restartAgent`: SIGTERM leaves screen="alternate" + Kitty flags=15 + bracketed_paste;
      //    `pane.reset_terminal` clears modes and single raw `rex send` (\x05\x15<cmd>\r) relaunches cleanly.
      const restarted = await restartAgent(
        { request: codexClient.request.bind(codexClient), capabilities: codexClient.capabilities.bind(codexClient) },
        codexAdapter,
        { terminalId: paneId, paneId },
      );
      expect(restarted.pid).not.toBe(pid1b);
      trackedPids.add(restarted.pid);
      expect(await waitForCodexPid(pid1b, sessionUuid)).toBe(restarted.pid);
      await stopAgentAndExpectScrollback(restarted.pid, "after Restart");
      const pid2 = await relaunchCodex(restarted.pid);

      // 2. Stage 2 `/clear` reset via `resetAgentInPane` (argv-pinned session skips Stage 1).
      const stage2Adapter = { ...codexAdapter, checkPromptInput: async () => null, checkResetInput: async () => null };
      const resetRes = await resetAgentInPane(
        { request: codexClient.request.bind(codexClient), capabilities: codexClient.capabilities.bind(codexClient) },
        stage2Adapter,
        { cwd: workDir, env: {}, mcpServers: {}, settings: {}, persist: true },
        { terminalId: paneId, paneId, owner: owning(sessionUuid) },
        new AbortController().signal,
      );
      expect(resetRes).not.toBeNull();
      const pid3 = await waitForCodexPid(pid2);
      trackedPids.add(pid3);
      await stopAgentAndExpectScrollback(pid3, "after /clear");
      const pid3b = await relaunchCodex(pid3);

      // 3. After SIGTERM leaves screen="alternate" + Kitty flags=15, verify startAgent refuses BEFORE resetTerminal,
      //    then succeeds after resetTerminal even with stale shell buffer and quoted/spaced args!
      process.kill(pid3b, "SIGTERM");
      const shellProc = await waitForShell();
      const shellPid = shellProc?.foreground_process_group_id ?? 0;
      expect(shellPid).toBeGreaterThan(0);

      // Alternate screen guard still blocks raw startAgent before resetTerminal.
      await expect(
        codexClient.startAgent({ paneId, kind: "codex", name: "blocked-alt", expectedPid: shellPid }),
      ).rejects.toMatchObject({ code: "agent_pane_busy" });

      // Reset terminal modes, inject stale buffer junk into /bin/sh, then startAgent with quoted/spaced args.
      expect(await codexClient.resetTerminal(paneId, { expectedPid: shellPid })).toEqual({ type: "ok" });
      // The screen is primary on return; the shell finishes printing the rest of the sequence right after.
      await waitFor(
        () => rexJson(["block", "call", "-s", sessionId, "-b", blockId, "modes"]).then(parseRexModesPayload),
        (modes) => modes?.screen === "primary" && modes.bracketedPaste === false,
        4_000,
      );
      await expectScrollbackIntact("after reset_terminal");
      await codexClient.sendText(paneId, "STALE_JUNK_REX_LINE", { expectedPid: shellPid }, false);
      await codexClient.startAgent({
        paneId,
        kind: "codex",
        name: "codex-quoted-rex",
        args: ["-c", "approval_policy=on-request", "resume", "sess with space"],
        expectedPid: shellPid,
      });
      const pid4 = await waitForCodexPid(pid3b);
      trackedPids.add(pid4);

      const launches = await fakeCodex.readLaunches();
      expect(launches.length).toBeGreaterThanOrEqual(4);
      expect(launches.at(-1)).toEqual({
        pid: pid4,
        argv: ["--no-daemon", "-c", "approval_policy=on-request", "resume", "sess with space"],
      });
      const screen = await readText(paneId);
      expect(screen).not.toContain("command not found");
      expect(screen).not.toContain("01;5u");
      expect(screen).not.toContain("STALE_JUNK_REX_LINE");
    } finally {
      codexClient.dispose();
      await client.closeWorkspace(workspaceId).catch(() => undefined);
    }
  }, 45_000);

  it("pane.reset_terminal on the primary screen with a saved cursor above leaves every visible and scrollback line intact and the prompt after them", async () => {
    const created = WorkspaceCreatedResultSchema.parse(await client.createWorkspace({ cwd: workDir, label: "reset-primary" }));
    const paneId = created.root_pane.pane_id;
    const getProc = () => client.paneProcessInfo(paneId).then((r) => PaneProcessInfoResultSchema.parse(r).process_info).catch(() => null);
    const isShell = (proc: Awaited<ReturnType<typeof getProc>>) => Boolean(proc && !proc.foreground_unknown && isPlainShellForeground(proc));
    try {
      await waitFor(getProc, isShell, 8_000);
      await runInPane(paneId, "exec /bin/sh");
      await waitFor(getProc, (proc) => isShell(proc) && proc!.foreground_processes.some((p) => /(?:^|\/)sh$/.test(p.name)), 8_000);
      const run = async (command: string, needle: string): Promise<void> => {
        await runInPane(paneId, command);
        await waitFor(() => readText(paneId), (text) => text.split("\n").some((l) => l.trim() === needle), 8_000);
      };
      // History beyond one screen, then visible lines, with a cursor save slot filled ABOVE the final cursor row by
      // a previous alternate-screen program that exited cleanly (so the pane is on the primary screen).
      await run("i=1; while [ $i -le 60 ]; do echo SCROLL_MARK_$i; i=$((i+1)); done", "SCROLL_MARK_60");
      await run("echo TOP_1; echo TOP_2", "TOP_2");
      await run("printf '\\033[?1049h'; echo ALT_SCREEN_TEXT; printf '\\033[?1049l'; echo ALT_DONE", "ALT_DONE");
      await run("i=1; while [ $i -le 6 ]; do echo VIS_MARK_$i; i=$((i+1)); done", "VIS_MARK_6");
      const modes = parseRexModesPayload(await rexJson(["block", "call", "-s", parseRexWorkspaceId(created.workspace.workspace_id)!, "-b", parseRexPaneId(paneId)!, "modes"]));
      expect(modes?.screen).toBe("primary");

      const shellPid = (await getProc())?.foreground_process_group_id ?? 0;
      expect(shellPid).toBeGreaterThan(0);
      expect(await client.resetTerminal(paneId, { expectedPid: shellPid })).toEqual({ type: "ok" });
      await waitFor(() => readText(paneId), (text) => text.includes("printf '\\033[?1049l"), 8_000);
      await new Promise((r) => setTimeout(r, 500));

      const text = PaneReadResultSchema.parse(await client.readPane(paneId, { source: "recent", lines: 2000, stripAnsi: true })).read.text;
      const lines = text.split("\n").map((l) => l.trim());
      const expected = [
        ...Array.from({ length: 60 }, (_, i) => `SCROLL_MARK_${i + 1}`),
        "TOP_1",
        "TOP_2",
        "ALT_DONE",
        ...Array.from({ length: 6 }, (_, i) => `VIS_MARK_${i + 1}`),
      ];
      let from = 0;
      const missing: string[] = [];
      for (const line of expected) {
        const at = lines.indexOf(line, from);
        if (at === -1) missing.push(line);
        else from = at + 1;
      }
      expect(missing, `lines lost or reordered by the reset:\n${text}`).toEqual([]);
      // The printed reset command and the new prompt come after the last marker, not on top of earlier lines.
      const echo = lines.findIndex((l, i) => i >= from && l.includes("printf '\\033[?1049l"));
      expect(echo, text).toBeGreaterThan(-1);
      expect(lines.slice(echo + 1).some((l) => /[#$]$/.test(l))).toBe(true);
    } finally {
      await client.closeWorkspace(created.workspace.workspace_id).catch(() => undefined);
    }
  }, 60_000);

  it("isolates HOME and keeps sandbox binDir first on PATH in both interactive and rex-run command blocks (#584)", async () => {
    const created = WorkspaceCreatedResultSchema.parse(
      await client.createWorkspace({ cwd: workDir, label: "shell-isolation" }),
    );
    const workspaceId = created.workspace.workspace_id;
    const sessionId = parseRexWorkspaceId(workspaceId);
    if (!sessionId) throw new Error(`unexpected Rex workspace id: ${workspaceId}`);
    const interactiveOut = join(workDir, "interactive-env.txt");
    const runOut = join(workDir, "run-env.txt");

    try {
      await runInPane(
        created.root_pane.pane_id,
        `printf 'HOME=%s\\nPATH=%s\\nPROBE=%s\\nDONE=1\\n' "$HOME" "$PATH" "$(command -v paseo-rex-path-probe)" > ${JSON.stringify(interactiveOut)}`,
      );
      const interactiveRaw = await waitFor(
        () => readFile(interactiveOut, "utf8").catch(() => ""),
        (text) => text.includes("DONE=1"),
        10_000,
      );
      const interactiveMap = Object.fromEntries(
        interactiveRaw
          .trim()
          .split("\n")
          .map((line) => {
            const eq = line.indexOf("=");
            return [line.slice(0, eq), line.slice(eq + 1)];
          }),
      );
      expect(interactiveMap.HOME).toBe(homeDir);
      expect(interactiveMap.PATH?.split(delimiter)[0]).toBe(binDir);
      expect(interactiveMap.PROBE).toBe(join(binDir, "paseo-rex-path-probe"));

      // Command blocks (`rex run -- ...`, used by `+ New`) execute via the non-interactive login shell
      // (`.zprofile` without `.zshrc`), which on macOS still runs `/etc/zprofile` (`path_helper`).
      await rexJson([
        "run",
        "-s",
        sessionId,
        "--cwd",
        workDir,
        "--focus=false",
        "--json",
        "--",
        "/bin/sh",
        "-c",
        `printf 'HOME=%s\\nPATH=%s\\nPROBE=%s\\nDONE=1\\n' "$HOME" "$PATH" "$(command -v paseo-rex-path-probe)" > ${JSON.stringify(runOut)}`,
      ]);
      const runRaw = await waitFor(
        () => readFile(runOut, "utf8").catch(() => ""),
        (text) => text.includes("DONE=1"),
        10_000,
      );
      const runMap = Object.fromEntries(
        runRaw
          .trim()
          .split("\n")
          .map((line) => {
            const eq = line.indexOf("=");
            return [line.slice(0, eq), line.slice(eq + 1)];
          }),
      );
      expect(runMap.HOME).toBe(homeDir);
      expect(runMap.PATH?.split(delimiter)[0]).toBe(binDir);
      expect(runMap.PROBE).toBe(join(binDir, "paseo-rex-path-probe"));
    } finally {
      await client.closeWorkspace(workspaceId).catch(() => undefined);
    }
  }, 30_000);
});
