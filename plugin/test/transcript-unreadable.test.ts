import { appendFile, mkdir, mkdtemp, realpath, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { AgentInfo } from "../server/backend/protocol.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { bindingOf } from "../server/binding.js";
import { MuxHarnessSession } from "../server/session.js";
import { openJsonlTranscript, parseJsonlRecords, type IncrementalJsonlParser } from "../server/harness/jsonl-tail.js";
import { DEFAULT_MAX_LINE_BYTES } from "../server/file-tail.js";
import { openPiTranscript } from "../server/harness/pi/transcript-reader.js";
import { MAX_PI_TRANSCRIPT_BYTES } from "../server/harness/pi/session-path.js";
import { mockBackendRequest } from "./fake-backend.js";
import { makeFakeAdapter } from "./fake-harness.js";

const sessionConfig: ProviderSessionConfig = {
  cwd: "/work",
  env: { PASEO_AGENT_ID: "agent-unreadable-1" },
  mcpServers: {},
  settings: {},
  persist: true,
};

const sessions: MuxHarnessSession[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function sandbox(): Promise<string> {
  // Resolve the temp root: macOS `/var` is a symlink to `/private/var`, and a symlinked ancestor makes a transcript "unsafe".
  const dir = await mkdtemp(join(await realpath(tmpdir()), "mux-unreadable-"));
  dirs.push(dir);
  return dir;
}

function parseSimpleJsonl(lines: readonly string[], ctx: { updatedAt?: string }) {
  const records = parseJsonlRecords(lines);
  const items = records.map((rec) => ({
    id: `t:${rec.value.id}`,
    type: rec.value.role === "user" ? ("user_message" as const) : ("assistant_message" as const),
    text: String(rec.value.text ?? ""),
  }));
  const chainIds = records.map((rec) => String(rec.value.id));
  const last = records.at(-1);
  return {
    items,
    timestamps: {},
    updatedAt: ctx.updatedAt,
    chainHead: chainIds.at(-1) ?? null,
    chainIds,
    turnState: last?.value.role === "user" ? ("working" as const) : ("idle" as const),
    lastTurnEnd: last?.value.role === "assistant" ? ("completed" as const) : undefined,
    lastTurnEndId: last?.value.role === "assistant" ? String(last.value.id) : undefined,
  };
}

const line = (id: string, role: "user" | "assistant", text: string) => `${JSON.stringify({ id, role, text })}\n`;
const HISTORY = line("u1", "user", "hello") + line("a1", "assistant", "world");
/** Small caps so a test can push the transcript past them with a few bytes. */
const CAPS = { maxBytes: 512, maxLineBytes: 256, maxLines: 6 };

function makeAgent(): AgentInfo {
  return {
    terminal_id: "term-unreadable-1",
    pane_id: "pane-unreadable-1",
    agent: "fake",
    name: "unreadable-demo",
    agent_status: "idle",
    agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: "unreadable-session-1" },
    workspace_id: "w1",
    tab_id: "t1",
    focused: true,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 0,
    completion_seq: null,
    cwd: "/work",
    revision: 0,
  };
}

function createIncrementalSimpleJsonl(): IncrementalJsonlParser<{
  items: ReturnType<typeof parseSimpleJsonl>["items"];
  chainIds: string[];
  lastRole?: string;
  lastId?: string;
}> {
  return {
    createState: () => ({ items: [], chainIds: [] }),
    fold(state, batch, startLineIndex) {
      for (const rec of parseJsonlRecords(batch, startLineIndex)) {
        const id = String(rec.value.id);
        state.items.push({
          id: `t:${id}`,
          type: rec.value.role === "user" ? "user_message" : "assistant_message",
          text: String(rec.value.text ?? ""),
        });
        state.chainIds.push(id);
        state.lastRole = String(rec.value.role ?? "");
        state.lastId = id;
      }
    },
    chainGeneration: () => 0,
    toSnapshot(state, { updatedAt }) {
      return {
        items: [...state.items],
        timestamps: {},
        updatedAt,
        chainHead: state.chainIds.at(-1) ?? null,
        chainIds: [...state.chainIds],
        turnState: state.lastRole === "user" ? "working" : "idle",
        lastTurnEnd: state.lastRole === "assistant" ? "completed" : undefined,
        lastTurnEndId: state.lastRole === "assistant" ? state.lastId : undefined,
      };
    },
  };
}

async function openSession(file: string, options: { incremental?: boolean; maxLineBytes?: number } = {}) {
  const base = makeFakeAdapter();
  const adapter: HarnessAdapter = {
    ...base,
    resolveTranscript: async () => ({ path: file, nativeSessionKey: "unreadable-session-1" }),
    openTranscript: (locator) =>
      options.incremental
        ? openJsonlTranscript({
            path: locator.path,
            incremental: createIncrementalSimpleJsonl(),
            pollMs: 60_000,
            ...(options.maxLineBytes !== undefined ? { maxLineBytes: options.maxLineBytes } : {}),
          })
        : openJsonlTranscript({ path: locator.path, parseSnapshot: parseSimpleJsonl, pollMs: 60_000, ...CAPS }),
  };
  const agent = makeAgent();
  const events: ProviderEvent[] = [];
  const prompts: unknown[] = [];
  const session = new MuxHarnessSession("unreadable-s1", bindingOf(agent, adapter), {
    adapter,
    listAgents: vi.fn(async () => [agent]),
    request: mockBackendRequest(async (method, params) => {
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: agent.pane_id,
            foreground_process_group_id: 100,
            tty: "/dev/pts/unreadable",
            foreground_processes: [{ pid: 100, name: "fake" }],
          },
        };
      }
      if (method === "agent.prompt") prompts.push(params);
      return { type: "agent_prompted", agent };
    }),
    subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
    emit: (event) => events.push(event),
  });
  sessions.push(session);
  await session.open(sessionConfig, "skip");
  await session.live.reconcile();
  return { session, events, prompts };
}

