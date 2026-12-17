import { registerSocketRpcs, type SocketRpcDeps } from "./support/socket-backend.js";
import { readFile } from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  buildDiagnostics,
  formatHookStatusComparisonSummary,
  formatHookStatusResolutionSummary,
  sanitizeHookStatusResolution,
  type DiagnosticsInput,
} from "../server/diagnostics.js";
import { ObservabilityStore } from "../server/observability.js";
import { PLUGIN_VERSION } from "../server/plugin-version.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import {
  muxDiagnosticsRpc,
  muxOverviewRpc,
  diagnosticsSchema,
  type Diagnostics,
  type HookStatusComparison,
  type HookStatusResolution,
} from "../shared/rpc.js";
import { diagnosticsText } from "../client/helpers-backend.js";
import { FakeBackend } from "./fake-backend.js";

let fake: FakeBackend;
let dir: string;
beforeEach(async () => { fake = await FakeBackend.create(); dir = await mkdtemp(join(tmpdir(), "diag-test-")); });
afterEach(async () => { await fake.close(); await rm(dir, { recursive: true, force: true }); });

const TOP_KEYS = ["agents", "backend", "companion", "counts", "piEnabled", "pluginVersion"];
const RPC_TOP_KEYS = ["agents", "backend", "cliVersions", "companion", "companions", "counts", "enabledHarnesses", "nodeVersion", "paseoUsageGuard", "piEnabled", "pluginVersion", "sessionHooks"];

const safeGuard = (configPath: string) => ({ configPath, usageEnabled: false as const, safe: true, warning: null });

type Handler = (input: unknown, ctx: unknown) => Promise<unknown>;
function setup(overrides: Partial<SocketRpcDeps> = {}) {
  const handlers = new Map<string, Handler>();
  registerSocketRpcs({ handle: ((c: { name: string }, h: Handler) => { handlers.set(c.name, h); }) as never }, {
    socketPath: fake.socketPath,
    readSettings: async () => ({ piEnabled: true }),
    connect: async () => ({ version: "0.9.3" }),
    harnesses: [piAdapter],
    companionStatus: async () => ({ state: "missing", path: join(dir, "paseo-mux-pi-input.ts") }),
    paseoUsageGuard: async () => safeGuard(join(dir, ".paseo", "config.json")),
    env: { PATH: "/nonexistent", ANTHROPIC_API_KEY: "sk-super-secret-env-value" },
    ...overrides,
  });
  return (paseo: unknown = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) } }) =>
    handlers.get(muxDiagnosticsRpc.name)!({}, { paseo }) as Promise<Diagnostics>;
}

const agentRow = (id: string, kind: string | null) => ({
  terminal_id: `t-${id}`, name: "paseo-secretname", agent: kind, agent_status: "working", workspace_id: "w1", tab_id: "tab1", pane_id: id, focused: false,
  cwd: "/home/alice/secret-project", title: "SECRET PRPiT: fix the payroll bug", terminal_title: "SECRET PRPiT", revision: 1,
});

it("plugin version constant matches package.json", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  expect(PLUGIN_VERSION).toBe(pkg.version);
});

it("mux.diagnostics returns the bug-report shape with backend version, companion, usage guard and per-agent readiness", async () => {
  fake.reply("agent.list", { type: "agent_list", agents: [agentRow("p1", "pi"), agentRow("p2", "claude")] });
  fake.reply("pane.process_info", { type: "pane_process_info", process_info: { pane_id: "p1", foreground_process_group_id: null, foreground_processes: [] } });
  const result = diagnosticsSchema.parse(await setup()());
  expect(Object.keys(result).sort()).toEqual(RPC_TOP_KEYS);
  expect(result).toEqual({
    pluginVersion: PLUGIN_VERSION,
    nodeVersion: process.version,
    piEnabled: true,
    enabledHarnesses: { pi: true },
    backend: { connected: true, version: "0.9.3", error: null },
    companion: { state: "missing", path: join(dir, "paseo-mux-pi-input.ts") },
    companions: { pi: { state: "missing", path: join(dir, "paseo-mux-pi-input.ts") } },
    sessionHooks: { pi: { state: "unknown", available: true } },
    paseoUsageGuard: safeGuard(join(dir, ".paseo", "config.json")),
    cliVersions: { paseo: null, backends: { herdrCore: null, rex: null, tmux: null }, agents: { pi: null } },
    agents: [
      { paneId: "p1", inputReady: null, inputMode: null, agent: "pi", status: "working", plain: false, finishedUnseen: false },
      { paneId: "p2", inputReady: null, inputMode: null, agent: "claude", status: "working", plain: false, finishedUnseen: false },
    ],
    counts: { agents: 2, inputReady: 0, degraded: 0, readOnly: 0, unknown: 2 },
  });
});

it("mux.diagnostics reports companion, degraded fallback, and read-only counts distinctly for a Pi agent", async () => {
  fake.reply("agent.list", { type: "agent_list", agents: [agentRow("p1", "pi")] });
  fake.reply("pane.process_info", { type: "pane_process_info", process_info: { pane_id: "p1", foreground_process_group_id: 41, foreground_processes: [{ pid: 41, name: "pi" }] } });
  const reachable = async (mode: "companion" | "degraded" | "readonly" | boolean) =>
    (await setup({ harnesses: [{ ...piAdapter, inputReachable: async () => mode }] })());
  expect(await reachable("companion")).toMatchObject({
    agents: [{ paneId: "p1", inputReady: true, inputMode: "companion" }],
    counts: { agents: 1, inputReady: 1, degraded: 0, readOnly: 0, unknown: 0 },
  });
  expect(await reachable("degraded")).toMatchObject({
    agents: [{ paneId: "p1", inputReady: false, inputMode: "degraded" }],
    counts: { agents: 1, inputReady: 0, degraded: 1, readOnly: 0, unknown: 0 },
  });
  expect(await reachable(false)).toMatchObject({
    agents: [{ paneId: "p1", inputReady: false, inputMode: "readonly" }],
    counts: { agents: 1, inputReady: 0, degraded: 0, readOnly: 1, unknown: 0 },
  });
});

it("mux.diagnostics never leaks prompts, titles, folders, agent names or env values", async () => {
  fake.reply("agent.list", { type: "agent_list", agents: [agentRow("p1", "pi")] });
  const text = JSON.stringify(await setup()());
  for (const secret of ["SECRET PRPiT", "payroll", "/home/alice", "secretname", "sk-super-secret-env-value", "not shown", "t-p1"]) expect(text).not.toContain(secret);
});

