import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProviderEventSchema,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import type { PaneBackendClient } from "../server/backend/composite.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { setDefaultCliVersionRunner } from "../server/cli-versions.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { agyCatalogCacheKey } from "../server/harness/agy/models.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { claudeCatalogCacheKey } from "../server/harness/claude/models.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { codexCatalogCacheKey } from "../server/harness/codex/models.js";
import { genericAdapter } from "../server/harness/generic/adapter.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import type { HarnessAdapter, HarnessConfig, TranscriptReader } from "../server/harness/types.js";
import type { LaunchResult } from "../server/launch.js";
import { paneClaims } from "../server/pane-claims.js";
import { createMuxProvider } from "../server/provider.js";
import type { MuxHarnessSession } from "../server/session.js";
import { capabilitiesFor } from "../server/session-types.js";
import { MUX_ORIGIN_OPTION } from "../shared/model.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const DOCS_URL = "https://github.com/evilgaoshu/paseo-mux/blob/main/docs/USAGE.md";
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

const BASE_CONFIG: ProviderSessionConfig = {
  cwd: "/work",
  env: { PASEO_AGENT_ID: "agent-test-1" },
  mcpServers: {},
  settings: {},
  persist: true,
};

const ALL_PRODUCTION_ADAPTERS: readonly HarnessAdapter[] = [
  claudeAdapter,
  codexAdapter,
  agyAdapter,
  piAdapter,
  genericAdapter,
];

const tempDirs: string[] = [];
const connections: ProviderConnection[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "term-1",
    name: "fake-agent",
    agent: FAKE_HARNESS_ID,
    title: "Fake Agent",
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: FAKE_HARNESS_ID,
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "fake-session-1" },
    workspace_id: "w1",
    tab_id: "t1",
    pane_id: "pane-1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 0,
    completion_seq: null,
    cwd: "/work",
    foreground_cwd: "/work",
    revision: 0,
    ...overrides,
  };
}

