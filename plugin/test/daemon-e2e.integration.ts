/**
 * End-to-end gate (issue #143, stage a): a real, isolated `paseo daemon` builds and loads this plugin directory and a
 * real tmux server backs it. Covers what Vitest over TypeScript sources cannot: the daemon's server/client bundling,
 * its loader, the `mux.*` wire contracts and plugin reload. Uses no LLM and touches neither `~/.paseo` nor the user's
 * tmux server: every path the daemon or plugin could resolve (PASEO_HOME, HOME, XDG_*, TMUX_TMPDIR, herdr-core socket,
 * agent config dirs) points into one `/tmp/pmx-e2e-*` directory that teardown removes.
 *
 * Skips when `paseo` or `tmux` is missing, unless `PASEO_MUX_E2E_REQUIRED=1` (CI), which turns a skip into a failure.
 */
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runInThisContext } from "node:vm";
import { createHostClient } from "@getpaseo/client/node";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { z, ZodType } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DECISION_ROW_KIND } from "../shared/decision.js";
import { RETIRED_PROVIDER_ID } from "../shared/persisted-names.js";
import {
  muxOverviewRpc,
  muxOverviewSub,
  muxPaneCloseRpc,
  muxPaneCreateRpc,
  muxPaneViewingSub,
  muxWorkspaceCreateRpc,
  type MuxOverview,
} from "../shared/rpc.js";
import { harnesses } from "../server/harness/registry.js";
import {
  assertDaemonLogClean,
  assertPluginLogsClean,
  auditDaemonLogFiles,
  type DaemonLogGateOptions,
  formatLogViolations,
} from "./support/e2e-log-gate.js";
import {
  writeIsolatedDaemonConfig,
  writeRexUnreachableStub,
  writeUnavailableAgentCliStubs,
} from "./support/e2e-sandbox.js";

const DAEMON_LOG_GATE_OPTIONS: DaemonLogGateOptions = {
  allowlist: [
    {
      id: "intentional_broken_plugin_fixture",
      pattern: /Plugin server bundle must default export a function/,
      reason: "Test intentionally installs e2e-broken-plugin fixture and asserts rejection.",
    },
    {
      id: "intentional_retired_chat_prompt",
      pattern: /This chat is read-only\. Mux no longer chats with this kind of agent/,
      reason: "Test intentionally prompts a chat of the retired provider and asserts refusal; Paseo logs the refused send.",
    },
  ],
};

const execFileAsync = promisify(execFile);

type DaemonClient = ReturnType<typeof createHostClient>;

const PLUGIN_ID = "paseo-mux";
const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BROKEN_FIXTURE_DIR = join(PLUGIN_DIR, "test", "fixtures", "e2e-broken-plugin");
const SETTINGS_ID = "mux-connection";

function hasBinary(bin: string, args: string[]): boolean {
  const res = spawnSync(bin, args, { stdio: "ignore", timeout: 10_000 });
  return res.error === undefined && res.status === 0;
}

const hasPaseo = hasBinary("paseo", ["--version"]);
const hasTmux = hasBinary("tmux", ["-V"]);
const required = process.env.PASEO_MUX_E2E_REQUIRED === "1";
const runnable = hasPaseo && hasTmux;

if (!runnable && required) {
  throw new Error(`PASEO_MUX_E2E_REQUIRED=1 but ${hasPaseo ? "" : "paseo "}${hasTmux ? "" : "tmux "}is missing from PATH`);
}

/** Env prefixes and names that could point the daemon or plugin at the user's real state; all are dropped. */
const LEAKY_ENV_PREFIXES = ["PASEO_", "HC_", "HERDR_", "REX_", "TMUX"];
const LEAKY_ENV_NAMES = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "PI_CODING_AGENT_DIR",
  "ANTIGRAVITY_CLI_CONFIG_DIR",
  "ANTIGRAVITY_AGENTAPI_EXE",
  "AGY_DATA_DIR",
];