it("mux.diagnostics still answers when no backend is reachable", async () => {
  const result = await setup({ connect: async () => { throw new Error(`The backend is not running at ${fake.socketPath}`); } })();
  expect(diagnosticsSchema.parse(result)).toMatchObject({
    backend: { connected: false, version: null, error: `The backend is not running at ${fake.socketPath}` },
    agents: [], counts: { agents: 0, inputReady: 0, readOnly: 0, unknown: 0 },
  });
});

it("mux.diagnostics reports a failed companion check as unknown without a path", async () => {
  fake.reply("agent.list", { type: "agent_list", agents: [] });
  const result = await setup({ companionStatus: async () => { throw new Error("EACCES: /secret/dir"); } })();
  expect(result.companion).toEqual({ state: "unknown" });
  expect(JSON.stringify(result)).not.toContain("/secret/dir");
});

it("buildDiagnostics copies allowlisted fields only, counts readiness and bounds the error text", () => {
  const input = {
    pluginVersion: "9.9.9",
    target: { socketPath: "/s-secret", apiToken: "tok-secret" },
    piEnabled: false,
    backend: { connected: false, version: null, error: "x".repeat(1000), env: { KEY: "v-secret" } },
    companion: { state: "outdated", path: "/e/x.ts", contents: "file-secret" },
    agents: [
      { paneId: "a", inputReady: true, inputMode: "companion", prompt: "prompt-secret", cwd: "/cwd-secret", env: { K: "env-secret" } },
      { paneId: "b", inputReady: false, inputMode: "degraded", transcript: "transcript-secret" },
      { paneId: "c", inputReady: false, transcript: "transcript-secret" },
      { paneId: "d", inputReady: null },
    ],
    prompt: "top-prompt-secret",
  } as unknown as DiagnosticsInput;
  const out = buildDiagnostics(input);
  expect(Object.keys(out).sort()).toEqual(TOP_KEYS);
  expect(Object.keys(out.backend).sort()).toEqual(["connected", "error", "version"]);
  expect(Object.keys(out.companion).sort()).toEqual(["path", "state"]);
  expect(out.agents.map((a) => Object.keys(a).sort())).toEqual([
    ["inputMode", "inputReady", "paneId"],
    ["inputMode", "inputReady", "paneId"],
    ["inputMode", "inputReady", "paneId"],
    ["inputMode", "inputReady", "paneId"],
  ]);
  expect(out.counts).toEqual({ agents: 4, inputReady: 1, degraded: 1, readOnly: 1, unknown: 1 });
  expect(out.backend.error).toHaveLength(300);
  expect(JSON.stringify(out)).not.toMatch(/secret/);
});

const homeInput = (over: Partial<DiagnosticsInput>): DiagnosticsInput => ({
  pluginVersion: "1", piEnabled: true, backend: { connected: true, version: null, error: null }, companion: { state: "current" }, agents: [], home: "/Users/bob", ...over,
});

it("buildDiagnostics shows a path under the home directory as ~/..., in the socket, companion path and error text", () => {
  const out = buildDiagnostics(homeInput({
    companion: { state: "missing", path: "/Users/bob/.pi/agent/extensions/paseo-mux-pi-input.ts" },
    backend: { connected: false, version: null, error: "The backend is not running at /Users/bob/.config/herdr/herdr.sock (ENOENT /Users/bob/.config/herdr/herdr.sock)" },
  }));
  expect(out.companion.path).toBe("~/.pi/agent/extensions/paseo-mux-pi-input.ts");
  expect(out.backend.error).toBe("The backend is not running at ~/.config/herdr/herdr.sock (ENOENT ~/.config/herdr/herdr.sock)");
  expect(JSON.stringify(out)).not.toContain("bob");
});

it("buildDiagnostics also abbreviates the home directory itself and one that ends the text or is quoted", () => {
  const out = buildDiagnostics(homeInput({
    companion: { state: "missing", path: "/Users/bob" },
    backend: { connected: false, version: null, error: "cannot read '/Users/bob': denied; tried /Users/bob" },
  }));
  expect(out.companion.path).toBe("~");
  expect(out.backend.error).toBe("cannot read '~': denied; tried ~");
});

it("buildDiagnostics leaves paths outside the home directory alone", () => {
  const out = buildDiagnostics(homeInput({
    companion: { state: "missing", path: "/opt/Users/bob/x.ts" },
    backend: { connected: false, version: null, error: "no socket at /tmp/herdr.sock" },
  }));
  expect(out.companion.path).toBe("/opt/Users/bob/x.ts");
  expect(out.backend.error).toBe("no socket at /tmp/herdr.sock");
});

it("buildDiagnostics only abbreviates on a path-segment boundary", () => {
  const out = buildDiagnostics(homeInput({
    companion: { state: "missing", path: "/Users/bob.old/x.ts" },
    backend: { connected: false, version: null, error: "at /Users/bobby/a and /Users/bob/b" },
  }));
  expect(out.companion.path).toBe("/Users/bob.old/x.ts");
  expect(out.backend.error).toBe("at /Users/bobby/a and ~/b");
});

it("buildDiagnostics abbreviates the bare home directory before } > | a sentence full stop, and leaves case and file:// forms alone", () => {
  const out = buildDiagnostics(homeInput({
    backend: { connected: false, version: null, error: "{path:/Users/bob} <cwd=/Users/bob> a|/Users/bob|b see /Users/bob. next /Users/bob.old /users/bob file:///Users/bob/x" },
  }));
  expect(out.backend.error).toBe("{path:~} <cwd=~> a|~|b see ~. next /Users/bob.old /users/bob file:///Users/bob/x");
});

it("buildDiagnostics abbreviates the home directory before cutting the error text, and a trailing-slash home still matches", () => {
  const out = buildDiagnostics(homeInput({
    home: "/Users/bob/",
    backend: { connected: false, version: null, error: `${"x".repeat(290)} /Users/bob/.config/herdr.sock` },
  }));
  expect(out.backend.error).not.toContain("/Users");
  expect(out.backend.error).toBe(`${"x".repeat(290)} ~/.config`);
});

