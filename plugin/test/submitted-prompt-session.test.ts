import { afterEach, describe, expect, it } from "vitest";
import type { ProviderEvent, ProviderPrompt } from "@getpaseo/plugin/server/provider";
import type { AgentInfo, AgentStatus } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { claudeAdapter, openClaudeTranscript, parseClaudeSnapshot } from "../server/harness/claude/adapter.js";
import type { HarnessAdapter, PromptDelivery } from "../server/harness/types.js";
import { PendingSteerStore } from "../server/pending-steers.js";
import { MuxHarnessSession } from "../server/session.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeFakeAdapter } from "./fake-harness.js";
import { mockBackendRequest } from "./fake-backend.js";

/**
 * Sessions over Claude Code transcript rows (synthetic text): a prompt that Claude Code recorded with its paste wrapper
 * must be linked to the Paseo message that sent it, and a message somebody else typed must not.
 */
const config = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PASTE = "Please review this log:\n\n  step 1: ok\n  step 2: failed\n\nWhat went wrong?";
const wrap = (body: string, id = "6d15") => `<pasted_content id="${id}">\n${body}\n</pasted_content id="${id}">\n`;

const agentOf = (): AgentInfo => ({ terminal_id: "terminal", pane_id: "pane", agent: "fake", name: "demo", agent_status: "idle",
  agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: "fake-session-1" },
  workspace_id: "w", tab_id: "t", focused: true, screen_detection_skipped: false, state_labels: {}, tokens: {},
  launch_pending: false, interactive_ready: true, state_change_seq: 0, completion_seq: null, cwd: "/work", revision: 0 });

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function setup() {
  const agent = agentOf();
  const lines: string[] = [];
  let delivery: PromptDelivery = { type: "accepted" };
  let last: string | null = null;
  const row = (uuid: string, value: Record<string, unknown>) => {
    lines.push(JSON.stringify({ uuid, parentUuid: last, timestamp: "2026-10-01T10:00:00.000Z", ...value }));
    last = uuid;
  };
  const user = (uuid: string, content: unknown) => row(uuid, { type: "user", message: { role: "user", content } });
  /** `prompt` is a string, or content blocks when the message carries images. */
  const queued = (uuid: string, prompt: unknown) => row(uuid, { type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", prompt } });
  const answer = (uuid: string, text: string) => row(uuid, { type: "assistant", message: { id: `m-${uuid}`, role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" } });
  user("u0", "earlier");
  answer("a0", "ready");
  const adapter: HarnessAdapter = {
    ...makeFakeAdapter(),
    supportsSteer: true,
    imagePasteMode: "bracketed-each",
    unwrapRecordedPrompt: claudeAdapter.unwrapRecordedPrompt,
    openTranscript: () => ({
      snapshot: async () => ({ ...parseClaudeSnapshot(lines, "claude:s"), extendsPrevious: () => true }),
      subscribe: () => () => {},
      close: () => {},
    }),
    submitPrompt: async () => delivery,
  };
  const events: ProviderEvent[] = [];
  const pendingSteers = new PendingSteerStore();
  const session = new MuxHarnessSession("s", bindingOf(agent, adapter), {
    adapter, listAgents: async () => [structuredClone(agent)], imagePasteSettleMs: 0, pendingSteers,
    request: mockBackendRequest(async (method) => method === "pane.process_info"
      ? { type: "pane_process_info", process_info: { pane_id: "pane", foreground_process_group_id: 100, tty: "/dev/pts/fake", foreground_processes: [{ pid: 100, name: "fake" }] } }
      // An image-only prompt is submitted with a screen read and a guarded Enter.
      : method === "pane.read" ? { type: "pane_read", read: { pane_id: "pane", text: "" } } : { type: "ok", mode: "atomic" }),
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => events.push(event),
  });
  cleanups.push(() => session.close());
  await session.open({ ...config, env: { PASEO_AGENT_ID: "agent" } }, "skip");
  await session.live.reconcile();
  return {
    session, user, queued, answer,
    /** What the **Queued** pill lists. */
    queuedTexts: () => pendingSteers.get("agent").items.map((item) => item.text),
    setStatus: (status: AgentStatus) => { agent.agent_status = status; agent.state_change_seq++; },
    setDelivery: (next: PromptDelivery) => { delivery = next; },
    send: (id: string, text: string, options: { delivery?: "auto" | "steer"; images?: number } = {}) => {
      const prompt: ProviderPrompt = { clientMessageId: id, delivery: options.delivery ?? "auto", input: { type: "message", content: [
        ...Array.from({ length: options.images ?? 0 }, () => ({ type: "image" as const, data: TINY_PNG, mimeType: "image/png" })),
        { type: "text", text },
      ] } };
      return session.prompt(prompt);
    },
    /** `[displayed text, clientMessageId]` of every user row emitted live. */
    rows: () => events.flatMap((e) => e.type === "timeline.item" && e.item.type === "user_message" ? [[e.item.text, e.item.clientMessageId] as const] : []),
    turns: () => events.flatMap((e) => e.type === "session.turn" ? [e.state] : []),
  };
}

/** Images pasted by a test are saved under a temporary state directory. */
async function useTempStateDir() {
  const stateDir = await mkdtemp(join(tmpdir(), "paseo-submitted-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = stateDir;
  cleanups.push(async () => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
    await rm(stateDir, { recursive: true, force: true });
  });
}

const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "" } };

describe("wrapped prompts in a session", () => {
  it("links a prompt recorded inside a paste wrapper to its clientMessageId, and shows the row as recorded", async () => {
    const s = await setup();
    await s.send("p1", PASTE);
    s.setStatus("working");
    s.user("u1", wrap(PASTE));
    await s.session.live.reconcile();
    expect(s.rows()).toEqual([[wrap(PASTE), "p1"]]);
    expect(Object.values(s.session.state.binding.submittedMessages)).toEqual(["p1"]);
    s.answer("a1", "done");
    s.setStatus("idle");
    await s.session.live.reconcile();
    expect(s.turns()).toEqual(["started", "completed"]);
  });

  it("links a wrapped prompt whose displayed row is cut at the display limit, and not one that differs only past the cut", async () => {
    const long = `start\n${"synthetic line of text\n".repeat(3_000)}end`;
    const s = await setup();
    await s.send("p1", long);
    s.setStatus("working");
    s.user("u1", wrap(`${long} of another message`));
    s.user("u2", wrap(long));
    await s.session.live.reconcile();
    expect(s.rows().map(([text, id]) => [text.length, id])).toEqual([[32_768, undefined], [32_768, "p1"]]);
  });

  it("links a wrapped steer, both as a user row and as a queued command", async () => {
    const s = await setup();
    await s.send("p1", "start");
    s.setStatus("working");
    s.user("u1", "start");
    await s.session.live.reconcile();
    await s.send("steer-1", PASTE, { delivery: "steer" });
    await s.send("steer-2", `${PASTE} (2)`, { delivery: "steer" });
    expect(s.session.state.pendingSteers).toHaveLength(2);
    s.queued("q1", wrap(PASTE));
    s.user("u2", wrap(`${PASTE} (2)`, "7e26"));
    await s.session.live.reconcile();
    expect(s.session.state.pendingSteers).toEqual([]);
    expect(s.rows().map(([, id]) => id)).toEqual(["p1", "steer-1", "steer-2"]);
  });

  it("links a steer that repeats the running prompt apart from a trailing newline the CLI trims", async () => {
    const s = await setup();
    await s.send("p1", "go on");
    s.setStatus("working");
    s.user("u1", "go on");
    await s.session.live.reconcile();
    await s.send("steer-1", "go on\n", { delivery: "steer" });
    s.user("u2", "go on");
    await s.session.live.reconcile();
    expect(s.rows()).toEqual([["go on", "p1"], ["go on", "steer-1"]]);
  });

  it.each([
    ["a message with an image", "look at this", 1, "[Image #1] look at this"],
    ["a message with several images", "compare these", 2, "[Image #1] [Image #2] compare these"],
    ["an image without text", "", 1, "[Image #1]"],
  ])("takes %s off the queue once Claude Code absorbs it into the running turn", async (_name, text, images, recorded) => {
    await useTempStateDir();
    const s = await setup();
    await s.send("p1", "start");
    s.setStatus("working");
    s.user("u1", "start");
    await s.session.live.reconcile();
    await s.send("steer-1", text, { delivery: "steer", images });
    expect(s.queuedTexts()).toHaveLength(1);
    s.queued("q1", [{ type: "text", text: recorded }, ...Array.from({ length: images }, () => image)]);
    await s.session.live.reconcile();
    expect(s.session.state.pendingSteers).toEqual([]);
    expect(s.queuedTexts()).toEqual([]);
    expect(s.rows()).toEqual([["start", "p1"], [recorded, "steer-1"]]);
    expect(s.turns()).toEqual(["started"]);
  });

  it("links a prompt recorded after the chips of the images pasted with it", async () => {
    await useTempStateDir();
    const s = await setup();
    await s.send("p1", "compare these", { images: 2 });
    s.setStatus("working");
    s.user("u1", [{ type: "text", text: "[Image #1] compare these" }, image]);
    s.user("u2", [{ type: "text", text: "[Image #1] [Image #2] compare these" }, image, image]);
    await s.session.live.reconcile();
    expect(s.rows().map(([, id]) => id)).toEqual([undefined, "p1"]);
    await s.send("steer-1", "and this one", { delivery: "steer", images: 1 });
    s.user("u3", [{ type: "text", text: "[Image #3] and this one" }, image]);
    await s.session.live.reconcile();
    expect(s.rows().map(([, id]) => id)).toEqual([undefined, "p1", "steer-1"]);
  });

  it("accepts an uncertain delivery once the wrapped prompt is recorded", async () => {
    const s = await setup();
    s.setDelivery({ type: "uncertain", message: "timed out" });
    await s.send("p1", PASTE);
    expect(s.session.state.tracker.isUncertain).toBe(true);
    s.setStatus("working");
    s.user("u1", wrap(PASTE));
    await s.session.live.reconcile();
    expect(s.session.state.tracker.isUncertain).toBe(false);
    expect(s.session.state.pending?.clientMessageId).toBe("p1");
    expect(s.turns()).toEqual(["started"]);
    expect(s.rows()).toEqual([[wrap(PASTE), "p1"]]);
    s.answer("a1", "done");
    s.setStatus("idle");
    await s.session.live.reconcile();
    expect(s.turns()).toEqual(["started", "completed"]);
  });

  it.each([
    ["accepted", { type: "accepted" }],
    ["uncertain", { type: "uncertain", message: "timed out" }],
  ] as const)("links an %s prompt whose own paste tags Claude Code escaped in the record", async (_name, delivery) => {
    const sent = `summary\n${wrap("older paste", "7e26")}now fix it`;
    const recorded = wrap(sent.replace("<pasted", "<\\pasted").replace("</pasted", "<\\/pasted"));
    const s = await setup();
    s.setDelivery(delivery);
    await s.send("p1", sent);
    s.setStatus("working");
    s.user("u1", recorded);
    await s.session.live.reconcile();
    expect(s.rows()).toEqual([[recorded, "p1"]]);
    expect(s.session.state.tracker.isUncertain).toBe(false);
    expect(s.turns()).toEqual(["started"]);
  });

  it.each([
    ["a different wrapped message", wrap("Please review this other log")],
    ["our text inside mismatched tags", `<pasted_content id="6d15">\n${PASTE}\n</pasted_content id="7e26">`],
    ["our text after an image we did not send", `[Image #1] ${PASTE}`],
  ])("treats %s as foreign while a delivery is uncertain", async (_name, recorded) => {
    const s = await setup();
    s.setDelivery({ type: "uncertain", message: "timed out" });
    await s.send("p1", PASTE);
    s.user("u1", recorded);
    await s.session.live.reconcile();
    expect(s.turns()).toEqual(["started", "failed", "started"]);
    expect(s.session.state.pending).toBeNull();
    expect(s.rows()).toEqual([[recorded, undefined]]);
  });

  it("does not link a wrapped row that was there before the prompt was sent", async () => {
    const s = await setup();
    s.user("u1", wrap(PASTE));
    s.answer("a1", "done");
    await s.session.live.reconcile();
    await s.send("p1", PASTE);
    await s.session.live.reconcile();
    expect(s.session.state.binding.submittedMessages).toEqual({});
  });
});

it("the incremental Claude reader reports the uncut text of a long user row", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-uncut-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "session.jsonl");
  const long = "synthetic ".repeat(4_000);
  const line = (uuid: string, content: string) => `${JSON.stringify({ type: "user", uuid, message: { role: "user", content } })}\n`;
  await writeFile(path, line("u1", "short") + line("u2", long));
  const reader = openClaudeTranscript({ path, nativeSessionKey: "s" });
  cleanups.push(() => reader.close());
  const snapshot = await reader.snapshot();
  expect(snapshot.items.map((item) => item.type === "user_message" ? item.text.length : 0)).toEqual([5, 32_768]);
  expect(snapshot.uncutUserText).toEqual({ [snapshot.items[1]!.id]: long });
});