function sandboxEnv(root: string, paseoHome: string, socket: string, binDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (LEAKY_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)) || LEAKY_ENV_NAMES.includes(key)) continue;
    // Vitest marks its workers; the daemon and plugin are not under test in-process.
    if (key === "VITEST" || key.startsWith("VITEST_") || key === "NODE_ENV") continue;
    env[key] = value;
  }
  const currentPath = env.PATH ?? "/usr/bin:/bin";
  return {
    ...env,
    PATH: currentPath ? `${binDir}${delimiter}${currentPath}` : binDir,
    SHELL: "/bin/sh",
    PASEO_HOME: paseoHome,
    PASEO_LISTEN: socket,
    PASEO_RELAY_ENABLED: "false",
    HOME: join(root, "home"),
    XDG_RUNTIME_DIR: join(root, "xdg", "run"),
    XDG_STATE_HOME: join(root, "xdg", "state"),
    XDG_CONFIG_HOME: join(root, "xdg", "config"),
    XDG_DATA_HOME: join(root, "xdg", "data"),
    XDG_CACHE_HOME: join(root, "xdg", "cache"),
    // tmux puts its socket at $TMUX_TMPDIR/tmux-<uid>/default; the root is short so it stays under macOS's 104-byte cap.
    TMUX_TMPDIR: root,
    HC_SOCKET: join(root, "xdg", "run", "herdr-core", "e2e.sock"),
  };
}