it("buildDiagnostics abbreviates paseoUsageGuard.configPath and companions paths and strips unknown fields", () => {
  const out = buildDiagnostics(homeInput({
    companions: { pi: { state: "outdated", path: "/Users/bob/.pi/agent/extensions/paseo-mux-pi-input.ts" } },
    paseoUsageGuard: {
      configPath: "/Users/bob/.paseo/config.json",
      usageEnabled: "default",
      safe: false,
      warning: 'Set "daemon": { "usage": { "enabled": false } }',
      ...({ secretToken: "oauth-secret" } as object),
    },
  }));
  expect(out.companions).toEqual({ pi: { state: "outdated", path: "~/.pi/agent/extensions/paseo-mux-pi-input.ts" } });
  expect(out.paseoUsageGuard).toEqual({
    configPath: "~/.paseo/config.json",
    usageEnabled: "default",
    safe: false,
    warning: 'Set "daemon": { "usage": { "enabled": false } }',
  });
  expect(JSON.stringify(out)).not.toContain("bob");
  expect(JSON.stringify(out)).not.toContain("oauth-secret");
});

it("mux.diagnostics never probes the CLI of an adapter disabled in Settings", async () => {
  fake.reply("agent.list", { type: "agent_list", agents: [] });
  const enabledResult = diagnosticsSchema.parse(await setup()());
  expect(enabledResult.cliVersions?.agents).toEqual({ pi: null });

  const disabledResult = diagnosticsSchema.parse(await setup({
    readSettings: async () => ({ piEnabled: false, enabled: (id: string) => id !== "pi" }),
  })());
  expect(disabledResult.enabledHarnesses).toEqual({ pi: false });
  expect(disabledResult.cliVersions?.agents).toEqual({});
});

it("mux.diagnostics records installed cliVersions even when every backend daemon is unreachable, and degrades cleanly on probe failure", async () => {
  const withVersions = await setup({
    connect: async () => { throw new Error("All daemons stopped"); },
    cliVersions: async () => ({
      backends: { herdrCore: "hc 0.1.23", rex: "rex 0.4.2", tmux: "tmux 3.5a" },
      agents: { claude: "2.1.332 (Claude Code)", codex: "codex-cli 0.174.0", pi: "1.8.0", agy: "1.5.25" },
    }),
  })();
  expect(diagnosticsSchema.parse(withVersions)).toMatchObject({
    backend: { connected: false, version: null, error: "All daemons stopped" },
    cliVersions: {
      backends: { herdrCore: "hc 0.1.23", rex: "rex 0.4.2", tmux: "tmux 3.5a" },
      agents: { claude: "2.1.332 (Claude Code)", codex: "codex-cli 0.174.0", pi: "1.8.0", agy: "1.5.25" },
    },
  });

  const probeFailed = await setup({
    connect: async () => { throw new Error("down"); },
    cliVersions: async () => { throw new Error("probe crashed /secret/path"); },
  })();
  expect(diagnosticsSchema.parse(probeFailed).cliVersions).toBeUndefined();
  expect(JSON.stringify(probeFailed)).not.toContain("/secret/path");
});

it("buildDiagnostics allowlists and sanitizes cliVersions, abbreviating home paths and stripping unknown/invalid keys", () => {
  const out = buildDiagnostics(homeInput({
    cliVersions: {
      backends: {
        herdrCore: "\u001b[32mhc 0.1.23\u001b[0m\nextra line",
        rex: "/Users/bob/.local/bin/rex 0.4.0",
        tmux: "x".repeat(200),
        ...({ secretBackend: "leak-backend" } as object),
      },
      agents: {
        claude: "2.1.332 (Claude Code)",
        pi: "   \n  ",
        ...({ "Invalid Key!": "leak-invalid-key", leakedObj: { secret: "leak-obj" } } as object),
      },
      ...({ extraTop: "leak-top" } as object),
    } as DiagnosticsInput["cliVersions"],
  }));
  expect(out.cliVersions).toEqual({
    backends: {
      herdrCore: "hc 0.1.23",
      rex: "~/.local/bin/rex 0.4.0",
      tmux: "x".repeat(120),
    },
    agents: {
      claude: "2.1.332 (Claude Code)",
      pi: null,
    },
  });
  expect(JSON.stringify(out)).not.toContain("bob");
  expect(JSON.stringify(out)).not.toContain("leak-");
});

it("diagnosticsText is pretty-printed JSON that round-trips", () => {
  const d = buildDiagnostics({ pluginVersion: "1", piEnabled: true, backend: { connected: true, version: "0.9.3", error: null }, companion: { state: "current" }, agents: [] });
  const text = diagnosticsText(d);
  expect(text).toContain("\n  \"pluginVersion\": \"1\"");
  expect(JSON.parse(text)).toEqual(d);
});

it("mux.diagnostics reports blockingSubprocess per local agent and sanitizes control chars/home paths", async () => {
  fake.reply("agent.list", { type: "agent_list", agents: [agentRow("p1", "pi"), agentRow("p2", "claude")] });
  fake.reply("pane.process_info", {
    type: "pane_process_info",
    process_info: { pane_id: "p1", foreground_process_group_id: 4100, foreground_processes: [{ pid: 4100, name: "pi" }] },
  });
  const result = diagnosticsSchema.parse(await setup({
    readBlockingSubprocess: async (pid) => (pid === 4100 ? { command: "npm test", elapsedSec: 42 } : null),
  })());
  expect(result.agents).toEqual([
    {
      paneId: "p1",
      inputReady: false,
      inputMode: "readonly",
      blockingSubprocess: { command: "npm test", elapsedSec: 42 },
      agent: "pi",
      status: "working",
      plain: false,
      finishedUnseen: false,
      pid: 4100,
    },
    { paneId: "p2", inputReady: null, inputMode: null, agent: "claude", status: "working", plain: false, finishedUnseen: false },
  ]);

  const sanitized = buildDiagnostics(homeInput({
    agents: [
      {
        paneId: "p1",
        inputReady: true,
        inputMode: "companion",
        blockingSubprocess: { command: "\u001b[31m/Users/bob/run.sh\u001b[0m", elapsedSec: 17 },
      },
      {
        paneId: "p2",
        inputReady: null,
        blockingSubprocess: { command: "   ", elapsedSec: 5 },
      },
    ],
  }));
  expect(sanitized.agents[0]?.blockingSubprocess).toEqual({ command: "~/run.sh", elapsedSec: 17 });
  expect(sanitized.agents[1]?.blockingSubprocess).toBeUndefined();
  expect(JSON.stringify(sanitized)).not.toContain("bob");
});