const noticeTitles = (events: ProviderEvent[]) =>
  events.flatMap((event) => (event.type === "session.notice" ? [event.notice.title] : []));

describe("jsonl transcript reader marks unreadable files (#154)", () => {
  it("tags byte, line-length, line-count and symlink failures, and clears the tag once readable again", async () => {
    const dir = await sandbox();
    const file = join(dir, "t.jsonl");
    await writeFile(file, HISTORY);
    const reader = openJsonlTranscript({ path: file, parseSnapshot: parseSimpleJsonl, pollMs: 60_000, ...CAPS });
    try {
      expect((await reader.snapshot()).unreadable).toBeUndefined();

      await writeFile(file, line("u1", "user", "x".repeat(300)));
      expect(await reader.snapshot()).toMatchObject({ unreadable: "oversized", turnState: "unknown", items: [] });

      await writeFile(file, Array.from({ length: 10 }, (_, i) => line(`m${i}`, "user", "ok")).join(""));
      expect((await reader.snapshot()).unreadable).toBe("oversized");

      await writeFile(file, line("big", "user", "y".repeat(200)) + line("big2", "user", "y".repeat(200)) + line("big3", "user", "y".repeat(200)));
      expect((await reader.snapshot()).unreadable).toBe("oversized");

      const target = join(dir, "target.jsonl");
      await writeFile(target, HISTORY);
      await rm(file);
      await symlink(target, file);
      expect((await reader.snapshot()).unreadable).toBe("unsafe");

      await rm(file);
      await writeFile(file, HISTORY);
      expect((await reader.snapshot()).unreadable).toBeUndefined();
    } finally {
      reader.close();
    }
  });
});

describe("Pi transcript reader marks unreadable files (#154)", () => {
  const header = `${JSON.stringify({ type: "session", version: 3, id: "pi-1", timestamp: "2026-10-01T00:00:00.000Z", cwd: "/work" })}\n`;

  it("tags a transcript past the byte cap as oversized", async () => {
    const dir = await sandbox();
    const path = join(dir, "big.jsonl");
    await writeFile(path, header);
    await truncate(path, MAX_PI_TRANSCRIPT_BYTES + 1);
    const reader = openPiTranscript({ path, nativeSessionKey: path });
    try {
      expect(await reader.snapshot()).toMatchObject({ unreadable: "oversized", turnState: "unknown", items: [] });
    } finally {
      reader.close();
    }
  });

  it("tags a transcript under a symlinked directory as unsafe", async () => {
    const dir = await sandbox();
    const real = join(dir, "real");
    await mkdir(real);
    await writeFile(join(real, "s.jsonl"), header);
    await symlink(real, join(dir, "link"));
    const path = join(dir, "link", "s.jsonl");
    const reader = openPiTranscript({ path, nativeSessionKey: path });
    try {
      expect((await reader.snapshot()).unreadable).toBe("unsafe");
    } finally {
      reader.close();
    }
  });
});

