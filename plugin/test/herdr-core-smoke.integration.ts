import { execFile, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  OkResultSchema,
  PaneInterruptResultSchema,
  PaneListResultSchema,
  PaneProcessIdentityResultSchema,
  PaneProcessInfoResultSchema,
  PaneReadResultSchema,
  PingResultSchema,
  TabCreatedResultSchema,
  TabListResultSchema,
  WorkspaceCreatedResultSchema,
  WorkspaceListResultSchema,
  subscriptionAgentStatusChangedSchema,
  subscriptionEventSchema,
} from "../server/backend/protocol.js";
import type { SubscriptionEventEnvelope } from "../server/backend/types.js";
import { createAgentProbeTable } from "../server/backend/agent-probes.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { resolveHerdrCoreSocketPath } from "../server/herdr-core/transport.js";
import { createHerdrCoreClient, type HerdrCoreClient } from "../server/herdr-core/client.js";
import { resetAgentInPane } from "../server/reset.js";
import { RestartError, restartAgent } from "../server/restart.js";
import { createDirtyModeFakeCodex } from "./support/dirty-mode-fake-agent.js";
import { expectNothingTypedOnceOnlyTheScriptIsLeft } from "./support/launch-script-smoke.js";
import { expectGuardedShiftTab } from "./support/shift-tab-smoke.js";
import { owning } from "./support/origin-owner.js";

const execFileAsync = promisify(execFile);

const HC_BIN = "herdr-core";
const HC_SESSION = "s";

function detectHerdrCoreBinary(): boolean {
  const res = spawnSync(HC_BIN, ["--version"], { stdio: "ignore", timeout: 5000 });
  return res.error === undefined && res.status === 0;
}

const hasHerdrCore = detectHerdrCoreBinary();
if (process.env.PASEO_MUX_E2E_REQUIRED === "1" && !hasHerdrCore) {
  throw new Error("PASEO_MUX_E2E_REQUIRED=1 but no herdr-core (`herdr-core --version`) is on PATH");
}

const ARGV_MARKER = "PASEO_HC_ARGV_MARKER";