function makeBackend(
  handler: (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>,
): PaneBackendClient {
  return {
    request: mockBackendRequest((method, params, options) => handler(method, params, options?.signal)),
    ping: async () => ({ type: "pong", version: "0.9.3", protocol: 22 }),
    integrationList: async () => ({ type: "integration_list", integrations: [] }),
    subscribe: () => ({
      [Symbol.asyncIterator]: async function* () {},
      close() {},
    }),
  };
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(async () => {
  setDefaultCliVersionRunner(null);
  for (const conn of connections.splice(0)) await conn.close();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("provider metadata (docsUrl, installation, getCatalogCacheKey)", () => {
  it("exposes expected docsUrl, installation.installUrl, and zero checkForUpdates/update on all 5 providers", () => {
    const expectedInstallUrls: Record<string, string | undefined> = {
      "mux-claude": "https://docs.anthropic.com/en/docs/claude-code/setup",
      "mux-codex": "https://github.com/openai/codex#installing-and-running-codex-cli",
      "mux-agy": "https://antigravity.google/docs",
      "mux-pi": "https://github.com/earendil-works/pi",
      "mux-generic": undefined,
    };

    for (const adapter of ALL_PRODUCTION_ADAPTERS) {
      const provider = createMuxProvider(adapter, async () => "/tmp/unused.sock");
      expect(provider.docsUrl, provider.id).toBe(DOCS_URL);

      const expectedUrl = expectedInstallUrls[provider.id];
      if (expectedUrl === undefined) {
        expect(provider.installation, provider.id).toBeUndefined();
      } else {
        expect(provider.installation, provider.id).toBeDefined();
        expect(provider.installation?.installUrl, provider.id).toBe(expectedUrl);
        expect(typeof provider.installation?.inspect, provider.id).toBe("function");
        expect(provider.installation?.checkForUpdates, provider.id).toBeUndefined();
        expect(provider.installation?.update, provider.id).toBeUndefined();
      }
    }
  });

  it("installation.inspect reports installed/not_installed via inspectCliVersion hook and honors pre-aborted & mid-flight abort signals", async () => {
    for (const adapter of [claudeAdapter, codexAdapter, agyAdapter, piAdapter]) {
      let versionToReturn: string | null = `1.2.3-${adapter.id}`;
      let inspectCalls = 0;
      const provider = createMuxProvider(adapter, async () => "/tmp/unused.sock", {
        inspectCliVersion: async (calledAdapter, signal) => {
          inspectCalls++;
          expect(calledAdapter.id).toBe(adapter.id);
          expect(signal.aborted).toBe(false);
          return versionToReturn;
        },
      });

      const okAc = new AbortController();
      expect(await provider.installation!.inspect!({ signal: okAc.signal })).toEqual({
        status: "installed",
        version: `1.2.3-${adapter.id}`,
      });

      versionToReturn = null;
      expect(await provider.installation!.inspect!({ signal: okAc.signal })).toEqual({
        status: "not_installed",
      });

      // Pre-aborted signal rejects immediately without calling hook.
      const callsBefore = inspectCalls;
      const preAborted = new AbortController();
      preAborted.abort(new DOMException("Pre-aborted", "AbortError"));
      await expect(provider.installation!.inspect!({ signal: preAborted.signal })).rejects.toMatchObject({
        name: "AbortError",
      });
      expect(inspectCalls).toBe(callsBefore);
    }

    // Mid-flight abort rejects promptly even if the underlying probe does not settle on its own.
    const gate = makeDeferred<string | null>();
    const provider = createMuxProvider(claudeAdapter, async () => "/tmp/unused.sock", {
      inspectCliVersion: () => gate.promise,
    });
    const ac = new AbortController();
    const pending = provider.installation!.inspect!({ signal: ac.signal });
    ac.abort(new DOMException("Canceled mid-flight", "AbortError"));
    await expect(pending).rejects.toMatchObject({ name: "AbortError", message: "Canceled mid-flight" });
    gate.resolve("2.0.0");
  });

  it("installation.inspect defaults to probeCliVersions with force: true and aborts cleanly mid-flight", async () => {
    let runCount = 0;
    const seenTargetIds: string[] = [];
    let agentVersion: string | null = "claude 1.0.42";
    setDefaultCliVersionRunner(async (target) => {
      seenTargetIds.push(target.id);
      if (target.id === "claude") {
        runCount++;
        return agentVersion;
      }
      return null;
    });

    const provider = createMuxProvider(claudeAdapter, async () => "/tmp/unused.sock");
    expect(await provider.installation!.inspect!({ signal: new AbortController().signal })).toEqual({
      status: "installed",
      version: "claude 1.0.42",
    });
    // Second call must bypass CLI version cache (`force: true`).
    agentVersion = "claude 1.0.43";
    expect(await provider.installation!.inspect!({ signal: new AbortController().signal })).toEqual({
      status: "installed",
      version: "claude 1.0.43",
    });
    expect(runCount).toBe(2);
    // Must probe only the adapter's agent CLI — never paseo / herdrCore / rex / tmux backends (#393).
    expect(seenTargetIds).toEqual(["claude", "claude"]);

    agentVersion = null;
    expect(await provider.installation!.inspect!({ signal: new AbortController().signal })).toEqual({
      status: "not_installed",
    });

    // Mid-flight abort against default probeCliVersions runner.
    const never = makeDeferred<string | null>();
    setDefaultCliVersionRunner(async (target) => (target.id === "claude" ? never.promise : null));
    const ac = new AbortController();
    const inFlight = provider.installation!.inspect!({ signal: ac.signal });
    ac.abort(new DOMException("Stop inspect", "AbortError"));
    await expect(inFlight).rejects.toMatchObject({ name: "AbortError" });
    never.resolve("late");
  });

  it("claude getCatalogCacheKey is deterministic and reacts to settings.json, env vars, workspace cwd, and launch", async () => {
    const home = await makeTempDir("claude-cache-home-");
    const ws1 = join(home, "ws1");
    const ws2 = join(home, "ws2");
    await mkdir(join(home, ".claude"), { recursive: true });
    await mkdir(join(ws1, ".claude-rel"), { recursive: true });
    await mkdir(join(ws2, ".claude-rel"), { recursive: true });

    const baseHost = { home, env: {} as Record<string, string | undefined> };
    const k1 = await claudeCatalogCacheKey({ scope: "global", host: baseHost });
    const k2 = await claudeCatalogCacheKey({ scope: "global", host: baseHost });
    expect(k1).toMatch(SHA256_HEX_RE);
    expect(k1).toBe(k2);

    // Writing settings.json changes the key.
    const settingsPath = join(home, ".claude", "settings.json");
    await writeFile(settingsPath, JSON.stringify({ model: "sonnet" }));
    const kWithSettings = await claudeCatalogCacheKey({ scope: "global", host: baseHost });
    expect(kWithSettings).not.toBe(k1);

    // Updating settings.json changes the key again.
    await writeFile(settingsPath, JSON.stringify({ model: "opus", effortLevel: "max" }));
    await utimes(settingsPath, new Date("2026-10-01T00:00:00Z"), new Date("2026-10-01T00:00:00Z"));
    const kUpdated = await claudeCatalogCacheKey({ scope: "global", host: baseHost });
    expect(kUpdated).not.toBe(kWithSettings);

    // Changing env ANTHROPIC_MODEL or CLAUDE_CODE_EFFORT_LEVEL changes the key.
    const kModelEnv = await claudeCatalogCacheKey({
      scope: "global",
      host: { home, env: { ANTHROPIC_MODEL: "opus" } },
    });
    expect(kModelEnv).not.toBe(kUpdated);
    const kEffortEnv = await claudeCatalogCacheKey({
      scope: "global",
      host: { home, env: { CLAUDE_CODE_EFFORT_LEVEL: "low" } },
    });
    expect(kEffortEnv).not.toBe(kUpdated);
    expect(kEffortEnv).not.toBe(kModelEnv);

    // Relative CLAUDE_CONFIG_DIR respects cwd in workspace scope and ignores cwd in global scope.
    const relHost = { home, env: { CLAUDE_CONFIG_DIR: ".claude-rel" } };
    const kGlobalA = await claudeCatalogCacheKey({ scope: "global", cwd: ws1, host: relHost });
    const kGlobalB = await claudeCatalogCacheKey({ scope: "global", cwd: ws2, host: relHost });
    expect(kGlobalA).toBe(kGlobalB);
    const kWs1 = await claudeCatalogCacheKey({ scope: "workspace", cwd: ws1, host: relHost });
    const kWs2 = await claudeCatalogCacheKey({ scope: "workspace", cwd: ws2, host: relHost });
    expect(kWs1).not.toBe(kWs2);

    // Provider-level getCatalogCacheKey combines adapterKey + adapter.id + launch (env order-independent).
    const provider = createMuxProvider(claudeAdapter, async () => "/tmp/unused.sock");
    const pNoLaunch = await provider.getCatalogCacheKey!({ scope: "global" });
    const pLaunchA = await provider.getCatalogCacheKey!({
      scope: "global",
      launch: { command: "claude", args: ["--flag"], env: { B: "2", A: "1" } },
    });
    const pLaunchB = await provider.getCatalogCacheKey!({
      scope: "global",
      launch: { command: "claude", args: ["--flag"], env: { A: "1", B: "2" } },
    });
    const pLaunchOther = await provider.getCatalogCacheKey!({
      scope: "global",
      launch: { command: "claude", args: ["--other"], env: { A: "1", B: "2" } },
    });
    expect(pNoLaunch).toMatch(SHA256_HEX_RE);
    expect(pLaunchA).toBe(pLaunchB);
    expect(pLaunchA).not.toBe(pNoLaunch);
    expect(pLaunchA).not.toBe(pLaunchOther);
  });

  it("codex getCatalogCacheKey is deterministic and reacts to models_cache.json and config.toml changes", async () => {
    const home = await makeTempDir("codex-cache-home-");
    const codexDir = join(home, ".codex");
    await mkdir(codexDir, { recursive: true });
    const host = { home, env: {} as Record<string, string | undefined> };

    const k1 = await codexCatalogCacheKey({ scope: "global", host });
    const k2 = await codexCatalogCacheKey({ scope: "global", host });
    expect(k1).toMatch(SHA256_HEX_RE);
    expect(k1).toBe(k2);

    await writeFile(join(codexDir, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-5" }] }));
    const kWithCache = await codexCatalogCacheKey({ scope: "global", host });
    expect(kWithCache).not.toBe(k1);

    await writeFile(join(codexDir, "config.toml"), 'model = "gpt-5"\n');
    const kWithConfig = await codexCatalogCacheKey({ scope: "global", host });
    expect(kWithConfig).not.toBe(kWithCache);

    const provider = createMuxProvider(codexAdapter, async () => "/tmp/unused.sock");
    const pKey = await provider.getCatalogCacheKey!({ scope: "global" });
    expect(pKey).toMatch(SHA256_HEX_RE);
  });

  it("agy getCatalogCacheKey is deterministic and reacts to settings.json and resolved binary changes", async () => {
    const home = await makeTempDir("agy-cache-home-");
    const binDirA = join(home, "bin-a");
    const binDirB = join(home, "bin-b");
    const agyDir = join(home, ".gemini", "antigravity-cli");
    await mkdir(binDirA, { recursive: true });
    await mkdir(binDirB, { recursive: true });
    await mkdir(agyDir, { recursive: true });
    const binA = join(binDirA, "agy");
    const binB = join(binDirB, "agy");
    await writeFile(binA, "#!/bin/sh\n");
    await writeFile(binB, "#!/bin/sh\n");
    await chmod(binA, 0o755);
    await chmod(binB, 0o755);

    const hostA = { home, env: { PATH: binDirA } };
    const hostB = { home, env: { PATH: binDirB } };

    const k1 = await agyCatalogCacheKey({ scope: "global", host: hostA });
    const k2 = await agyCatalogCacheKey({ scope: "global", host: hostA });
    expect(k1).toMatch(SHA256_HEX_RE);
    expect(k1).toBe(k2);

    // Changing resolved binary changes key.
    const kOtherBin = await agyCatalogCacheKey({ scope: "global", host: hostB });
    expect(kOtherBin).not.toBe(k1);

    // Changing settings.json changes key.
    await writeFile(join(agyDir, "settings.json"), JSON.stringify({ model: "gemini-pro" }));
    const kWithSettings = await agyCatalogCacheKey({ scope: "global", host: hostA });
    expect(kWithSettings).not.toBe(k1);

    const provider = createMuxProvider(agyAdapter, async () => "/tmp/unused.sock");
    expect(await provider.getCatalogCacheKey!({ scope: "global" })).toMatch(SHA256_HEX_RE);
  });

  it("pi getCatalogCacheKey hashes local Pi catalog files and generic returns a deterministic static key", async () => {
    const piProvider = createMuxProvider(piAdapter, async () => "/tmp/unused.sock");
    const piKey1 = await piProvider.getCatalogCacheKey!({ scope: "global" });
    const piKey2 = await piProvider.getCatalogCacheKey!({
      scope: "workspace",
      cwd: "/work",
      launch: { command: "pi", args: [], env: {} },
    });
    expect(piKey1).toMatch(SHA256_HEX_RE);
    expect(piKey2).toMatch(SHA256_HEX_RE);
    expect(piKey1).not.toBe(piKey2);

    const genericProvider = createMuxProvider(genericAdapter, async () => "/tmp/unused.sock");
    const g1 = await genericProvider.getCatalogCacheKey!({ scope: "global" });
    const g2 = await genericProvider.getCatalogCacheKey!({ scope: "workspace", cwd: "/work" });
    const g3 = await genericProvider.getCatalogCacheKey!({ scope: "workspace", cwd: "/other" });
    expect(g1).toMatch(SHA256_HEX_RE);
    expect(g1).toBe(g2);
    expect(g2).toBe(g3);
  });
});

describe("request.cancel capability and propagation", () => {
  it("advertises and negotiates request.cancel on all 5 production providers", async () => {
    for (const adapter of ALL_PRODUCTION_ADAPTERS) {
      expect(capabilitiesFor(adapter), adapter.id).toContain("request.cancel");
      const provider = createMuxProvider(adapter, async () => "/tmp/unused.sock");
      const withCap = await provider.connect({
        versions: [1],
        capabilities: ["session.list", "session.persistence", "prompt.message", "request.cancel"],
      });
      connections.push(withCap);
      expect(withCap.capabilities, provider.id).toContain("request.cancel");

      const withoutCap = await provider.connect({
        versions: [1],
        capabilities: ["session.list", "session.persistence", "prompt.message"],
      });
      connections.push(withoutCap);
      expect(withoutCap.capabilities, provider.id).not.toContain("request.cancel");
    }
  });

  it("cancels catalog synchronously before microtask without running readCatalog or emitting anything", async () => {
    let readCalls = 0;
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(),
      readCatalog: async () => {
        readCalls++;
        return { model: "m1", thinkingLevel: null, models: [{ id: "m1", label: "M1", thinkingLevels: [] }] };
      },
    };
    const provider = createMuxProvider(adapter, async () => "/tmp/unused.sock");
    const conn = await provider.connect({
      versions: [1],
      capabilities: ["request.cancel", "session.list", "prompt.message"],
    });
    connections.push(conn);
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(ProviderEventSchema.parse(event)));

    // Same tick: cancel synchronously right after send(catalog) before microtask runs.
    const sendCatalog = conn.send({ type: "catalog", requestId: "cat-sync" });
    const sendCancel = conn.send({ type: "request.cancel", requestId: "cat-sync" });
    await Promise.all([sendCatalog, sendCancel]);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(readCalls).toBe(0);
    expect(events).toEqual([]);
  });

  it("canceling single catalog aborts readCatalog signal and emits nothing; concurrent waiter keeps shared readCatalog alive until all cancel", async () => {
    const signals: AbortSignal[] = [];
    let currentGate = makeDeferred<HarnessConfig | null>();
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(),
      readCatalog: async (ctx) => {
        if (ctx?.signal) signals.push(ctx.signal);
        return currentGate.promise;
      },
    };
    const provider = createMuxProvider(adapter, async () => "/tmp/unused.sock");
    const conn = await provider.connect({
      versions: [1],
      capabilities: ["request.cancel", "session.list", "prompt.message"],
    });
    connections.push(conn);
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(ProviderEventSchema.parse(event)));

    // 1. Single waiter cancels -> aborts shared readCatalog signal immediately and emits nothing.
    await conn.send({ type: "catalog", requestId: "cat-single" });
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0]!.aborted).toBe(false);
    await conn.send({ type: "request.cancel", requestId: "cat-single" });
    expect(signals[0]!.aborted).toBe(true);
    currentGate.resolve({ model: "m1", thinkingLevel: null, models: [{ id: "m1", label: "M1", thinkingLevels: [] }] });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(events).toEqual([]);

    // 2. Concurrent waiters A & B: canceling A does NOT abort shared readCatalog; B still receives catalog.
    currentGate = makeDeferred<HarnessConfig | null>();
    await conn.send({ type: "catalog", requestId: "cat-a" });
    await conn.send({ type: "catalog", requestId: "cat-b" });
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    await conn.send({ type: "request.cancel", requestId: "cat-a" });
    expect(signals[1]!.aborted).toBe(false);
    currentGate.resolve({ model: "m2", thinkingLevel: null, models: [{ id: "m2", label: "M2", thinkingLevels: [] }] });
    await vi.waitFor(() => expect(events.some((e) => e.type === "catalog" && e.requestId === "cat-b")).toBe(true));
    expect(events.filter((e) => e.type === "catalog")).toHaveLength(1);
    expect(events.some((e) => "requestId" in e && e.requestId === "cat-a")).toBe(false);

    // 3. Concurrent waiters C & D on a fresh provider: canceling C keeps it alive; canceling D too aborts it.
    const signals2: AbortSignal[] = [];
    const gate2 = makeDeferred<HarnessConfig | null>();
    const provider2 = createMuxProvider(
      {
        ...makeFakeAdapter(),
        readCatalog: async (ctx) => {
          if (ctx?.signal) signals2.push(ctx.signal);
          return gate2.promise;
        },
      },
      async () => "/tmp/unused.sock",
    );
    const conn2 = await provider2.connect({
      versions: [1],
      capabilities: ["request.cancel", "session.list", "prompt.message"],
    });
    connections.push(conn2);
    const events2: ProviderEvent[] = [];
    conn2.onEvent((event) => events2.push(ProviderEventSchema.parse(event)));

    await conn2.send({ type: "catalog", requestId: "cat-c" });
    await conn2.send({ type: "catalog", requestId: "cat-d" });
    await vi.waitFor(() => expect(signals2).toHaveLength(1));
    await conn2.send({ type: "request.cancel", requestId: "cat-c" });
    expect(signals2[0]!.aborted).toBe(false);
    await conn2.send({ type: "request.cancel", requestId: "cat-d" });
    expect(signals2[0]!.aborted).toBe(true);
    gate2.resolve({ model: "m3", thinkingLevel: null, models: [{ id: "m3", label: "M3", thinkingLevels: [] }] });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(events2).toEqual([]);
  });

  it("canceling sessions aborts listPaneTargets and discoverSessions (including reader.snapshot signal) and emits nothing", async () => {
    // Part A: cancel while listPaneTargets (`agent.list`) is in flight.
    let listSignal: AbortSignal | undefined;
    const listGate = makeDeferred<unknown>();
    const backendA = makeBackend(async (method, _params, signal) => {
      if (method === "agent.list") {
        listSignal = signal;
        return listGate.promise;
      }
      return { type: "unknown" };
    });
    const providerA = createMuxProvider(makeFakeAdapter(), async () => "/tmp/unused.sock", {
      createClient: async () => backendA,
    });
    const connA = await providerA.connect({
      versions: [1],
      capabilities: ["request.cancel", "session.list", "prompt.message"],
    });
    connections.push(connA);
    const eventsA: ProviderEvent[] = [];
    connA.onEvent((event) => eventsA.push(ProviderEventSchema.parse(event)));

    await connA.send({ type: "sessions", requestId: "sess-list" });
    await vi.waitFor(() => expect(listSignal).toBeDefined());
    expect(listSignal!.aborted).toBe(false);
    await connA.send({ type: "request.cancel", requestId: "sess-list" });
    expect(listSignal!.aborted).toBe(true);
    listGate.reject(new DOMException("Aborted", "AbortError"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(eventsA).toEqual([]);

    // Part B: cancel while discoverSessions is reading reader.snapshot(signal) (and verify paneScope abort for pane-mode).
    let snapshotSignal: AbortSignal | undefined;
    let readerClosed = false;
    let paneSignal: AbortSignal | undefined;
    const snapGate = makeDeferred<never>();
    const backendB = makeBackend(async (method) => {
      if (method === "agent.list") return { type: "agent_list", agents: [makeAgent()] };
      return { type: "unknown" };
    });
    const paneAdapter: HarnessAdapter = {
      ...makeFakeAdapter(),
      binding: "pane",
      resolveTranscript: async (_ref, ctx) => {
        paneSignal = ctx.pane?.signal;
        return { path: "mux-pane:term-1", nativeSessionKey: "term-1", pane: ctx.pane };
      },
      openTranscript: (): TranscriptReader => ({
        snapshot: (signal) => {
          snapshotSignal = signal;
          return snapGate.promise;
        },
        subscribe: () => () => {},
        close: () => {
          readerClosed = true;
        },
      }),
    };
    const providerB = createMuxProvider(paneAdapter, async () => "/tmp/unused.sock", {
      createClient: async () => backendB,
    });
    const connB = await providerB.connect({
      versions: [1],
      capabilities: ["request.cancel", "session.list", "prompt.message"],
    });
    connections.push(connB);
    const eventsB: ProviderEvent[] = [];
    connB.onEvent((event) => eventsB.push(ProviderEventSchema.parse(event)));

    await connB.send({ type: "sessions", requestId: "sess-snap" });
    await vi.waitFor(() => expect(snapshotSignal).toBeDefined());
    expect(snapshotSignal!.aborted).toBe(false);
    expect(paneSignal?.aborted).toBe(false);

    await connB.send({ type: "request.cancel", requestId: "sess-snap" });
    expect(snapshotSignal!.aborted).toBe(true);
    expect(paneSignal?.aborted).toBe(true);
    snapGate.reject(new DOMException("Aborted", "AbortError"));
    await vi.waitFor(() => expect(readerClosed).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(eventsB).toEqual([]);
  });

  it("canceling session.open while opening aborts & closes the session and releases paneClaims + pinBackend; late cancel after session.ready does NOT close the live session", async () => {
    const store = new FakeTranscript();
    store.set([
      { id: "u1", kind: "user", text: "hi" },
      { id: "a1", kind: "assistant", text: "hello" },
    ]);
    const agent = makeAgent({ terminal_id: "term-cancel-open", pane_id: "pane-cancel-open" });
    const socketPath = "/tmp/mux-cancel-open-test.sock";

    let activePins = 0;
    let totalPinReleases = 0;
    const pinBackend = () => {
      activePins++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        activePins--;
        totalPinReleases++;
      };
    };

    const promptedTexts: string[] = [];
    const backend = makeBackend(async (method, params) => {
      if (method === "agent.list") return { type: "agent_list", agents: [agent] };
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: agent.pane_id,
            foreground_process_group_id: 100,
            tty: "/dev/pts/fake",
            foreground_processes: [{ pid: 100, name: "fake" }],
          },
        };
      }
      if (method === "agent.prompt") {
        promptedTexts.push(String(params?.text ?? ""));
        return { type: "agent_prompted", agent };
      }
      return { type: "unknown" };
    });

    // 1. Cancel during `create` launch: aborts launch signal, releases pinBackend, leaves sessionId free.
    let launchSignal: AbortSignal | undefined;
    const launchGate = makeDeferred<LaunchResult>();
    const provider = createMuxProvider(
      { ...makeFakeAdapter(store), inputCompanionStatus: async () => ({ ok: true }) },
      async () => socketPath,
      {
        createClient: async () => backend,
        pinBackend,
        launch: async (_cfg, signal) => {
          launchSignal = signal;
          return launchGate.promise;
        },
      },
    );
    const conn = await provider.connect({
      versions: [1],
      capabilities: ["request.cancel", "session.list", "session.persistence", "prompt.message"],
    });
    connections.push(conn);
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(ProviderEventSchema.parse(event)));

    await conn.send({
      type: "session.open",
      requestId: "open-create-cancel",
      sessionId: "s-cancel",
      config: BASE_CONFIG,
      history: "replay",
    });
    await vi.waitFor(() => expect(launchSignal).toBeDefined());
    expect(activePins).toBe(1);

    await conn.send({ type: "request.cancel", requestId: "open-create-cancel" });
    expect(launchSignal!.aborted).toBe(true);
    expect(activePins).toBe(0);
    launchGate.resolve({
      agentName: "fake-agent",
      terminalId: agent.terminal_id,
      paneId: agent.pane_id,
      tabId: "t1",
      workspaceId: "w1",
      createdWorkspace: false,
      cwd: "/work",
      sessionRef: { kind: "id", value: "fake-session-1" },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(events).toEqual([]);

    // 2. Cancel during `bind` while snapshot is in flight: releases paneClaims AND pinBackend.
    let bindSnapSignal: AbortSignal | undefined;
    const bindSnapGate = makeDeferred<never>();
    const bindAdapter: HarnessAdapter = {
      ...makeFakeAdapter(store),
      openTranscript: (): TranscriptReader => ({
        snapshot: (signal) => {
          bindSnapSignal = signal;
          return bindSnapGate.promise;
        },
        subscribe: () => () => {},
        close: () => {},
      }),
    };
    const bindProvider = createMuxProvider(bindAdapter, async () => socketPath, {
      createClient: async () => backend,
      pinBackend,
    });
    const bindConn = await bindProvider.connect({
      versions: [1],
      capabilities: ["request.cancel", "session.list", "session.persistence", "prompt.message"],
    });
    connections.push(bindConn);
    const bindEvents: ProviderEvent[] = [];
    bindConn.onEvent((event) => bindEvents.push(ProviderEventSchema.parse(event)));

    await bindConn.send({
      type: "session.open",
      requestId: "open-bind-cancel",
      sessionId: "s-bind-cancel",
      config: {
        ...BASE_CONFIG,
        providerOptions: { muxBind: { terminalId: agent.terminal_id, paneId: agent.pane_id } },
      },
      history: "replay",
    });
    await vi.waitFor(() => expect(bindSnapSignal).toBeDefined());
    expect(activePins).toBe(1);
    // While opening, paneClaims holds the terminal.
    const probeOwner = {} as MuxHarnessSession;
    expect(paneClaims.claim(socketPath, agent.terminal_id, probeOwner)).toBeNull();

    await bindConn.send({ type: "request.cancel", requestId: "open-bind-cancel" });
    expect(bindSnapSignal!.aborted).toBe(true);
    expect(activePins).toBe(0);
    // Pane claim MUST be released so another conversation can claim it.
    const probeRelease = paneClaims.claim(socketPath, agent.terminal_id, probeOwner);
    expect(probeRelease).not.toBeNull();
    probeRelease!();
    bindSnapGate.reject(new DOMException("Aborted", "AbortError"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(bindEvents).toEqual([]);

    // 3. Failed pre-register `session.open` (missing bind target) MUST also release pinBackend.
    await bindConn.send({
      type: "session.open",
      requestId: "open-missing-bind",
      sessionId: "s-missing",
      config: {
        ...BASE_CONFIG,
        providerOptions: { muxBind: { terminalId: "term-does-not-exist" } },
      },
      history: "replay",
    });
    await vi.waitFor(() =>
      expect(bindEvents.some((e) => e.type === "request.failed" && e.requestId === "open-missing-bind")).toBe(true),
    );
    expect(activePins).toBe(0);

    // 4. Late `request.cancel` after `session.ready` (even synchronously inside onEvent!) MUST NOT close live session.
    const liveProvider = createMuxProvider(
      { ...makeFakeAdapter(store), inputCompanionStatus: async () => ({ ok: true }) },
      async () => socketPath,
      {
        createClient: async () => backend,
        pinBackend,
        launch: async () => ({
          agentName: "fake-agent",
          terminalId: agent.terminal_id,
          paneId: agent.pane_id,
          tabId: "t1",
          workspaceId: "w1",
          createdWorkspace: false,
          cwd: "/work",
          sessionRef: { kind: "id", value: "fake-session-1" },
        }),
      },
    );
    const liveConn = await liveProvider.connect({
      versions: [1],
      capabilities: ["request.cancel", "session.list", "session.persistence", "prompt.message"],
    });
    connections.push(liveConn);
    const liveEvents: ProviderEvent[] = [];
    liveConn.onEvent((event) => {
      liveEvents.push(ProviderEventSchema.parse(event));
      if (event.type === "session.ready" && event.requestId === "open-live") {
        // Synchronous late cancel right as session.ready fires!
        void liveConn.send({ type: "request.cancel", requestId: "open-live" });
      }
    });

    await liveConn.send({
      type: "session.open",
      requestId: "open-live",
      sessionId: "s-live",
      config: BASE_CONFIG,
      history: "replay",
    });
    await vi.waitFor(() =>
      expect(liveEvents.some((e) => e.type === "session.ready" && e.requestId === "open-live")).toBe(true),
    );
    // Also send another late cancel after ready settled.
    await liveConn.send({ type: "request.cancel", requestId: "open-live" });
    expect(activePins).toBe(1);

    // Unrelated `request.cancel` does not disrupt `session.prompt` delivery safety.
    await liveConn.send({
      type: "session.prompt",
      sessionId: "s-live",
      prompt: {
        clientMessageId: "prompt-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "hello live" }] },
      },
    });
    await liveConn.send({ type: "request.cancel", requestId: "prompt-1" });
    await liveConn.send({ type: "request.cancel", requestId: "open-live" });
    await vi.waitFor(() =>
      expect(
        liveEvents.some(
          (e) => e.type === "session.prompt_result" && e.clientMessageId === "prompt-1" && e.result.type === "turn",
        ),
      ).toBe(true),
    );
    expect(promptedTexts).toEqual(["hello live"]);

    // Explicit session.close releases the backend pin cleanly.
    const releasesBeforeClose = totalPinReleases;
    await liveConn.send({ type: "session.close", requestId: "close-live", sessionId: "s-live" });
    await vi.waitFor(() =>
      expect(liveEvents.some((e) => e.type === "request.completed" && e.requestId === "close-live")).toBe(true),
    );
    expect(activePins).toBe(0);
    expect(totalPinReleases).toBe(releasesBeforeClose + 1);
  });

  it("canceling session.can_stop_runtime synchronously emits nothing", async () => {
    const provider = createMuxProvider(makeFakeAdapter(), async () => "/tmp/unused.sock");
    const conn = await provider.connect({
      versions: [1],
      capabilities: ["request.cancel", "session.can_stop_runtime"],
    });
    connections.push(conn);
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(ProviderEventSchema.parse(event)));

    const sendReq = conn.send({ type: "session.can_stop_runtime", requestId: "stop-1", sessionId: "missing" });
    const sendCancel = conn.send({ type: "request.cancel", requestId: "stop-1" });
    await Promise.all([sendReq, sendCancel]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual([]);
  });

  it("canceling session.open during muxOrigin paneProcesses probe aborts pane.process_info signal, releases backend pin, and emits nothing", async () => {
    const agent = makeAgent({
      terminal_id: "tmux:%1",
      pane_id: "tmux:%1",
      agent_session: null,
    });
    let processInfoSignal: AbortSignal | undefined;
    const processInfoGate = makeDeferred<unknown>();
    const backend = makeBackend(async (method, _params, signal) => {
      if (method === "agent.list") return { type: "agent_list", agents: [agent] };
      if (method === "pane.process_info") {
        processInfoSignal = signal;
        return processInfoGate.promise;
      }
      return { type: "unknown" };
    });

    let activePins = 0;
    const pinBackend = () => {
      activePins++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        activePins--;
      };
    };
    const resets: unknown[] = [];
    const launches: unknown[] = [];
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(),
      sessionRefTiming: "lazy",
      inputCompanionStatus: async () => ({ ok: true }),
    };

    const provider = createMuxProvider(adapter, async () => "/tmp/unused.sock", {
      createClient: async () => backend,
      pinBackend,
      isAgentArchived: (id) => id === "origin-old",
      getPaseo: () => ({
        agents: {
          ref: (id: string) => ({
            respondToPermission: async () => {},
            refresh: async () => ({ agent: { id, archivedAt: "2026-12-13T00:00:00Z" } }),
          }),
          list: async () => ({
            entries: [
              {
                agent: {
                  id: "other-lazy-chat",
                  provider: `mux-${adapter.id}`,
                  cwd: "/work",
                  title: "Other Chat",
                  archivedAt: null,
                  updatedAt: "2026-12-13T00:00:00Z",
                  lastUserMessageAt: null,
                  persistence: {
                    sessionId: "plugin:{}",
                    metadata: {
                      pluginProviderPersistence: {
                        version: 1,
                        data: {
                          harness: adapter.id,
                          terminalId: "tmux:%1",
                          agentName: "fake-agent",
                          sessionRef: null,
                          cwd: "/work",
                          submittedMessages: {},
                          occupant: { pid: 100, tty: "/dev/pts/1", instanceId: "100@1" },
                        },
                      },
                    },
                  },
                },
              },
            ],
            pageInfo: { hasMore: false, nextCursor: null },
          }),
        },
      }) as never,
      resetInPane: async (_cfg, origin) => {
        resets.push(origin);
        return null;
      },
      launch: async (cfg) => {
        launches.push(cfg);
        throw new Error("must not launch after cancel");
      },
    });

    const conn = await provider.connect({
      versions: [1],
      capabilities: ["request.cancel", "session.list", "session.persistence", "prompt.message"],
    });
    connections.push(conn);
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(ProviderEventSchema.parse(event)));

    await conn.send({
      type: "session.open",
      requestId: "open-origin-cancel",
      sessionId: "s-origin-cancel",
      config: {
        ...BASE_CONFIG,
        env: { PASEO_AGENT_ID: "origin-new" },
        providerOptions: {
          [MUX_ORIGIN_OPTION]: { terminalId: "tmux:%1", paneId: "tmux:%1", agentId: "origin-old" },
        },
      },
      history: "skip",
    });

    await vi.waitFor(() => expect(processInfoSignal).toBeDefined());
    expect(processInfoSignal!.aborted).toBe(false);
    expect(activePins).toBe(1);

    await conn.send({ type: "request.cancel", requestId: "open-origin-cancel" });
    expect(processInfoSignal!.aborted).toBe(true);

    processInfoGate.reject(new DOMException("Aborted", "AbortError"));
    await vi.waitFor(() => expect(activePins).toBe(0));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(resets).toEqual([]);
    expect(launches).toEqual([]);
    expect(events).toEqual([]);
  });

  it("canceling session.open during companion fallback createClient emits nothing, never launches, and never calls ping", async () => {
    const clientGate = makeDeferred<PaneBackendClient>();
    let createClientCalled = false;
    const ping = vi.fn(async () => ({ type: "pong" as const, version: "0.9.3", protocol: 22 }));
    const launch = vi.fn(async () => { throw new Error("must not launch after cancel"); });
    const backend: PaneBackendClient = {
      ...makeBackend(async () => ({ type: "unknown" })),
      capabilities: () => ({
        closePane: false, processIdentity: { local: false, remote: false },
        guardedWrite: "best-effort", terminalAttach: false, ansiScreenRead: false,
      }),
      ping,
    };
    const provider = createMuxProvider(
      { ...makeFakeAdapter(), inputCompanionStatus: async () => ({ ok: false, diagnostic: "missing" }) },
      async () => "/tmp/unused.sock",
      { createClient: async () => { createClientCalled = true; return clientGate.promise; }, launch },
    );
    const conn = await provider.connect({
      versions: [1], capabilities: ["request.cancel", "session.list", "session.persistence", "prompt.message"],
    });
    connections.push(conn);
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(ProviderEventSchema.parse(event)));

    await conn.send({
      type: "session.open", requestId: "open-client-cancel", sessionId: "s-client-cancel",
      config: BASE_CONFIG, history: "skip",
    });
    await vi.waitFor(() => expect(createClientCalled).toBe(true));

    await conn.send({ type: "request.cancel", requestId: "open-client-cancel" });
    clientGate.resolve(backend);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(ping).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });
});