it("buildDiagnostics emits non-blocking compatWarnings on drift and omits them when versions match baselines", () => {
  const clean = buildDiagnostics(homeInput({
    cliVersions: {
      paseo: "0.21.1",
      backends: { herdrCore: "hc 0.1.23", rex: "rex 1.0.1", tmux: "tmux 3.5a" },
      agents: { pi: "1.8.0" },
    },
    agentBaselines: { pi: "1.8.0" },
  }));
  expect(clean.compatWarnings).toBeUndefined();

  const drifted = buildDiagnostics(homeInput({
    cliVersions: {
      paseo: "0.19.0",
      backends: { herdrCore: "hc 0.1.20", rex: "rex 2.0.0", tmux: "tmux unknown" },
      agents: { pi: "1.7.0" },
    },
    agentBaselines: { pi: "1.8.0" },
  }));
  expect(drifted.compatWarnings?.map((w) => [w.dependency, w.reason])).toEqual([
    ["paseo", "older"],
    ["herdrCore", "older"],
    ["rex", "major-mismatch"],
    ["tmux", "unparsable"],
    ["pi", "older"],
  ]);
});

it("buildDiagnostics allowlists and sanitizes nodeVersion, sessionHooks, and backends health metadata", () => {
  const out = buildDiagnostics(homeInput({
    nodeVersion: "\u001b[32mv22.14.0 (/Users/bob/.nvm/node)\u001b[0m\nsecond-line",
    sessionHooks: {
      claude: { state: "current", available: true, ...({ secretHookPath: "/Users/bob/.claude/settings.json" } as object) },
      codex: { state: "not_installed", available: false },
      pi: { state: "outdated", available: true },
      agy: { state: "unknown", available: true },
      ...({
        "Bad Key!": { state: "current", available: true },
        badState: { state: "bogus", available: true },
        badAvailable: { state: "current", available: "yes" },
      } as object),
    } as DiagnosticsInput["sessionHooks"],
    backends: {
      mode: "auto",
      herdrCore: {
        enabled: true,
        available: false,
        reason: "not_running",
        configured: true,
        wasAvailable: true,
        version: null,
        terminals: 0,
        error: "socket missing at /Users/bob/.config/herdr/default.sock",
        ...({ secretSocketEnv: "HC_SOCKET=/Users/bob/secret.sock" } as object),
      },
      rex: {
        enabled: true,
        available: false,
        reason: "not_installed",
        configured: false,
        wasAvailable: false,
        version: null,
        sessions: 0,
        error: "rex not installed",
        ...({ rexBinRaw: "/Users/bob/bin/rex" } as object),
      },
      tmux: {
        enabled: true,
        available: true,
        reason: "ready",
        configured: false,
        wasAvailable: true,
        version: "3.4",
        sessions: 2,
        error: null,
        ...({ extraTmuxSecret: "tmux-secret" } as object),
      },
    },
  }));

  expect(out.nodeVersion).toBe("v22.14.0 (~/.nvm/node)");
  expect(out.sessionHooks).toEqual({
    claude: { state: "current", available: true },
    codex: { state: "not_installed", available: false },
    pi: { state: "outdated", available: true },
    agy: { state: "unknown", available: true },
  });
  expect(out.backends).toEqual({
    mode: "auto",
    herdrCore: {
      enabled: true,
      available: false,
      reason: "not_running",
      configured: true,
      wasAvailable: true,
      version: null,
      terminals: 0,
      error: "socket missing at ~/.config/herdr/default.sock",
    },
    rex: {
      enabled: true,
      available: false,
      reason: "not_installed",
      configured: false,
      wasAvailable: false,
      version: null,
      sessions: 0,
      error: "rex not installed",
    },
    tmux: {
      enabled: true,
      available: true,
      reason: "ready",
      configured: false,
      wasAvailable: true,
      version: "3.4",
      sessions: 2,
      error: null,
    },
  });
  expect(JSON.stringify(out)).not.toContain("bob");
  expect(JSON.stringify(out)).not.toContain("secret");
  expect(JSON.stringify(out)).not.toContain("second-line");
});

it("formatHookStatusComparisonSummary formats single-line privacy-safe summaries with floored rates and only non-zero disagreement categories", () => {
  const sample: HookStatusComparison = {
    totalObservations: 215,
    comparedSamples: 999, // spoofed — must be recomputed
    agreementRateBps: 10000, // spoofed — must be recomputed
    agreementRatePct: 100, // spoofed — must be recomputed
    agreements: 197,
    noData: 10,
    transientSkew: 2,
    knownDivergences: { postApprovalRunning: 3 },
    disagreements: {
      total: 3,
      hookBlockedScreenIdle: 1,
      hookWorkingScreenIdle: 2,
      hookWorkingScreenBlocked: 0,
      hookIdleScreenWorking: 0,
      hookIdleScreenBlocked: 0,
      other: 0,
    },
    ...({ secretCmd: "rm -rf /secret", paneId: "tmux:%1" } as object),
  };

  const formatted = formatHookStatusComparisonSummary(sample);
  expect(formatted).toBe(
    "[paseo-mux] hookStatusComparison: agreement=98.50% (197/200) total=215 noData=10 transientSkew=2 postApprovalRunning=3 disagreements=3 (hookBlockedScreenIdle=1, hookWorkingScreenIdle=2)",
  );
  expect(formatted).not.toContain("\n");
  expect(formatted).not.toContain("secret");
  expect(formatted).not.toContain("tmux:%1");

  // 999/1000 and 99999/100000 must floor, never rounding up to 100.00%
  expect(
    formatHookStatusComparisonSummary({
      agreements: 999,
      noData: 0,
      transientSkew: 0,
      knownDivergences: { postApprovalRunning: 0 },
      disagreements: {
        total: 1,
        hookBlockedScreenIdle: 0,
        hookWorkingScreenIdle: 0,
        hookWorkingScreenBlocked: 0,
        hookIdleScreenWorking: 0,
        hookIdleScreenBlocked: 0,
        other: 1,
      },
    }),
  ).toBe(
    "[paseo-mux] hookStatusComparison: agreement=99.90% (999/1000) total=1000 noData=0 transientSkew=0 postApprovalRunning=0 disagreements=1 (other=1)",
  );

  expect(
    formatHookStatusComparisonSummary({
      agreements: 99999,
      noData: 0,
      transientSkew: 0,
      knownDivergences: { postApprovalRunning: 0 },
      disagreements: {
        total: 1,
        hookBlockedScreenIdle: 0,
        hookWorkingScreenIdle: 0,
        hookWorkingScreenBlocked: 0,
        hookIdleScreenWorking: 0,
        hookIdleScreenBlocked: 0,
        other: 1,
      },
    }),
  ).toBe(
    "[paseo-mux] hookStatusComparison: agreement=99.99% (99999/100000) total=100000 noData=0 transientSkew=0 postApprovalRunning=0 disagreements=1 (other=1)",
  );

  // Zero compared samples -> n/a (0/0) and no parenthesized disagreement breakdown
  expect(
    formatHookStatusComparisonSummary({
      totalObservations: 5,
      agreements: 0,
      noData: 5,
      transientSkew: 0,
      knownDivergences: { postApprovalRunning: 0 },
      disagreements: {
        total: 0,
        hookBlockedScreenIdle: 0,
        hookWorkingScreenIdle: 0,
        hookWorkingScreenBlocked: 0,
        hookIdleScreenWorking: 0,
        hookIdleScreenBlocked: 0,
        other: 0,
      },
    }),
  ).toBe(
    "[paseo-mux] hookStatusComparison: agreement=n/a (0/0) total=5 noData=5 transientSkew=0 postApprovalRunning=0 disagreements=0",
  );
});

