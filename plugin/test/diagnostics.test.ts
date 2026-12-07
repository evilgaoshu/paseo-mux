import { registerSocketRpcs } from "./support/socket-backend.js";
import { readFile } from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildDiagnostics, type DiagnosticsInput } from "../server/diagnostics.js";
import { PLUGIN_VERSION } from "../server/plugin-version.js";
import { type ManagementDeps } from "../server/rpc.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { herdrDiagnosticsRpc, diagnosticsSchema, type HerdrTarget } from "../shared/rpc.js";
import { diagnosticsText } from "../client/helpers.js";
import { FakeHerdr } from "./fake-herdr.js";

let fake: FakeHerdr;
let dir: string;
beforeEach(async () => { fake = await FakeHerdr.create(); dir = await mkdtemp(join(tmpdir(), "diag-test-")); });
afterEach(async () => { await fake.close(); await rm(dir, { recursive: true, force: true }); });

const TOP_KEYS = ["agents", "companion", "counts", "herdr", "piEnabled", "pluginVersion", "target"];
const RPC_TOP_KEYS = ["agents", "companion", "companions", "counts", "enabledHarnesses", "herdr", "paseoUsageGuard", "piEnabled", "pluginVersion", "target"];

const baseTarget = (socketPath: string): HerdrTarget => ({ socketPath, herdrSession: "work", source: "settingSession", autoStart: true, autoStartDisabledReason: "not shown" });
const safeGuard = (configPath: string) => ({ configPath, usageEnabled: false as const, safe: true, warning: null });

type Handler = (input: any, ctx: any) => Promise<any>;
function setup(overrides: Partial<ManagementDeps> = {}) {
  const handlers = new Map<string, Handler>();
  registerSocketRpcs({ handle: ((c: { name: string }, h: Handler) => { handlers.set(c.name, h); }) as never }, {
    readTarget: async () => ({ target: baseTarget(fake.socketPath), piEnabled: true }),
    ensureReady: async (t) => ({ target: t, version: "0.9.3", autoStarted: false }),
    harnesses: [piAdapter],
    companionStatus: async () => ({ state: "missing", path: join(dir, "paseo4herdr-pi-input.ts") }),
    paseoUsageGuard: async () => safeGuard(join(dir, ".paseo", "config.json")),
    env: { PATH: "/nonexistent", ANTHROPIC_API_KEY: "sk-super-secret-env-value" },
    ...overrides,
  });
  return (paseo: unknown = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) } }) =>
    handlers.get(herdrDiagnosticsRpc.name)!({}, { paseo });
}

const agentRow = (id: string, kind: string | null) => ({
  terminal_id: `t-${id}`, name: "paseo-secretname", agent: kind, agent_status: "working", workspace_id: "w1", tab_id: "tab1", pane_id: id, focused: false,
  cwd: "/home/alice/secret-project", title: "SECRET PRPiT: fix the payroll bug", terminal_title: "SECRET PRPiT", revision: 1,
});

it("plugin version constant matches package.json", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  expect(PLUGIN_VERSION).toBe(pkg.version);
});

it("herdr.diagnostics returns the bug-report shape with Herdr version, target, companion, usage guard and per-agent readiness", async () => {
  fake.reply("agent.list", { type: "agent_list", agents: [agentRow("p1", "pi"), agentRow("p2", "claude")] });
  fake.reply("pane.process_info", { type: "pane_process_info", process_info: { pane_id: "p1", foreground_process_group_id: null, foreground_processes: [] } });
  const result = diagnosticsSchema.parse(await setup()());
  expect(Object.keys(result).sort()).toEqual(RPC_TOP_KEYS);
  expect(result).toEqual({
    pluginVersion: PLUGIN_VERSION,
    target: { socketPath: fake.socketPath, herdrSession: "work", source: "settingSession", autoStart: true },
    piEnabled: true,
    enabledHarnesses: { pi: true },
    herdr: { connected: true, version: "0.9.3", autoStarted: false, error: null },
    companion: { state: "missing", path: join(dir, "paseo4herdr-pi-input.ts") },
    companions: { pi: { state: "missing", path: join(dir, "paseo4herdr-pi-input.ts") } },
    paseoUsageGuard: safeGuard(join(dir, ".paseo", "config.json")),
    agents: [{ paneId: "p1", inputReady: null }, { paneId: "p2", inputReady: null }],
    counts: { agents: 2, inputReady: 0, readOnly: 0, unknown: 2 },
  });
});

it("herdr.diagnostics reports input readiness and counts for an Pi agent", async () => {
  fake.reply("agent.list", { type: "agent_list", agents: [agentRow("p1", "pi")] });
  fake.reply("pane.process_info", { type: "pane_process_info", process_info: { pane_id: "p1", foreground_process_group_id: 41, foreground_processes: [{ pid: 41, name: "pi" }] } });
  const reachable = async (ready: boolean) => (await setup({ harnesses: [{ ...piAdapter, inputReachable: async () => ready }] })());
  expect(await reachable(true)).toMatchObject({ agents: [{ paneId: "p1", inputReady: true }], counts: { agents: 1, inputReady: 1, readOnly: 0, unknown: 0 } });
  expect(await reachable(false)).toMatchObject({ agents: [{ paneId: "p1", inputReady: false }], counts: { agents: 1, inputReady: 0, readOnly: 1, unknown: 0 } });
});

