import { randomUUID } from "node:crypto";
import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Binding } from "../server/binding.js";
import { MuxHarnessSession } from "../server/session.js";
import { CONFIG_ANNOUNCE_DELAY_MS } from "../server/session-types.js";
import { closeResumeSessions, CWD, gate, OLD, prompt, sessions, World } from "./support/resume-world.js";

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => {
  closeResumeSessions();
  vi.useRealTimers();
});

/** Notices sent after `session.ready`: on a reopened chat Paseo keeps only these. */
const afterReady = (world: World) => {
  const ready = world.events.findIndex((event) => event.type === "session.ready");
  return world.events.slice(ready + 1).flatMap((event) => (event.type === "session.notice" ? [event.notice.title] : []));
};
const later = () => vi.advanceTimersByTimeAsync(CONFIG_ANNOUNCE_DELAY_MS * 3);
const otherSession = () => {
  const world = new World();
  world.agents = [world.agent(OLD, "old-pane", randomUUID())];
  return world;
};

/** As `otherSession`, but provably the same process, with the chat's own session open nowhere: the chat can be resumed. */
const movedOn = () => {
  const world = otherSession();
  world.processId = async (pid) => `instance-${pid}`;
  return world;
};

describe("the reason a reopened chat is read-only", () => {
  it.each([
    ["frozen", otherSession, "The native session changed"],
    ["waiting to be resumed", () => new World(), "Fake is not running"],
    ["waiting to be resumed while its pane runs another conversation", movedOn, "Fake moved to another conversation"],
  ])("is sent again once Paseo listens to a chat that is %s", async (_name, make, title) => {
    const world = make();
    await world.reopen();
    expect(afterReady(world)).toEqual([]);
    await later();
    expect(afterReady(world)).toEqual([title]);
  });

  it.each([
    ["created", "skip", {}],
    ["bound", "replay-live", {}],
    ["imported", "replay", { occupant: undefined, importTitled: undefined }],
  ] as const)("is not repeated for a chat that was just %s: Paseo keeps what it said while opening", async (_name, history, binding: Partial<Binding>) => {
    const world = otherSession();
    const session = new MuxHarnessSession("s", world.binding(binding), world.deps());
    sessions.push(session);
    const config: ProviderSessionConfig = { cwd: CWD, env: {}, mcpServers: {}, settings: {}, persist: true };
    await session.open(config, history, "open");
    expect(world.notices().map((notice) => notice.title)).toEqual(["The native session changed"]);
    await later();
    expect(afterReady(world)).toEqual([]);
  });

  it.each([
    ["is sent again", false, ["Input is limited"]],
    ["is dropped once the chat froze", true, ["Gone"]],
  ])("a warning from the reopen of a connected chat %s", async (_name, freeze, titles) => {
    const world = new World();
    world.agents = [world.agent(OLD, "old-pane", world.ref)];
    world.adapter.inspectInput = async ({ pid }) =>
      ({ pid, instanceId: `instance-${pid}`, degraded: { title: "Input is limited", description: "Why." } });
    const session = await world.reopen();
    if (freeze) session.freeze("Gone", "The agent is gone.");
    await later();
    expect(afterReady(world)).toEqual(titles);
  });

  it("is not sent, and leaves no timer, once the chat is closed", async () => {
    const world = otherSession();
    const session = await world.reopen();
    session.close();
    expect(vi.getTimerCount()).toBe(0);
    await later();
    expect(afterReady(world)).toEqual([]);
  });

  it("no longer offers to resume once a message was sent, also while the resume still runs", async () => {
    const world = new World();
    const started = gate();
    world.startGate = started.promise;
    const session = await world.reopen();
    const sent = session.prompt(prompt("m1"));
    await later();
    expect(session.resume.busy).toBe(true);
    expect(afterReady(world)).toEqual([]);
    started.release();
    await sent;
    expect(afterReady(world)).toEqual(["Fake resumed in a new pane"]);
  });
});
