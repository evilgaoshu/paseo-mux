import { registerSocketRpcs } from "./support/socket-backend.js";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import type { AgentInfo } from "../server/backend/protocol.js";
import { createResolver } from "../server/harness/resolve.js";
import { bindingOf, parseBinding, persistenceOf, capSubmittedMessages, recordSubmittedMessage, MAX_SUBMITTED_MESSAGES } from "../server/binding.js";
import { diffTimeline, seedTimeline, emptyTimelineState } from "../server/timeline.js";
import { discoverSessions } from "../server/discovery.js";
import { MuxHarnessSession } from "../server/session.js";
import { muxOverviewRpc } from "../shared/rpc.js";
import { muxSettings, isHarnessEnabled } from "../shared/settings.js";
import { ProviderEventSchema, type ProviderEvent, type ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { FakeTranscript, makeFakeAdapter, FAKE_HARNESS_ID } from "./fake-harness.js";
import { FakeBackend, mockBackendRequest } from "./fake-backend.js";

const HARNESS_CORE_FILES = [
  "types.ts",
  "goal-types.ts",
  "subagent-types.ts",
  "past-session-types.ts",
  "user-row-types.ts",
  "config-types.ts",
  "resolve.ts",
  "session-ref-types.ts",
  "jsonl-tail.ts",
  "process-identity.ts",
  "tui-configure.ts",
  "tui-approvals.ts",
  "tui-approval-cutoff-stability.ts",
  "tui-approval-detail.ts",
  "tui-approval-dialog.ts",
  "tui-approval-hook.ts",
  "tui-approval-nav.ts",
  "tui-approval-resolve.ts",
  "tui-menu-nav.ts",
  "tui-mode-cycle.ts",
] as const;

const config: ProviderSessionConfig = {
  cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true,
};

function fakeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "term-1",
    name: "fake-demo",
    agent: FAKE_HARNESS_ID,
    title: "Fake Demo",
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "fake",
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

describe("neutral core", () => {
  it("binds, persists, and re-parses with the fake adapter", () => {
    const adapter = makeFakeAdapter();
    const agent = fakeAgent();
    const binding = bindingOf(agent, adapter);
    expect(binding.harness).toBe(FAKE_HARNESS_ID);
    expect(binding.sessionRef).toEqual({ kind: "id", value: "fake-session-1" });
    const persistence = persistenceOf(binding);
    const parsed = parseBinding(persistence, adapter);
    expect(parsed.sessionRef).toEqual({ kind: "id", value: "fake-session-1" });
    expect(parsed.terminalId).toBe("term-1");
  });

  it("rejects persistence belonging to another harness", () => {
    const adapter = makeFakeAdapter();
    const agent = fakeAgent();
    const binding = bindingOf(agent, adapter);
    const persistence = {
      ...persistenceOf(binding),
      data: { ...(persistenceOf(binding).data as Record<string, unknown>), harness: "pi" },
    };
    expect(() => parseBinding(persistence, adapter)).toThrow("belongs to another harness");
  });

  it("caps submitted messages at 256", () => {
    const submitted: Record<string, string> = {};
    for (let i = 0; i < 300; i++) submitted[`msg-${i}`] = `client-${i}`;
    const capped = capSubmittedMessages(submitted);
    expect(Object.keys(capped)).toHaveLength(256);
    expect(capped["msg-43"]).toBeUndefined();
    expect(capped["msg-44"]).toBe("client-44");
    expect(capped["msg-299"]).toBe("client-299");
  });

  it("trims in-memory state.binding.submittedMessages via recordSubmittedMessage and session.persist() while preserving order (#154)", () => {
    const adapter = makeFakeAdapter();
    const binding = bindingOf(fakeAgent(), adapter);

    for (let i = 0; i < MAX_SUBMITTED_MESSAGES + 40; i++) {
      expect(recordSubmittedMessage(binding, `msg-${i}`, `client-${i}`)).toBe(true);
    }
    expect(Object.keys(binding.submittedMessages)).toHaveLength(MAX_SUBMITTED_MESSAGES);
    expect(binding.submittedMessages["msg-39"]).toBeUndefined();
    expect(binding.submittedMessages["msg-40"]).toBe("client-40");
    expect(binding.submittedMessages[`msg-${MAX_SUBMITTED_MESSAGES + 39}`]).toBe(`client-${MAX_SUBMITTED_MESSAGES + 39}`);
    expect(Object.keys(binding.submittedMessages)[0]).toBe("msg-40");
    expect(Object.keys(binding.submittedMessages).at(-1)).toBe(`msg-${MAX_SUBMITTED_MESSAGES + 39}`);

    // Duplicate value is a no-op; updated value refreshes insertion recency.
    expect(recordSubmittedMessage(binding, "msg-40", "client-40")).toBe(false);
    expect(recordSubmittedMessage(binding, "msg-40", "client-40-updated")).toBe(true);
    expect(Object.keys(binding.submittedMessages).at(-1)).toBe("msg-40");
    expect(binding.submittedMessages["msg-40"]).toBe("client-40-updated");

    // session.persist() also trims any overgrown in-memory binding.submittedMessages.
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("cap-mem", binding, {
      adapter,
      listAgents: async () => [],
      request: mockBackendRequest(async () => ({})),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    try {
      for (let i = 0; i < 30; i++) {
        session.state.binding.submittedMessages[`extra-${i}`] = `extra-client-${i}`;
      }
      expect(Object.keys(session.state.binding.submittedMessages)).toHaveLength(MAX_SUBMITTED_MESSAGES + 30);
      session.persist();
      expect(Object.keys(session.state.binding.submittedMessages)).toHaveLength(MAX_SUBMITTED_MESSAGES);
      expect(session.state.binding.submittedMessages["extra-29"]).toBe("extra-client-29");
      const persisted = events.findLast((event) => event.type === "session.persistence");
      expect(persisted?.type).toBe("session.persistence");
      if (persisted?.type === "session.persistence") {
        expect((persisted.persistence.data as { submittedMessages: Record<string, string> }).submittedMessages).toEqual(
          session.state.binding.submittedMessages,
        );
      }
    } finally {
      session.close();
    }
  });

  it("diffTimeline emits only new/changed rows", () => {
    const snapshot = {
      items: [
        { id: "fake:1", type: "user_message" as const, text: "a" },
        { id: "fake:2", type: "assistant_message" as const, text: "b" },
      ],
      timestamps: { "fake:1": "t1", "fake:2": "t2" },
      turnState: "idle" as const,
      chainHead: "fake:2",
      chainIds: ["fake:1", "fake:2"],
      extendsPrevious: () => true,
    };
    const seeded = seedTimeline(snapshot);
    expect(seeded.rows).toHaveLength(2);
    const changed = diffTimeline(
      { ...snapshot, items: [...snapshot.items, { id: "fake:3", type: "assistant_message" as const, text: "c" }], timestamps: { ...snapshot.timestamps, "fake:3": "t3" }, chainIds: ["fake:1", "fake:2", "fake:3"], chainHead: "fake:3" },
      seeded.state,
    );
    expect(changed).toHaveLength(1);
    expect(changed[0].item.id).toBe("fake:3");
    expect(emptyTimelineState().size).toBe(0);
  });

  it("attaches clientMessageId to correlated user rows", () => {
    const snapshot = {
      items: [{ id: "fake:u", type: "user_message" as const, text: "hi" }],
      timestamps: {},
      turnState: "working" as const,
      chainHead: "fake:u",
      chainIds: ["fake:u"],
      extendsPrevious: () => true,
    };
    const seeded = seedTimeline(snapshot, { "fake:u": "client-1" });
    expect(seeded.rows[0].item).toMatchObject({ clientMessageId: "client-1" });
  });

  it("discovers path-less fake sessions without a readable transcript", async () => {
    const adapter = makeFakeAdapter();
    const agent = fakeAgent({ agent_session: null });
    const summaries = await discoverSessions(adapter, [agent], { type: "sessions", requestId: "list", cwd: "/work" }, { resolver: createResolver([adapter]) });
    expect(summaries).toHaveLength(1);
    expect(summaries[0].description).toBe("Fake · pane pane-1 · idle · history unavailable");
  });

  it("discovers id-backed fake sessions with a readable transcript", async () => {
    const store = new FakeTranscript();
    store.set([
      { id: "u1", kind: "user", text: "hello" },
      { id: "a1", kind: "assistant", text: "world" },
    ]);
    const adapter = makeFakeAdapter(store);
    const agent = fakeAgent();
    const summaries = await discoverSessions(adapter, [agent], { type: "sessions", requestId: "list" }, { resolver: createResolver([adapter]) });
    expect(summaries).toHaveLength(1);
    // Harness and pane identify the agent; the last prompt helps tell conversations apart.
    expect(summaries[0].description).toBe("Fake · pane pane-1 · idle — “hello”");
  });

  it("session open replays items and closes without a turn event", async () => {
    const store = new FakeTranscript();
    store.set([
      { id: "u1", kind: "user", text: "hello" },
      { id: "a1", kind: "assistant", text: "world" },
    ]);
    const adapter = makeFakeAdapter(store);
    const agent = fakeAgent();
    const events: ProviderEvent[] = [];
    const binding = bindingOf(agent, adapter);
    const session = new MuxHarnessSession("local", binding, {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async () => ({ type: "pane_process_info", process_info: {
        pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/fake",
        foreground_processes: [{ pid: 100, name: "fake" }],
      } })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    await session.open(config, "replay");
    const opened = events.find((event) => event.type === "session.opened");
    expect(opened).toBeDefined();
    const replayItems = events.filter((event) => event.type === "timeline.item");
    expect(replayItems).toHaveLength(2);
    expect(events.some((event) => event.type === "session.ready")).toBe(true);
    for (const event of events) expect(() => ProviderEventSchema.parse(event)).not.toThrow();
    session.close();
    expect(session.isAborted).toBe(true);
    expect(events.some((event) => event.type === "session.turn")).toBe(false);
  });

  it("opens read-only when the bound agent is gone", async () => {
    const adapter = makeFakeAdapter();
    const agent = fakeAgent();
    const events: ProviderEvent[] = [];
    const binding = bindingOf(agent, adapter);
    const session = new MuxHarnessSession("local", binding, {
      adapter,
      listAgents: async () => [],
      request: mockBackendRequest(async () => ({ type: "pane_process_info", process_info: {
        pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/fake",
        foreground_processes: [{ pid: 100, name: "fake" }],
      } })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    await session.open(config, "replay");
    expect(events.some((event) => event.type === "session.notice" && event.notice.title.includes("unavailable"))).toBe(true);
    expect(events.some((event) => event.type === "session.ready")).toBe(true);
  });

  it("opens read-only for a definitive but unreadable session ref (fake path ref)", async () => {
    const adapter = makeFakeAdapter();
    // The fake adapter only reads `kind:"id"`; a `kind:"path"` ref is definitive
    // but unreadable to this adapter.
    const agent = fakeAgent({
      agent_session: { source: "herdr:fake", agent: FAKE_HARNESS_ID, kind: "path", value: "/unreadable.jsonl" },
    });
    const events: ProviderEvent[] = [];
    const binding = bindingOf(agent, adapter);
    const session = new MuxHarnessSession("local", binding, {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async () => ({ type: "pane_process_info", process_info: {
        pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/fake",
        foreground_processes: [{ pid: 100, name: "fake" }],
      } })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    await session.open(config, "replay");
    expect(events.some((event) => event.type === "session.notice" && event.notice.title === "History unavailable")).toBe(true);
    // Read-only: the input gate must refuse a prompt.
    await session.prompt({
      clientMessageId: "m1",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "hello" }] },
    });
    expect(events.some((event) => event.type === "session.prompt_result" && event.result.type === "failed")).toBe(true);
  });

  it("core server files never import or hardcode pi, claude, codex, or agy", async () => {
    const pluginRoot = fileURLToPath(new URL("..", import.meta.url));
    const serverDir = join(pluginRoot, "server");
    const harnessDir = join(serverDir, "harness");
    const serverFiles = (await readdir(serverDir))
      .filter((name) => name.endsWith(".ts"))
      .map((name) => join(serverDir, name));
    const harnessCoreFiles = HARNESS_CORE_FILES.map((name) => join(harnessDir, name));
    const kitDir = join(harnessDir, "kit");
    const harnessKitFiles = (await readdir(kitDir))
      .filter((name) => name.endsWith(".ts"))
      .map((name) => join(kitDir, name));
    expect(harnessKitFiles.length, "expected .ts files under server/harness/kit").toBeGreaterThan(0);
    const checkedFiles = [join(pluginRoot, "index.server.ts"), ...serverFiles, ...harnessCoreFiles, ...harnessKitFiles];

    const forbiddenPatterns = [
      /from\s+["'][^"']*harness\/(?:pi|claude|codex|agy)\b/,
      /\b(?:piAdapter|claudeAdapter|codexAdapter|agyAdapter|piCompanionInstallStatus|piAgentDir)\b/,
      /\b(?:adapterId|adapter\.id|harness)\s*===?\s*["'](?:pi|claude|codex|agy)["']/,
    ];

    for (const file of checkedFiles) {
      const source = await readFile(file, "utf8");
      for (const pattern of forbiddenPatterns) {
        expect(source, `${file} must stay harness-neutral (matched ${pattern})`).not.toMatch(pattern);
      }
    }
  });

  it("neutral core files contain no adapter id string literals (pi, claude, codex, agy, antigravity)", async () => {
    const ADAPTER_LITERAL_RE = /(?:^|[^a-z0-9])(?:pi|agy)(?:$|[^a-z0-9])|claude|codex|antigravity/i;
    const findAdapterLiterals = (filePath: string, source: string): Array<{ line: number; text: string }> => {
      const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
      const hits: Array<{ line: number; text: string }> = [];
      const visit = (node: ts.Node) => {
        if (
          ts.isStringLiteral(node) ||
          ts.isNoSubstitutionTemplateLiteral(node) ||
          ts.isTemplateHead(node) ||
          ts.isTemplateMiddle(node) ||
          ts.isTemplateTail(node)
        ) {
          if (ADAPTER_LITERAL_RE.test(node.text)) {
            const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            hits.push({ line: line + 1, text: node.text });
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return hits;
    };

    // Self-check: real violations must be caught while benign words and comments must not trigger false positives.
    expect(findAdapterLiterals("violation.ts", 'const a = "agy"; const b = `mux.quota.refresh-agy`; const c = "claude-quota.json"; const d = "codex"; const e = "pi"; const f = "Antigravity";')).toHaveLength(6);
    expect(findAdapterLiterals("clean.ts", '// claude codex agy pi antigravity\nconst ok = ["api", "pid", "pipe", "rapid", "expired", "ping"];')).toEqual([]);

    const pluginRoot = fileURLToPath(new URL("..", import.meta.url));
    const serverDir = join(pluginRoot, "server");
    const harnessDir = join(serverDir, "harness");
    // `uninstall-cleanup.ts` is the on-disk hook manifest removed on plugin uninstall; every other server core file must be 100% adapter-literal-free.
    const serverFiles = (await readdir(serverDir))
      .filter((name) => name.endsWith(".ts") && name !== "uninstall-cleanup.ts")
      .map((name) => join(serverDir, name));
    const harnessCoreFiles = HARNESS_CORE_FILES.map((name) => join(harnessDir, name));
    const kitDir = join(harnessDir, "kit");
    const harnessKitFiles = (await readdir(kitDir))
      .filter((name) => name.endsWith(".ts"))
      .map((name) => join(kitDir, name));
    expect(harnessKitFiles.length, "expected .ts files under server/harness/kit").toBeGreaterThan(0);
    const checkedFiles = [join(pluginRoot, "index.server.ts"), ...serverFiles, ...harnessCoreFiles, ...harnessKitFiles];

    for (const file of checkedFiles) {
      const source = await readFile(file, "utf8");
      const hits = findAdapterLiterals(file, source);
      expect(
        hits,
        `${file} must not contain adapter-specific string literals: ${hits.map((h) => `L${h.line}:${JSON.stringify(h.text)}`).join(", ")}`,
      ).toEqual([]);
    }
  });

  it("backend drivers and shared backend modules never import harness/* or cross-import other drivers (#25 F)", async () => {
    const pluginRoot = fileURLToPath(new URL("..", import.meta.url));
    const serverDir = join(pluginRoot, "server");

    async function listTsFiles(dir: string): Promise<string[]> {
      const entries = await readdir(dir, { withFileTypes: true });
      const files: string[] = [];
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...(await listTsFiles(full)));
        } else if (entry.name.endsWith(".ts")) {
          files.push(full);
        }
      }
      return files;
    }

    // `from "x"` (import/export), `import("x")`, side-effect `import "x"`, and `require("x")`.
    const importSpecifiers = (source: string): string[] => {
      const specs: string[] = [];
      for (const match of source.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|^\s*import\s+|\brequire\s*\(\s*)["']([^"']+)["']/gm)) {
        if (match[1]) specs.push(match[1]);
      }
      return specs;
    };
    expect(importSpecifiers('import "../harness/registry.js";\nexport * from "./a.js";\nconst m = require("./b.js");')).toEqual([
      "../harness/registry.js",
      "./a.js",
      "./b.js",
    ]);
    const harnessDir = join(serverDir, "harness");
    const resolveRelative = (from: string, spec: string): string | null => {
      if (!spec.startsWith(".")) return null;
      const target = join(dirname(from), spec).replace(/\.js$/, "");
      for (const candidate of [`${target}.ts`, `${target}.tsx`, join(target, "index.ts")]) {
        if (existsSync(candidate)) return candidate;
      }
      return null;
    };
    const specCache = new Map<string, string[]>();
    const specsOf = async (path: string): Promise<string[]> => {
      let specs = specCache.get(path);
      if (!specs) specCache.set(path, (specs = importSpecifiers(await readFile(path, "utf8"))));
      return specs;
    };

    const backendDirs = ["backend", "herdr-core", "rex", "tmux"] as const;
    for (const dirName of backendDirs) {
      const files = await listTsFiles(join(serverDir, dirName));
      expect(files.length, `expected .ts files under server/${dirName}`).toBeGreaterThan(0);
      for (const file of files) {
        const source = await readFile(file, "utf8");
        for (const spec of importSpecifiers(source)) {
          expect(spec, `${file} must never import from harness/* (found "${spec}")`).not.toMatch(/(?:^|\/)harness(?:\/|$)/);
          if (dirName !== "backend") {
            for (const otherDriver of ["herdr-core", "rex", "tmux"] as const) {
              if (otherDriver === dirName) continue;
              expect(
                spec,
                `${file} must never cross-import driver "${otherDriver}" (found "${spec}")`,
              ).not.toMatch(new RegExp(`(?:^|/)${otherDriver}(?:/|$)`));
            }
          }
        }
        // Transitively, too: a backend file must not reach harness/* through a neutral module (e.g. server/*.ts).
        const seen = new Set<string>([file]);
        const queue = [file];
        while (queue.length > 0) {
          const current = queue.shift()!;
          for (const spec of await specsOf(current)) {
            const next = resolveRelative(current, spec);
            if (!next || seen.has(next)) continue;
            expect(next.startsWith(`${harnessDir}/`), `${file} reaches harness/* transitively via ${current} -> "${spec}"`).toBe(false);
            seen.add(next);
            queue.push(next);
          }
        }
      }
    }
  });

  it("muxSettings exposes per-adapter toggles defaulting to true and isHarnessEnabled evaluates settingKey", () => {
    const defaults = muxSettings.schema.parse({});
    expect(defaults).toMatchObject({ enablePi: true, enableClaude: true, enableCodex: true, enableAgy: true });
    expect(isHarnessEnabled(defaults, "enablePi")).toBe(true);
    expect(isHarnessEnabled(defaults, "enableClaude")).toBe(true);
    expect(isHarnessEnabled(defaults, "enableCodex")).toBe(true);
    expect(isHarnessEnabled(defaults, "enableAgy")).toBe(true);
    expect(isHarnessEnabled(defaults, undefined)).toBe(true);

    const custom = muxSettings.schema.parse({ enableClaude: false, enableAgy: false });
    expect(isHarnessEnabled(custom, "enablePi")).toBe(true);
    expect(isHarnessEnabled(custom, "enableClaude")).toBe(false);
    expect(isHarnessEnabled(custom, "enableCodex")).toBe(true);
    expect(isHarnessEnabled(custom, "enableAgy")).toBe(false);
  });

  it("supports sessionRefTiming='lazy': opens with null ref, prompts turn 1, adopts first ref without freezing, graduates to transcript mode, and freezes on later ref change", async () => {
    const store = new FakeTranscript();
    const adapter = {
      ...makeFakeAdapter(store),
      sessionRefTiming: "lazy" as const,
      submitPrompt: async () => ({ type: "accepted" as const }),
    };
    let currentAgent = fakeAgent({ agent_session: null, agent_status: "idle", state_change_seq: 1, completion_seq: 0 });
    const events: ProviderEvent[] = [];
    const binding = bindingOf(currentAgent, adapter);
    expect(binding.sessionRef).toBeNull();

    const session = new MuxHarnessSession("lazy-1", binding, {
      adapter,
      listAgents: async () => [currentAgent],
      request: mockBackendRequest(async () => ({ type: "pane_process_info", process_info: {
        pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/fake",
        foreground_processes: [{ pid: 100, name: "fake" }],
      } })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });

    try {
      // 1. Open with null sessionRef stays active (does not freeze) and starts in status evidence mode.
      await session.open(config, "replay");
      expect(session.state.outcome).toBe("active");
      expect(session.state.reader).toBeNull();
      expect(session.state.tracker.evidenceMode).toBe("status");

      // 2. Prompt #1 succeeds even though binding.sessionRef is still null.
      await session.prompt({
        clientMessageId: "c-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "first prompt" }] },
      });
      expect(events.some((e) => e.type === "session.prompt_result" && e.result.type === "turn")).toBe(true);

      // 3. Turn 1 triggers lazy agent_session report + transcript write.
      currentAgent = fakeAgent({
        agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "lazy-uuid-1" },
        agent_status: "working",
        state_change_seq: 2,
        completion_seq: 0,
      });
      store.set([
        { id: "u1", kind: "user", text: "first prompt" },
        { id: "a1", kind: "assistant", text: "first reply" },
      ]);
      await session.live.reconcile();

      expect(session.state.outcome).toBe("active");
      expect(session.state.binding.sessionRef).toEqual({ kind: "id", value: "lazy-uuid-1" });
      expect(session.state.reader).not.toBeNull();
      // User message was correlated with clientMessageId c-1 while finishing turn 1.
      const userRow = events.find((e) => e.type === "timeline.item" && e.item.type === "user_message" && e.item.text === "first prompt");
      expect(userRow && userRow.type === "timeline.item" && userRow.item.type === "user_message" ? userRow.item.clientMessageId : null).toBe("c-1");

      // 4. Turn 1 finishes -> status completion_seq settles turn 1 and tracker graduates to "transcript" mode.
      currentAgent = fakeAgent({
        agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "lazy-uuid-1" },
        agent_status: "idle",
        state_change_seq: 3,
        completion_seq: 1,
      });
      await session.live.reconcile();
      expect(session.state.tracker.activeTurn).toBeNull();
      expect(session.state.tracker.evidenceMode).toBe("transcript");

      // 5. A subsequent session ref change MUST still freeze the chat.
      currentAgent = fakeAgent({
        agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "lazy-uuid-2" },
        agent_status: "idle",
        state_change_seq: 4,
        completion_seq: 1,
      });
      await session.live.reconcile();
      expect(session.state.outcome).toBe("readonly");
      expect(events.some((e) => e.type === "session.notice" && e.notice.title === "The native session changed")).toBe(true);
    } finally {
      session.close();
    }
  });

  it("correlates Turn-1 clientMessageId even when lazy sessionRef, transcript, and turn completion arrive in the same reconcile tick", async () => {
    const store = new FakeTranscript();
    const adapter = {
      ...makeFakeAdapter(store),
      sessionRefTiming: "lazy" as const,
      submitPrompt: async () => ({ type: "accepted" as const }),
    };
    let currentAgent = fakeAgent({ agent_session: null, agent_status: "idle", state_change_seq: 1, completion_seq: 0 });
    const events: ProviderEvent[] = [];
    const binding = bindingOf(currentAgent, adapter);

    const session = new MuxHarnessSession("lazy-fast", binding, {
      adapter,
      listAgents: async () => [currentAgent],
      request: mockBackendRequest(async () => ({ type: "pane_process_info", process_info: {
        pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/fake",
        foreground_processes: [{ pid: 100, name: "fake" }],
      } })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });

    try {
      await session.open(config, "replay");
      await session.prompt({
        clientMessageId: "c-fast",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "fast prompt" }] },
      });

      // Turn 1 finishes (idle + completion_seq advance) in the EXACT same reconcile tick that agent_session + transcript appear.
      currentAgent = fakeAgent({
        agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "lazy-fast-1" },
        agent_status: "idle",
        state_change_seq: 2,
        completion_seq: 1,
      });
      store.set([
        { id: "u1", kind: "user", text: "fast prompt" },
        { id: "a1", kind: "assistant", text: "fast reply" },
      ]);
      await session.live.reconcile();

      expect(session.state.tracker.activeTurn).toBeNull();
      expect(session.state.pending).toBeNull();
      expect(session.state.tracker.evidenceMode).toBe("transcript");
      const userRow = events.find((e) => e.type === "timeline.item" && e.item.type === "user_message" && e.item.text === "fast prompt");
      expect(userRow && userRow.type === "timeline.item" && userRow.item.type === "user_message" ? userRow.item.clientMessageId : null).toBe("c-fast");
    } finally {
      session.close();
    }
  });

  it("correlates Turn-1 clientMessageId even when status-mode turn completes BEFORE lazy sessionRef and transcript arrive (#390)", async () => {
    const store = new FakeTranscript();
    const adapter = {
      ...makeFakeAdapter(store),
      sessionRefTiming: "lazy" as const,
      submitPrompt: async () => ({ type: "accepted" as const }),
    };
    let currentAgent = fakeAgent({ agent_session: null, agent_status: "idle", state_change_seq: 1, completion_seq: 0 });
    const events: ProviderEvent[] = [];
    const binding = bindingOf(currentAgent, adapter);

    const session = new MuxHarnessSession("lazy-delayed-ref", binding, {
      adapter,
      listAgents: async () => [currentAgent],
      request: mockBackendRequest(async () => ({ type: "pane_process_info", process_info: {
        pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/fake",
        foreground_processes: [{ pid: 100, name: "fake" }],
      } })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });

    try {
      await session.open(config, "skip");
      await session.prompt({
        clientMessageId: "c-delayed-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Reply with OK only." }] },
      });

      // Tick 1: Turn 1 settles in status mode (completion_seq advances) BEFORE agent_session resolves.
      currentAgent = fakeAgent({ agent_session: null, agent_status: "idle", state_change_seq: 2, completion_seq: 1 });
      await session.live.reconcile();
      expect(session.state.tracker.activeTurn).toBeNull();
      expect(session.state.pending).toBeNull();
      expect(session.state.reader).toBeNull();
      expect(session.state.uncorrelatedPrompts.map((p) => p.clientMessageId)).toEqual(["c-delayed-1"]);

      // Tick 2 (later): lazy sessionRef resolves and transcript appears on disk.
      currentAgent = fakeAgent({
        agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "lazy-delayed-uuid" },
        agent_status: "idle",
        state_change_seq: 2,
        completion_seq: 1,
      });
      store.set([
        { id: "u1", kind: "user", text: "Reply with OK only." },
        { id: "a1", kind: "assistant", text: "OK" },
      ]);
      await session.live.reconcile();

      const userRows = events.flatMap((e) =>
        e.type === "timeline.item" && e.item.type === "user_message" ? [[e.item.text, e.item.clientMessageId] as const] : [],
      );
      expect(userRows).toEqual([["Reply with OK only.", "c-delayed-1"]]);
      expect(session.state.uncorrelatedPrompts).toEqual([]);
      expect(Object.values(session.state.binding.submittedMessages)).toEqual(["c-delayed-1"]);
    } finally {
      session.close();
    }
  });

  it("correlates two rapid identical prompts 1:1 even when both are sent before lazy transcript arrives (#390)", async () => {
    const store = new FakeTranscript();
    const adapter = {
      ...makeFakeAdapter(store),
      sessionRefTiming: "lazy" as const,
      submitPrompt: async () => ({ type: "accepted" as const }),
    };
    let currentAgent = fakeAgent({ agent_session: null, agent_status: "idle", state_change_seq: 1, completion_seq: 0 });
    const events: ProviderEvent[] = [];
    const binding = bindingOf(currentAgent, adapter);

    const session = new MuxHarnessSession("lazy-rapid-identical", binding, {
      adapter,
      listAgents: async () => [currentAgent],
      request: mockBackendRequest(async () => ({ type: "pane_process_info", process_info: {
        pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/fake",
        foreground_processes: [{ pid: 100, name: "fake" }],
      } })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });

    try {
      await session.open(config, "skip");

      // Prompt 1 settles in status mode while sessionRef is still null.
      await session.prompt({
        clientMessageId: "c-dup-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Reply with OK only." }] },
      });
      currentAgent = fakeAgent({ agent_session: null, agent_status: "idle", state_change_seq: 2, completion_seq: 1 });
      await session.live.reconcile();
      expect(session.state.tracker.activeTurn).toBeNull();

      // Prompt 2 with identical text is sent before transcript arrives.
      await session.prompt({
        clientMessageId: "c-dup-2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Reply with OK only." }] },
      });

      // First transcript snapshot arrives with only Prompt 1's user row while Prompt 2 is still running.
      currentAgent = fakeAgent({
        agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "lazy-rapid-uuid" },
        agent_status: "working",
        state_change_seq: 3,
        completion_seq: 1,
      });
      store.set([
        { id: "u1", kind: "user", text: "Reply with OK only." },
        { id: "a1", kind: "assistant", text: "OK" },
      ]);
      await session.live.reconcile();

      // Prompt 2 must NOT steal u1 from c-dup-1.
      expect(Object.values(session.state.binding.submittedMessages)).toEqual(["c-dup-1"]);

      // Second transcript snapshot includes Prompt 2's user row and reply.
      store.set([
        { id: "u1", kind: "user", text: "Reply with OK only." },
        { id: "a1", kind: "assistant", text: "OK" },
        { id: "u2", kind: "user", text: "Reply with OK only." },
        { id: "a2", kind: "assistant", text: "OK" },
      ]);
      currentAgent = fakeAgent({
        agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "lazy-rapid-uuid" },
        agent_status: "idle",
        state_change_seq: 4,
        completion_seq: 2,
      });
      await session.live.reconcile();

      const userRows = events.flatMap((e) =>
        e.type === "timeline.item" && e.item.type === "user_message" ? [[e.item.text, e.item.clientMessageId] as const] : [],
      );
      expect(userRows).toEqual([
        ["Reply with OK only.", "c-dup-1"],
        ["Reply with OK only.", "c-dup-2"],
      ]);
      expect(Object.values(session.state.binding.submittedMessages)).toEqual(["c-dup-1", "c-dup-2"]);
    } finally {
      session.close();
    }
  });

  it("expires unmatched settled prompts only after a transcript snapshot exists and the session stays cleanly idle", async () => {
    let fakeNow = 10_000;
    const store = new FakeTranscript();
    const adapter = {
      ...makeFakeAdapter(store),
      sessionRefTiming: "lazy" as const,
      submitPrompt: async () => ({ type: "accepted" as const }),
    };
    let currentAgent = fakeAgent({ agent_session: null, agent_status: "idle", state_change_seq: 1, completion_seq: 0 });
    const events: ProviderEvent[] = [];

    const session = new MuxHarnessSession("lazy-expire", bindingOf(currentAgent, adapter), {
      adapter,
      now: () => fakeNow,
      uncorrelatedPromptIdleExpireMs: 5_000,
      listAgents: async () => [currentAgent],
      request: mockBackendRequest(async () => ({ type: "pane_process_info", process_info: {
        pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/fake",
        foreground_processes: [{ pid: 100, name: "fake" }],
      } })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });

    try {
      await session.open(config, "skip");
      await session.prompt({
        clientMessageId: "c-no-row",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "echo later" }] },
      });
      currentAgent = fakeAgent({ agent_session: null, agent_status: "idle", state_change_seq: 2, completion_seq: 1 });
      await session.live.reconcile();
      expect(session.state.uncorrelatedPrompts).toHaveLength(1);

      // Even 20s later while reader is still unattached, the prompt is NOT prematurely expired.
      fakeNow += 20_000;
      await session.live.reconcile();
      expect(session.state.uncorrelatedPrompts).toHaveLength(1);

      // Reader attaches with an empty snapshot -> idle clock starts now.
      currentAgent = fakeAgent({
        agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "lazy-expire-uuid" },
        agent_status: "idle",
        state_change_seq: 2,
        completion_seq: 1,
      });
      await session.live.reconcile();
      expect(session.state.reader).not.toBeNull();
      expect(session.state.uncorrelatedPrompts).toHaveLength(1);

      // After the idle grace window with a readable transcript, the unmatched prompt expires so a later
      // manual terminal message with the same text is NOT falsely claimed.
      fakeNow += 5_000;
      await session.live.reconcile();
      expect(session.state.uncorrelatedPrompts).toEqual([]);

      store.set([{ id: "u-manual", kind: "user", text: "echo later" }]);
      await session.live.reconcile();
      const userRows = events.flatMap((e) =>
        e.type === "timeline.item" && e.item.type === "user_message" ? [[e.item.text, e.item.clientMessageId] as const] : [],
      );
      expect(userRows).toEqual([["echo later", undefined]]);
    } finally {
      session.close();
    }
  });

  it("does not retain rejected or failed-uncertain prompts in uncorrelatedPrompts", async () => {
    const store = new FakeTranscript();
    let delivery: { type: "rejected"; message: string } | { type: "uncertain"; message: string } = {
      type: "rejected",
      message: "busy",
    };
    const adapter = {
      ...makeFakeAdapter(store),
      sessionRefTiming: "lazy" as const,
      submitPrompt: async () => delivery,
    };
    let currentAgent = fakeAgent({ agent_session: null, agent_status: "idle", state_change_seq: 1, completion_seq: 0 });
    const events: ProviderEvent[] = [];

    const session = new MuxHarnessSession("lazy-not-accepted", bindingOf(currentAgent, adapter), {
      adapter,
      listAgents: async () => [currentAgent],
      request: mockBackendRequest(async () => ({ type: "pane_process_info", process_info: {
        pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/fake",
        foreground_processes: [{ pid: 100, name: "fake" }],
      } })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });

    try {
      await session.open(config, "skip");

      // Rejected delivery must never be retained.
      await session.prompt({
        clientMessageId: "c-rejected",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "never sent" }] },
      });
      expect(session.state.uncorrelatedPrompts).toEqual([]);

      // Uncertain delivery in status mode that never starts a turn and fails on idle settle must never be retained.
      delivery = { type: "uncertain", message: "timed out" };
      await session.prompt({
        clientMessageId: "c-uncertain-failed",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "uncertain text" }] },
      });
      // Advance tracker past uncertain settle via bindingLoss/idle settle: simulate idle settle failing the reservation.
      await session.interrupt("req-cancel-uncertain");
      await session.live.reconcile();
      expect(session.state.pending).toBeNull();
      expect(session.state.uncorrelatedPrompts).toEqual([]);

      // A later manual terminal message with the same text stays uncorrelated.
      currentAgent = fakeAgent({
        agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "lazy-na-uuid" },
        agent_status: "idle",
        state_change_seq: 2,
        completion_seq: 1,
      });
      store.set([{ id: "u1", kind: "user", text: "uncertain text" }]);
      await session.live.reconcile();
      const userRows = events.flatMap((e) =>
        e.type === "timeline.item" && e.item.type === "user_message" ? [[e.item.text, e.item.clientMessageId] as const] : [],
      );
      expect(userRows).toEqual([["uncertain text", undefined]]);
    } finally {
      session.close();
    }
  });

  it("rpc overview summarizes kind:'id' transcripts via adapter sessionRoots, resolveSessionFile, foldTranscriptLines, and companionStatus", async () => {
    const dir = await mkdtemp(join(tmpdir(), "neutral-rpc-"));
    const fake = await FakeBackend.create();
    let stop: (() => void) | undefined;
    try {
      const file = join(dir, "id-session-99.jsonl");
      await writeFile(file, [
        JSON.stringify({ kind: "meta", at: "2026-11-12T10:00:00.000Z", modelName: "anthropic/custom-model" }),
        JSON.stringify({ kind: "reply", at: "2026-11-12T10:05:00.000Z" }),
      ].join("\n") + "\n");

      const customAdapter = {
        ...makeFakeAdapter(),
        sessionRoots: () => [dir],
        resolveSessionFile: (ref: { kind: "path" | "id"; value: string }) =>
          ref.kind === "id" ? join(dir, `${ref.value}.jsonl`) : ref.value,
        foldTranscriptLines: (prev: { sessionStartedAt: string | null; lastAssistantAt: string | null; lastUserAt: string | null; model: string | null; lastAssistantExcerpt: string | null; lastAssistantExcerptAt: string | null }, lines: Iterable<string>) => {
          const next = { ...prev };
          for (const raw of lines) {
            if (!raw.trim()) continue;
            const row = JSON.parse(raw) as { kind?: string; at?: string; modelName?: string };
            if (row.kind === "meta") {
              next.sessionStartedAt = row.at ?? next.sessionStartedAt;
              next.model = row.modelName ?? next.model;
            } else if (row.kind === "reply") {
              next.lastAssistantAt = row.at ?? next.lastAssistantAt;
            }
          }
          return next;
        },
        companionStatus: async () => ({ state: "current" as const, path: join(dir, "ext.ts") }),
      };

      fake.reply("workspace.list", { type: "workspace_list", workspaces: [{ workspace_id: "w1", number: 1, label: "proj", focused: true, agent_status: "idle" }] });
      fake.reply("tab.list", { type: "tab_list", tabs: [{ tab_id: "t1", workspace_id: "w1", number: 1, label: "one", focused: true, agent_status: "idle" }] });
      fake.reply("pane.list", { type: "pane_list", panes: [{ pane_id: "pane-1", terminal_id: "term-1", workspace_id: "w1", tab_id: "t1", focused: true, cwd: "/work", agent_status: "idle", revision: 1 }] });
      fake.reply("agent.list", { type: "agent_list", agents: [fakeAgent({
        agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "id-session-99" },
      })] });

      const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      stop = registerSocketRpcs({ handle: ((c: { name: string }, h: (i: unknown, x: unknown) => Promise<unknown>) => { handlers.set(c.name, h); }) as never }, {
        socketPath: fake.socketPath, readSettings: async () => ({ piEnabled: true }),
        connect: async () => ({ version: "0.9.3" }),
        harnesses: [customAdapter],
        paseoUsageGuard: async () => ({ configPath: join(dir, "config.json"), usageEnabled: false, safe: true, warning: null }),
      });

      const overview = muxOverviewRpc.output.parse(await handlers.get("mux.overview")!({}, {
        paseo: { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) } },
      }));
      expect(overview.companions).toEqual({ [FAKE_HARNESS_ID]: { state: "current", path: join(dir, "ext.ts") } });
      expect(overview.workspaces[0]!.tabs[0]!.agents[0]).toMatchObject({
        model: "anthropic/custom-model",
        sessionStartedAt: "2026-11-12T10:00:00.000Z",
        lastAssistantAt: "2026-11-12T10:05:00.000Z",
        cache: { provider: "anthropic", anchorAt: "2026-11-12T10:05:00.000Z" },
      });
    } finally {
      stop?.();
      await fake.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("emits a single degraded-input warning notice when adapter inspectInput reports degraded mode", async () => {
    const store = new FakeTranscript();
    store.set([{ id: "u1", kind: "user", text: "hi" }]);
    const adapter = {
      ...makeFakeAdapter(store),
      inspectInput: async ({ pid }: { pid: number }) => ({
        pid,
        instanceId: `backend:${pid}`,
        degraded: {
          title: "Fallback mode active",
          description: "Companion is absent; terminal drafts are not protected.",
        },
      }),
    };
    const agent = fakeAgent();
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("degraded-1", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async () => ({ type: "pane_process_info", process_info: {
        pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/fake",
        foreground_processes: [{ pid: 100, name: "fake" }],
      } })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    try {
      await session.open(config, "replay");
      await session.live.reconcile();
      const degradedNotices = events.filter(
        (event) => event.type === "session.notice" && event.notice.id === "degraded-input",
      );
      expect(degradedNotices).toHaveLength(1);
      expect(degradedNotices[0]).toMatchObject({
        type: "session.notice",
        notice: {
          id: "degraded-input",
          severity: "warning",
          title: "Fallback mode active",
          description: expect.stringMatching(/drafts are not protected/),
        },
      });
      for (const event of events) expect(() => ProviderEventSchema.parse(event)).not.toThrow();
    } finally {
      session.close();
    }
  });
});