it("herdr.diagnostics never leaks prompts, titles, folders, agent names or env values", async () => {
  fake.reply("agent.list", { type: "agent_list", agents: [agentRow("p1", "pi")] });
  const text = JSON.stringify(await setup()());
  for (const secret of ["SECRET PRPiT", "payroll", "/home/alice", "secretname", "sk-super-secret-env-value", "not shown", "t-p1"]) expect(text).not.toContain(secret);
});

it("herdr.diagnostics still answers when Herdr is unavailable", async () => {
  const result = await setup({ ensureReady: async () => { throw new Error(`Herdr is not running at ${fake.socketPath}`); } })();
  expect(diagnosticsSchema.parse(result)).toMatchObject({
    herdr: { connected: false, version: null, autoStarted: false, error: `Herdr is not running at ${fake.socketPath}` },
    agents: [], counts: { agents: 0, inputReady: 0, readOnly: 0, unknown: 0 },
  });
});

it("herdr.diagnostics says when this plugin started Herdr, and not when it was already running or unreachable", async () => {
  fake.reply("agent.list", { type: "agent_list", agents: [] });
  const started = await setup({ ensureReady: async (t) => ({ target: t, version: "0.9.3", autoStarted: true }) })();
  expect(started.herdr).toEqual({ connected: true, version: "0.9.3", autoStarted: true, error: null });
  const running = await setup()();
  expect(running.herdr.autoStarted).toBe(false);
  const down = await setup({ ensureReady: async () => { throw new Error("nope"); } })();
  expect(down.herdr).toEqual({ connected: false, version: null, autoStarted: false, error: "nope" });
});

it("herdr.diagnostics reports a failed companion check as unknown without a path", async () => {
  fake.reply("agent.list", { type: "agent_list", agents: [] });
  const result = await setup({ companionStatus: async () => { throw new Error("EACCES: /secret/dir"); } })();
  expect(result.companion).toEqual({ state: "unknown" });
  expect(JSON.stringify(result)).not.toContain("/secret/dir");
});

it("buildDiagnostics copies allowlisted fields only, counts readiness and bounds the error text", () => {
  const input = {
    pluginVersion: "9.9.9",
    target: { ...baseTarget("/s"), apiToken: "tok-secret" },
    piEnabled: false,
    herdr: { connected: false, version: null, autoStarted: false, error: "x".repeat(1000), env: { KEY: "v-secret" } },
    companion: { state: "outdated", path: "/e/x.ts", contents: "file-secret" },
    agents: [
      { paneId: "a", inputReady: true, prompt: "prompt-secret", cwd: "/cwd-secret", env: { K: "env-secret" } },
      { paneId: "b", inputReady: false, transcript: "transcript-secret" },
      { paneId: "c", inputReady: null },
    ],
    prompt: "top-prompt-secret",
  } as unknown as DiagnosticsInput;
  const out = buildDiagnostics(input);
  expect(Object.keys(out).sort()).toEqual(TOP_KEYS);
  expect(Object.keys(out.target).sort()).toEqual(["autoStart", "herdrSession", "socketPath", "source"]);
  expect(Object.keys(out.herdr).sort()).toEqual(["autoStarted", "connected", "error", "version"]);
  expect(Object.keys(out.companion).sort()).toEqual(["path", "state"]);
  expect(out.agents.map((a) => Object.keys(a).sort())).toEqual([["inputReady", "paneId"], ["inputReady", "paneId"], ["inputReady", "paneId"]]);
  expect(out.counts).toEqual({ agents: 3, inputReady: 1, readOnly: 1, unknown: 1 });
  expect(out.herdr.error).toHaveLength(300);
  expect(JSON.stringify(out)).not.toMatch(/secret/);
});

const homeInput = (over: Partial<DiagnosticsInput>): DiagnosticsInput => ({
  pluginVersion: "1", target: baseTarget("/s"), piEnabled: true, herdr: { connected: true, version: null, autoStarted: false, error: null }, companion: { state: "current" }, agents: [], home: "/Users/bob", ...over,
});

