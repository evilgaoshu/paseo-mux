import { appendFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
});
