/**
 * Steer right after a fast reply (#504): a deterministic zero-token fake Pi in a real tmux pane, driven through a
 * real isolated `paseo daemon`. The next message is sent as a steer (`activeTurnBehavior: "steer"`, what the Paseo
 * composer sends while a chat shows running) at several delays after the fake Pi finished its reply. Paseo still shows
 * the turn as running in that window, so it asks the plugin to steer; the turn has ended by then. The message must be
 * delivered exactly once as a new turn and never fail with "Active turn changed before steering could be delivered".
 * `PASEO_MUX_STEER_RACE_ROUNDS` repeats the delay table (default 1).
 */
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createHostClient } from "@getpaseo/client/node";
import type { PluginRpcContract } from "@getpaseo/plugin";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ZodType, z } from "zod";
import { COMPANION_SHA256 } from "../server/harness/pi/companion-hash.js";
import { MUX_BIND_OPTION } from "../shared/model.js";
import { muxOverviewRpc, muxWorkspaceCreateRpc } from "../shared/rpc.js";
import { assertDaemonLogClean, assertPluginLogsClean } from "./support/e2e-log-gate.js";
import { writeIsolatedDaemonConfig, writeRexUnreachableStub, writeUnavailableAgentCliStubs } from "./support/e2e-sandbox.js";

const execFileAsync = promisify(execFile);
const PLUGIN_ID = "paseo-mux";
const SETTINGS_ID = "mux-connection";
const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_PI_SRC = join(PLUGIN_DIR, "test", "support", "fake-pi.cjs");

const probe = (bin: string, args: string[]) => {
  const res = spawnSync(bin, args, { stdio: "ignore", timeout: 10_000 });
  return res.error === undefined && res.status === 0;
};
const runnable = probe("paseo", ["--version"]) && probe("tmux", ["-V"]);
if (!runnable && process.env.PASEO_MUX_E2E_REQUIRED === "1") {
  throw new Error("PASEO_MUX_E2E_REQUIRED=1 but paseo or tmux is missing from PATH");
}

const LEAKY_PREFIXES = ["PASEO_", "HC_", "HERDR_", "REX_", "TMUX", "FAKE_CLAUDE_", "FAKE_PI_"];
const LEAKY_NAMES = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "ANTIGRAVITY_CLI_CONFIG_DIR", "ANTIGRAVITY_AGENTAPI_EXE", "AGY_DATA_DIR", "OSC7577_TOKEN"];

async function waitFor<T>(label: string, fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 30_000, intervalMs = 50): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await Promise.resolve().then(fn).catch(() => undefined);
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

interface FakePiEvent { ts: string; pid: number; event: string; text?: string }

async function readEvents(path: string): Promise<FakePiEvent[]> {
  const raw = await readFile(path, "utf8").catch(() => "");
  const out: FakePiEvent[] = [];
  for (const line of raw.split("\n")) {
    try { if (line.trim()) out.push(JSON.parse(line) as FakePiEvent); } catch { /* partial line */ }
  }
  return out;
}

function groupAlive(pgid: number): boolean {
  try { process.kill(-pgid, 0); return true; } catch { return false; }
}

const DELAYS_MS = [0, 100, 300, 500, 800];
const ROUNDS = Math.max(1, Number(process.env.PASEO_MUX_STEER_RACE_ROUNDS ?? "1") || 1);

