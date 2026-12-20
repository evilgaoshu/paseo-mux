import { appendFile, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProviderEventSchema } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { openPiTranscript } from "../server/harness/pi/transcript-reader.js";
import { mapPiBranchToProviderItems } from "../server/harness/pi/to-provider-items.js";
import { activePiBranch, observePiBranch, parsePiTranscript, piTitle } from "../server/harness/pi/transcript.js";
import { mockBackendRequest } from "./fake-backend.js";

const dirs: string[] = [];
async function sandbox() {
  const root = await realpath(new URL("../node_modules/", import.meta.url));
  const dir = await mkdtemp(join(root, "pi-transcript-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture(name: string) {
  return readFile(new URL(`./fixtures/pi/${name}.jsonl`, import.meta.url), "utf8");
}

async function replay(name: string, leaf?: string | null) {
  const transcript = parsePiTranscript((await fixture(name)).trimEnd().split("\n"))!;
  const branch = activePiBranch(transcript.entries, leaf)!;
  return { transcript, branch, ...mapPiBranchToProviderItems(branch, "test"), ...observePiBranch(branch) };
}

describe("Pi JSONL v3 replay", () => {
  it("validates headers separately and accepts only v3 with an absolute cwd", async () => {
    const line = (await fixture("header-only")).trimEnd();
    expect(parsePiTranscript([line])).toMatchObject({ header: { cwd: "/workspace/example" }, entries: [] });
    const header = JSON.parse(line);
    for (const replacement of [
      { version: undefined }, { version: 1 }, { version: 2 }, { version: 4 }, { type: "message" }, { id: "" },
      { timestamp: 7 }, { timestamp: "not a date" }, { cwd: "relative" }, { parentSession: {} },
    ]) expect(parsePiTranscript([JSON.stringify({ ...header, ...replacement })])).toBeUndefined();
    expect(parsePiTranscript(["not JSON", line])).toBeUndefined();
  });

  it("skips malformed rows, rejects broken chains and cycles, and rejects duplicate entry IDs", async () => {
    const [header, user, assistant] = (await fixture("plain-chat")).trimEnd().split("\n");
    expect(parsePiTranscript([header, "{", "[]", "null", user, assistant])?.entries).toHaveLength(2);
    const withParent = (line: string, parentId: string) => JSON.stringify({ ...JSON.parse(line), parentId });
    const cycle = parsePiTranscript([header, withParent(user, "00000002"), assistant])!;
    expect(activePiBranch(cycle.entries)).toBeUndefined();
    const missing = parsePiTranscript([header, withParent(assistant, "unknown")])!;
    expect(activePiBranch(missing.entries)).toBeUndefined();
    expect(parsePiTranscript([header, user, user])).toBeUndefined();
  });

  it("replays only the current branch and permits an explicit idle live-leaf move", async () => {
    expect((await replay("idle-tree")).items.map((row) => "text" in row && row.text)).toEqual([
      "Summarize the sample.\nKeep it short.", "Another angle.", "New branch.",
    ]);
    expect((await replay("idle-tree", "00000004")).items.map((row) => "text" in row && row.text)).toEqual([
      "Summarize the sample.\nKeep it short.", "Original answer.", "Original branch only.", "Old branch.",
    ]);
    expect((await replay("idle-tree", null)).items).toEqual([]);
  });

  it("maps parallel, repeated, pending and orphan tools to stable SDK rows", async () => {
    const replayed = await replay("thinking-tools");
    const tools = replayed.items.filter((row) => row.type === "tool_call");
    expect(tools.map((row) => [row.name, row.status, row.detail.type])).toEqual([
      ["bash", "failed", "shell"], ["read", "completed", "read"], ["edit", "completed", "edit"],
      ["write", "completed", "write"], ["customTool", "running", "unknown"],
      ["read", "completed", "unknown"], ["bash", "completed", "shell"],
    ]);
    expect(new Set(tools.map((row) => row.callId)).size).toBe(tools.length);
    expect(tools[0]).toMatchObject({ error: "command failed", detail: { command: "printf example", output: "command failed" } });
    expect(tools[1].detail).toMatchObject({ filePath: "example.txt", content: "line one", offset: 1, limit: 2 });
    expect(tools[2].detail).toMatchObject({ oldString: "old", newString: "new", unifiedDiff: "-old\n+new" });
    expect(tools[3].detail).toMatchObject({ filePath: "new.txt", content: "demo" });
    expect(tools[5].detail).toMatchObject({ output: "Orphan output." });
    expect(tools[6].detail).toMatchObject({ exitCode: 0, output: "example" });
    expect(replayed.timestamps[tools[0].id]).toBe("2026-01-01T09:00:04.000Z");
    const prior = mapPiBranchToProviderItems(replayed.branch.slice(0, 4), "test");
    expect(prior.items.find((row) => row.type === "tool_call")).toMatchObject({ id: tools[0].id, status: "running" });
    expect(replayed.items).toContainEqual(expect.objectContaining({ type: "reasoning", text: "Inspecting the sample." }));
    expect(JSON.stringify(replayed.items)).not.toContain("PRIVATE_");
    expect(replayed).toMatchObject({ model: "example/family/reasoner", thinkingLevel: "high", lastTurnEnd: "completed" });
  });

  it("uses the most recent unresolved repeated call without resurrecting resolved calls", async () => {
    const { branch } = await replay("thinking-tools");
    const onlyEditResult = mapPiBranchToProviderItems(branch.slice(0, 6), "test").items
      .filter((row) => row.type === "tool_call");
    expect(onlyEditResult.find((row) => row.name === "edit")?.status).toBe("completed");
    expect(onlyEditResult.find((row) => row.name === "bash")?.status).toBe("running");
  });

  it("renders only visible custom and summary markers, with no user-row reclassification", async () => {
    const { items, usage } = await replay("custom-control");
    expect(items.map((item) => item.type)).toEqual(["user_message", "notification", "compaction", "notification"]);
    expect(items[1]).toMatchObject({ message: "Visible extension note." });
    expect(items[2]).toMatchObject({ preTokens: 321 });
    expect(items[3]).toMatchObject({ message: "Branch summary\nA branch summary." });
    expect(JSON.stringify(items)).not.toContain("PRIVATE_");
    expect(usage).toEqual({ input: 30, output: 7, cacheRead: 9, cacheWrite: 0 });
    const image = (await replay("image-only")).items[0];
    expect(image).toMatchObject({ type: "user_message", text: "[Image attached]" });
    expect(JSON.stringify(image)).not.toContain("U0FNUExF");
  });

  it("tracks title updates and clearing, selected model, off, and cache warm separately", async () => {
    const { transcript } = await replay("title-clearing");
    expect(piTitle(transcript.entries.slice(0, 2))).toBe("First title");
    expect(piTitle(transcript.entries.slice(0, 3))).toBe("Revised title");
    expect(piTitle(transcript.entries)).toBeUndefined();
    expect(await replay("non-reasoning")).toMatchObject({ model: "example/plain-chat", thinkingLevel: null, lastTurnEnd: "completed" });
    expect((await replay("cache-usage")).usage).toEqual({
      input: 12, output: 2, cacheRead: 6, cacheWrite: 17, lastCacheWriteAt: "2026-01-01T09:00:03.000Z",
    });
  });

  it.each([
    ["abort-empty", "aborted", undefined],
    ["abort-partial-prefix", "aborted", "One useful detail…"],
    ["error-empty-prefix", "error", undefined],
  ])("retains terminal evidence for %s", async (name, terminal, prefix) => {
    const replayed = await replay(name);
    expect(replayed).toMatchObject({ lastTurnEnd: terminal, lastTurnEndId: "00000002", turnState: "idle" });
    expect(replayed.items.find((item) => item.type === "assistant_message")?.text).toBe(prefix);
  });

  it("keeps toolUse, pending and deferred open and clears evidence for a later user turn", async () => {
    const { branch, items, ...facts } = await replay("pending-deferred");
    expect(facts).toMatchObject({ turnState: "working", lastTurnEnd: undefined });
    expect(observePiBranch(branch.slice(0, 2))).toMatchObject({ turnState: "working", lastTurnEndId: undefined });
    const tools = (await replay("thinking-tools")).branch;
    expect(observePiBranch(tools.slice(0, -1))).toMatchObject({ turnState: "working", lastTurnEnd: undefined });
    const tree = (await replay("idle-tree", "00000004")).branch;
    expect(observePiBranch(tree.slice(0, -1))).toMatchObject({ turnState: "working", lastTurnEndId: undefined });
    expect(JSON.stringify(items)).not.toContain("PRIVATE_DEFERRED");
  });

  it("normalizes entry timestamps with message epoch fallback", async () => {
    const [header, user] = (await fixture("plain-chat")).trimEnd().split("\n");
    const raw = JSON.parse(user);
    const offset = parsePiTranscript([header, JSON.stringify({ ...raw, timestamp: "2026-01-01T04:00:01-05:00" })])!;
    const fallback = parsePiTranscript([header, JSON.stringify({ ...raw, timestamp: "bad" })])!;
    expect(offset.entries[0].timestamp).toBe("2026-01-01T09:00:01.000Z");
    expect(fallback.entries[0].timestamp).toBe(offset.entries[0].timestamp);
  });
});

describe("Pi transcript reader", () => {
  it("observes first persistence, torn rows, append and rotation without stale rows", async () => {
    const dir = await sandbox();
    const path = join(dir, "new", "session.jsonl");
    const locator = await piAdapter.resolveTranscript({ kind: "path", value: path }, { cwd: dir });
    expect(locator).not.toBeNull();
    const reader = piAdapter.openTranscript(locator!);
    const listener = vi.fn();
    const unsubscribe = reader.subscribe(listener);
    try {
      expect(await reader.snapshot()).toMatchObject({ items: [], turnState: "idle" });
      await mkdir(join(dir, "new"));
      const [header, user, assistant] = (await fixture("plain-chat")).trimEnd().split("\n");
      await writeFile(path, `${header}\n`);
      expect(await reader.snapshot()).toMatchObject({ items: [], turnState: "idle" });
      await appendFile(path, `{ malformed }\n${user}\n${assistant.slice(0, -5)}`);
      const torn = await reader.snapshot();
      expect(torn.items.map((row) => row.type)).toEqual(["user_message"]);
      expect(torn.lastTurnEnd).toBeUndefined();
      await appendFile(path, `${assistant.slice(-5)}\n`);
      const completed = await reader.snapshot();
      expect(completed.lastTurnEnd).toBe("completed");
      expect(completed.extendsPrevious(torn)).toBe(true);
      const replacement = join(dir, "new", "replacement.jsonl");
      await writeFile(replacement, (await fixture("plain-chat")).replace("The sample is ready.", "Changed after rotation."));
      await rename(replacement, path);
      const rotated = await reader.snapshot();
      expect(rotated.extendsPrevious(completed)).toBe(false);
      expect(rotated.items[1]).toMatchObject({ text: "Changed after rotation." });
      await writeFile(path, (await fixture("plain-chat")).replace("The sample is ready.", "Changed again in place."));
      expect((await reader.snapshot()).extendsPrevious(rotated)).toBe(false);
      await writeFile(path, '{"type":"unrelated"}\n');
      expect(await reader.snapshot()).toMatchObject({ items: [], turnState: "unknown" });
    } finally {
      unsubscribe();
      reader.close();
    }
  });

  it("notifies subscribers when the observed file is first written", async () => {
    const dir = await sandbox();
    const path = join(dir, "watched.jsonl");
    const reader = openPiTranscript({ path, nativeSessionKey: path });
    const listener = vi.fn();
    const unsubscribe = reader.subscribe(listener);
    try {
      await writeFile(path, await fixture("plain-chat"));
      // macOS FSEvents starts asynchronously and can miss a write made right after watch(); the 2s stat poll is the
      // backstop, so allow for it.
      await vi.waitFor(() => expect(listener).toHaveBeenCalled(), { timeout: 5_000 });
      expect((await reader.snapshot()).lastTurnEnd).toBe("completed");
    } finally {
      unsubscribe();
      reader.close();
    }
  });

  it("applies idle live-leaf changes without appending or exposing stale rows", async () => {
    const dir = await sandbox();
    const path = join(dir, "tree.jsonl");
    await writeFile(path, await fixture("idle-tree"));
    let leaf: string | undefined;
    const reader = openPiTranscript({ path, nativeSessionKey: path }, { liveLeaf: () => leaf });
    try {
      const before = await reader.snapshot();
      leaf = "00000004";
      const after = await reader.snapshot();
      expect(after.chainHead).toBe(leaf);
      expect(after.extendsPrevious(before)).toBe(false);
      expect(after.items.at(-1)).toMatchObject({ text: "Old branch." });
    } finally {
      reader.close();
    }
  });

  it("keeps file-global session_info title across /tree leaf switches and clears on empty name (matching Pi getSessionName)", async () => {
    const dir = await sandbox();
    const path = join(dir, "tree-title.jsonl");
    const base = (await fixture("idle-tree")).trimEnd();
    await writeFile(path, `${base}\n`);
    let leaf: string | null | undefined = "00000006"; // branch A (latest persisted entry)
    const reader = openPiTranscript({ path, nativeSessionKey: path }, { liveLeaf: () => leaf });
    try {
      const initial = await reader.snapshot();
      expect(initial.title).toBeUndefined();

      // Rename the session while on branch A (appends a `session_info` entry parented to branch A's leaf).
      const renameA = JSON.stringify({
        type: "session_info",
        id: "00000007",
        parentId: "00000006",
        timestamp: "2026-01-01T09:00:07.000Z",
        name: "Renamed on branch A",
      });
      await appendFile(path, `${renameA}\n`);
      leaf = "00000007";
      expect((await reader.snapshot()).title).toBe("Renamed on branch A");

      // Switch via /tree to sibling branch B ("00000004") and to empty root leaf (null):
      // Pi's `SessionManager.getSessionName()` is file-global, so the title stays "Renamed on branch A".
      leaf = "00000004";
      const onBranchB = await reader.snapshot();
      expect(onBranchB.chainHead).toBe("00000004");
      expect(onBranchB.title).toBe("Renamed on branch A");

      leaf = null;
      const onEmptyLeaf = await reader.snapshot();
      expect(onEmptyLeaf.chainIds).toEqual([]);
      expect(onEmptyLeaf.title).toBe("Renamed on branch A");

      // Explicit empty-name `session_info` clears the file-global title across branches.
      const clearTitle = JSON.stringify({
        type: "session_info",
        id: "00000008",
        parentId: "00000004",
        timestamp: "2026-01-01T09:00:08.000Z",
        name: "",
      });
      await appendFile(path, `${clearTitle}\n`);
      leaf = "00000007";
      expect((await reader.snapshot()).title).toBeUndefined();
    } finally {
      reader.close();
    }
  });

  it("caches pane live-leaf probes across rapid snapshots within the TTL", async () => {
    const dir = await sandbox();
    const path = join(dir, "cached.jsonl");
    await writeFile(path, await fixture("plain-chat"));
    const request = vi.fn(async () => ({
      type: "pane_process_info",
      process_info: { pane_id: "pane-1", foreground_process_group_id: 1234, foreground_processes: [{ pid: 1234, name: "zsh" }] },
    }));
    const controller = new AbortController();
    const reader = piAdapter.openTranscript({
      path,
      nativeSessionKey: path,
      ref: { kind: "path", value: path },
      pane: { terminalId: "term-1", paneId: () => "pane-1", signal: controller.signal, request: mockBackendRequest(request) },
    });
    try {
      await reader.snapshot();
      await reader.snapshot();
      await Promise.all([reader.snapshot(), reader.snapshot()]);
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      reader.close();
    }
  });

  it("maps built-in grep and find tool calls across running, success, no-matches, truncated, failed, missing-args, oversized, and incremental parity", async () => {
    const header = JSON.stringify({
      type: "session",
      version: 3,
      id: "pi-search-sess",
      timestamp: "2026-12-19T07:06:37.000Z",
      cwd: "/repo",
    });
    const user = JSON.stringify({
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: "2026-12-19T07:06:37.100Z",
      message: { role: "user", content: [{ type: "text", text: "Search repo" }] },
    });
    const assistantCalls = JSON.stringify({
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-12-19T07:06:38.000Z",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [
          { type: "toolCall", id: "c-grep-ok", name: "grep", arguments: { pattern: "alpha_needle_123", context: 1 } },
          { type: "toolCall", id: "c-grep-limit", name: "grep", arguments: { pattern: "alpha_needle_123", limit: 1 } },
          { type: "toolCall", id: "c-grep-trunc", name: "grep", arguments: { pattern: "wide" } },
          { type: "toolCall", id: "c-grep-lines", name: "grep", arguments: { pattern: "longline" } },
          { type: "toolCall", id: "c-grep-none", name: "grep", arguments: { pattern: "does_not_exist_999" } },
          { type: "toolCall", id: "c-grep-err", name: "grep", arguments: { pattern: "[unclosed" } },
          { type: "toolCall", id: "c-grep-blank", name: "grep", arguments: { pattern: "   " } },
          { type: "toolCall", id: "c-find-ok", name: "find", arguments: { pattern: "*.ts" } },
          { type: "toolCall", id: "c-find-limit", name: "find", arguments: { pattern: "*.ts", limit: 1 } },
          { type: "toolCall", id: "c-find-trunc", name: "find", arguments: { pattern: "*" } },
          { type: "toolCall", id: "c-find-none", name: "find", arguments: { pattern: "*.rs" } },
          { type: "toolCall", id: "c-find-err", name: "find", arguments: { pattern: "*.ts", path: "missing_dir" } },
          { type: "toolCall", id: "c-find-missing", name: "find", arguments: {} },
          { type: "toolCall", id: "c-find-huge", name: "find", arguments: { pattern: "Q".repeat(9_000) } },
          { type: "toolCall", id: "c-grep-huge", name: "grep", arguments: { pattern: "huge" } },
        ],
      },
    });

    const resultLines = [
      JSON.stringify({
        type: "message",
        id: "r1",
        parentId: "a1",
        timestamp: "2026-12-19T07:06:39.000Z",
        message: {
          role: "toolResult",
          toolCallId: "c-grep-ok",
          toolName: "grep",
          content: [{ type: "text", text: "src/beta.ts-1- const x = 1;\nsrc/beta.ts:2: // alpha_needle_123" }],
          isError: false,
          durationMs: 463,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "r2",
        parentId: "r1",
        timestamp: "2026-12-19T07:06:39.100Z",
        message: {
          role: "toolResult",
          toolCallId: "c-grep-limit",
          toolName: "grep",
          content: [{ type: "text", text: "src/beta.ts:2: // alpha_needle_123\n\n[1 matches limit reached.]" }],
          details: { matchLimitReached: 1 },
          isError: false,
          durationMs: 0,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "r3",
        parentId: "r2",
        timestamp: "2026-12-19T07:06:39.200Z",
        message: {
          role: "toolResult",
          toolCallId: "c-grep-trunc",
          toolName: "grep",
          content: [{ type: "text", text: "a.ts:1: hit" }],
          details: { truncation: { truncated: true } },
          isError: false,
          durationMs: -5,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "r4",
        parentId: "r3",
        timestamp: "2026-12-19T07:06:39.300Z",
        message: {
          role: "toolResult",
          toolCallId: "c-grep-lines",
          toolName: "grep",
          content: [{ type: "text", text: "a.ts:1: truncated..." }],
          details: { linesTruncated: true },
          isError: false,
          durationMs: "bad",
        },
      }),
      JSON.stringify({
        type: "message",
        id: "r5",
        parentId: "r4",
        timestamp: "2026-12-19T07:06:39.400Z",
        message: {
          role: "toolResult",
          toolCallId: "c-grep-none",
          toolName: "grep",
          content: [{ type: "text", text: "No matches found" }],
          isError: false,
          durationMs: 461,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "r6",
        parentId: "r5",
        timestamp: "2026-12-19T07:06:39.500Z",
        message: {
          role: "toolResult",
          toolCallId: "c-grep-err",
          toolName: "grep",
          content: [{ type: "text", text: "rg: regex parse error" }],
          details: {},
          isError: true,
          durationMs: 457,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "r7",
        parentId: "r6",
        timestamp: "2026-12-19T07:06:39.600Z",
        message: {
          role: "toolResult",
          toolCallId: "c-grep-blank",
          toolName: "grep",
          content: [{ type: "text", text: "ignored" }],
          isError: false,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "r8",
        parentId: "r7",
        timestamp: "2026-12-19T07:06:39.700Z",
        message: {
          role: "toolResult",
          toolCallId: "c-find-ok",
          toolName: "find",
          content: [{ type: "text", text: "src/alpha.ts\nsrc/beta.ts" }],
          isError: false,
          durationMs: 62,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "r9",
        parentId: "r8",
        timestamp: "2026-12-19T07:06:39.800Z",
        message: {
          role: "toolResult",
          toolCallId: "c-find-limit",
          toolName: "find",
          content: [{ type: "text", text: "src/alpha.ts\n\n[1 results limit reached. Use limit=2 for more, or refine pattern]" }],
          details: { resultLimitReached: 1 },
          isError: false,
          durationMs: 62,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "r10",
        parentId: "r9",
        timestamp: "2026-12-19T07:06:39.850Z",
        message: {
          role: "toolResult",
          toolCallId: "c-find-trunc",
          toolName: "find",
          content: [{ type: "text", text: "a.ts\nb.ts\n\n[50KB limit reached]" }],
          details: { truncation: { truncated: true } },
          isError: false,
          durationMs: 70,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "r11",
        parentId: "r10",
        timestamp: "2026-12-19T07:06:39.900Z",
        message: {
          role: "toolResult",
          toolCallId: "c-find-none",
          toolName: "find",
          content: [{ type: "text", text: "No files found matching pattern" }],
          isError: false,
          durationMs: 63,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "r12",
        parentId: "r11",
        timestamp: "2026-12-19T07:06:39.950Z",
        message: {
          role: "toolResult",
          toolCallId: "c-find-err",
          toolName: "find",
          content: [{ type: "text", text: "[fd error]: Search path 'missing_dir' is not a directory." }],
          details: {},
          isError: true,
          durationMs: 58,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "r13",
        parentId: "r12",
        timestamp: "2026-12-19T07:06:40.000Z",
        message: {
          role: "toolResult",
          toolCallId: "c-find-missing",
          toolName: "find",
          content: [{ type: "text", text: "src/a.ts" }],
          isError: false,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "r14",
        parentId: "r13",
        timestamp: "2026-12-19T07:06:40.050Z",
        message: {
          role: "toolResult",
          toolCallId: "c-find-huge",
          toolName: "find",
          content: [{ type: "text", text: Array.from({ length: 250 }, (_, i) => `dir-${i}/${"x".repeat(2_200)}.ts`).join("\n") }],
          isError: false,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "r15",
        parentId: "r14",
        timestamp: "2026-12-19T07:06:40.100Z",
        message: {
          role: "toolResult",
          toolCallId: "c-grep-huge",
          toolName: "grep",
          content: [{ type: "text", text: "M".repeat(9_500) }],
          isError: false,
        },
      }),
    ];

    // 1. Running state (before toolResult entries arrive)
    const dir = await sandbox();
    const path = join(dir, "search.jsonl");
    await writeFile(path, `${header}\n${user}\n${assistantCalls}\n`);
    const reader = openPiTranscript({ path, nativeSessionKey: "search-sess" });
    try {
      const runningSnap = await reader.snapshot();
      for (const item of runningSnap.items) {
        expect(() => ProviderEventSchema.parse({ type: "timeline.item", sessionId: "test-session", item })).not.toThrow();
      }
      const runningTools = runningSnap.items.filter((i) => i.type === "tool_call");
      expect(runningTools).toHaveLength(15);
      expect(runningTools[0]).toEqual({
        type: "tool_call",
        id: 'pi:search-sess:["a1","tool",0]',
        callId: 'pi:search-sess:["a1","tool",0]',
        name: "grep",
        status: "running",
        error: null,
        detail: { type: "search", toolName: "grep", query: "alpha_needle_123", mode: "content" },
      });
      expect(runningTools[6]).toMatchObject({ status: "running", detail: { type: "unknown" } });
      expect(runningTools[7]).toEqual({
        type: "tool_call",
        id: 'pi:search-sess:["a1","tool",7]',
        callId: 'pi:search-sess:["a1","tool",7]',
        name: "find",
        status: "running",
        error: null,
        detail: { type: "search", toolName: "glob", query: "*.ts" },
      });
      expect(runningTools[12]).toMatchObject({ status: "running", detail: { type: "unknown" } });

      // 2. Append results incrementally in two chunks, verifying parity with full parse at the end.
      await appendFile(path, `${resultLines.slice(0, 7).join("\n")}\n`);
      const midSnap = await reader.snapshot();
      expect(midSnap.extendsPrevious(runningSnap)).toBe(true);

      await appendFile(path, `${resultLines.slice(7).join("\n")}\n`);
      const incFinal = await reader.snapshot();
      expect(incFinal.extendsPrevious(midSnap)).toBe(true);
      for (const item of incFinal.items) {
        expect(() => ProviderEventSchema.parse({ type: "timeline.item", sessionId: "test-session", item })).not.toThrow();
      }

      // Full from-scratch parse must be deeply identical to incremental fold.
      const fullTranscript = parsePiTranscript([header, user, assistantCalls, ...resultLines])!;
      const fullBranch = activePiBranch(fullTranscript.entries)!;
      const fullMapped = mapPiBranchToProviderItems(fullBranch, "pi:search-sess");
      expect(incFinal.items).toEqual(fullMapped.items);
      expect(incFinal.timestamps).toEqual(fullMapped.timestamps);

      const tools = incFinal.items.filter((i) => i.type === "tool_call");
      // Item IDs unchanged from running -> completed.
      expect(tools.map((t) => t.id)).toEqual(runningTools.map((t) => t.id));

      // grep ok: content + durationMs, no fabricated numMatches/numFiles, no truncated.
      expect(tools[0]).toEqual({
        type: "tool_call",
        id: runningTools[0]!.id,
        callId: runningTools[0]!.callId,
        name: "grep",
        status: "completed",
        error: null,
        detail: {
          type: "search",
          toolName: "grep",
          query: "alpha_needle_123",
          mode: "content",
          content: "src/beta.ts-1- const x = 1;\nsrc/beta.ts:2: // alpha_needle_123",
          durationMs: 463,
        },
      });
      // grep matchLimitReached -> truncated: true, durationMs: 0 preserved.
      expect(tools[1]!.detail).toEqual({
        type: "search",
        toolName: "grep",
        query: "alpha_needle_123",
        mode: "content",
        content: "src/beta.ts:2: // alpha_needle_123\n\n[1 matches limit reached.]",
        durationMs: 0,
        truncated: true,
      });
      // grep truncation.truncated === true (negative durationMs omitted).
      expect(tools[2]!.detail).toEqual({
        type: "search",
        toolName: "grep",
        query: "wide",
        mode: "content",
        content: "a.ts:1: hit",
        truncated: true,
      });
      // grep linesTruncated === true (non-number durationMs omitted).
      expect(tools[3]!.detail).toEqual({
        type: "search",
        toolName: "grep",
        query: "longline",
        mode: "content",
        content: "a.ts:1: truncated...",
        truncated: true,
      });
      // grep no matches: content kept, numMatches/numFiles omitted.
      expect(tools[4]!.detail).toEqual({
        type: "search",
        toolName: "grep",
        query: "does_not_exist_999",
        mode: "content",
        content: "No matches found",
        durationMs: 461,
      });
      // grep failed: error on item, NO content on detail!
      expect(tools[5]).toEqual({
        type: "tool_call",
        id: runningTools[5]!.id,
        callId: runningTools[5]!.callId,
        name: "grep",
        status: "failed",
        error: "rg: regex parse error",
        detail: {
          type: "search",
          toolName: "grep",
          query: "[unclosed",
          mode: "content",
          durationMs: 457,
        },
      });
      // grep blank pattern -> unknown.
      expect(tools[6]!.detail.type).toBe("unknown");

      // find ok: filePaths, content unset, numFiles omitted, durationMs preserved.
      expect(tools[7]).toEqual({
        type: "tool_call",
        id: runningTools[7]!.id,
        callId: runningTools[7]!.callId,
        name: "find",
        status: "completed",
        error: null,
        detail: {
          type: "search",
          toolName: "glob",
          query: "*.ts",
          filePaths: ["src/alpha.ts", "src/beta.ts"],
          durationMs: 62,
        },
      });
      // find resultLimitReached -> truncated: true + notice stripped.
      expect(tools[8]!.detail).toEqual({
        type: "search",
        toolName: "glob",
        query: "*.ts",
        filePaths: ["src/alpha.ts"],
        durationMs: 62,
        truncated: true,
      });
      // find truncation.truncated === true -> truncated: true + notice stripped.
      expect(tools[9]!.detail).toEqual({
        type: "search",
        toolName: "glob",
        query: "*",
        filePaths: ["a.ts", "b.ts"],
        durationMs: 70,
        truncated: true,
      });
      // find no matches -> filePaths: [], numFiles omitted.
      expect(tools[10]!.detail).toEqual({
        type: "search",
        toolName: "glob",
        query: "*.rs",
        filePaths: [],
        durationMs: 63,
      });
      // find failed -> error on item, NO filePaths on detail!
      expect(tools[11]).toEqual({
        type: "tool_call",
        id: runningTools[11]!.id,
        callId: runningTools[11]!.callId,
        name: "find",
        status: "failed",
        error: "[fd error]: Search path 'missing_dir' is not a directory.",
        detail: {
          type: "search",
          toolName: "glob",
          query: "*.ts",
          durationMs: 58,
        },
      });
      // find missing pattern -> unknown.
      expect(tools[12]!.detail.type).toBe("unknown");

      // find oversized: query <= 8192, filePaths <= 200, per-path <= 2048, numFiles omitted, truncated omitted.
      const hugeFind = tools[13]!.detail;
      expect(hugeFind.type).toBe("search");
      if (hugeFind.type !== "search") throw new Error("expected search");
      expect(hugeFind.query.length).toBe(8_192);
      expect(hugeFind.filePaths).toHaveLength(200);
      expect(hugeFind.filePaths![0]!.length).toBe(2_048);
      expect(hugeFind.numFiles).toBeUndefined();
      expect(hugeFind.truncated).toBeUndefined();

      // grep oversized: content <= 8192.
      const hugeGrep = tools[14]!.detail;
      expect(hugeGrep.type).toBe("search");
      if (hugeGrep.type !== "search") throw new Error("expected search");
      expect(hugeGrep.content!.length).toBe(8_192);
    } finally {
      reader.close();
    }
  });

  it("does not mark Pi grep/find as truncated when matchLimitReached/resultLimitReached is 0 or empty string", () => {
    const header = JSON.stringify({
      type: "session",
      version: 3,
      id: "limit-zero-sess",
      timestamp: "2026-12-19T07:10:00.000Z",
      cwd: "/repo",
    });
    const lines = [
      header,
      JSON.stringify({
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-19T07:10:00.100Z",
        message: { role: "user", content: [{ type: "text", text: "Search" }] },
      }),
      JSON.stringify({
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-19T07:10:01.000Z",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "toolCall", id: "g-zero", name: "grep", arguments: { pattern: "foo" } },
            { type: "toolCall", id: "g-empty", name: "grep", arguments: { pattern: "bar" } },
            { type: "toolCall", id: "f-zero", name: "find", arguments: { pattern: "*.ts" } },
            { type: "toolCall", id: "f-empty", name: "find", arguments: { pattern: "*.md" } },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "r1",
        parentId: "a1",
        timestamp: "2026-12-19T07:10:02.000Z",
        message: { role: "toolResult", toolCallId: "g-zero", toolName: "grep", content: [{ type: "text", text: "a.ts:1: foo" }], details: { matchLimitReached: 0 }, isError: false },
      }),
      JSON.stringify({
        type: "message",
        id: "r2",
        parentId: "r1",
        timestamp: "2026-12-19T07:10:02.100Z",
        message: { role: "toolResult", toolCallId: "g-empty", toolName: "grep", content: [{ type: "text", text: "b.ts:1: bar" }], details: { matchLimitReached: "" }, isError: false },
      }),
      JSON.stringify({
        type: "message",
        id: "r3",
        parentId: "r2",
        timestamp: "2026-12-19T07:10:02.200Z",
        message: { role: "toolResult", toolCallId: "f-zero", toolName: "find", content: [{ type: "text", text: "src/a.ts" }], details: { resultLimitReached: 0 }, isError: false },
      }),
      JSON.stringify({
        type: "message",
        id: "r4",
        parentId: "r3",
        timestamp: "2026-12-19T07:10:02.300Z",
        message: { role: "toolResult", toolCallId: "f-empty", toolName: "find", content: [{ type: "text", text: "README.md" }], details: { resultLimitReached: "" }, isError: false },
      }),
    ];

    const parsed = parsePiTranscript(lines)!;
    const branch = activePiBranch(parsed.entries)!;
    const { items } = mapPiBranchToProviderItems(branch, "pi:limit-zero");
    for (const item of items) {
      expect(() => ProviderEventSchema.parse({ type: "timeline.item", sessionId: "test-session", item })).not.toThrow();
    }
    const tools = items.filter((i) => i.type === "tool_call");
    expect(tools).toHaveLength(4);
    for (const tool of tools) {
      expect(tool.detail.type).toBe("search");
      if (tool.detail.type === "search") {
        expect(tool.detail.truncated).toBeUndefined();
      }
    }
  });

  it("retries cleanly on concurrent truncation short_read instead of returning an unknown empty snapshot, and rejects with EAGAIN if short_read persists", async () => {
    const dir = await sandbox();
    const path = join(dir, "pi-short-read.jsonl");
    const initial = await fixture("plain-chat");
    await writeFile(path, initial);
    const reader = openPiTranscript({ path, nativeSessionKey: path });
    try {
      const s1 = await reader.snapshot();
      expect(s1.items.length).toBeGreaterThan(0);

      const extraUser = JSON.stringify({
        type: "message",
        id: "u-after-short-read",
        parentId: s1.chainHead,
        timestamp: "2026-10-01T00:05:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "after rewrite" }] },
      });

      const probe = await open(path, "r");
      const proto = Object.getPrototypeOf(probe) as {
        read: (buffer: Buffer, offset?: number, length?: number, position?: number | null) => Promise<{ bytesRead: number; buffer: Buffer }>;
      };
      await probe.close();

      // 1. Inject a single transient short_read (bytesRead === 0) while rewriting the file with an appended user turn.
      let injected = false;
      const origRead = proto.read;
      const readSpy = vi.spyOn(proto, "read").mockImplementation(async function (this: unknown, buffer, offset, length, position) {
        if (!injected) {
          injected = true;
          await writeFile(path, `${initial.trimEnd()}\n${extraUser}\n`);
          return { bytesRead: 0, buffer };
        }
        return origRead.call(this, buffer, offset, length, position);
      });
      try {
        const s2 = await reader.snapshot();
        expect(injected).toBe(true);
        expect(s2.extendsPrevious(s1)).toBe(true);
        expect(s2.chainHead).toBe("u-after-short-read");
      } finally {
        readSpy.mockRestore();
      }

      // 2. Persistent short_read across all retries rejects with EAGAIN instead of returning an unknown empty snapshot.
      const alwaysShort = vi.spyOn(proto, "read").mockImplementation(async (buffer) => ({ bytesRead: 0, buffer }));
      try {
        await expect(reader.snapshot()).rejects.toMatchObject({ code: "EAGAIN" });
      } finally {
        alwaysShort.mockRestore();
      }
    } finally {
      reader.close();
    }
  });
});