it("mux.diagnostics logs formatted hookStatusComparison when present, stays silent when absent, and tolerates logger throws", async () => {
  fake.reply("agent.list", { type: "agent_list", agents: [] });
  const logs: string[] = [];

  const comparison: HookStatusComparison = {
    totalObservations: 215,
    agreements: 197,
    noData: 10,
    transientSkew: 2,
    knownDivergences: { postApprovalRunning: 3 },
    disagreements: {
      total: 3,
      hookBlockedScreenIdle: 1,
      hookWorkingScreenIdle: 2,
      hookWorkingScreenBlocked: 0,
      hookIdleScreenWorking: 0,
      hookIdleScreenBlocked: 0,
      other: 0,
    },
  };

  const withData = await setup({
    readHookStatusComparison: () => comparison,
    log: (msg) => logs.push(msg),
  })();
  expect(withData.hookStatusComparison).toMatchObject({
    totalObservations: 215,
    comparedSamples: 200,
    agreementRateBps: 9850,
    agreementRatePct: 98,
  });
  expect(logs).toEqual([
    "[paseo-mux] hookStatusComparison: agreement=98.50% (197/200) total=215 noData=10 transientSkew=2 postApprovalRunning=3 disagreements=3 (hookBlockedScreenIdle=1, hookWorkingScreenIdle=2)",
  ]);

  // Absent comparison -> no log emitted
  logs.length = 0;
  const withoutData = await setup({
    readHookStatusComparison: () => null,
    log: (msg) => logs.push(msg),
  })();
  expect(withoutData.hookStatusComparison).toBeUndefined();
  expect(logs).toEqual([]);

  // Logger throw must never break mux.diagnostics
  const resilient = await setup({
    readHookStatusComparison: () => comparison,
    log: () => {
      throw new Error("logger broken");
    },
  })();
  expect(resilient.hookStatusComparison?.comparedSamples).toBe(200);
});

it("StatePoller logs hookStatusComparison throttled by interval only when data exists and counters changed", async () => {
  vi.useFakeTimers();
  let stop: (() => void) | undefined;
  try {
    let clock = 1_000_000;
    const logs: string[] = [];
    let currentComparison: HookStatusComparison | null = null;

    const handlers = new Map<string, Handler>();
    const request = vi.fn(async (method: string) => {
      if (method === "workspace.list") return { type: "workspace_list", workspaces: [] };
      if (method === "tab.list") return { type: "tab_list", tabs: [] };
      if (method === "pane.list") return { type: "pane_list", panes: [] };
      if (method === "agent.list") return { type: "agent_list", agents: [] };
      throw new Error(`unexpected ${method}`);
    });

    stop = registerSocketRpcs(
      { handle: ((c: { name: string }, h: Handler) => { handlers.set(c.name, h); }) as never },
      {
        socketPath: fake.socketPath,
        request: request as never,
        readSettings: async () => ({ piEnabled: true }),
        connect: async () => ({ version: "0.9.3" }),
        harnesses: [piAdapter],
        companionStatus: async () => ({ state: "current" }),
        paseoUsageGuard: async () => safeGuard(join(dir, ".paseo", "config.json")),
        statePollMs: 1000,
        statePollLeaseMs: 60_000,
        hookStatusComparisonLogIntervalMs: 10_000,
        now: () => clock,
        readHookStatusComparison: () => currentComparison,
        log: (msg) => logs.push(msg),
      },
    );

    const paseo = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) } };
    const callOverview = () => handlers.get(muxOverviewRpc.name)!({}, { paseo });

    // Poll 1: null comparison -> no log
    await callOverview();
    expect(logs).toEqual([]);

    // Poll 2: data appears -> logs immediately on first non-empty sample
    currentComparison = {
      totalObservations: 10,
      agreements: 10,
      noData: 0,
      transientSkew: 0,
      knownDivergences: { postApprovalRunning: 0 },
      disagreements: {
        total: 0,
        hookBlockedScreenIdle: 0,
        hookWorkingScreenIdle: 0,
        hookWorkingScreenBlocked: 0,
        hookIdleScreenWorking: 0,
        hookIdleScreenBlocked: 0,
        other: 0,
      },
    };
    clock += 1000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(logs).toEqual([
      "[paseo-mux] hookStatusComparison: agreement=100.00% (10/10) total=10 noData=0 transientSkew=0 postApprovalRunning=0 disagreements=0",
    ]);

    // Poll 3 (+2s, within 10s throttle): counters changed, but throttled -> no new log
    currentComparison = {
      ...currentComparison,
      totalObservations: 12,
      agreements: 11,
      disagreements: {
        ...currentComparison.disagreements,
        total: 1,
        hookWorkingScreenIdle: 1,
      },
    };
    clock += 2000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(logs).toHaveLength(1);

    // Poll 4 (+10s from last log): interval elapsed AND counters changed -> emits updated summary
    clock += 8000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(logs).toEqual([
      "[paseo-mux] hookStatusComparison: agreement=100.00% (10/10) total=10 noData=0 transientSkew=0 postApprovalRunning=0 disagreements=0",
      "[paseo-mux] hookStatusComparison: agreement=91.66% (11/12) total=12 noData=0 transientSkew=0 postApprovalRunning=0 disagreements=1 (hookWorkingScreenIdle=1)",
    ]);

    // Poll 5 (+15s from last log): interval elapsed, BUT counters unchanged -> must NOT log again
    clock += 15_000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(logs).toHaveLength(2);
  } finally {
    stop?.();
    vi.useRealTimers();
  }
});