describe.skipIf(!runnable)("steer right after a fast reply on tmux (#504)", () => {
  let root = "";
  let daemon: ChildProcess | undefined;
  let client: ReturnType<typeof createHostClient> | undefined;
  let eventLog = "";
  let tmuxEnv: NodeJS.ProcessEnv = {};
  let agentId = "";
  const outcomes: Array<{ delayMs: number; error: string | null }> = [];

  beforeAll(async () => {
    root = await realpath(await mkdtemp("/tmp/pmx-sr-"));
    const paseoHome = join(root, "paseo");
    const socket = join(root, "d.sock");
    const workDir = join(root, "w");
    const binDir = join(root, "bin");
    eventLog = join(root, "events.jsonl");
    const daemonLog = join(root, "daemon.out");
    for (const dir of [paseoHome, workDir, binDir, join(root, "h", ".pi", "agent"), join(root, "r"), join(root, "s"), join(root, "c"), join(root, "d"), join(root, "k")]) {
      await mkdir(dir, { recursive: true });
    }
    await symlink(process.execPath, join(binDir, "node"));
    await writeFile(join(binDir, "pi"), `#!${join(binDir, "node")}\n${await readFile(FAKE_PI_SRC, "utf8")}`, "utf8");
    await chmod(join(binDir, "pi"), 0o755);
    await writeRexUnreachableStub(binDir);
    await writeUnavailableAgentCliStubs(binDir, { exclude: ["pi"] });
    await writeIsolatedDaemonConfig(paseoHome);

    const base: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (LEAKY_PREFIXES.some((p) => k.startsWith(p)) || LEAKY_NAMES.includes(k) || k === "VITEST" || k.startsWith("VITEST_") || k === "NODE_ENV") continue;
      base[k] = v;
    }
    const env: NodeJS.ProcessEnv = {
      ...base,
      PATH: `${binDir}:${dirname(process.execPath)}:${base.PATH ?? "/usr/bin:/bin"}`,
      SHELL: "/bin/sh",
      PASEO_HOME: paseoHome,
      PASEO_LISTEN: socket,
      PASEO_RELAY_ENABLED: "false",
      HOME: join(root, "h"),
      PI_CODING_AGENT_DIR: join(root, "h", ".pi", "agent"),
      XDG_RUNTIME_DIR: join(root, "r"),
      XDG_STATE_HOME: join(root, "s"),
      XDG_CONFIG_HOME: join(root, "c"),
      XDG_DATA_HOME: join(root, "d"),
      XDG_CACHE_HOME: join(root, "k"),
      TMUX_TMPDIR: root,
      REX_RUNTIME_DIR: join(root, "r"),
      REX_AUTOSTART: "0",
      FAKE_PI_EVENT_LOG: eventLog,
      FAKE_PI_COMPANION_SHA256: COMPANION_SHA256,
      FAKE_PI_WITH_COMPANION: "1",
      FAKE_PI_TURN_MS: "200",
    };
    tmuxEnv = env;
    const rc = [`export PATH=${JSON.stringify(`${binDir}:${dirname(process.execPath)}`)}:"$PATH"`, `export PI_CODING_AGENT_DIR=${JSON.stringify(join(root, "h", ".pi", "agent"))}`, `export FAKE_PI_EVENT_LOG=${JSON.stringify(eventLog)}`, `export FAKE_PI_COMPANION_SHA256=${JSON.stringify(COMPANION_SHA256)}`, ""].join("\n");
    for (const f of [".profile", ".bash_profile", ".bashrc", ".zprofile", ".zshrc"]) await writeFile(join(root, "h", f), rc, "utf8");

    const out = openSync(daemonLog, "a");
    daemon = spawn("paseo", ["daemon", "run", "--home", paseoHome], { env, cwd: root, stdio: ["ignore", out, out], detached: true });
    closeSync(out);
    await waitFor("daemon socket", () => (existsSync(socket) ? true : undefined), 60_000, 150);
    client = createHostClient(`unix://${socket}`, { clientId: "paseo-mux-steer-race", clientType: "cli" });
    await waitFor("daemon connection", async () => { await client!.connect(); return true; }, 30_000, 150);
    const invoke = (method: string, input: unknown) => client!.invokePluginRpc(PLUGIN_ID, method, input);
    const call = async <I extends ZodType, O extends ZodType>(c: PluginRpcContract<I, O>, input: z.input<I>): Promise<z.output<O>> =>
      c.output.parse(await invoke(c.name, c.input.parse(input))) as z.output<O>;

    const staged = join(root, "plugin-src");
    await cp(PLUGIN_DIR, staged, { recursive: true, filter: (src) => basename(src) !== "node_modules" });
    const installed = await client.installDirectoryPlugin(staged);
    expect(installed).toMatchObject({ id: PLUGIN_ID, enabled: true, status: "running" });
    const read = (await invoke(`settings.${SETTINGS_ID}.read`, {})) as { revision: string; values: Record<string, unknown> };
    await invoke(`settings.${SETTINGS_ID}.write`, { revision: read.revision, values: { ...read.values, backendMode: "tmux", enablePi: true, rexBin: join(root, "no-rex") } });
    await waitFor("mux-pi provider", async () => ((await client!.getProvidersSnapshot()).entries.some((e) => String(e.provider) === "mux-pi") ? true : undefined), 30_000, 150);

    const ws = await call(muxWorkspaceCreateRpc, { cwd: workDir, label: "steer-race", backend: "tmux" });
    const terminalId = ws.terminalId!;
    const rawPane = terminalId.slice("tmux:".length);
    const tmux = (args: string[]) => execFileAsync("tmux", args, { env, timeout: 10_000 });
    await tmux(["send-keys", "-l", "-t", rawPane, "--", JSON.stringify(join(binDir, "pi"))]);
    await tmux(["send-keys", "-t", rawPane, "Enter"]);
    await waitFor("companion pi detected", async () => {
      const ov = await call(muxOverviewRpc, {});
      for (const w of ov.workspaces) for (const t of w.tabs) for (const a of t.agents) if (a.terminalId === terminalId && a.kind === "pi" && a.inputMode === "companion") return a;
      return undefined;
    }, 30_000, 150);
    agentId = (await client.createAgent({ provider: "mux-pi", cwd: workDir, providerOptions: { [MUX_BIND_OPTION]: { terminalId, paneId: terminalId } } })).id;
    await waitFor("active chat", async () => {
      const snap = (await client!.fetchAgent(agentId)) as { agent?: { metadata?: { mux?: { outcome?: string } } } } | null;
      return snap?.agent?.metadata?.mux?.outcome === "active" ? true : undefined;
    }, 30_000, 150);
  }, 120_000);

  afterAll(async () => {
    await client?.close().catch(() => {});
    const pgid = daemon?.pid;
    if (pgid && groupAlive(pgid)) {
      process.kill(-pgid, "SIGTERM");
      const deadline = Date.now() + 15_000;
      while (groupAlive(pgid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      if (groupAlive(pgid)) process.kill(-pgid, "SIGKILL");
    }
    await execFileAsync("tmux", ["kill-server"], { env: tmuxEnv, timeout: 10_000 }).catch(() => {});
    const pids = new Set((await readEvents(eventLog)).map((e) => e.pid).filter((p) => p > 0));
    for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }, 60_000);

  it("a steer sent shortly after a fast reply goes out once as a new turn, never failing with 'Active turn changed'", async () => {
    let n = 0;
    const sent: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      for (const delayMs of DELAYS_MS) {
        n++;
        const first = `fast-${n}-first`;
        const second = `fast-${n}-second`;
        await client!.sendMessage(agentId, first, { messageId: `sr-${n}-a` });
        const done = await waitFor(`${first} replied`, async () => (await readEvents(eventLog)).find((e) => e.event === "turn_completed" && e.text === first), 30_000, 10);
        const wait = Math.max(0, delayMs - (Date.now() - Date.parse(done.ts)));
        await new Promise((r) => setTimeout(r, wait));
        let error: string | null = null;
        try {
          await client!.sendMessage(agentId, second, { messageId: `sr-${n}-b`, activeTurnBehavior: "steer" });
        } catch (e) {
          error = e instanceof Error ? e.message : String(e);
        }
        outcomes.push({ delayMs, error });
        if (error === null) {
          sent.push(first, second);
          await waitFor(`${second} completed`, async () => (await readEvents(eventLog)).find((e) => e.event === "turn_completed" && e.text === second), 20_000, 50);
        }
        // Back to idle before the next round, so each one starts from a finished turn.
        await waitFor("chat idle", async () => {
          const snap = (await client!.fetchAgent(agentId)) as { agent?: { status?: string } } | null;
          return snap?.agent?.status === "idle" ? true : undefined;
        }, 20_000, 100);
      }
    }
    console.log("STEER-RACE OUTCOMES", JSON.stringify(outcomes));
    const pluginLog = ((await client!.getPluginLogs(PLUGIN_ID)) as unknown as Array<{ message?: string }>).map((l) => l.message ?? "");
    const paths = {
      steerIntoEndedTurn: pluginLog.filter((m) => m.includes("event=steer_after_turn_end")).length,
      refusedTurnEnded: pluginLog.filter((m) => /delivery_failed.*delivery=steer.*reason=steer_/.test(m)).length,
    };
    console.log("STEER-RACE PATHS", JSON.stringify(paths));
    expect(outcomes.filter((o) => o.error !== null)).toEqual([]);

    // Every message reached Pi exactly once and shows exactly once, with its reply, in the Paseo timeline.
    const events = await readEvents(eventLog);
    for (const text of sent) {
      expect(events.filter((e) => e.event === "turn_started" && e.text === text), `${text} started once`).toHaveLength(1);
    }
    const timeline = extractTimelineTexts(await client!.fetchAgentTimeline(agentId));
    for (const text of sent) {
      expect(timeline.filter((t) => t.type === "user_message" && t.text === text), `${text} bubble`).toHaveLength(1);
      expect(timeline.filter((t) => t.type === "assistant_message" && t.text.includes(`pi-echo: ${text}`)), `${text} reply`).toHaveLength(1);
    }
    // A steer is shown when Paseo accepts it, which can be before the reply of the turn it followed has been read from
    // Pi's transcript; it never comes after the reply to itself.
    const at = (type: string, text: string) => timeline.findIndex((t) => t.type === type && t.text.includes(text));
    for (const text of sent) expect(at("user_message", text)).toBeLessThan(at("assistant_message", `pi-echo: ${text}`));

    // The chat is not left busy, and a following message behaves like any other.
    await client!.sendMessage(agentId, "after-the-race", { messageId: "sr-after" });
    await waitFor("follow-up completed", async () => (await readEvents(eventLog)).find((e) => e.event === "turn_completed" && e.text === "after-the-race"), 20_000, 50);
  }, 60_000 + ROUNDS * DELAYS_MS.length * 12_000);

  it("logged zero uncaught errors or slow-request stalls", async () => {
    assertPluginLogsClean(await client!.getPluginLogs(PLUGIN_ID));
    await assertDaemonLogClean({ paseoHome: join(root, "paseo"), daemonOutPath: join(root, "daemon.out") });
  }, 30_000);
});

function extractTimelineTexts(payload: unknown): Array<{ type: string; text: string }> {
  const entries = (payload as { entries?: Array<{ item?: { type?: string; text?: string } }> })?.entries ?? [];
  const items: Array<{ type: string; text: string }> = [];
  for (const entry of entries) {
    const item = entry?.item;
    if (item && typeof item.type === "string" && typeof item.text === "string") items.push({ type: item.type, text: item.text });
  }
  return items;
}