async function waitFor<T>(label: string, probe: () => Promise<T | undefined> | T | undefined, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ""}`);
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A callable, indexable stand-in for host-only modules (react-native, the plugin client UI kit, react-query). */
function hostStub(path: string): unknown {
  const fn = () => hostStub(`${path}()`);
  return new Proxy(fn, {
    get(_target, key) {
      if (key === Symbol.toPrimitive) return () => path;
      if (key === "then") return undefined;
      if (key === "__esModule") return true;
      if (key === Symbol.iterator) return function* () {};
      return hostStub(`${path}.${String(key)}`);
    },
    construct: () => hostStub(`${path} new`) as object,
  });
}

interface ClientContribution {
  method: string;
  id?: string;
  kind?: string;
  componentType?: string;
}

/**
 * Evaluate a daemon-built client bundle the way the app's loader does: a `(require) => module.exports` factory whose
 * default export receives the plugin client context. Host-only modules are stubbed; React, Zod and the shared SDK are
 * real. Returns every `add*` contribution; the loader requires each `Component` to be a plain function.
 */
function evaluateClientBundle(bundle: string): { contributions: ClientContribution[]; dispose: unknown } {
  const nodeRequire = createRequire(join(PLUGIN_DIR, "package.json"));
  const real = new Set(["react", "react/jsx-runtime", "zod", "@getpaseo/plugin"]);
  const bundleRequire = (name: string) => (real.has(name) ? nodeRequire(name) : hostStub(name));
  const factory: unknown = runInThisContext(bundle, { filename: "paseo-mux.client-bundle.js" });
  if (typeof factory !== "function") throw new Error("Client bundle is not a factory function");
  const exports = factory(bundleRequire) as { default?: unknown } | null;
  if (typeof exports?.default !== "function") throw new Error("Client bundle must default export a function");

  const contributions: ClientContribution[] = [];
  const pending = () => new Promise(() => {});
  const paseo = (): unknown => new Proxy(() => {}, { get: (_t, key) => (key === "then" ? undefined : paseo()), apply: () => pending() });
  const base: Record<string, unknown> = { rpc: pending, paseo: paseo(), openScreen: () => {} };
  const client = new Proxy(base, {
    get(target, key) {
      if (typeof key === "string" && key in target) return target[key];
      if (typeof key !== "string" || !key.startsWith("add")) return undefined;
      return (arg: { id?: string; kind?: string; Component?: unknown } | undefined) => {
        contributions.push({ method: key, id: arg?.id, kind: arg?.kind, componentType: arg && "Component" in arg ? typeof arg.Component : undefined });
        return () => {};
      };
    },
  });
  const dispose = (exports.default as (ctx: unknown) => unknown)(client);
  return { contributions, dispose };
}

describe.skipIf(!runnable)("paseo daemon + real tmux end-to-end (test:e2e:daemon)", () => {
  let root: string;
  let paseoHome: string;
  let socket: string;
  let workDir: string;
  let env: NodeJS.ProcessEnv;
  let daemon: ChildProcess | undefined;
  let daemonLog: string;
  let client: DaemonClient;

  const invoke = (method: string, input: unknown) => client.invokePluginRpc(PLUGIN_ID, method, input);
  /** Validates both directions against the shared contract, as the plugin's client does: a wire drift fails here. */
  const call = async <I extends ZodType, O extends ZodType>(contract: PluginRpcContract<I, O>, input: z.input<I>): Promise<z.output<O>> =>
    contract.output.parse(await invoke(contract.name, contract.input.parse(input))) as z.output<O>;
  const tmux = (args: string[]) => execFileAsync("tmux", args, { env, timeout: 10_000 });

  beforeAll(async () => {
    root = await realpath(await mkdtemp("/tmp/pmx-e2e-"));
    paseoHome = join(root, "paseo");
    socket = join(root, "d.sock");
    workDir = join(root, "work");
    const binDir = join(root, "bin");
    daemonLog = join(root, "daemon.out");
    for (const dir of [paseoHome, workDir, binDir, join(root, "home"), join(root, "xdg", "run"), join(root, "xdg", "state"), join(root, "xdg", "config"), join(root, "xdg", "data"), join(root, "xdg", "cache")]) {
      await mkdir(dir, { recursive: true });
    }
    // Stub `rex` and agent CLIs on sandbox PATH so hosts with `/Applications/Rex.app` or local agent CLIs
    // never leak into startup/probes.
    await writeRexUnreachableStub(binDir);
    await writeUnavailableAgentCliStubs(binDir);
    // Plugins are off by default; disable relay, usage, dictation, and voiceMode so no external network calls run.
    await writeIsolatedDaemonConfig(paseoHome);
    env = sandboxEnv(root, paseoHome, socket, binDir);

    const out = openSync(daemonLog, "a");
    // cwd differs from workDir so a tab that falls back to the daemon's cwd is caught. Own process group so teardown can signal the supervisor, its worker, the terminal worker and plugin processes at once.
    daemon = spawn("paseo", ["daemon", "run", "--home", paseoHome], { env, cwd: root, stdio: ["ignore", out, out], detached: true });
    closeSync(out);
    let exited: string | null = null;
    daemon.once("exit", (code, signal) => {
      exited = `code=${code} signal=${signal}`;
    });
    await waitFor("daemon socket", () => {
      if (exited) throw new Error(`paseo daemon exited early (${exited})`);
      return existsSync(socket) ? true : undefined;
    }, 60_000).catch(async (error) => {
      throw new Error(`${(error as Error).message}\n${await readFile(daemonLog, "utf8").catch(() => "")}`);
    });

    client = createHostClient(`unix://${socket}`, { clientId: "paseo-mux-e2e", clientType: "cli" });
    await waitFor("daemon connection", async () => {
      await client.connect();
      return true;
    });
  }, 120_000);

  afterAll(async () => {
    const problems: string[] = [];
    await client?.close().catch(() => {});
    const pgid = daemon?.pid;
    if (pgid && groupAlive(pgid)) {
      process.kill(-pgid, "SIGTERM");
      const deadline = Date.now() + 15_000;
      while (groupAlive(pgid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      if (groupAlive(pgid)) {
        problems.push("paseo daemon ignored SIGTERM for 15s");
        process.kill(-pgid, "SIGKILL");
        await new Promise((r) => setTimeout(r, 500));
        if (groupAlive(pgid)) problems.push("paseo daemon process group survived SIGKILL");
      }
    }
    // tmux daemonizes out of the daemon's process group: stop the sandbox server explicitly.
    if (env) await tmux(["kill-server"]).catch(() => {});
    // Audit flushed daemon.log + daemon.out after daemon exit and before removing sandbox files.
    if (paseoHome) {
      const logViolations = await auditDaemonLogFiles(
        { paseoHome, daemonOutPath: daemonLog },
        DAEMON_LOG_GATE_OPTIONS,
      );
      if (logViolations.length > 0) problems.push(formatLogViolations(logViolations));
    }
    if (root) {
      await rm(root, { recursive: true, force: true });
      if (existsSync(root)) problems.push(`sandbox ${root} was not removed`);
    }
    if (problems.length) throw new Error(problems.join("; "));
  }, 60_000);

  it("installs the plugin directory, which the daemon builds and starts", async () => {
    // A `git:` install builds a bare checkout with no node_modules/ anywhere above it; the repo's plugin/ has dev
    // dependencies installed, which would let the daemon's compiler resolve imports a real install cannot (#152).
    const staged = join(root, "plugin-src");
    await cp(PLUGIN_DIR, staged, { recursive: true, filter: (src) => basename(src) !== "node_modules" });
    const installed = await client.installDirectoryPlugin(staged);
    expect(installed).toMatchObject({ id: PLUGIN_ID, enabled: true, status: "running" });
    expect(installed.error ?? null).toBeNull();

    const listed = (await client.listPlugins()).find((plugin) => plugin.id === PLUGIN_ID);
    expect(listed).toMatchObject({ status: "running", enabled: true });
    expect(listed?.error ?? null).toBeNull();
  }, 120_000);

  it("serves a client bundle the app loader can evaluate, with plain-function components", async () => {
    const entry = (await client.getPluginCatalog()).find((plugin) => plugin.id === PLUGIN_ID);
    expect(entry).toBeDefined();
    const bundle = entry!.clientBundle;
    expect(bundle.length).toBeGreaterThan(1000);
    expect(entry!.clientBundleHash).toBe(createHash("sha256").update(bundle).digest("hex"));

    const { contributions, dispose } = evaluateClientBundle(bundle);
    expect(typeof dispose).toBe("function");
    (dispose as () => void)();

    const ids = contributions.map((c) => `${c.method}:${c.id ?? c.kind}`);
    expect(ids).toEqual(expect.arrayContaining([
      "addSidebarHeaderItem:mux-agents",
      "addScreen:mux-overview",
      "addSettingsScreen:mux",
      "addCommandCenterItem:open-mux",
      `addTimelineRenderer:${DECISION_ROW_KIND}`,
    ]));
    // Paseo's loader rejects `React.memo`/`forwardRef` exotic objects: every Component must be a plain function.
    const withComponent = contributions.filter((c) => c.componentType !== undefined);
    expect(withComponent.length).toBeGreaterThanOrEqual(4);
    expect(withComponent.filter((c) => c.componentType !== "function")).toEqual([]);
  }, 60_000);

  it("registers one mux-* provider per harness adapter, plus the retired one", async () => {
    const expected = [...harnesses.map((adapter) => `mux-${adapter.id}`), RETIRED_PROVIDER_ID].sort();
    expect(expected).toEqual(expect.arrayContaining(["mux-agy", "mux-claude", "mux-codex", "mux-generic", "mux-pi"]));
    const providers = await waitFor("mux providers", async () => {
      const snapshot = await client.getProvidersSnapshot();
      const ids = snapshot.entries.map((entry) => String(entry.provider)).filter((id) => id.startsWith("mux-")).sort();
      return expected.every((id) => ids.includes(id)) ? ids : undefined;
    });
    expect(providers).toEqual(expected);
  }, 60_000);

  it("pins the tmux backend through plugin settings and sees only the sandbox", async () => {
    const read = (await invoke(`settings.${SETTINGS_ID}.read`, {})) as { revision: string; values: Record<string, unknown> };
    // Point `rexBin` at an absent sandbox path so hosts with `/Applications/Rex.app` stay strictly isolated.
    const saved = (await invoke(`settings.${SETTINGS_ID}.write`, {
      revision: read.revision,
      values: { ...read.values, backendMode: "tmux", rexBin: join(root, "bin", "no-rex") },
    })) as { status: string };
    expect(saved.status).toBe("saved");

    const overview = await call(muxOverviewRpc, {});
    expect(overview.backends?.mode).toBe("tmux");
    expect(overview.backends?.tmux).toMatchObject({ enabled: true, available: true, sessions: 0 });
    expect(overview.connection.status).toBe("connected");
    // A fresh tmux server and a sandbox HOME: nothing of the user's leaks in.
    expect(overview.workspaces).toEqual([]);
    expect(overview.companion?.path?.startsWith(join(root, "home"))).toBe(true);
    expect(overview.paseoUsageGuard?.configPath).toBe(join(paseoHome, "config.json"));
  }, 60_000);

  it("creates a workspace and a tab on real tmux and lists them in the overview", async () => {
    const workspace = await call(muxWorkspaceCreateRpc, { cwd: workDir, label: "e2e" });
    expect(workspace).toMatchObject({ label: "e2e", cwd: workDir });
    expect(workspace.workspaceId).toMatch(/^tmux:/);
    expect(workspace.terminalId).toMatch(/^tmux:%\d+$/);

    const pane = await call(muxPaneCreateRpc, { workspaceId: workspace.workspaceId });
    expect(pane.workspaceId).toBe(workspace.workspaceId);
    expect(pane.terminalId).toMatch(/^tmux:%\d+$/);
    expect(pane.terminalId).not.toBe(workspace.terminalId);
    // The new tab opens in the workspace's folder, not in the daemon's working directory: both as reported and as
    // the shell's actual cwd once it has started.
    expect(pane.cwd).toBe(workDir);
    const shellCwd = await waitFor("new tab's shell cwd", async () => {
      const { stdout } = await tmux(["display-message", "-p", "-t", pane.terminalId.slice("tmux:".length), "#{pane_current_path}"]);
      return stdout.trim() === workDir ? stdout.trim() : undefined;
    }, 10_000).catch(async () => (await tmux(["display-message", "-p", "-t", pane.terminalId.slice("tmux:".length), "#{pane_current_path}"])).stdout.trim());
    expect(shellCwd).toBe(workDir);

    // The panes exist on the sandbox tmux server itself.
    const { stdout } = await tmux(["list-panes", "-a", "-F", "#{pane_id}"]);
    const tmuxPanes = stdout.trim().split("\n");
    expect(tmuxPanes).toEqual(expect.arrayContaining([workspace.terminalId!.slice("tmux:".length), pane.terminalId.slice("tmux:".length)]));

    const overview = await call(muxOverviewRpc, {});
    expect(overview.workspaces).toHaveLength(1);
    const listed = overview.workspaces[0]!;
    expect(listed).toMatchObject({ backend: "tmux", workspaceId: workspace.workspaceId, label: "e2e", cwd: workDir });
    const terminals = listed.tabs.flatMap((tab) => tab.agents.map((agent) => agent.terminalId));
    expect(terminals).toEqual(expect.arrayContaining([workspace.terminalId, pane.terminalId]));
    // Plain shells are listed but never mistaken for agents.
    for (const agent of listed.tabs.flatMap((tab) => tab.agents)) {
      expect(agent).toMatchObject({ plain: true, kind: null, provider: null, finishedUnseen: false });
    }
  }, 60_000);

  it("pushes live overview snapshots over mux.overview.subscribe and holds/releases mux.pane.viewing", async () => {
    const overviewEvents: Array<{ at: number; snapshot: MuxOverview }> = [];
    const overviewErrors: unknown[] = [];
    const overviewClosed: unknown[] = [];
    const overviewAbort = new AbortController();
    const overviewSub = client.observePluginRpc(
      PLUGIN_ID,
      muxOverviewSub.name,
      muxOverviewSub.input.parse({ clientId: "daemon-e2e" }),
      { signal: overviewAbort.signal },
    );
    const unsubOverview = overviewSub.subscribe({
      snapshot() {},
      update(message) {
        if (message.type === "plugin.rpc.event") {
          overviewEvents.push({ at: Date.now(), snapshot: muxOverviewSub.event.parse(message.payload.event) });
        } else if (message.type === "plugin.rpc.closed") {
          overviewClosed.push(message.payload);
        }
      },
      error(err) {
        overviewErrors.push(err);
      },
    });

    let tempPaneId: string | null = null;
    try {
      await overviewSub.ready;
      const initial = await waitFor("initial mux.overview.subscribe snapshot", () => overviewEvents[0], 10_000);
      expect(initial.snapshot.connection.status).toBe("connected");
      expect(initial.snapshot.workspaces).toHaveLength(1);
      const workspace = initial.snapshot.workspaces[0]!;
      expect(workspace.label).toBe("e2e");
      const initialTerminals = workspace.tabs.flatMap((tab) => tab.agents.map((agent) => agent.terminalId));
      expect(initialTerminals.length).toBeGreaterThanOrEqual(2);

      // Creating a pane pushes an updated overview snapshot well under the legacy 10s polling cadence.
      const createStartedAt = Date.now();
      const created = await call(muxPaneCreateRpc, { workspaceId: workspace.workspaceId });
      tempPaneId = created.terminalId;
      const afterCreate = await waitFor(
        "pushed overview event containing newly created pane",
        () =>
          overviewEvents.find((ev) =>
            ev.snapshot.workspaces.some((w) => w.tabs.some((t) => t.agents.some((a) => a.terminalId === tempPaneId))),
          ),
        5_000,
      );
      expect(afterCreate.at - createStartedAt).toBeLessThan(3_000);

      // Closing the transient pane via `mux.pane.close` pushes an overview snapshot dropping it in < 3_000 ms.
      const eventsBeforeClose = overviewEvents.length;
      const closeStartedAt = Date.now();
      const removedId = tempPaneId;
      await call(muxPaneCloseRpc, { terminalId: removedId, paneId: created.paneId });
      tempPaneId = null;
      const afterClose = await waitFor(
        "pushed overview event removing closed pane",
        () =>
          overviewEvents
            .slice(eventsBeforeClose)
            .find(
              (ev) =>
                !ev.snapshot.workspaces.some((w) => w.tabs.some((t) => t.agents.some((a) => a.terminalId === removedId))),
            ),
        5_000,
      );
      expect(afterClose.at - closeStartedAt).toBeLessThan(3_000);
      expect(overviewErrors).toEqual([]);
      expect(overviewClosed).toEqual([]);
    } finally {
      if (tempPaneId) {
        await tmux(["kill-pane", "-t", tempPaneId.slice("tmux:".length)]).catch(() => {});
      }
      unsubOverview();
      overviewAbort.abort();
      await overviewSub.release();
    }

    // Exercise `mux.pane.viewing`: emits `{ cleared: boolean }` and releases cleanly on abort.
    const currentOverview = await call(muxOverviewRpc, {});
    const targetTerminalId = currentOverview.workspaces[0]!.tabs[0]!.agents[0]!.terminalId;
    const viewingEvents: Array<z.output<typeof muxPaneViewingSub.event>> = [];
    const viewingErrors: unknown[] = [];
    const viewingClosed: unknown[] = [];
    const viewingAbort = new AbortController();
    const viewingSub = client.observePluginRpc(
      PLUGIN_ID,
      muxPaneViewingSub.name,
      muxPaneViewingSub.input.parse({ terminalId: targetTerminalId, clientId: "daemon-e2e" }),
      { signal: viewingAbort.signal },
    );
    const unsubViewing = viewingSub.subscribe({
      snapshot() {},
      update(message) {
        if (message.type === "plugin.rpc.event") {
          viewingEvents.push(muxPaneViewingSub.event.parse(message.payload.event));
        } else if (message.type === "plugin.rpc.closed") {
          viewingClosed.push(message.payload);
        }
      },
      error(err) {
        viewingErrors.push(err);
      },
    });
    try {
      await viewingSub.ready;
      const firstViewing = await waitFor("initial mux.pane.viewing event", () => viewingEvents[0], 10_000);
      expect(firstViewing).toEqual({ cleared: false });
      expect(viewingErrors).toEqual([]);
      expect(viewingClosed).toEqual([]);
    } finally {
      unsubViewing();
      viewingAbort.abort();
      await viewingSub.release();
    }
  }, 60_000);

  it("verifies live pane identity before closing: refuses stale close after process replacement, allows same-shell command completion, and accepts fresh identity", async () => {
    const before = await call(muxOverviewRpc, {});
    const ws = before.workspaces.find((w) => w.label === "e2e");
    expect(ws).toBeDefined();

    const paneA = await call(muxPaneCreateRpc, { workspaceId: ws!.workspaceId });
    const paneB = await call(muxPaneCreateRpc, { workspaceId: ws!.workspaceId });
    const rawA = paneA.paneId.slice("tmux:".length);
    const rawB = paneB.paneId.slice("tmux:".length);

    const listTmuxPanes = async () => {
      const { stdout } = await tmux(["list-panes", "-a", "-F", "#{pane_id}"]);
      return stdout.trim().split("\n").map((line) => line.trim()).filter(Boolean);
    };

    try {
      // Wait for both newly created shell panes to report populated local `closeIdentity`.
      const initialIdentities = await waitFor(
        "closeIdentity populated for paneA and paneB",
        async () => {
          const ov = await call(muxOverviewRpc, {});
          const all = ov.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents));
          const a = all.find((item) => item.terminalId === paneA.terminalId);
          const b = all.find((item) => item.terminalId === paneB.terminalId);
          if (
            a?.closeIdentity?.plain &&
            a.closeIdentity.isShell &&
            a.closeIdentity.processInstanceId &&
            a.closeIdentity.shellInstanceId &&
            b?.closeIdentity?.plain &&
            b.closeIdentity.isShell &&
            b.closeIdentity.processInstanceId &&
            b.closeIdentity.shellInstanceId
          ) {
            return { a: a.closeIdentity, b: b.closeIdentity };
          }
          return undefined;
        },
        15_000,
      );

      // 1. Mismatched `terminalId` and `paneId` MUST be refused without closing either pane.
      const mismatchRes = await call(muxPaneCloseRpc, {
        terminalId: paneA.terminalId,
        paneId: paneB.paneId,
        expected: initialIdentities.a,
      });
      expect(mismatchRes).toMatchObject({ closed: false, status: "changed", archived: [], archiveFailures: [] });
      const panesAfterMismatch = await listTmuxPanes();
      expect(panesAfterMismatch).toContain(rawA);
      expect(panesAfterMismatch).toContain(rawB);

      // 2. Plain shell runs a short command and returns to the SAME shell prompt -> stale pre-command identity STILL closes cleanly.
      await tmux(["send-keys", "-t", rawB, "true", "Enter"]);
      await new Promise((r) => setTimeout(r, 300));
      const sameShellRes = await call(muxPaneCloseRpc, {
        terminalId: paneB.terminalId,
        paneId: paneB.paneId,
        expected: initialIdentities.b,
      });
      expect(sameShellRes).toEqual({ closed: true, archived: [], archiveFailures: [] });
      expect(await listTmuxPanes()).not.toContain(rawB);

      // 3. Replace foreground process in paneA (`sleep 60`) -> closing with the stale shell identity MUST be refused.
      await tmux(["send-keys", "-t", rawA, "sleep 60", "Enter"]);
      const sleepIdentity = await waitFor(
        "paneA foreground changed to sleep",
        async () => {
          const ov = await call(muxOverviewRpc, {});
          const a = ov.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents)).find((item) => item.terminalId === paneA.terminalId);
          if (
            a?.closeIdentity?.plain &&
            a.closeIdentity.isShell === false &&
            a.closeIdentity.processInstanceId &&
            a.closeIdentity.processInstanceId !== initialIdentities.a.processInstanceId
          ) {
            return a.closeIdentity;
          }
          return undefined;
        },
        15_000,
      );

      const staleCloseRes = await call(muxPaneCloseRpc, {
        terminalId: paneA.terminalId,
        paneId: paneA.paneId,
        expected: initialIdentities.a,
      });
      expect(staleCloseRes).toMatchObject({ closed: false, status: "changed", archived: [], archiveFailures: [] });
      expect(staleCloseRes.reason).toBeTruthy();
      expect(await listTmuxPanes()).toContain(rawA);

      // Even `confirmUnverified: true` MUST NEVER bypass a confirmed process change.
      const forcedStaleRes = await call(muxPaneCloseRpc, {
        terminalId: paneA.terminalId,
        paneId: paneA.paneId,
        expected: initialIdentities.a,
        confirmUnverified: true,
      });
      expect(forcedStaleRes).toMatchObject({ closed: false, status: "changed", archived: [], archiveFailures: [] });
      expect(await listTmuxPanes()).toContain(rawA);

      // 4. Closing with the fresh identity for `sleep 60` succeeds.
      const freshCloseRes = await call(muxPaneCloseRpc, {
        terminalId: paneA.terminalId,
        paneId: paneA.paneId,
        expected: sleepIdentity,
      });
      expect(freshCloseRes).toEqual({ closed: true, archived: [], archiveFailures: [] });
      expect(await listTmuxPanes()).not.toContain(rawA);
    } finally {
      await tmux(["kill-pane", "-t", rawA]).catch(() => {});
      await tmux(["kill-pane", "-t", rawB]).catch(() => {});
    }
  }, 60_000);

  it("lists a CLI without an adapter as a terminal, and opens its old chat read-only without typing into the pane", async () => {
    const workspaceId = (await call(muxOverviewRpc, {})).workspaces.find((w) => w.label === "e2e")!.workspaceId;
    const pane = await call(muxPaneCreateRpc, { workspaceId });
    const raw = pane.paneId.slice("tmux:".length);
    // Echoes whatever reaches its terminal, so a stray write would change the screen.
    const stub = join(root, "opencode");
    await writeFile(stub, 'console.log("stub-ready"); process.stdin.pipe(process.stdout);\n');
    const screen = async () => (await tmux(["capture-pane", "-p", "-t", raw])).stdout;
    try {
      await tmux(["respawn-pane", "-k", "-t", raw, process.execPath, stub]);
      await waitFor("stub program", async () => ((await screen()).split("\n").some((line) => line.trim() === "stub-ready") ? true : undefined), 15_000);
      const row = await waitFor("terminal row", async () => {
        const rows = (await call(muxOverviewRpc, {})).workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents));
        return rows.find((r) => r.terminalId === pane.terminalId && r.program === "opencode");
      }, 15_000);
      expect(row).toMatchObject({ plain: true, isShell: false, kind: null, provider: null, paseoAgentId: null, canRestart: false, finishedUnseen: false });
      expect(row.attach).not.toBeNull();

      const before = await screen();
      const chat = await client.resumeAgent({
        provider: RETIRED_PROVIDER_ID,
        sessionId: "retired-1",
        metadata: {
          provider: RETIRED_PROVIDER_ID,
          cwd: workDir,
          pluginProviderPersistence: {
            version: 1,
            data: { harness: "generic", terminalId: pane.terminalId, agentName: null, sessionRef: null, cwd: workDir, submittedMessages: {} },
          },
        },
      });
      expect(chat.provider).toBe(RETIRED_PROVIDER_ID);
      await waitFor("read-only notice", async () =>
        JSON.stringify(await client.fetchAgentTimeline(chat.id)).includes("This chat is read-only") ? true : undefined, 15_000);
      await expect(client.sendMessage(chat.id, "must-not-reach-the-pane", { messageId: "retired-m1" })).rejects.toThrow(/This chat is read-only/);
      await new Promise((r) => setTimeout(r, 1_000));
      expect(await screen()).toBe(before);
    } finally {
      await tmux(["kill-pane", "-t", raw]).catch(() => {});
    }
  }, 60_000);

  it("reloads the plugin and keeps its settings and the live tmux layout", async () => {
    const before = await call(muxOverviewRpc, {});
    const reloaded = await client.reloadPlugin(PLUGIN_ID);
    expect(reloaded).toMatchObject({ id: PLUGIN_ID, status: "running" });
    expect(reloaded.error ?? null).toBeNull();

    const after = await waitFor("overview after reload", async () => {
      const overview = await call(muxOverviewRpc, {});
      return overview.workspaces.length === before.workspaces.length ? overview : undefined;
    });
    expect(after.backends?.mode).toBe("tmux");
    const ids = (o: typeof after) => o.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents.map((a) => a.terminalId))).sort();
    expect(ids(after)).toEqual(ids(before));
  }, 120_000);

  it("rejects a plugin whose server bundle does not default export a function", async () => {
    await expect(client.installDirectoryPlugin(BROKEN_FIXTURE_DIR)).rejects.toThrow(/default export a function/);
    // The broken fixture never disturbs the plugin under test.
    const listed = (await client.listPlugins()).find((plugin) => plugin.id === PLUGIN_ID);
    expect(listed?.status).toBe("running");
  }, 120_000);

  it("logged no uncaught errors or schema failures", async () => {
    assertPluginLogsClean(await client.getPluginLogs(PLUGIN_ID));
    await assertDaemonLogClean({ paseoHome, daemonOutPath: daemonLog }, DAEMON_LOG_GATE_OPTIONS);
  }, 30_000);
});