it("buildDiagnostics includes allowlisted observability counters and optional agent metadata, and omits empty observability", () => {
  const empty = buildDiagnostics(homeInput({ observability: {} }));
  expect(Object.keys(empty).sort()).toEqual(TOP_KEYS);
  expect(empty.observability).toBeUndefined();

  const store = new ObservabilityStore();
  store.recordDelivery("accepted");
  store.recordDelivery("not_written", "draft_present");
  store.recordDelivery("written_not_submitted", "screen_changed");
  store.recordDelivery("delivery_uncertain", "hc_timeout");
  for (let i = 0; i < 12; i++) {
    store.recordFreeze({
      paneId: `tmux:%${i}`,
      adapter: "claude",
      reason: "session_changed",
      at: `2026-12-13T12:00:${String(i).padStart(2, "0")}.000Z`,
    });
  }
  store.recordTransientDisconnect();
  store.recordDedup("merged");
  store.recordDedup("kept_tty_null");
  store.recordPartialListFailure();
  store.recordRexRemoteEviction();
  store.recordSessionRefHit("hook");
  store.recordSessionRefHit("pidRef");
  store.recordSessionRefMiss("no_match");
  store.recordTranscriptEvent("parse_error", 3);
  store.recordTranscriptEvent("scan_budget_hit");
  store.recordUnseenTrigger("statusCompleted");
  store.recordNegativeCacheHit();

  const snap = store.snapshot({
    sessions: { active: 2, readonly: 1, connected: 2, disconnected: 0 },
    unseen: {
      pollerMode: "foreground",
      activeViewerLeases: 1,
      activeSubscriptionLeases: 1,
      unseenCount: 2,
      negativeCacheSize: 4,
    },
  });

  const out = buildDiagnostics(homeInput({
    observability: snap,
    agents: [
      {
        paneId: "tmux:%1",
        inputReady: true,
        inputMode: "companion",
        agent: "claude",
        status: "idle",
        plain: false,
        pid: 4321,
        tty: "/dev/ttys004",
        finishedUnseen: true,
        sessionRefLayer: "pidRef",
      },
      {
        paneId: "tmux:%2",
        inputReady: null,
        agent: null,
        plain: true,
        pid: null,
        tty: null,
        sessionRefLayer: null,
      },
    ],
  }));

  expect(diagnosticsSchema.parse(out)).toEqual(out);
  expect(out.agents).toEqual([
    {
      paneId: "tmux:%1",
      inputReady: true,
      inputMode: "companion",
      agent: "claude",
      status: "idle",
      plain: false,
      pid: 4321,
      tty: "/dev/ttys004",
      finishedUnseen: true,
      sessionRefLayer: "pidRef",
    },
    {
      paneId: "tmux:%2",
      inputReady: null,
      inputMode: null,
      agent: null,
      plain: true,
      pid: null,
      tty: null,
      sessionRefLayer: null,
    },
  ]);
  expect(out.observability).toEqual({
    delivery: {
      accepted: 1,
      notWritten: 1,
      writtenNotSubmitted: 1,
      deliveryUncertain: 1,
      byReason: { draft_present: 1, screen_changed: 1, hc_timeout: 1 },
    },
    sessions: {
      active: 2,
      readonly: 1,
      connected: 2,
      disconnected: 0,
      freezes: 12,
      transientDisconnects: 1,
      recentFreezes: Array.from({ length: 10 }, (_, idx) => ({
        at: `2026-12-13T12:00:${String(idx + 2).padStart(2, "0")}.000Z`,
        paneId: `tmux:%${idx + 2}`,
        adapter: "claude",
        reason: "session_changed",
      })),
    },
    dedup: {
      merged: 1,
      keptTtyNull: 1,
      keptProbeTimeout: 0,
      keptProbeError: 0,
      keptIdentityMismatch: 0,
      partialListFailures: 1,
      rexRemoteEvictions: 1,
    },
    sessionRef: {
      resolvedByLayer: { hook: 1, pidRef: 1, liveResume: 0, argv: 0, pidId: 0, fallback: 0 },
      misses: { no_match: 1 },
    },
    transcript: {
      unusableUnsafe: 0,
      unusableOversized: 0,
      parseErrors: 3,
      scanBudgetHits: 1,
      deferredAttachFailures: 0,
      bindFallbackFlushes: 0,
    },
    unseen: {
      pollerMode: "foreground",
      activeViewerLeases: 1,
      activeSubscriptionLeases: 1,
      unseenCount: 2,
      negativeCacheHits: 1,
      negativeCacheSize: 4,
      triggers: {
        statusCompleted: 1,
        seqCompleted: 0,
        assistantCompleted: 0,
        markTurnCompleted: 0,
      },
    },
  });
});

it("mux.diagnostics omits observability when reader returns undefined and surfaces it when populated", async () => {
  fake.reply("agent.list", { type: "agent_list", agents: [] });
  const emptyResult = diagnosticsSchema.parse(await setup({ readObservabilityDiagnostics: () => undefined })());
  expect(Object.keys(emptyResult).sort()).toEqual(RPC_TOP_KEYS);
  expect(emptyResult.observability).toBeUndefined();

  const store = new ObservabilityStore();
  store.recordDelivery("accepted");
  const populatedResult = diagnosticsSchema.parse(await setup({
    readObservabilityDiagnostics: () => store.snapshot(),
  })());
  expect(populatedResult.observability).toEqual({
    delivery: { accepted: 1, notWritten: 0, writtenNotSubmitted: 0, deliveryUncertain: 0 },
  });

  // Bounded maps cap at 32 keys in both ObservabilityStore and buildDiagnostics, and reset() clears all state.
  for (let i = 0; i < 40; i++) {
    store.recordDelivery("not_written", `reason_${i}`);
    store.recordSessionRefMiss(`miss_${i}`);
  }
  const capped = buildDiagnostics(homeInput({ observability: store.snapshot() }));
  expect(Object.keys(capped.observability?.delivery?.byReason ?? {})).toHaveLength(32);
  expect(Object.keys(capped.observability?.sessionRef?.misses ?? {})).toHaveLength(32);
  store.reset();
  expect(store.snapshot()).toBeUndefined();
});

