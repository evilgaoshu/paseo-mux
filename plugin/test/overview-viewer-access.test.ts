/**
 * `mux.overview.subscribe` with viewers of different access: since Paseo 0.23.0 each subscription's `context.paseo`
 * lists only what that account may see, so no viewer may receive anything built from another's list.
 */
import type { PluginNotificationSendInput, PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentInfoSchema, PaneInfoSchema, type AgentStatus } from "../server/backend/protocol.js";
import { persistenceOf } from "../server/binding.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { OVERVIEW_LISTING_ABANDON_MS, OVERVIEW_LISTING_DEADLINE_MS } from "../server/rpc-overview-sub.js";
import { registerManagementRpcs, type ManagementDeps } from "../server/rpc.js";
import { muxOverviewSub, type MuxOverview } from "../shared/rpc.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, makeFakeAdapter } from "./fake-harness.js";

/** Chat `a` is in the project both accounts can open, chat `b` in the one only the full account can. */
const chat = (name: "a" | "b", requiresAttention = false) => ({
  agent: {
    id: `chat-${name}`, provider: `mux-${FAKE_HARNESS_ID}`, title: `Title of ${name}`, status: "idle", archivedAt: null,
    cwd: `/work/${name}`, updatedAt: "2026-12-12T10:00:00.000Z", requiresAttention,
    persistence: {
      sessionId: "",
      metadata: {
        pluginProviderPersistence: persistenceOf({
          harness: FAKE_HARNESS_ID, terminalId: `tmux:%${name}`, agentName: name,
          sessionRef: { kind: "id", value: `sess-${name}` }, cwd: `/work/${name}`, submittedMessages: {}, decisions: [],
        }),
      },
    },
  },
});

const ids = (name: string) => ({ terminal_id: `tmux:%${name}`, pane_id: `tmux:%${name}`, workspace_id: "tmux:$1", tab_id: "tmux:@1" });