describe("LiveSession reports an unreadable transcript accurately (#154)", () => {
  it("freezes a session with history as too large, not as a branched conversation", async () => {
    const dir = await sandbox();
    const file = join(dir, "session.jsonl");
    await writeFile(file, HISTORY);
    const { session, events } = await openSession(file);
    expect(session.state.outcome).toBe("active");
    expect(session.state.snapshot?.chainIds.length).toBe(2);

    await appendFile(file, line("u2", "user", "z".repeat(300)));
    await session.live.reconcile();

    expect(session.state.outcome).toBe("readonly");
    const titles = noticeTitles(events);
    expect(titles).toContainEqual(expect.stringContaining("too large for Mux to follow"));
    expect(titles).not.toContain("The native conversation branched");
  });

  it("still freezes a real branch as branched", async () => {
    const dir = await sandbox();
    const file = join(dir, "session.jsonl");
    await writeFile(file, HISTORY);
    const { session, events } = await openSession(file);
    expect(session.state.outcome).toBe("active");

    const replacement = join(dir, "replacement.jsonl");
    await writeFile(replacement, line("u1", "user", "hello") + line("a2", "assistant", "other") + line("u2", "user", "next"));
    await rename(replacement, file);
    await session.live.reconcile();

    expect(session.state.outcome).toBe("readonly");
    expect(noticeTitles(events)).toContain("The native conversation branched");
  });

  it("refuses a prompt against an unreadable transcript with the real reason", async () => {
    const dir = await sandbox();
    const file = join(dir, "session.jsonl");
    await writeFile(file, line("u1", "user", "x".repeat(300)));
    const { session, events, prompts } = await openSession(file);
    expect(session.state.outcome).toBe("active");
    expect(session.state.snapshot?.unreadable).toBe("oversized");

    await session.prompt({
      clientMessageId: "cm-unreadable",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "hi" }] },
    });
    expect(prompts).toEqual([]);
    expect(events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "cm-unreadable")).toMatchObject({
      result: { type: "failed", error: { message: expect.stringContaining("too large for Mux to follow") } },
    });
  });

  it("freezes an incremental session on a single over-long line (> DEFAULT_MAX_LINE_BYTES) as too large, never branched", async () => {
    const dir = await sandbox();
    const file = join(dir, "session-incremental.jsonl");
    await writeFile(file, HISTORY);
    const { session, events } = await openSession(file, { incremental: true });
    expect(session.state.outcome).toBe("active");
    expect(session.state.snapshot?.chainIds).toEqual(["u1", "a1"]);

    // Append a single line exceeding the default 4 MiB maxLineBytes cap (without any maxBytes/maxLines cap set).
    await appendFile(file, line("u2", "user", "z".repeat(DEFAULT_MAX_LINE_BYTES + 1)));
    await session.live.reconcile();

    expect(session.state.outcome).toBe("readonly");
    // Session preserves the last readable history snapshot while freezing with the oversized notice.
    expect(session.state.snapshot?.chainIds).toEqual(["u1", "a1"]);
    const titles = noticeTitles(events);
    expect(titles).toContainEqual(expect.stringContaining("too large for Mux to follow"));
    expect(titles).not.toContain("The native conversation branched");
  });

  it("recovers without freezing when a concurrent O_TRUNC + write rewrite briefly exposes an empty or partial prefix, and still freezes on a settled truncation", async () => {
    const dir = await sandbox();
    const file = join(dir, "session-rewrite.jsonl");
    await writeFile(file, HISTORY);
    const { session, events } = await openSession(file, { incremental: true });
    expect(session.state.outcome).toBe("active");
    expect(session.state.snapshot?.chainIds).toEqual(["u1", "a1"]);

    // Submit a second identical user prompt, then simulate reading in the exact O_TRUNC -> write window:
    // truncate to 0 bytes before reconcile starts, and complete the full 4-line rewrite 5ms later.
    await session.prompt({
      clientMessageId: "cm-rewrite-2",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "hello" }] },
    });
    await session.live.drain();
    await truncate(file, 0);
    const rewriteTimer = setTimeout(() => {
      void writeFile(file, HISTORY + line("u2", "user", "hello") + line("a2", "assistant", "world"));
    }, 5);
    try {
      await session.live.reconcile();
    } finally {
      clearTimeout(rewriteTimer);
    }

    expect(session.state.outcome).toBe("active");
    expect(noticeTitles(events)).not.toContain("The native conversation branched");
    const emittedUsers = events.flatMap((e) =>
      e.type === "timeline.item" && e.item.type === "user_message" ? [[e.item.id, e.item.text, e.item.clientMessageId] as const] : [],
    );
    expect(emittedUsers).toContainEqual(["t:u2", "hello", "cm-rewrite-2"]);

    // A settled truncation (file stays truncated with no follow-up rewrite) MUST still freeze as branched.
    await truncate(file, 0);
    await session.live.reconcile();
    expect(session.state.outcome).toBe("readonly");
    expect(noticeTitles(events)).toContain("The native conversation branched");
  });
});