const zeroResolutionReasons = (): HookStatusResolution["fallbackReasons"] => ({
  noEvents: 0,
  expired: 0,
  sessionMismatch: 0,
  ancestorsMismatch: 0,
  processStartMismatch: 0,
  idOrAgentMismatch: 0,
  parseOrReadError: 0,
  timeout: 0,
  missingSessionId: 0,
  foregroundUnknown: 0,
  stalePane: 0,
  remotePane: 0,
  fallbackBlockedGuard: 0,
  staleWorkingFallbackIdle: 0,
  staleBlockedFallbackIdle: 0,
  derivedUnknown: 0,
});

it("sanitizeHookStatusResolution enforces strict integer-only allowlist, recomputes totals, sanitizes byBackend, and returns undefined on zero", () => {
  expect(sanitizeHookStatusResolution(null)).toBeUndefined();
  expect(sanitizeHookStatusResolution(undefined)).toBeUndefined();

  // All zero counters (even with spoofed non-zero total/fallback) -> undefined
  expect(
    sanitizeHookStatusResolution({
      total: 42,
      hookHit: 0,
      fallback: 42,
      fallbackReasons: zeroResolutionReasons(),
      byBackend: { tmux: { hookHit: 0, fallback: 0 } },
    }),
  ).toBeUndefined();

  // Inject secrets, paths, paneIds, sessionIds, unknown keys, floats, negatives, and spoofed total/fallback
  const dirty = {
    total: 99999,
    hookHit: 18,
    fallback: 77777,
    secretPrompt: "deploy /Users/alice/secret",
    paneId: "tmux:%7",
    sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    fallbackReasons: {
      ...zeroResolutionReasons(),
      noEvents: 2,
      expired: 1.5, // float -> 0
      sessionMismatch: -3, // negative -> 0
      timeout: "4", // string -> 0
      remotePane: 1,
      fallbackBlockedGuard: Number.NaN, // NaN -> 0
      derivedUnknown: Number.POSITIVE_INFINITY, // Infinity -> 0
      injectedReason: 99,
      secretPath: "/Users/alice/.claude/settings.json",
    },
    byBackend: {
      tmux: { hookHit: 10, fallback: 2, leakedPane: "tmux:%1" },
      herdrCore: { hookHit: 8, fallback: 1, leakedAddr: "hc:mac/t1" },
      rex: { hookHit: 0, fallback: 0 }, // zero-count backend -> omitted
      unknownBackend: { hookHit: 5, fallback: 5 }, // unknown backend -> stripped
    },
  } as unknown as HookStatusResolution;

  const clean = sanitizeHookStatusResolution(dirty);
  expect(clean).toEqual({
    total: 21,
    hookHit: 18,
    fallback: 3,
    fallbackReasons: {
      ...zeroResolutionReasons(),
      noEvents: 2,
      remotePane: 1,
    },
    byBackend: {
      tmux: { hookHit: 10, fallback: 2 },
      herdrCore: { hookHit: 8, fallback: 1 },
    },
  });
  const serialized = JSON.stringify(clean);
  for (const secret of ["alice", "secret", "tmux:%7", "aaaaaaaa", "injectedReason", "unknownBackend", "leakedPane", "hc:mac/t1"]) {
    expect(serialized).not.toContain(secret);
  }

  // byBackend omitted entirely when all backend entries are zero/invalid
  const noBackends = sanitizeHookStatusResolution({
    total: 5,
    hookHit: 5,
    fallback: 0,
    fallbackReasons: zeroResolutionReasons(),
    byBackend: {
      tmux: { hookHit: 0, fallback: 0 },
      rex: { hookHit: -1, fallback: 1.2 },
    },
  });
  expect(noBackends).toEqual({
    total: 5,
    hookHit: 5,
    fallback: 0,
    fallbackReasons: zeroResolutionReasons(),
  });
  expect(noBackends?.byBackend).toBeUndefined();
});

it("formatHookStatusResolutionSummary formats floored basis-point hit rates, non-zero reasons and backends only, with zero sensitive strings", () => {
  // 999/1000 floors to 99.90%, never rounding up to 100.00%
  expect(
    formatHookStatusResolutionSummary({
      total: 1000,
      hookHit: 999,
      fallback: 1,
      fallbackReasons: { ...zeroResolutionReasons(), noEvents: 1 },
    }),
  ).toBe("[paseo-mux] hookStatusResolution: hit=999/1000 (99.90%) fallback=1 (noEvents=1)");

  // 99999/100000 floors to 99.99%
  expect(
    formatHookStatusResolutionSummary({
      total: 100000,
      hookHit: 99999,
      fallback: 1,
      fallbackReasons: { ...zeroResolutionReasons(), timeout: 1 },
    }),
  ).toBe("[paseo-mux] hookStatusResolution: hit=99999/100000 (99.99%) fallback=1 (timeout=1)");

  // Lists only non-zero fallback reasons and non-zero byBackend entries, strips any injected secrets
  const mixed = formatHookStatusResolutionSummary({
    total: 99999, // spoofed
    hookHit: 27,
    fallback: 0, // spoofed
    fallbackReasons: {
      ...zeroResolutionReasons(),
      noEvents: 2,
      remotePane: 1,
    },
    byBackend: {
      tmux: { hookHit: 18, fallback: 2 },
      herdrCore: { hookHit: 9, fallback: 1 },
      rex: { hookHit: 0, fallback: 0 },
    },
    ...({ secretCmd: "rm -rf /secret", paneId: "tmux:%7" } as object),
  });
  expect(mixed).toBe(
    "[paseo-mux] hookStatusResolution: hit=27/30 (90.00%) fallback=3 (noEvents=2, remotePane=1) byBackend=[tmux=18/20, herdrCore=9/10]",
  );
  expect(mixed).not.toContain("\n");
  expect(mixed).not.toContain("secret");
  expect(mixed).not.toContain("tmux:%7");
  expect(mixed).not.toContain("rex=");

  // 100% hit -> no parenthesized fallback reason list
  expect(
    formatHookStatusResolutionSummary({
      total: 10,
      hookHit: 10,
      fallback: 0,
      fallbackReasons: zeroResolutionReasons(),
    }),
  ).toBe("[paseo-mux] hookStatusResolution: hit=10/10 (100.00%) fallback=0");

  // All-zero -> n/a
  expect(
    formatHookStatusResolutionSummary({
      total: 0,
      hookHit: 0,
      fallback: 0,
      fallbackReasons: zeroResolutionReasons(),
    }),
  ).toBe("[paseo-mux] hookStatusResolution: hit=0/0 (n/a) fallback=0");
});