function createRig() {
  const status: Record<string, AgentStatus> = { a: "idle", b: "idle" };
  let builds = 0;
  const reloads: string[] = [];
  const notifications: PluginNotificationSendInput[] = [];
  const handlers = new Map<string, (input: unknown, context: unknown) => unknown>();
  const dirtyListeners = new Set<() => void>();
  let archive: (agentId: string) => void = () => {};

  const stop = registerManagementRpcs(
    { handle: ((contract: { name: string }, fn: never) => { handlers.set(contract.name, fn); }) as PluginServerContext["handle"] },
    {
      readSettings: async () => ({ piEnabled: true, backendMode: "tmux", notificationsEnabled: true }),
      backend: {
        connect: async () => ({ version: "1" }),
        request: mockBackendRequest((method, params) => {
          if (method === "workspace.list") {
            builds += 1;
            return { type: "workspace_list", workspaces: [{ workspace_id: "tmux:$1", number: 1, label: "w", focused: true, agent_status: "idle" }] };
          }
          if (method === "tab.list") return { type: "tab_list", tabs: [{ tab_id: "tmux:@1", workspace_id: "tmux:$1", number: 1, label: "t", focused: true, agent_status: "idle" }] };
          if (method === "pane.list") {
            return { type: "pane_list", panes: ["a", "b"].map((name) => PaneInfoSchema.parse({ ...ids(name), focused: false, agent_status: status[name], revision: 1 })) };
          }
          if (method === "agent.list") {
            return {
              type: "agent_list",
              agents: ["a", "b"].map((name) => AgentInfoSchema.parse({
                ...ids(name), name, agent: FAKE_HARNESS_ID, agent_status: status[name], focused: false, revision: 1,
                agent_session: { source: "test", agent: FAKE_HARNESS_ID, kind: "id", value: `sess-${name}` },
                cwd: `/work/${name}`, foreground_cwd: `/work/${name}`, state_change_seq: 1, completion_seq: 0,
              })),
            };
          }
          if (method === "pane.process_info") {
            const paneId = String((params as { pane_id?: string }).pane_id);
            return { type: "pane_process_info", process_info: { pane_id: paneId, foreground_process_group_id: 100, foreground_processes: [{ pid: 100, name: "fake" }] } };
          }
          return {};
        }),
      },
      harnesses: [makeFakeAdapter()],
      openSessions: new OpenSessions(),
      paseoUsageGuard: async () => ({ configPath: "/none", usageEnabled: false, safe: true, warning: null }),
      companionStatus: async () => ({ state: "current" }),
      // No real file or process reads: fake timers do not wait for them.
      findTmux: async () => null,
      sessionRoots: () => [],
      readProcessInstanceId: async (pid: number) => `${pid}@start`,
      notifications: {
        send: async (input: PluginNotificationSendInput) => {
          notifications.push(input);
          return { status: "sent" as const, notificationId: "n" };
        },
      },
      longLivedPaseo: () => ({ agents: { ref: (id: string) => ({ reload: async () => { reloads.push(id); } }) } }),
      subscribeAgentArchived: (listener) => {
        archive = listener;
        return () => {};
      },
      subscribeOverviewDirty: (listener) => {
        dirtyListeners.add(listener);
        return () => { dirtyListeners.delete(listener); };
      },
    } satisfies ManagementDeps,
  );

  /** A subscription with its own `paseo`, listing `chats` until the test replaces `list`. */
  const viewer = (chats: ReturnType<typeof chat>[], permissions = ["workspace.read"]) => {
    const controller = new AbortController();
    const pushed: MuxOverview[] = [];
    const self = {
      pushed,
      list: vi.fn(async (): Promise<unknown> => ({ entries: chats, pageInfo: { hasMore: false, nextCursor: null } })),
      setChats(next: ReturnType<typeof chat>[]) {
        chats = next;
      },
      leave: () => controller.abort(),
      /** The chat bound to each pane in the last push. */
      seen: () => pushed.at(-1)?.workspaces[0]?.tabs[0]?.agents.map((agent) => agent.paseoAgentId),
      row: (name: string) => pushed.at(-1)?.workspaces[0]?.tabs[0]?.agents.find((agent) => agent.terminalId === `tmux:%${name}`),
    };
    void handlers.get(muxOverviewSub.name)!({}, {
      paseo: { agents: { list: () => self.list() } },
      account: { permissions },
      push: async (snapshot: MuxOverview) => { pushed.push(muxOverviewSub.event.parse(snapshot)); },
      signal: controller.signal,
    });
    return self;
  };

  const settle = async (ms = 500) => {
    await vi.advanceTimersByTimeAsync(ms);
  };
  return {
    stop,
    viewer,
    settle,
    reloads,
    notifications,
    get builds() { return builds; },
    archive: (agentId: string) => archive(agentId),
    async change(next: Partial<Record<string, AgentStatus>> = {}) {
      Object.assign(status, next);
      for (const listener of [...dirtyListeners]) listener();
      await settle();
    },
  };
}

const full = () => [chat("a"), chat("b")];
const limited = () => [chat("a")];
const leaked = (pushed: MuxOverview[]) => /chat-b|Title of b/.test(JSON.stringify(pushed));