it("buildDiagnostics shows a path under the home directory as ~/..., in the socket, companion path and error text", () => {
  const out = buildDiagnostics(homeInput({
    target: baseTarget("/Users/bob/.config/herdr/herdr.sock"),
    companion: { state: "missing", path: "/Users/bob/.pi/agent/extensions/paseo4herdr-pi-input.ts" },
    herdr: { connected: false, version: null, autoStarted: false, error: "Herdr is not running at /Users/bob/.config/herdr/herdr.sock (ENOENT /Users/bob/.config/herdr/herdr.sock)" },
  }));
  expect(out.target.socketPath).toBe("~/.config/herdr/herdr.sock");
  expect(out.companion.path).toBe("~/.pi/agent/extensions/paseo4herdr-pi-input.ts");
  expect(out.herdr.error).toBe("Herdr is not running at ~/.config/herdr/herdr.sock (ENOENT ~/.config/herdr/herdr.sock)");
  expect(JSON.stringify(out)).not.toContain("bob");
});

it("buildDiagnostics also abbreviates the home directory itself and one that ends the text or is quoted", () => {
  const out = buildDiagnostics(homeInput({
    target: baseTarget("/Users/bob"),
    herdr: { connected: false, version: null, autoStarted: false, error: "cannot read '/Users/bob': denied; tried /Users/bob" },
  }));
  expect(out.target.socketPath).toBe("~");
  expect(out.herdr.error).toBe("cannot read '~': denied; tried ~");
});

it("buildDiagnostics leaves paths outside the home directory alone", () => {
  const out = buildDiagnostics(homeInput({
    target: baseTarget("/run/user/1000/herdr.sock"),
    companion: { state: "missing", path: "/opt/Users/bob/x.ts" },
    herdr: { connected: false, version: null, autoStarted: false, error: "no socket at /tmp/herdr.sock" },
  }));
  expect(out.target.socketPath).toBe("/run/user/1000/herdr.sock");
  expect(out.companion.path).toBe("/opt/Users/bob/x.ts");
  expect(out.herdr.error).toBe("no socket at /tmp/herdr.sock");
});

it("buildDiagnostics only abbreviates on a path-segment boundary", () => {
  const out = buildDiagnostics(homeInput({
    target: baseTarget("/Users/bobby/herdr.sock"),
    companion: { state: "missing", path: "/Users/bob.old/x.ts" },
    herdr: { connected: false, version: null, autoStarted: false, error: "at /Users/bobby/a and /Users/bob/b" },
  }));
  expect(out.target.socketPath).toBe("/Users/bobby/herdr.sock");
  expect(out.companion.path).toBe("/Users/bob.old/x.ts");
  expect(out.herdr.error).toBe("at /Users/bobby/a and ~/b");
});

it("buildDiagnostics abbreviates the bare home directory before } > | a sentence full stop, and leaves case and file:// forms alone", () => {
  const out = buildDiagnostics(homeInput({
    herdr: { connected: false, version: null, autoStarted: false, error: "{path:/Users/bob} <cwd=/Users/bob> a|/Users/bob|b see /Users/bob. next /Users/bob.old /users/bob file:///Users/bob/x" },
  }));
  expect(out.herdr.error).toBe("{path:~} <cwd=~> a|~|b see ~. next /Users/bob.old /users/bob file:///Users/bob/x");
});

it("buildDiagnostics abbreviates the home directory before cutting the error text, and a trailing-slash home still matches", () => {
  const out = buildDiagnostics(homeInput({
    home: "/Users/bob/",
    herdr: { connected: false, version: null, autoStarted: false, error: `${"x".repeat(290)} /Users/bob/.config/herdr.sock` },
  }));
  expect(out.herdr.error).not.toContain("/Users");
  expect(out.herdr.error).toBe(`${"x".repeat(290)} ~/.config`);
});

it("buildDiagnostics abbreviates paseoUsageGuard.configPath and companions paths and strips unknown fields", () => {
  const out = buildDiagnostics(homeInput({
    companions: { pi: { state: "outdated", path: "/Users/bob/.pi/agent/extensions/paseo4herdr-pi-input.ts" } },
    paseoUsageGuard: {
      configPath: "/Users/bob/.paseo/config.json",
      usageEnabled: "default",
      safe: false,
      warning: 'Set "daemon": { "usage": { "enabled": false } }',
      ...({ secretToken: "oauth-secret" } as object),
    },
  }));
  expect(out.companions).toEqual({ pi: { state: "outdated", path: "~/.pi/agent/extensions/paseo4herdr-pi-input.ts" } });
  expect(out.paseoUsageGuard).toEqual({
    configPath: "~/.paseo/config.json",
    usageEnabled: "default",
    safe: false,
    warning: 'Set "daemon": { "usage": { "enabled": false } }',
  });
  expect(JSON.stringify(out)).not.toContain("bob");
  expect(JSON.stringify(out)).not.toContain("oauth-secret");
});

it("diagnosticsText is pretty-printed JSON that round-trips", () => {
  const d = buildDiagnostics({ pluginVersion: "1", target: baseTarget("/s"), piEnabled: true, herdr: { connected: true, version: "0.9.3", autoStarted: true, error: null }, companion: { state: "current" }, agents: [] });
  const text = diagnosticsText(d);
  expect(text).toContain("\n  \"pluginVersion\": \"1\"");
  expect(JSON.parse(text)).toEqual(d);
});