it("buildDiagnostics and mux.diagnostics include hookStatusResolution when present, omit when absent/zero, log summary, and tolerate logger throws", async () => {
  // buildDiagnostics omits when absent or zero
  expect(buildDiagnostics(homeInput({ hookStatusResolution: null })).hookStatusResolution).toBeUndefined();
  expect(
    buildDiagnostics(
      homeInput({
        hookStatusResolution: {
          total: 0,
          hookHit: 0,
          fallback: 0,
          fallbackReasons: zeroResolutionReasons(),
        },
      }),
    ).hookStatusResolution,
  ).toBeUndefined();

  const sample: HookStatusResolution = {
    total: 20,
    hookHit: 18,
    fallback: 2,
    fallbackReasons: { ...zeroResolutionReasons(), noEvents: 1, remotePane: 1 },
    byBackend: {
      tmux: { hookHit: 10, fallback: 1 },
      herdrCore: { hookHit: 8, fallback: 1 },
    },
  };
  const built = buildDiagnostics(homeInput({ hookStatusResolution: sample }));
  expect(diagnosticsSchema.parse(built).hookStatusResolution).toEqual(sample);

  // mux.diagnostics includes hookStatusResolution and logs summary
  fake.reply("agent.list", { type: "agent_list", agents: [] });
  const logs: string[] = [];
  const withData = diagnosticsSchema.parse(
    await setup({
      readHookStatusResolution: () => sample,
      log: (msg) => logs.push(msg),
    })(),
  );
  expect(withData.hookStatusResolution).toEqual(sample);
  expect(logs).toEqual([
    "[paseo-mux] hookStatusResolution: hit=18/20 (90.00%) fallback=2 (noEvents=1, remotePane=1) byBackend=[tmux=10/11, herdrCore=8/9]",
  ]);

  // Absent resolution -> omitted and no log emitted
  logs.length = 0;
  const withoutData = diagnosticsSchema.parse(
    await setup({
      readHookStatusResolution: () => null,
      log: (msg) => logs.push(msg),
    })(),
  );
  expect(withoutData.hookStatusResolution).toBeUndefined();
  expect(logs).toEqual([]);

  // Logger throw must never break mux.diagnostics
  const resilient = diagnosticsSchema.parse(
    await setup({
      readHookStatusResolution: () => sample,
      log: () => {
        throw new Error("logger broken");
      },
    })(),
  );
  expect(resilient.hookStatusResolution).toEqual(sample);
});

it("StatePoller logs hookStatusResolution throttled by interval only when data exists and counters changed", async () => {
  vi.useFakeTimers();
  let stop: (() => void) | undefined;
  try {
    let clock = 2_000_000;
    const logs: string[] = [];
    let currentResolution: HookStatusResolution | null = null;

    const handlers = new Map<string, Handler>();
    const request = vi.fn(async (method: string) => {
      if (method === "workspace.list") return { type: "workspace_list", workspaces: [] };
      if (method === "tab.list") return { type: "tab_list", tabs: [] };
      if (method === "pane.list") return { type: "pane_list", panes: [] };
      if (method === "agent.list") return { type: "agent_list", agents: [] };
      throw new Error(`unexpected ${method}`);
    });

    stop = registerSocketRpcs(
      { handle: ((c: { name: string }, h: Handler) => { handlers.set(c.name, h); }) as never },
      {
        socketPath: fake.socketPath,
        request: request as never,
        readSettings: async () => ({ piEnabled: true }),
        connect: async () => ({ version: "0.9.3" }),
        harnesses: [piAdapter],
        companionStatus: async () => ({ state: "current" }),
        paseoUsageGuard: async () => safeGuard(join(dir, ".paseo", "config.json")),
        statePollMs: 1000,
        statePollLeaseMs: 60_000,
        hookStatusComparisonLogIntervalMs: 10_000,
        now: () => clock,
        readHookStatusResolution: () => currentResolution,
        log: (msg) => logs.push(msg),
      },
    );

    const paseo = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) } };
    const callOverview = () => handlers.get(muxOverviewRpc.name)!({}, { paseo });

    // Poll 1: null resolution -> no log
    await callOverview();
    expect(logs).toEqual([]);

    // Poll 2: non-empty data appears -> logs immediately on first non-empty sample
    currentResolution = {
      total: 10,
      hookHit: 10,
      fallback: 0,
      fallbackReasons: zeroResolutionReasons(),
      byBackend: { tmux: { hookHit: 10, fallback: 0 } },
    };
    clock += 1000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(logs).toEqual([
      "[paseo-mux] hookStatusResolution: hit=10/10 (100.00%) fallback=0 byBackend=[tmux=10/10]",
    ]);

    // Poll 3 (+2s, within 10s throttle): counters changed, but throttled -> no new log
    currentResolution = {
      total: 12,
      hookHit: 11,
      fallback: 1,
      fallbackReasons: { ...zeroResolutionReasons(), noEvents: 1 },
      byBackend: { tmux: { hookHit: 11, fallback: 1 } },
    };
    clock += 2000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(logs).toHaveLength(1);

    // Poll 4 (+10s from last log): interval elapsed AND counters changed -> emits updated summary
    clock += 8000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(logs).toEqual([
      "[paseo-mux] hookStatusResolution: hit=10/10 (100.00%) fallback=0 byBackend=[tmux=10/10]",
      "[paseo-mux] hookStatusResolution: hit=11/12 (91.66%) fallback=1 (noEvents=1) byBackend=[tmux=11/12]",
    ]);

    // Poll 5 (+15s from last log): interval elapsed, BUT counters unchanged -> must NOT log again
    clock += 15_000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(logs).toHaveLength(2);
  } finally {
    stop?.();
    vi.useRealTimers();
  }
});