describe("mux.overview.subscribe: viewers with different access", () => {
  let rig: ReturnType<typeof createRig>;
  const start = () => {
    vi.useFakeTimers();
    rig = createRig();
    return rig;
  };
  afterEach(() => {
    rig.stop();
    vi.useRealTimers();
  });

  it.each(["limited", "full"])("sends each only its own chats, %s subscribing first", async (first) => {
    start();
    const earlier = rig.viewer(first === "limited" ? limited() : full());
    const later = rig.viewer(first === "limited" ? full() : limited());
    const [small, big] = first === "limited" ? [earlier, later] : [later, earlier];
    await rig.settle();
    await rig.change({ a: "working", b: "working" });

    expect(small.seen()).toEqual(["chat-a", null]);
    expect(big.seen()).toEqual(["chat-a", "chat-b"]);
    big.leave();
    await rig.change({ b: "idle" });
    expect(small.row("b")?.status).toBe("idle");
    expect(leaked(small.pushed)).toBe(false);
  });

  it("builds once for viewers who see the same chats", async () => {
    start();
    const one = rig.viewer(full());
    const two = rig.viewer(full().reverse());
    await rig.settle();
    expect(rig.builds).toBe(1);
    expect(one.pushed).toEqual(two.pushed);
    await rig.change({ a: "working" });
    expect(rig.builds).toBe(2);
    expect(two.pushed).toHaveLength(2);
  });

  it("keeps unseen dots and notifications tied to every viewer's chats, not the last one built", async () => {
    start();
    const big = rig.viewer([chat("a"), chat("b", true)]);
    rig.viewer(limited());
    await rig.settle();
    await rig.change({ b: "working" });
    await rig.change({ b: "idle" });
    expect(big.row("b")?.finishedUnseen).toBe(true);
    // Paseo's attention mark going away means the chat was seen, which only a remembered `true` can tell.
    big.setChats([chat("a"), chat("b", false)]);
    await rig.change();
    expect(big.row("b")?.finishedUnseen).toBe(false);
    await rig.change({ b: "blocked" });
    expect(rig.notifications.at(-1)?.data).toMatchObject({ terminalId: "tmux:%b", agentId: "chat-b" });
  });

  it("reconnects only chats that a viewer who may reload them listed itself, once per cooldown", async () => {
    start();
    rig.viewer(full());
    rig.viewer(limited(), ["workspace.write"]);
    await rig.settle();
    expect(rig.reloads).toEqual(["chat-a"]);
    rig.viewer(full(), ["workspace.write"]);
    await rig.settle();
    await rig.change();
    expect(rig.reloads).toEqual(["chat-a", "chat-b"]);
  });

  it("serves the others while one list hangs or fails, and the late viewer once its own list arrives", async () => {
    start();
    const broken = rig.viewer(full());
    broken.list.mockRejectedValue(new Error("list failed"));
    let answer!: (value: unknown) => void;
    const slow = rig.viewer(full());
    const slowList = slow.list.getMockImplementation()!;
    slow.list.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const small = rig.viewer(limited());
    await rig.settle(OVERVIEW_LISTING_DEADLINE_MS);

    expect(small.seen()).toEqual(["chat-a", null]);
    expect(broken.pushed.at(-1)?.chatError).toBe("list failed");
    expect(broken.seen()).toEqual([null, null]);
    expect(slow.pushed).toEqual([]);

    // Later rebuilds do not wait for it again, and ask it only once.
    await rig.change({ a: "working" });
    expect(small.row("a")?.status).toBe("working");
    expect(slow.list).toHaveBeenCalledTimes(1);

    answer(await slowList());
    await rig.settle();
    expect(slow.seen()).toEqual(["chat-a", "chat-b"]);
    expect(leaked(small.pushed)).toBe(false);
  });

  it("gives a pane to its new chat once the old one is archived, also while a list keeps failing", async () => {
    start();
    const big = rig.viewer(full());
    rig.viewer(full()).list.mockRejectedValue(new Error("list failed"));
    await rig.settle();
    const { agent } = chat("b");
    big.setChats([chat("a"), { agent: { ...agent, id: "chat-b2", title: "Title of b2" } }]);
    rig.archive("chat-b");
    await rig.change();
    await rig.change({ b: "blocked" });
    expect(rig.notifications.at(-1)?.data).toMatchObject({ terminalId: "tmux:%b", agentId: "chat-b2" });
  });

  it("forgets nothing while a list is missing, and asks a hung one again", async () => {
    start();
    const big = rig.viewer([chat("a"), chat("b", true)]);
    const small = rig.viewer(limited());
    await rig.settle();
    await rig.change({ b: "working" });
    await rig.change({ b: "idle" });

    big.list.mockImplementation(() => new Promise(() => {}));
    await rig.change();
    await rig.settle(OVERVIEW_LISTING_DEADLINE_MS);
    await rig.change({ b: "blocked" });
    expect(rig.notifications.at(-1)?.data).toMatchObject({ terminalId: "tmux:%b", agentId: "chat-b" });
    expect(leaked(small.pushed)).toBe(false);

    const asked = big.list.mock.calls.length;
    const built = rig.builds;
    await rig.settle(OVERVIEW_LISTING_ABANDON_MS * 2);
    expect(big.list.mock.calls.length - asked).toBeLessThanOrEqual(2);
    expect(rig.builds - built).toBeLessThanOrEqual(8);
  });
});
