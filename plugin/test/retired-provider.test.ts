import { afterEach, expect, it } from "vitest";
import type { ProviderConnection, ProviderEvent, ProviderInput, ProviderPersistence } from "@getpaseo/plugin/server/provider";
import { createRetiredProvider } from "../server/retired-provider.js";

const DELAY_MS = 20;
/** What Mux 0.6 saved for a Generic chat. */
const saved: ProviderPersistence = {
  version: 1,
  data: { harness: "generic", terminalId: "tmux:%1", agentName: null, sessionRef: null, cwd: "/work", submittedMessages: {} },
};
const config = { cwd: "/work", env: { PASEO_AGENT_ID: "agent-1" }, mcpServers: {}, settings: {}, persist: true };
const connections: ProviderConnection[] = [];
afterEach(async () => { for (const connection of connections.splice(0)) await connection.close(); });

async function connect() {
  const connection = await createRetiredProvider({ noticeDelayMs: DELAY_MS }).connect({
    versions: [1], capabilities: ["prompt.message", "session.persistence"], host: { name: "Paseo", version: "0.20.3" },
  } as never);
  connections.push(connection);
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  const send = async (input: unknown) => { await connection.send(input as ProviderInput); await Promise.resolve(); };
  return { events, send };
}
const open = (persistence?: ProviderPersistence, env = config.env) =>
  ({ type: "session.open", requestId: "open", sessionId: "s1", history: "replay", config: { ...config, env }, ...(persistence ? { persistence } : {}) });
const settle = () => new Promise((resolve) => setTimeout(resolve, DELAY_MS * 4));

it("is always available, so Paseo opens old chats without a backend", async () => {
  const provider = createRetiredProvider();
  expect(provider.id).toBe("mux-generic");
  expect(await provider.status!({} as never)).toEqual({ available: true });
});

it("reopens an old chat, says once that it is read-only, and stays silent on later opens", async () => {
  const first = await connect();
  await first.send(open(saved));
  // Paseo drops notices sent while an existing chat opens, so the notice must come later.
  expect(first.events.map((event) => event.type)).toEqual(["session.opened", "session.ready"]);
  await settle();
  const [notice, persisted] = first.events.slice(2);
  expect(notice).toMatchObject({ type: "session.notice", sessionId: "s1", notice: { severity: "warning", title: "This chat is read-only" } });
  expect(notice?.type === "session.notice" && notice.notice.description).toContain("Terminal");
  expect(persisted).toMatchObject({ type: "session.persistence", persistence: { version: 1, data: { terminalId: "tmux:%1", retiredNotice: true } } });

  const second = await connect();
  await second.send(open(persisted?.type === "session.persistence" ? persisted.persistence! : undefined));
  await settle();
  expect(second.events.map((event) => event.type)).toEqual(["session.opened", "session.ready"]);
});

it("refuses every prompt as not written and has no turn to stop", async () => {
  const { events, send } = await connect();
  await send(open(saved));
  await send({ type: "session.prompt", sessionId: "s1", prompt: { clientMessageId: "m1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "ls" }] } } });
  await send({ type: "session.interrupt", requestId: "stop", sessionId: "s1" });
  expect(events.slice(2)).toMatchObject([
    { type: "session.prompt_result", clientMessageId: "m1", result: { type: "failed", error: { code: "not_written" } } },
    { type: "request.completed", requestId: "stop" },
  ]);
});

it("cannot create a chat, and sends no notice after the chat closes", async () => {
  const { events, send } = await connect();
  await send(open());
  expect(events).toMatchObject([{ type: "request.failed", requestId: "open" }]);
  await send(open(saved));
  await send({ type: "session.close", requestId: "close", sessionId: "s1" });
  await settle();
  expect(events.map((event) => event.type)).toEqual(["request.failed", "session.opened", "session.ready", "session.closed", "request.completed"]);
});