async function waitForOutput(
  read: () => Promise<string>,
  needle: string,
  timeoutMs = 10_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    last = await read();
    if (last.includes(needle)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return last;
}

async function waitForEvent(
  iter: AsyncIterator<SubscriptionEventEnvelope>,
  predicate: (ev: SubscriptionEventEnvelope) => boolean,
  timeoutMs = 8000,
): Promise<SubscriptionEventEnvelope> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(50, deadline - Date.now());
    const next = await Promise.race([
      iter.next(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), remaining)),
    ]);
    if (next === null) break;
    if (next.done) throw new Error("herdr-core observer stream ended unexpectedly");
    if (predicate(next.value)) return next.value;
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for matching herdr-core observer event`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!hasHerdrCore)("HerdrCoreClient real herdr-core integration smoke", () => {
  let hcRoot: string;
  let homeDir: string;
  let configDir: string;
  let stateDir: string;
  let runtimeDir: string;
  let dataDir: string;
  let cacheDir: string;
  let hookStateDir: string;
  let workDir: string;
  let hcEnv: NodeJS.ProcessEnv;
  let expectedSocketPath: string;
  let client: HerdrCoreClient;
  const trackedPids = new Set<number>();

  async function recordServerPids(): Promise<void> {
    try {
      const { stdout } = await execFileAsync(HC_BIN, ["server", "status", "--json"], {
        env: hcEnv,
        timeout: 5000,
      });
      const parsed = JSON.parse(stdout) as { pid?: number; holders?: Array<{ pid?: number }> };
      if (typeof parsed.pid === "number" && parsed.pid > 0) trackedPids.add(parsed.pid);
      for (const h of parsed.holders ?? []) {
        if (typeof h?.pid === "number" && h.pid > 0) trackedPids.add(h.pid);
      }
    } catch {
      // Server may already be stopped.
    }
  }

  beforeAll(async () => {
    // Unix socket paths on macOS are capped at 104 bytes (`sun_path`). Keep the isolated root short under `/tmp`
    // because herdr-core places both `<session>.sock` and `<session>.holder.<8hex>.sock` under `XDG_RUNTIME_DIR`.
    hcRoot = await realpath(await mkdtemp("/tmp/pmx-hc-"));
    homeDir = join(hcRoot, "h");
    configDir = join(hcRoot, "c");
    stateDir = join(hcRoot, "s");
    runtimeDir = join(hcRoot, "r");
    dataDir = join(hcRoot, "d");
    cacheDir = join(hcRoot, "k");
    hookStateDir = join(hcRoot, "hooks");
    workDir = join(hcRoot, "w");

    await Promise.all([
      mkdir(homeDir, { recursive: true }),
      mkdir(join(configDir, "herdr-core"), { recursive: true }),
      mkdir(stateDir, { recursive: true }),
      mkdir(runtimeDir, { recursive: true }),
      mkdir(dataDir, { recursive: true }),
      mkdir(cacheDir, { recursive: true }),
      mkdir(hookStateDir, { recursive: true }),
      mkdir(workDir, { recursive: true }),
    ]);

    // Deterministic POSIX shell and no unsolicited agent notes in the isolated test daemon.
    await writeFile(
      join(configDir, "herdr-core", "config.toml"),
      'notes = false\nshell = ["/bin/sh"]\n',
      "utf8",
    );
    await symlink(process.execPath, join(workDir, "node-bin"));

    hcEnv = {
      ...process.env,
      HOME: homeDir,
      XDG_CONFIG_HOME: configDir,
      XDG_STATE_HOME: stateDir,
      XDG_RUNTIME_DIR: runtimeDir,
      XDG_DATA_HOME: dataDir,
      XDG_CACHE_HOME: cacheDir,
      HC_SESSION,
    };
    delete hcEnv.HC_SOCKET;
    delete hcEnv.HC_TERMINAL_ID;

    expectedSocketPath = resolveHerdrCoreSocketPath({
      home: homeDir,
      env: hcEnv,
      session: HC_SESSION,
    });

    const { stdout } = await execFileAsync(HC_BIN, ["server", "start", "--json"], {
      env: hcEnv,
      timeout: 10_000,
    });
    const started = JSON.parse(stdout) as { pid?: number };
    if (typeof started.pid === "number" && started.pid > 0) {
      trackedPids.add(started.pid);
    }

    client = createHerdrCoreClient({
      home: homeDir,
      env: hcEnv,
      session: HC_SESSION,
      hookStateDir,
      snapshotCacheTtlMs: 0,
    });
  }, 15_000);

  afterAll(async () => {
    client?.dispose();

    if (hcEnv) {
      await recordServerPids();
      try {
        const { stdout } = await execFileAsync(HC_BIN, ["ls", "--json"], {
          env: hcEnv,
          timeout: 5000,
        });
        const terms = JSON.parse(stdout) as Array<{ address?: string }>;
        if (Array.isArray(terms)) {
          for (const t of terms) {
            if (typeof t?.address === "string" && t.address) {
              await execFileAsync(HC_BIN, ["kill", t.address, "--json"], {
                env: hcEnv,
                timeout: 5000,
              }).catch(() => undefined);
            }
          }
        }
      } catch {
        // Server may already be stopped or have no terminals.
      }

      try {
        await execFileAsync(HC_BIN, ["server", "stop", "--json"], {
          env: hcEnv,
          timeout: 10_000,
        });
      } catch {
        // Ignore if already stopped.
      }

      // Give the daemon and holder a brief grace window to exit, then force-kill only our isolated PIDs if any remain.
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && [...trackedPids].some(isPidAlive)) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      for (const pid of trackedPids) {
        if (isPidAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Exited between check and kill.
          }
        }
      }
    }

    if (hcRoot) {
      await rm(hcRoot, { recursive: true, force: true });
    }
  }, 15_000);

  it("exercises workspace/tab/pane lifecycle, text/bracketed/key I/O, process inspection, identity, and observer", async () => {
    // 1. Daemon status & ping
    const status = await client.hcStatus();
    expect(status.available).toBe(true);
    expect(status.socketPath).toBe(expectedSocketPath);
    expect(status.version).toBeTruthy();
    expect(status.liveTerminals).toBe(0);

    const ping = PingResultSchema.parse(await client.ping());
    expect(ping.type).toBe("pong");
    expect(ping.capabilities).toMatchObject({
      backend: "herdr-core",
      liveTerminals: 0,
      socketPath: expectedSocketPath,
    });
    expect(PaneListResultSchema.parse(await client.listPanes()).panes).toEqual([]);
    expect((await client.agentList()).agents).toEqual([]);

    // 2. Create workspace (real terminal.run)
    const createdWs = WorkspaceCreatedResultSchema.parse(
      await client.createWorkspace({ cwd: workDir, label: "smoke" }),
    );
    const workspaceId = createdWs.workspace.workspace_id;
    const rootPaneId = createdWs.root_pane.pane_id;
    expect(workspaceId).toBe("hc:ws:smoke");
    expect(rootPaneId).toMatch(/^hc:t\d+$/);
    await recordServerPids();

    const workspaces = WorkspaceListResultSchema.parse(await client.listWorkspaces());
    expect(workspaces.workspaces).toHaveLength(1);
    expect(workspaces.workspaces[0]).toMatchObject({
      workspace_id: workspaceId,
      label: "smoke",
      pane_count: 1,
      tab_count: 1,
    });

    // 3. Create second tab in workspace
    const createdTab = TabCreatedResultSchema.parse(
      await client.createTab({ workspaceId, cwd: workDir, label: "second" }),
    );
    const secondTabId = createdTab.tab.tab_id;
    const secondPaneId = createdTab.root_pane.pane_id;
    expect(secondTabId).toMatch(/^hc:tab:smoke:tb[0-9a-f]{32}$/);
    expect(secondTabId).not.toBe(createdWs.tab.tab_id);
    expect(secondPaneId).toMatch(/^hc:t\d+$/);

    const tabs = TabListResultSchema.parse(await client.listTabs());
    expect(tabs.tabs).toHaveLength(2);
    expect(tabs.tabs.map((t) => t.tab_id)).toEqual(expect.arrayContaining([createdWs.tab.tab_id, secondTabId]));

    const panes = PaneListResultSchema.parse(await client.listPanes());
    expect(panes.panes).toHaveLength(2);
    expect(panes.panes.map((p) => p.pane_id)).toEqual(expect.arrayContaining([rootPaneId, secondPaneId]));

    // 4. Send literal text (including punctuation like `_`, `%`, `'`, `\`) + Enter key and read via terminal.read
    expect(
      OkResultSchema.parse(await client.sendText(rootPaneId, "printf '%s%s\\n' PASEO_HC_ LITERAL_OK", {}, false)),
    ).toEqual({ type: "ok" });
    expect(OkResultSchema.parse(await client.paneSendKeys(rootPaneId, ["Enter"]))).toEqual({ type: "ok" });

    const literalOut = await waitForOutput(async () => {
      const read = PaneReadResultSchema.parse(
        await client.readPane(rootPaneId, { source: "recent", lines: 50 }),
      );
      return read.read.text;
    }, "PASEO_HC_LITERAL_OK");
    expect(literalOut).toContain("PASEO_HC_LITERAL_OK");

    // 5. Send bracketed paste (framed terminal.attach channel) + Return key and verify verbatim framed delivery
    await writeFile(
      join(workDir, "recv-paste.mjs"),
      [
        'process.stdin.setRawMode(true);',
        'process.stdin.setEncoding("utf8");',
        'let buf = "";',
        'const timer = setTimeout(() => process.exit(1), 8000);',
        'process.stdin.on("data", (chunk) => {',
        '  buf += chunk;',
        '  if (buf.includes("\\x1b[201~")) {',
        '    clearTimeout(timer);',
        '    process.stdin.setRawMode(false);',
        '    process.stdout.write("GOT_PASTE:" + JSON.stringify(buf) + "\\n");',
        '    process.exit(0);',
        '  }',
        '});',
        'process.stdout.write("PASTE_READY\\n");',
      ].join("\n"),
      "utf8",
    );
    await client.sendText(rootPaneId, "./node-bin recv-paste.mjs", {}, false);
    expect(OkResultSchema.parse(await client.paneSendKeys(rootPaneId, ["Return"]))).toEqual({ type: "ok" });

    const pasteReady = await waitForOutput(async () => {
      const read = PaneReadResultSchema.parse(
        await client.readPane(rootPaneId, { source: "recent", lines: 50 }),
      );
      return read.read.text;
    }, "PASTE_READY");
    expect(pasteReady).toContain("PASTE_READY");

    expect(
      OkResultSchema.parse(await client.sendText(rootPaneId, "PASEO_HC_BRACKET_OK", {}, true)),
    ).toEqual({ type: "ok" });

    const bracketedOut = await waitForOutput(async () => {
      const read = PaneReadResultSchema.parse(
        await client.readPane(rootPaneId, { source: "recent", lines: 50 }),
      );
      return read.read.text;
    }, 'GOT_PASTE:"\\u001b[200~PASEO_HC_BRACKET_OK\\u001b[201~"');
    expect(bracketedOut).toContain('GOT_PASTE:"\\u001b[200~PASEO_HC_BRACKET_OK\\u001b[201~"');

    // 6. Real OS process inspection (`pane.process_info`) and process identity (`pane.process_identity`).
    // `herdr-core` populates `terminal.foreground` asynchronously on its foreground poll interval, so it can be empty or
    // still name the `node-bin` of step 5 after that exited. Wait for the shell, which outlives the checks below.
    let procResult = PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(rootPaneId));
    const shellInForeground = () =>
      procResult.process_info.foreground_processes.some(({ pid }) => pid === procResult.process_info.shell_pid);
    const procDeadline = Date.now() + 5000;
    while (!shellInForeground() && Date.now() < procDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      procResult = PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(rootPaneId));
    }
    expect(procResult.process_info.pane_id).toBe(rootPaneId);
    expect(procResult.process_info.shell_pid).toBeGreaterThan(0);
    expect(procResult.process_info.foreground_process_group_id).toBe(procResult.process_info.shell_pid);
    expect(procResult.process_info.foreground_processes.length).toBeGreaterThan(0);

    const liveIdentity = PaneProcessIdentityResultSchema.parse(
      await client.request("pane.process_identity", { pane_id: rootPaneId }),
    );
    expect(liveIdentity.supported).toBe(true);
    expect(liveIdentity.remote).toBe(false);
    expect(liveIdentity.host).toBeNull();
    expect(liveIdentity.pid).toBe(procResult.process_info.foreground_process_group_id);
    expect(typeof liveIdentity.instanceId).toBe("string");
    expect(liveIdentity.instanceId!.length).toBeGreaterThan(0);

    const cachedIdentity = PaneProcessIdentityResultSchema.parse(
      await client.inspectProcessIdentity(rootPaneId, {}, true),
    );
    expect(cachedIdentity.supported).toBe(true);
    expect(cachedIdentity.remote).toBe(false);
    expect(cachedIdentity.pid).toBe(procResult.process_info.foreground_process_group_id);
    expect(cachedIdentity.instanceId).toBeNull();

    // 6b. tty and argv. herdr-core reports the foreground argv itself; the tty comes from the plugin's own local
    // lookup (`/proc` on Linux, the shared `ps` table on macOS). A null tty silently disables cross-backend dedup
    // (`sameProcessIdentity` needs one on both sides), so compare it with what the pane's own `tty` prints.
    const readRoot = async () =>
      PaneReadResultSchema.parse(await client.readPane(rootPaneId, { source: "recent", lines: 50 })).read.text;
    await client.sendText(rootPaneId, "printf 'PASEO_HC_%s=%s\\n' TTY \"$(tty)\"", {}, false);
    await client.paneSendKeys(rootPaneId, ["Enter"]);
    const ttyMatch = /PASEO_HC_TTY=(\/dev\/\S+)/.exec(await waitForOutput(readRoot, "PASEO_HC_TTY=/dev/"));
    if (!ttyMatch) throw new Error("the herdr-core pane's shell did not print its tty");
    const paneTty = ttyMatch[1]!;
    expect(PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(rootPaneId)).process_info.tty).toBe(paneTty);
    expect(
      PaneProcessIdentityResultSchema.parse(await client.request("pane.process_identity", { pane_id: rootPaneId })).tty,
    ).toBe(paneTty);

    await writeFile(
      join(workDir, "hold.mjs"),
      [
        "const timer = setTimeout(() => process.exit(0), 30000);",
        'process.on("SIGINT", () => { clearTimeout(timer); process.exit(0); });',
        'process.stdout.write("HOLD_READY\\n");',
      ].join("\n") + "\n",
      "utf8",
    );
    await client.sendText(rootPaneId, `./node-bin hold.mjs ${ARGV_MARKER}`, {}, false);
    await client.paneSendKeys(rootPaneId, ["Enter"]);
    expect(await waitForOutput(readRoot, "HOLD_READY")).toContain("HOLD_READY");
    let held = PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(rootPaneId));
    const heldDeadline = Date.now() + 5000;
    while (held.process_info.foreground_processes[0]?.argv?.includes(ARGV_MARKER) !== true && Date.now() < heldDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      held = PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(rootPaneId));
    }
    const heldFg = held.process_info.foreground_processes[0];
    if (!heldFg) throw new Error(`no foreground process while hold.mjs runs: ${JSON.stringify(held.process_info)}`);
    trackedPids.add(heldFg.pid);
    expect(heldFg.pid).not.toBe(procResult.process_info.shell_pid);
    expect(held.process_info.foreground_process_group_id).toBe(heldFg.pid);
    expect(heldFg.argv).toEqual(expect.arrayContaining(["hold.mjs", ARGV_MARKER]));
    expect(held.process_info.tty).toBe(paneTty);

    const heldIdentity = PaneProcessIdentityResultSchema.parse(
      await client.request("pane.process_identity", { pane_id: rootPaneId }),
    );
    expect(heldIdentity).toMatchObject({ supported: true, remote: false, pid: heldFg.pid, tty: paneTty });
    expect(heldIdentity.instanceId).toBeTruthy();
    expect(heldIdentity.instanceId).not.toBe(liveIdentity.instanceId);

    await client.paneSendKeys(rootPaneId, ["ctrl+c"]);
    const shellPid = procResult.process_info.shell_pid;
    let backToShell = PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(rootPaneId));
    const backDeadline = Date.now() + 5000;
    while (backToShell.process_info.foreground_process_group_id !== shellPid && Date.now() < backDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      backToShell = PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(rootPaneId));
    }
    expect(backToShell.process_info.foreground_process_group_id).toBe(shellPid);

    // 7. Observer subscription (`events.subscribe`): connect + live real herdr-core OSC 0 title & OSC 7501 status push
    await writeFile(
      join(workDir, "emit-title.mjs"),
      'process.stdout.write("\\x1b]0;hc-smoke-obs\\x07");\n',
      "utf8",
    );
    // Keep the foreground process alive while asserting live OSC 7501 status events:
    // exiting back to the plain shell causes stale OSC 7501 status to be suppressed.
    await writeFile(
      join(workDir, "emit-status.mjs"),
      [
        'process.stdout.write("\\x1b]7501;app=claude:state=working\\x1b\\\\");',
        'process.on("SIGINT", () => process.exit(0));',
        "setTimeout(() => process.exit(0), 15_000);",
      ].join("\n") + "\n",
      "utf8",
    );
    const sub = client.subscribe([{ type: "pane.updated" }, { type: "pane.agent_status_changed" }]);
    try {
      const iter = sub[Symbol.asyncIterator]();
      const connected = await waitForEvent(iter, (ev) => ev.event === "observer.connected");
      expect(connected.event).toBe("observer.connected");

      await client.sendText(rootPaneId, "./node-bin emit-title.mjs", {}, false);
      await client.paneSendKeys(rootPaneId, ["Enter"]);

      const titleUpdatedEv = await waitForEvent(
        iter,
        (ev) =>
          ev.event === "pane.updated" &&
          typeof ev.data === "object" &&
          ev.data !== null &&
          (ev.data as { pane?: { pane_id?: string; title?: string | null } }).pane?.pane_id === rootPaneId &&
          (ev.data as { pane?: { title?: string | null } }).pane?.title === "hc-smoke-obs",
      );
      expect(subscriptionEventSchema.parse(titleUpdatedEv).event).toBe("pane.updated");

      await client.sendText(rootPaneId, "./node-bin emit-status.mjs", {}, false);
      await client.paneSendKeys(rootPaneId, ["Enter"]);

      const statusEv = await waitForEvent(
        iter,
        (ev) =>
          ev.event === "pane.agent_status_changed" &&
          typeof ev.data === "object" &&
          ev.data !== null &&
          (ev.data as { pane_id?: string }).pane_id === rootPaneId &&
          (ev.data as { agent_status?: string }).agent_status === "working",
      );
      const parsedStatus = subscriptionAgentStatusChangedSchema.parse(statusEv);
      expect(parsedStatus.data.pane_id).toBe(rootPaneId);
      expect(parsedStatus.data.workspace_id).toBe(workspaceId);
      expect(parsedStatus.data.agent_status).toBe("working");
      expect(parsedStatus.data.agent).toBe("claude");
      expect(parsedStatus.data.title).toBe("hc-smoke-obs");

      const statusUpdatedEv = await waitForEvent(
        iter,
        (ev) =>
          ev.event === "pane.updated" &&
          typeof ev.data === "object" &&
          ev.data !== null &&
          (ev.data as { pane?: { pane_id?: string; agent_status?: string } }).pane?.pane_id === rootPaneId &&
          (ev.data as { pane?: { agent_status?: string } }).pane?.agent_status === "working",
      );
      expect(subscriptionEventSchema.parse(statusUpdatedEv).event).toBe("pane.updated");
    } finally {
      await client.paneSendKeys(rootPaneId, ["ctrl+c"]).catch(() => undefined);
      sub.close();
    }

    // 8. Close tab and workspace cleanly
    expect(OkResultSchema.parse(await client.closeTab(secondTabId))).toEqual({ type: "ok" });
    expect(TabListResultSchema.parse(await client.listTabs()).tabs).toHaveLength(1);
    expect(PaneListResultSchema.parse(await client.listPanes()).panes).toHaveLength(1);

    expect(OkResultSchema.parse(await client.closeWorkspace(workspaceId))).toEqual({ type: "ok" });
    expect(PaneListResultSchema.parse(await client.listPanes()).panes).toEqual([]);
    const finalStatus = await client.hcStatus();
    expect(finalStatus).toMatchObject({ available: true, liveTerminals: 0 });
  }, 40_000);

  it("reads >1 MiB terminal history cleanly under the 16 MiB transport buffer cap", async () => {
    // 2000 single-row lines using 1-column 3-byte UTF-8 box drawing chars (`─`, U+2500) produce ~1.14 MiB of UTF-8
    // inside `herdr-core`'s 200-column × (120 screen + 2000 history) buffer without soft-wrapping.
    const lineCount = 2000;
    const fillerWidth = 185;
    const filler = "\u2500".repeat(fillerWidth);
    const scriptPath = join(workDir, "emit-large.mjs");
    await writeFile(
      scriptPath,
      [
        `const filler = "\\u2500".repeat(${fillerWidth});`,
        `for (let i = 0; i < ${lineCount}; i++) {`,
        `  process.stdout.write(\`L\${String(i).padStart(4, "0")}_\${filler}_END\\n\`);`,
        `}`,
        `process.stdout.write("PASEO_HC_LARGE_READ_DONE\\n");`,
      ].join("\n"),
      "utf8",
    );

    const created = WorkspaceCreatedResultSchema.parse(
      await client.createWorkspace({ cwd: workDir, label: "large-read" }),
    );
    const workspaceId = created.workspace.workspace_id;
    const paneId = created.root_pane.pane_id;
    await recordServerPids();

    try {
      await client.sendText(paneId, "./node-bin emit-large.mjs", {}, false);
      await client.paneSendKeys(paneId, ["Enter"]);

      const visible = await waitForOutput(async () => {
        const read = PaneReadResultSchema.parse(
          await client.readPane(paneId, { source: "visible", lines: 0 }),
        );
        return read.read.text;
      }, "PASEO_HC_LARGE_READ_DONE", 15_000);
      expect(visible).toContain("PASEO_HC_LARGE_READ_DONE");

      const largeRead = PaneReadResultSchema.parse(
        await client.readPane(paneId, { source: "recent", lines: 2000 }),
      );
      const text = largeRead.read.text;
      const byteLength = Buffer.byteLength(text, "utf8");

      expect(byteLength).toBeGreaterThan(1024 * 1024);
      expect(text).toContain(`L0000_${filler}_END`);
      expect(text).toContain(`L1000_${filler}_END`);
      expect(text).toContain(`L${String(lineCount - 1).padStart(4, "0")}_${filler}_END`);
      expect(text).toContain("PASEO_HC_LARGE_READ_DONE");
    } finally {
      await client.closeWorkspace(workspaceId);
    }
  }, 25_000);

  it("observes a dim suggestion without typing, resizing or changing the terminal (#140)", async () => {
    const script = join(workDir, "suggestion-box.mjs");
    await writeFile(
      script,
      [
        'process.stdin.setRawMode(true);',
        'const w = (s) => process.stdout.write(s);',
        'const rule = "\\u2500".repeat(40);',
        'const draw = (box, reply = "reply sample") => w(["\\x1b[2J\\x1b[H" + reply, "", rule, "\\u276f\\u00a0" + box, rule, "  ? for shortcuts"].join("\\r\\n"));',
        'let bytes = 0;',
        'process.stdin.on("data", (data) => {',
        '  bytes += data.length;',
        '  if (data.toString() === "d") draw("run the sample tests", "typed reply");',
        '  else draw("received " + bytes);',
        '});',
        'w("\\x1b[?1004h\\x1b]7501;app=claude:state=idle\\x1b\\\\");',
        'draw("\\x1b[7mr\\x1b[27;2mun the sample tests\\x1b[22m");',
      ].join("\n"),
      "utf8",
    );
    const created = await client.request("workspace.create", { cwd: workDir, label: "observe" });
    const paneId = WorkspaceCreatedResultSchema.parse(created).root_pane.pane_id;
    await client.request("pane.send_text", { pane_id: paneId, text: `./node-bin ${script}` });
    await client.request("pane.send_keys", { pane_id: paneId, keys: ["enter"] });
    const read = async () =>
      PaneReadResultSchema.parse(await client.request("pane.read", { pane_id: paneId, source: "visible" })).read.text;
    await waitForOutput(read, "sample tests");

    const get = async () => {
      const { stdout } = await execFileAsync(HC_BIN, ["get", paneId.slice("hc:".length), "--json"], {
        env: hcEnv,
        timeout: 5000,
      });
      const { cols, rows, turn, status } = JSON.parse(stdout) as Record<string, unknown>;
      return { cols, rows, turn, status };
    };
    const before = await get();
    const target = { pid: 0, ref: null, instanceId: "observe", paneId, terminalId: paneId, agentKind: "claude" };
    const ctx = {
      request: client.request.bind(client),
      signal: new AbortController().signal,
      capabilities: (id?: string) => client.capabilities(id),
    };
    const observed = await client.request("pane.observe_styled", { pane_id: paneId });
    expect(observed.screen).toContain("run the sample tests".slice(1));
    expect(await claudeAdapter.checkPromptInput!(target, "/clear", ctx)).toBeNull();
    // Nothing reached the program (a focus report or a key would redraw the box) and nothing about it changed.
    expect(await read()).not.toContain("received");
    expect(await get()).toEqual(before);

    // The same words typed for real are still refused. Wait for the redraw's own marker: the box text is unchanged.
    await client.request("pane.send_text", { pane_id: paneId, text: "d" });
    expect(await waitForOutput(read, "typed reply")).toContain("\u276f\u00a0run the sample tests");
    expect((await claudeAdapter.checkPromptInput!(target, "/clear", ctx))?.message).toContain("already has a draft");
    await client.request("pane.close", { pane_id: paneId });
  }, 30_000);

  it("sends to an Antigravity agent that reports blocked for an artifact to review, though terminal.send refuses it (#761)", async () => {
    const script = join(workDir, "artifact-review.mjs");
    await writeFile(
      script,
      [
        'process.stdin.setRawMode(true);',
        'const w = (s) => process.stdout.write(s);',
        'const rule = "\\u2500".repeat(80);',
        'const status = "accept-edits \\u00b7 Gemini Helium \\u00b7 low";',
        'const report = (s) => w("\\x1b]7501;app=antigravity:state=" + s + "\\x1b\\\\");',
        'const draw = (reply) => w(["\\x1b[2J\\x1b[H" + reply, "", "     1 artifact \\u00b7 /artifact to review", rule, "> " + input, rule, (input ? "" : "? for shortcuts") + "     " + status].join("\\r\\n"));',
        'let input = "";',
        'process.stdin.on("data", (data) => {',
        '  input += data.toString().replace(/\\x1b\\[20[01]~|\\x1b\\[[IO]/g, "");',
        '  if (!input.includes("\\r")) return draw("typing");',
        '  const got = input; input = "";',
        '  report("working"); draw("received " + JSON.stringify(got));',
        '});',
        // `msg` is base64: "Approve plan".
        'report("blocked:kind=permission:msg=QXBwcm92ZSBwbGFu"); draw("turn over");',
      ].join("\n"),
      "utf8",
    );
    const created = await client.request("workspace.create", { cwd: workDir, label: "review" });
    const paneId = WorkspaceCreatedResultSchema.parse(created).root_pane.pane_id;
    await client.request("pane.send_text", { pane_id: paneId, text: `exec ./node-bin ${script}` });
    await client.request("pane.send_keys", { pane_id: paneId, keys: ["enter"] });
    const agentClient = createHerdrCoreClient({
      home: homeDir,
      env: hcEnv,
      session: HC_SESSION,
      hookStateDir,
      snapshotCacheTtlMs: 0,
      probes: createAgentProbeTable([{ kind: "agy", appHints: ["antigravity"], isProcess: () => false }]),
    });
    const read = async () =>
      PaneReadResultSchema.parse(await agentClient.request("pane.read", { pane_id: paneId, source: "visible" })).read.text;
    try {
      await waitForOutput(read, "turn over");
      let pid = 0;
      await vi.waitFor(
        async () => {
          const info = PaneProcessInfoResultSchema.parse(await client.request("pane.process_info", { pane_id: paneId })).process_info;
          expect(JSON.stringify(info.foreground_processes)).toContain(script);
          pid = info.foreground_process_group_id ?? 0;
          expect(pid).toBeGreaterThan(0);
        },
        { timeout: 8_000, interval: 100 },
      );
      const { agent } = await agentClient.request("agent.get", { target: paneId });
      expect(agent).toMatchObject({ agent: "agy", agent_status: "idle", review_pending: true });
      await expect(agentClient.request("agent.prompt", { target: paneId, text: "refused" })).rejects.toMatchObject({
        code: "agent_blocked",
      });

      const target = { pid, ref: null, instanceId: "review", paneId, terminalId: paneId, agentKind: "agy" };
      const ctx = {
        request: agentClient.request.bind(agentClient),
        signal: new AbortController().signal,
        capabilities: (id?: string) => agentClient.capabilities(id),
      };
      expect(await agyAdapter.submitPrompt(target, "explain the plan", ctx)).toEqual({ type: "accepted" });
      expect(await waitForOutput(read, "received")).toContain('received "explain the plan\\r"');
    } finally {
      agentClient.dispose();
    }
    await client.request("pane.close", { pane_id: paneId });
  }, 30_000);

  it("refuses an ordinary message over a typed one-line draft, and sends it over a dim suggestion (#587)", async () => {
    const script = join(workDir, "draft-box.mjs");
    await writeFile(
      script,
      [
        'process.stdin.setRawMode(true);',
        'const w = (s) => process.stdout.write(s);',
        'const rule = "\\x1b[38;5;8m" + "\\u2500".repeat(40) + "\\x1b[39m";',
        'const state = (s) => w("\\x1b]7501;app=claude:state=" + s + "\\x1b\\\\");',
        'const draw = (reply, box) => w(["\\x1b[2J\\x1b[H" + reply, "", rule, "\\u276f\\u00a0" + box, rule, "  ? for shortcuts"].join("\\r\\n"));',
        'let input = "";',
        'process.stdin.on("data", (data) => {',
        '  input += data.toString();',
        '  if (input === "s") { input = ""; draw("suggesting", "\\x1b[7mr\\x1b[27;2mun the sample tests\\x1b[22m"); return; }',
        '  if (!input.includes("\\r")) return;',
        '  state("working");',
        '  draw("received " + JSON.stringify(input), "");',
        '  setTimeout(() => state("idle"), 1500);',
        '});',
        'w("\\x1b[?1004h");',
        'state("idle");',
        'draw("typed", "run the sample tests\\x1b[7m \\x1b[27m");',
      ].join("\n"),
      "utf8",
    );
    const created = await client.request("workspace.create", { cwd: workDir, label: "draft" });
    const paneId = WorkspaceCreatedResultSchema.parse(created).root_pane.pane_id;
    await client.request("pane.send_text", { pane_id: paneId, text: `exec ./node-bin ${script}` });
    await client.request("pane.send_keys", { pane_id: paneId, keys: ["enter"] });
    const read = async () =>
      PaneReadResultSchema.parse(await client.request("pane.read", { pane_id: paneId, source: "visible" })).read.text;
    expect(await waitForOutput(read, "sample tests")).toContain("typed");

    // herdr-core samples the foreground process, so it may still report the shell (or nothing) for a moment.
    let pid = 0;
    const deadline = Date.now() + 8_000;
    while (pid === 0 && Date.now() < deadline) {
      const info = PaneProcessInfoResultSchema.parse(await client.request("pane.process_info", { pane_id: paneId })).process_info;
      if (JSON.stringify(info.foreground_processes).includes(script)) pid = info.foreground_process_group_id ?? 0;
      else await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(pid).toBeGreaterThan(0);
    const target = { pid, ref: null, instanceId: "draft", paneId, terminalId: paneId, agentKind: "claude" };
    const agentClient = createHerdrCoreClient({
      home: homeDir,
      env: hcEnv,
      session: HC_SESSION,
      hookStateDir,
      snapshotCacheTtlMs: 0,
      probes: createAgentProbeTable([{ kind: "claude", appHints: ["claude"], isProcess: () => false }]),
    });
    const ctx = {
      request: agentClient.request.bind(agentClient),
      signal: new AbortController().signal,
      capabilities: (id?: string) => agentClient.capabilities(id),
    };
    try {
      const refusal = { type: "rejected", message: expect.stringContaining('already has a draft ("run the sample tests")') };
      expect(await claudeAdapter.checkPromptInput!(target, "hello there", ctx)).toEqual(refusal);
      expect(await claudeAdapter.submitPrompt(target, "hello there", ctx)).toEqual(refusal);

      // The refused message left nothing behind: "s" is the first byte the program reads, or it would not redraw.
      await client.request("pane.send_text", { pane_id: paneId, text: "s" });
      expect(await waitForOutput(read, "suggesting")).toContain("\u276f\u00a0run the sample tests");
      expect(await claudeAdapter.submitPrompt(target, "hello there", ctx)).toEqual({ type: "accepted" });
      const received = await waitForOutput(read, "received");
      expect(received.match(/hello there/g)).toHaveLength(1);
    } finally {
      agentClient.dispose();
    }
    await client.request("pane.close", { pane_id: paneId });
  }, 30_000);

  it("types a message exactly once into a new tab whose output has not settled", async () => {
    const script = join(workDir, "starting-box.mjs");
    const log = join(workDir, "starting-box.log");
    await writeFile(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        'process.stdin.setRawMode(true);',
        'const w = (s) => process.stdout.write(s);',
        `process.stdin.on("data", (data) => appendFileSync(${JSON.stringify(log)}, data));`,
        'const rule = "\\x1b[38;5;8m" + "\\u2500".repeat(40) + "\\x1b[39m";',
        'w("\\x1b]7501;app=claude:state=idle\\x1b\\\\");',
        'w(["\\x1b[2J\\x1b[Hstarting", "", rule, "\\u276f\\u00a0", rule, "  ? for shortcuts"].join("\\r\\n"));',
        '// Redraws one line forever, like a startup spinner.',
        'let frame = 0;',
        'setInterval(() => w("\\x1b7\\x1b[2;1Hloading " + frame++ + "\\x1b8"), 100);',
      ].join("\n"),
      "utf8",
    );
    const created = await client.request("workspace.create", { cwd: workDir, label: "starting" });
    const paneId = WorkspaceCreatedResultSchema.parse(created).root_pane.pane_id;
    const agentClient = createHerdrCoreClient({
      home: homeDir,
      env: hcEnv,
      session: HC_SESSION,
      hookStateDir,
      snapshotCacheTtlMs: 0,
      probes: createAgentProbeTable([{ kind: "claude", appHints: ["claude"], isProcess: () => false }]),
    });
    const rpc = vi.spyOn((agentClient as unknown as { rpc: { rpcCall(method: string): Promise<unknown> } }).rpc, "rpcCall");
    try {
      await client.request("pane.send_text", { pane_id: paneId, text: `exec ./node-bin ${script}` });
      await client.request("pane.send_keys", { pane_id: paneId, keys: ["enter"] });
      let pid = 0;
      const deadline = Date.now() + 4_000;
      while (pid === 0 && Date.now() < deadline) {
        const info = PaneProcessInfoResultSchema.parse(await client.request("pane.process_info", { pane_id: paneId })).process_info;
        const read = await client.request("pane.read", { pane_id: paneId, source: "visible" });
        const drawn = PaneReadResultSchema.parse(read).read.text.includes("loading");
        if (drawn && JSON.stringify(info.foreground_processes).includes(script)) pid = info.foreground_process_group_id ?? 0;
        else await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(pid).toBeGreaterThan(0);

      const delivery = await claudeAdapter.submitPrompt(
        { pid, ref: null, instanceId: "starting", paneId, terminalId: paneId, agentKind: "claude" },
        "hello starting agent",
        {
          request: agentClient.request.bind(agentClient),
          signal: new AbortController().signal,
          capabilities: (id?: string) => agentClient.capabilities(id),
          delivery: "auto",
        },
      );
      expect(delivery).toEqual({ type: "accepted" });
      // Refused while the terminal was young, then typed: without the refusal this test would prove nothing.
      expect(rpc.mock.calls.filter(([method]) => method === "terminal.send")).toHaveLength(2);
      const received = await waitForOutput(() => readFile(log, "utf8").catch(() => ""), "\r");
      expect(received.match(/hello starting agent/g)).toHaveLength(1);
    } finally {
      rpc.mockRestore();
      agentClient.dispose();
    }
    await client.request("pane.close", { pane_id: paneId });
  }, 40_000);

  it("delivers one guarded shift+tab as a back-tab, and none for a stale screen or another PID (#589)", async () => {
    await expectGuardedShiftTab(client, workDir);
  }, 30_000);

  it("exercises real terminal.interrupt (OSC 7501 esc vs non-7501 ctrl+c) and dedicated mux-app doc subscription alongside terminal events (#193)", async () => {
    const rawRpcCall = (method: string, params: Record<string, unknown>, timeoutMs = 5000): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const sock = connect({ path: expectedSocketPath });
        sock.setEncoding("utf8");
        let buf = "";
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          sock.destroy();
          fn();
        };
        const timer = setTimeout(() => {
          finish(() => reject(new Error(`rawRpcCall(${method}) timed out after ${timeoutMs}ms`)));
        }, timeoutMs);
        sock.on("error", (err) => finish(() => reject(err)));
        sock.on("close", () => finish(() => reject(new Error(`rawRpcCall(${method}) socket closed before reply`))));
        sock.on("data", (chunk: string) => {
          buf += chunk;
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            nl = buf.indexOf("\n");
            if (!line) continue;
            const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
            if (msg.id === 2) {
              finish(() => {
                if (msg.error) reject(new Error(msg.error.message ?? "rpc error"));
                else resolve(msg.result);
              });
              return;
            }
          }
        });
        sock.once("connect", () => {
          sock.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params: { generation: 1 } }) + "\n");
          sock.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }) + "\n");
        });
      });

    // 1. Native terminal.interrupt: OSC 7501 app -> `esc` + `stopped`, non-7501 sleep -> `ctrl+c` + `exited`.
    const escScript = join(workDir, "interrupt-esc.mjs");
    await writeFile(
      escScript,
      [
        "process.stdin.setRawMode(true);",
        'process.stdout.write("\\x1b]7501;app=claude:state=working\\x1b\\\\");',
        "process.stdin.on('data', (d) => {",
        "  if (d.includes(0x1b)) {",
        '    process.stdout.write("\\x1b]7501;app=claude:state=idle\\x1b\\\\");',
        "  }",
        "});",
        "setTimeout(() => process.exit(0), 15_000);",
      ].join("\n") + "\n",
      "utf8",
    );

    const oscTerm = (await rawRpcCall("terminal.run", {
      argv: [process.execPath, escScript],
      cwd: workDir,
      keep: false,
      outlive_parent: true,
      wait: false,
      labels: { "herdr.space": "docspace", "herdr.tab": "doctab" },
    })) as { address: string };
    const oscPaneId = `hc:${oscTerm.address}`;
    await recordServerPids();

    const sleepTerm = (await rawRpcCall("terminal.run", {
      argv: ["sleep", "30"],
      cwd: workDir,
      keep: false,
      outlive_parent: true,
      wait: false,
      labels: { "herdr.space": "docspace", "herdr.tab": "doctab" },
    })) as { address: string };
    const sleepPaneId = `hc:${sleepTerm.address}`;

    // Use a client with caching enabled to exercise the real dedicated `events.subscribe({ docs: ["mux-app"] })`.
    const cachedClient = createHerdrCoreClient({
      home: homeDir,
      env: hcEnv,
      session: HC_SESSION,
      hookStateDir,
      snapshotCacheTtlMs: 60_000,
    });
    const sub = cachedClient.subscribe([{ type: "pane.updated" }, { type: "pane.agent_status_changed" }]);

    try {
      const iter = sub[Symbol.asyncIterator]();
      expect((await iter.next()).value).toEqual({ event: "observer.connected", data: undefined });

      // Wait until the OSC 7501 app reports `working`.
      const workingDeadline = Date.now() + 5000;
      while (Date.now() < workingDeadline) {
        const panes = await client.listPanes();
        if (panes.panes.find((p) => p.pane_id === oscPaneId)?.agent_status === "working") break;
        await new Promise((r) => setTimeout(r, 80));
      }

      // Seed mux-app doc v1 and read workspaces via cachedClient (establishes dedicated docs: ["mux-app"] subscription).
      const initialDoc = (await rawRpcCall("doc.get", { name: "mux-app" })) as { version: number };
      const v1 = (await rawRpcCall("doc.set", {
        name: "mux-app",
        version: initialDoc.version,
        value: { spaces: [{ id: "docspace", name: "Smoke Alpha", tabs: [{ id: "doctab", name: "Tab One" }] }] },
      })) as { version: number };

      const ws1 = WorkspaceListResultSchema.parse(await cachedClient.listWorkspaces());
      expect(ws1.workspaces.find((w) => w.workspace_id === "hc:ws:docspace")?.label).toBe("Smoke Alpha");

      // Update mux-app doc v2 -> dedicated doc subscription must invalidate the 60s cache immediately!
      await rawRpcCall("doc.set", {
        name: "mux-app",
        version: v1.version,
        value: { spaces: [{ id: "docspace", name: "Smoke Beta", tabs: [{ id: "doctab", name: "Tab Two" }] }] },
      });

      const docDeadline = Date.now() + 5000;
      let updatedLabel: string | undefined;
      while (Date.now() < docDeadline) {
        const ws2 = WorkspaceListResultSchema.parse(await cachedClient.listWorkspaces());
        updatedLabel = ws2.workspaces.find((w) => w.workspace_id === "hc:ws:docspace")?.label;
        if (updatedLabel === "Smoke Beta") break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(updatedLabel).toBe("Smoke Beta");

      // Interrupt the OSC 7501 app: herdr-core picks `esc`, returns `stopped`, AND terminal subscription receives idle event!
      const oscInt = PaneInterruptResultSchema.parse(await cachedClient.interruptPane(oscPaneId, { timeoutMs: 3000 }));
      expect(oscInt).toEqual({ type: "pane_interrupted", key: "esc", outcome: "stopped" });

      const idleEv = await waitForEvent(
        iter,
        (ev) =>
          ev.event === "pane.agent_status_changed" &&
          typeof ev.data === "object" &&
          ev.data !== null &&
          (ev.data as { pane_id?: string }).pane_id === oscPaneId &&
          (ev.data as { agent_status?: string }).agent_status === "idle",
      );
      expect(subscriptionAgentStatusChangedSchema.parse(idleEv).data.agent_status).toBe("idle");

      // Interrupt non-7501 sleep: herdr-core picks `ctrl+c` and observes `exited`.
      const sleepInt = PaneInterruptResultSchema.parse(
        await cachedClient.interruptPane(sleepPaneId, { timeoutMs: 3000 }),
      );
      expect(sleepInt).toEqual({ type: "pane_interrupted", key: "ctrl+c", outcome: "exited" });
    } finally {
      sub.close();
      cachedClient.dispose();
      await client.closePane(oscPaneId).catch(() => undefined);
      await client.closePane(sleepPaneId).catch(() => undefined);
    }
  }, 25_000);

  // Linux only: how a shebang script is named on macOS has not been checked.
  it.runIf(process.platform === "linux")("types nothing once only the script that ran the agent is left (#657)", async () => {
    await expectNothingTypedOnceOnlyTheScriptIsLeft(client, workDir);
  }, 40_000);

  it("refuses restartAgent on a direct-launch herdr-core terminal while keeping the process and pane alive", async () => {
    const rawRpcCall = (method: string, params: Record<string, unknown>, timeoutMs = 5000): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const sock = connect({ path: expectedSocketPath });
        sock.setEncoding("utf8");
        let buf = "";
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          sock.destroy();
          fn();
        };
        const timer = setTimeout(() => {
          finish(() => reject(new Error(`rawRpcCall(${method}) timed out after ${timeoutMs}ms`)));
        }, timeoutMs);
        sock.on("error", (err) => finish(() => reject(err)));
        sock.on("close", () => finish(() => reject(new Error(`rawRpcCall(${method}) socket closed before reply`))));
        sock.on("data", (chunk: string) => {
          buf += chunk;
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            nl = buf.indexOf("\n");
            if (!line) continue;
            const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
            if (msg.id === 2) {
              finish(() => {
                if (msg.error) reject(new Error(msg.error.message ?? "rpc error"));
                else resolve(msg.result);
              });
              return;
            }
          }
        });
        sock.once("connect", () => {
          sock.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params: { generation: 1 } }) + "\n");
          sock.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }) + "\n");
        });
      });

    const claudeDir = join(workDir, "claude");
    await mkdir(claudeDir, { recursive: true });
    const fakeAgentPath = join(claudeDir, "cli.mjs");
    await writeFile(
      fakeAgentPath,
      [
        'const rule = "─".repeat(60);',
        'process.stdout.write("\\x1b]7501;app=claude:state=idle\\x1b\\\\");',
        'process.stdout.write(["Fake Direct HC Claude", "", rule, "❯ ", rule, "  ? for shortcuts"].join("\\n") + "\\n");',
        "setInterval(() => {}, 10_000);",
      ].join("\n") + "\n",
      "utf8",
    );

    const sessionUuid = "22222222-3333-4444-8555-666666666666";
    const directTerm = (await rawRpcCall("terminal.run", {
      argv: [process.execPath, fakeAgentPath, "--resume", sessionUuid],
      cwd: workDir,
      keep: false,
      outlive_parent: true,
      wait: false,
      labels: { "herdr.space": "directspace", "herdr.tab": "directtab" },
    })) as { address: string };
    const paneId = `hc:${directTerm.address}`;
    await recordServerPids();

    const directClient = createHerdrCoreClient({
      home: homeDir,
      env: hcEnv,
      session: HC_SESSION,
      hookStateDir,
      snapshotCacheTtlMs: 0,
      probes: createAgentProbeTable([
        {
          kind: "claude",
          appHints: ["claude-code"],
          isProcess: (proc) => claudeAdapter.isOccupant(proc),
        },
      ]),
    });

    try {
      // Wait for herdr-core to observe the direct-launch process as an idle claude agent with its session ref.
      const deadline = Date.now() + 8000;
      let directPid = 0;
      let lastAgent: unknown = null;
      let lastProc: unknown = null;
      while (Date.now() < deadline) {
        const listed = await directClient.agentList();
        const agent = listed.agents.find((a) => a.pane_id === paneId);
        const proc = PaneProcessInfoResultSchema.parse(await directClient.paneProcessInfo(paneId)).process_info;
        lastAgent = agent ?? null;
        lastProc = proc;
        if (
          agent?.agent === "claude" &&
          agent.agent_status === "idle" &&
          agent.agent_session?.value === sessionUuid &&
          proc.shell_pid &&
          proc.shell_pid === proc.foreground_process_group_id
        ) {
          directPid = proc.foreground_process_group_id;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      if (directPid <= 0) {
        throw new Error(
          `direct-launch herdr-core terminal never became ready idle claude agent (shell_pid === fgPid): agent=${JSON.stringify(lastAgent)}; proc=${JSON.stringify(lastProc)}`,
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
      await client.closePane(paneId).catch(() => undefined);
    }
  }, 20_000);

  it("restarts and /clear-resets a dirty-mode agent cleanly in /bin/sh with stale shell buffer and quoted/spaced args (#498, #501)", async () => {
    const fakeCodex = await createDirtyModeFakeCodex(workDir);
    const sessionUuid = "44444444-5555-4666-8777-888888888888";
    const codexClient = createHerdrCoreClient({
      home: homeDir,
      env: hcEnv,
      session: HC_SESSION,
      hookStateDir,
      snapshotCacheTtlMs: 0,
      probes: createAgentProbeTable([
        {
          kind: "codex",
          appHints: ["codex"],
          isProcess: (proc) => codexAdapter.isOccupant(proc),
        },
      ]),
    });

    const createdWs = WorkspaceCreatedResultSchema.parse(
      await codexClient.createWorkspace({ cwd: workDir, label: "dirty-sh" }),
    );
    const paneId = createdWs.root_pane.pane_id;
    const waitForCodexPid = async (excludePid = 0, expectSession?: string): Promise<number> => {
      const deadline = Date.now() + 12_000;
      let lastAgent: unknown = null;
      let lastProc: unknown = null;
      while (Date.now() < deadline) {
        const listed = await codexClient.agentList({}, paneId, true).catch(() => ({ agents: [] }));
        const agent = listed.agents.find((a) => a.pane_id === paneId);
        const proc = await codexClient
          .paneProcessInfo(paneId)
          .then((r) => PaneProcessInfoResultSchema.parse(r).process_info)
          .catch(() => null);
        lastAgent = agent ?? null;
        lastProc = proc;
        const pid = proc?.foreground_process_group_id ?? 0;
        if (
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
        await new Promise((r) => setTimeout(r, 100));
      }
      const screen = await codexClient.readPane(paneId, { source: "recent", lines: 40 }).then((r) => r.read.text).catch(() => "");
      throw new Error(`Timed out waiting for fake codex on ${paneId}: agent=${JSON.stringify(lastAgent)}; proc=${JSON.stringify(lastProc)}; screen=${JSON.stringify(screen)}`);
    };

    try {
      // Configure PATH inside the /bin/sh pane and start fake codex (enables 2004, Kitty >7u/>15u, modifyOtherKeys, 1049h).
      await codexClient.sendText(paneId, `export PATH='${fakeCodex.binDir}':"$PATH"; codex --no-daemon resume ${sessionUuid}`, {}, false);
      await codexClient.paneSendKeys(paneId, ["Enter"]);
      const pid1 = await waitForCodexPid(0, sessionUuid);
      trackedPids.add(pid1);

      // 1. Restart via `restartAgent`: SIGTERM leaves all emulator modes dirty in /bin/sh; relaunch MUST NOT leak 00~/01~ or CSI-u.
      const restarted = await restartAgent(
        { request: codexClient.request.bind(codexClient), capabilities: codexClient.capabilities.bind(codexClient) },
        codexAdapter,
        { terminalId: paneId, paneId },
      );
      expect(restarted.pid).not.toBe(pid1);
      trackedPids.add(restarted.pid);

      // 2. Stage 2 `/clear` reset via `resetAgentInPane` (in-process reset skipped because session is argv-pinned):
      //    SIGTERM again leaves all modes dirty; relaunch MUST succeed cleanly.
      const stage2Adapter = { ...codexAdapter, checkPromptInput: async () => null, checkResetInput: async () => null };
      const resetRes = await resetAgentInPane(
        { request: codexClient.request.bind(codexClient), capabilities: codexClient.capabilities.bind(codexClient) },
        stage2Adapter,
        { cwd: workDir, env: {}, mcpServers: {}, settings: {}, persist: true },
        { terminalId: paneId, paneId, owner: owning(sessionUuid) },
        new AbortController().signal,
      );
      expect(resetRes).not.toBeNull();
      const pid3 = await waitForCodexPid(restarted.pid);
      trackedPids.add(pid3);

      // 3. Stale shell buffer + dirty modes + quoted/spaced args via `agent.start`:
      //    Kill pid3 with SIGTERM (leaving dirty modes active), type stale junk into /bin/sh without Enter, then startAgent.
      process.kill(pid3, "SIGTERM");
      const shellDeadline = Date.now() + 5_000;
      let shellPid = 0;
      while (Date.now() < shellDeadline) {
        const proc = PaneProcessInfoResultSchema.parse(await codexClient.paneProcessInfo(paneId)).process_info;
        if (!proc.foreground_unknown && !codexAdapter.isOccupant(proc) && proc.foreground_process_group_id) {
          shellPid = proc.foreground_process_group_id;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(shellPid).toBeGreaterThan(0);
      await codexClient.sendText(paneId, "STALE_JUNK_BUFFER_SHOULD_BE_CLEARED", { expectedPid: shellPid }, false);
      await codexClient.startAgent({
        paneId,
        kind: "codex",
        name: "codex-quoted",
        args: ["-c", "approval_policy=on-request", "resume", "sess with space"],
        expectedPid: shellPid,
      });
      const pid4 = await waitForCodexPid(pid3);
      trackedPids.add(pid4);

      const launches = await fakeCodex.readLaunches();
      expect(launches.length).toBeGreaterThanOrEqual(4);
      expect(launches.at(-1)).toEqual({
        pid: pid4,
        argv: ["--no-daemon", "-c", "approval_policy=on-request", "resume", "sess with space"],
      });
      const screen = PaneReadResultSchema.parse(await codexClient.readPane(paneId, { source: "recent", lines: 80 })).read.text;
      expect(screen).not.toContain("command not found");
      expect(screen).not.toContain("00~");
      expect(screen).not.toContain("01;5u");
      expect(screen).not.toContain("STALE_JUNK_BUFFER_SHOULD_BE_CLEARED");
    } finally {
      codexClient.dispose();
      await client.closePane(paneId).catch(() => undefined);
    }
  }, 30_000);
});
