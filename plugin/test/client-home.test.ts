import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { bindMuxChat, createMuxTerminal, launchMuxAgent, openMuxTerminal, openNewPane } from "../client/actions.js";
import { availableLaunchAgents } from "../client/helpers.js";
import { OBSERVE_RETRY_MAX_MS, registerMuxHome } from "../client/home.js";
import { createPaseoApi } from "@getpaseo/client";
import type { PluginPaseoApi } from "@getpaseo/plugin/client";

/** The real Paseo API over a fake daemon client, typed as the API a plugin gets from the host. */
function fakePaseo(daemon: Record<string, unknown>): PluginPaseoApi & { dispose(): Promise<void> } {
  return createPaseoApi({ getLastServerInfoMessage: () => null, ...daemon } as never) as never;
}

describe("createMuxTerminal", () => {
  const pane = { label: "proj", paneId: "w9:p1", terminalId: "t-9", cwd: "/repo" };
  it("opens the new pane as a Paseo terminal and never creates a chat", async () => {
    const create = vi.fn(async () => ({ id: "paseo-term-9" }));
    const open = vi.fn(async () => ({ id: "paseo-ws", terminals: { create } }));
    const createAgent = vi.fn();
    const attach = { command: "/bin/herdr", args: ["terminal", "attach", "t-9"] };
    const createWorkspace = vi.fn(async () => ({ ...pane, attach }));
    const result = await createMuxTerminal({ workspaces: { open }, agents: { create: createAgent } } as never, " /repo ", createWorkspace);
    expect(result).toEqual({ agentId: null, workspaceId: "paseo-ws", terminalId: "paseo-term-9", note: null });
    expect(createWorkspace).toHaveBeenCalledExactlyOnceWith("/repo");
    expect(open).toHaveBeenCalledExactlyOnceWith("/repo");
    expect(create).toHaveBeenCalledExactlyOnceWith({ name: "Terminal: proj", command: "/bin/herdr", args: ["terminal", "attach", "t-9"] });
    expect(createAgent).not.toHaveBeenCalled();
  });
  it("says where to find the pane when it can't be opened as a terminal", async () => {
    const result = await createMuxTerminal({} as never, "/repo", async () => ({ ...pane, attach: null }));
    expect(result.agentId).toBeNull();
    expect(result.note).toMatch(/Opened a new terminal in proj/);
  });
  it("says so when the terminal can't be opened after the pane exists", async () => {
    const open = vi.fn(async () => { throw new Error("Folder unavailable"); });
    const attach = { command: "/bin/herdr", args: [] };
    await expect(createMuxTerminal({ workspaces: { open } } as never, "/repo", async () => ({ ...pane, attach }))).rejects.toThrow(/Opened a new terminal in proj, but couldn't open it here: Folder unavailable/);
  });
  it("resolves a ~ folder through the daemon and passes the absolute path on", async () => {
    const resolve = vi.fn(async () => "/home/me/proj");
    const createWorkspace = vi.fn(async () => ({ ...pane, attach: null }));
    await createMuxTerminal({} as never, " ~/proj ", createWorkspace, resolve);
    expect(resolve).toHaveBeenCalledWith("~/proj");
    expect(createWorkspace).toHaveBeenCalledExactlyOnceWith("/home/me/proj");
    await expect(createMuxTerminal({} as never, "~/x", createWorkspace, async () => null)).rejects.toThrow("absolute");
    expect(createWorkspace).toHaveBeenCalledTimes(1);
  });
  it("refuses an empty folder before creating anything", async () => {
    const createWorkspace = vi.fn(async () => pane);
    await expect(createMuxTerminal({} as never, "  ", createWorkspace)).rejects.toThrow("Enter a folder path");
    expect(createWorkspace).not.toHaveBeenCalled();
  });
});

describe("openMuxTerminal", () => {
  it("opens the folder's workspace and runs the attach command in a terminal without a shell", async () => {
    const create = vi.fn(async () => ({ id: "term-1" }));
    const open = vi.fn(async () => ({ id: "ws-1", terminals: { create } }));
    const opened = await openMuxTerminal({ workspaces: { open } } as never, { cwd: "/repo", attach: { command: "/bin/herdr", args: ["agent", "attach", "x"] }, name: "The backend: x" });
    expect(opened).toEqual({ workspaceId: "ws-1", terminalId: "term-1" });
    expect(create).toHaveBeenCalledExactlyOnceWith({ name: "The backend: x", command: "/bin/herdr", args: ["agent", "attach", "x"] });
  });
  it("refuses a pane with no attach command or no folder before touching Paseo", async () => {
    const open = vi.fn();
    await expect(openMuxTerminal({ workspaces: { open } } as never, { cwd: "/repo", attach: null, name: "x" })).rejects.toThrow(/can't be opened as a terminal/);
    await expect(openMuxTerminal({ workspaces: { open } } as never, { cwd: null, attach: { command: "h", args: [] }, name: "x" })).rejects.toThrow(/can't be opened as a terminal/);
    expect(open).not.toHaveBeenCalled();
  });
  it("opens remote herdr-core panes in the local daemon's home folder instead of the remote cwd", async () => {
    const create = vi.fn(async () => ({ id: "term-remote-1" }));
    const open = vi.fn(async () => ({ id: "ws-local", terminals: { create } }));
    const resolveHome = vi.fn(async () => "/Users/yue");
    const opened = await openMuxTerminal(
      { workspaces: { open } } as never,
      { cwd: "/home/yue/repo/quipu", attach: { command: "/Users/yue/.local/bin/herdr-core", args: ["attach", "homelab/t3"] }, name: "herdr-core: antigravity", terminalId: "hc:homelab/t3" },
      resolveHome,
    );
    expect(opened).toEqual({ workspaceId: "ws-local", terminalId: "term-remote-1" });
    expect(resolveHome).toHaveBeenCalledWith("~");
    expect(open).toHaveBeenCalledWith("/Users/yue");
    expect(create).toHaveBeenCalledWith({
      name: "herdr-core: antigravity",
      command: "/Users/yue/.local/bin/herdr-core",
      args: ["attach", "homelab/t3"],
    });
  });
  it("says the local folder is the problem when a remote pane's home can't be resolved", async () => {
    const open = vi.fn();
    const target = { cwd: "/home/yue/repo", attach: { command: "herdr-core", args: ["attach", "homelab/t3"] }, name: "x", terminalId: "hc:homelab/t3" };
    await expect(openMuxTerminal({ workspaces: { open } } as never, target)).rejects.toThrow(/runs on another machine/);
    await expect(openMuxTerminal({ workspaces: { open } } as never, target, async () => null)).rejects.toThrow(/runs on another machine/);
    expect(open).not.toHaveBeenCalled();
  });
});

describe("openNewPane", () => {
  it("opens a new remote herdr-core pane in the daemon's home folder, even without a folder of its own", async () => {
    const create = vi.fn(async () => ({ id: "term-home" }));
    const open = vi.fn(async () => ({ id: "ws-home", terminals: { create } }));
    const remote = { terminalId: "hc:homelab/t9", paneId: "p", cwd: "/home/yue/repo" };
    const resolveHome = vi.fn(async () => "/Users/yue");
    expect(await openNewPane({ workspaces: { open } } as never, remote, null, "repo", resolveHome)).toEqual({ agentId: null, workspaceId: "ws-home", terminalId: "term-home", note: null });
    expect(open).toHaveBeenCalledExactlyOnceWith("/Users/yue");
    expect(create).toHaveBeenCalledWith({ name: "herdr-core: repo", command: "herdr-core", args: ["attach", "homelab/t9"] });
    await expect(openNewPane({ workspaces: { open } } as never, { ...remote, cwd: null }, null, "repo")).rejects.toThrow(/couldn't open it here: This pane runs on another machine/);
  });
  it("falls back to the workspace folder when the backend reports none for the pane, and opens nothing without any folder", async () => {
    const create = vi.fn(async () => ({ id: "term-tmux-3" }));
    const open = vi.fn(async () => ({ id: "ws", terminals: { create } }));
    const fresh = { terminalId: "tmux:%3", paneId: "p", cwd: null };
    expect(await openNewPane({ workspaces: { open } } as never, fresh, "/ws", "api")).toEqual({ agentId: null, workspaceId: "ws", terminalId: "term-tmux-3", note: null });
    expect(open).toHaveBeenCalledExactlyOnceWith("/ws");
    expect((await openNewPane({ workspaces: { open } } as never, fresh, null, "api")).note).toMatch(/Opened a new terminal in api/);
  });
});

describe("launchMuxAgent & availableLaunchAgents", () => {
  it("filters launchable agents according to enabledHarnesses and piEnabled", () => {
    expect(availableLaunchAgents(undefined, true).map((a) => a.provider)).toEqual([
      "mux-agy",
      "mux-claude",
      "mux-codex",
      "mux-pi",
    ]);
    expect(availableLaunchAgents({ agy: true, claude: true, codex: false, pi: false }).map((a) => a.provider)).toEqual([
      "mux-agy",
      "mux-claude",
    ]);
    expect(availableLaunchAgents(undefined, false).map((a) => a.provider)).toEqual([
      "mux-agy",
      "mux-claude",
      "mux-codex",
    ]);
  });

  it("launches the selected agent provider in Paseo via workspace.agents.create without muxBind, expanding ~ and validating folder", async () => {
    const createAgent = vi.fn(async () => ({ id: "chat-launched-1" }));
    const openProject = vi.fn(async (cwd: string) => ({ workspace: { id: "ws-launch", workspaceDirectory: cwd } }));
    const paseo = fakePaseo({ openProject, createAgent });
    try {
      const res = await launchMuxAgent(paseo, " ~/repo ", "mux-claude", {
        resolve: async (q) => (q === "~/repo" ? "/home/alice/repo" : null),
      });
      expect(res).toEqual({ agentId: "chat-launched-1", note: null });
      expect(openProject).toHaveBeenCalledExactlyOnceWith("/home/alice/repo", undefined);
      expect(createAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        workspaceId: "ws-launch",
        config: expect.objectContaining({
          provider: "mux-claude",
          model: "native-default",
          cwd: "/home/alice/repo",
          title: "repo",
        }),
      }));
      // Must NOT pass muxBind — this is a real agent launch, not a bind to an existing pane!
      const callArg = (createAgent.mock.calls as unknown[][])[0]?.[0] as { config?: { providerOptions?: unknown } } | undefined;
      expect(callArg?.config?.providerOptions).toBeUndefined();

      await expect(launchMuxAgent(paseo, "   ", "mux-agy")).rejects.toThrow("Enter a folder path");
      await expect(launchMuxAgent(paseo, "~/missing", "mux-codex", { resolve: async () => null })).rejects.toThrow(/absolute/);
    } finally {
      await paseo.dispose();
    }
  });

  it("forwards explicit workspaceId or backend via config.options (providerOptions) without silently swallowing daemon errors", async () => {
    const createAgent = vi.fn(async () => ({ id: "chat-launched-2" }));
    const openProject = vi.fn(async (cwd: string) => ({ workspace: { id: "ws-launch", workspaceDirectory: cwd } }));
    const paseo = fakePaseo({ openProject, createAgent });
    try {
      // Existing workspace passthrough sends muxWorkspaceId (and omits muxBackend).
      await launchMuxAgent(paseo, "/repo", "mux-claude", { title: "main", workspaceId: "tmux:ws:proj" });
      expect(createAgent).toHaveBeenLastCalledWith(expect.objectContaining({
        config: expect.objectContaining({
          provider: "mux-claude",
          providerOptions: { muxWorkspaceId: "tmux:ws:proj" },
        }),
      }));

      // Explicit backend selection sends muxBackend (including explicit "auto" override).
      await launchMuxAgent(paseo, "/repo", "mux-codex", { backend: "rex" });
      expect(createAgent).toHaveBeenLastCalledWith(expect.objectContaining({
        config: expect.objectContaining({
          provider: "mux-codex",
          providerOptions: { muxBackend: "rex" },
        }),
      }));

      await launchMuxAgent(paseo, "/repo", "mux-pi", { backend: "auto" });
      expect(createAgent).toHaveBeenLastCalledWith(expect.objectContaining({
        config: expect.objectContaining({
          provider: "mux-pi",
          providerOptions: { muxBackend: "auto" },
        }),
      }));

      // If both are provided, workspaceId takes precedence and muxBackend is omitted.
      await launchMuxAgent(paseo, "/repo", "mux-claude", { workspaceId: "hc:ws:1", backend: "tmux" });
      expect(createAgent).toHaveBeenLastCalledWith(expect.objectContaining({
        config: expect.objectContaining({
          providerOptions: { muxWorkspaceId: "hc:ws:1" },
        }),
      }));

      // Daemon errors when an explicit backend fails are propagated cleanly.
      createAgent.mockRejectedValueOnce(new Error("Rex backend is unavailable"));
      await expect(launchMuxAgent(paseo, "/repo", "mux-claude", { backend: "rex" })).rejects.toThrow("Rex backend is unavailable");
    } finally {
      await paseo.dispose();
    }
  });
});

describe("bindMuxChat", () => {
  const agent = { terminalId: "term-1", paneId: "w1:p2", provider: "mux-pi", cwd: "/repo" };
  it("creates a chat bound to the running agent in its folder's workspace, then asks for its history", async () => {
    const createAgent = vi.fn(async () => ({ id: "chat-2" }));
    const openProject = vi.fn(async () => ({ workspace: { id: "folder-workspace", workspaceDirectory: "/repo" } }));
    const ready = vi.fn(async () => ({ flushed: 1 }));
    const paseo = fakePaseo({ openProject, createAgent });
    try {
      expect(await bindMuxChat(paseo, ready, agent, "Fix tests")).toBe("chat-2");
      expect(createAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        workspaceId: "folder-workspace",
        config: expect.objectContaining({ provider: "mux-pi", model: "native-default", cwd: "/repo", title: "Fix tests",
          providerOptions: { muxBind: { terminalId: "term-1", paneId: "w1:p2" } } }),
      }));
      expect(ready).toHaveBeenCalledExactlyOnceWith({ terminalId: "term-1" });
      expect(ready.mock.invocationCallOrder[0]).toBeGreaterThan(createAgent.mock.invocationCallOrder[0]);
    } finally { await paseo.dispose(); }
  });

  it("still opens the chat when the history request fails, and refuses an agent without a provider", async () => {
    const paseo = fakePaseo({
      openProject: async () => ({ workspace: { id: "w", workspaceDirectory: "/repo" } }),
      createAgent: async () => ({ id: "chat-3" }),
    });
    try {
      expect(await bindMuxChat(paseo, async () => { throw new Error("offline"); }, agent, "x")).toBe("chat-3");
      await expect(bindMuxChat(paseo, async () => ({}), { ...agent, provider: null }, "x")).rejects.toThrow(/can't be opened/);
    } finally { await paseo.dispose(); }
  });
});

function home() {
  let observer: { snapshot(input: any): void; update(input: any): void };
  const subscribe = vi.fn((value: typeof observer) => { observer = value; });
  const list = vi.fn(async (_options: unknown) => ({ subscription: { subscribe } }));
  const buttons: { remove: ReturnType<typeof vi.fn>; input: any }[] = [];
  const addComposerPill = vi.fn((input: any) => {
    const remove = vi.fn();
    buttons.push({ input, remove });
    return { update: vi.fn(), remove };
  });
  const openScreen = vi.fn();
  const cleanup = registerMuxHome({ paseo: { agents: { list } }, addComposerPill, openScreen } as never);
  return { list, subscribe, buttons, addComposerPill, openScreen, cleanup,
    snapshot: (agents: object[], pageInfo = { hasMore: false, nextCursor: null as string | null }) => observer.snapshot({ entries: agents.map((agent) => ({ agent })), pageInfo }),
    update: (payload: object) => observer.update({ type: "agent_update", payload }),
  };
}
const agent = (id: string, extra: object = {}) => ({ id, provider: "mux-pi", workspaceId: "w1", archivedAt: null, ...extra });

describe("The backend home buttons", () => {
  it("only adds buttons to the backend chats and opens the global home", async () => {
    const h = home();
    await vi.waitFor(() => expect(h.subscribe).toHaveBeenCalledOnce());
    h.snapshot([agent("a"), agent("b", { provider: "codex" }), agent("c", { archivedAt: "today" }), agent("d", { workspaceId: null })]);
    expect(h.addComposerPill).toHaveBeenCalledOnce();
    expect(h.buttons[0].input).toMatchObject({ agentId: "a", workspaceId: "w1" });
    h.buttons[0].input.button.behavior.onPress();
    expect(h.openScreen).toHaveBeenCalledExactlyOnceWith({ screenId: "mux-overview" });
    h.cleanup();
  });
  it("handles moves, archive, deletion, reconnect and cleanup without duplicate registrations", async () => {
    const h = home();
    await vi.waitFor(() => expect(h.subscribe).toHaveBeenCalledOnce());
    h.snapshot([agent("a")]);
    h.update({ kind: "upsert", agent: agent("a") });
    expect(h.addComposerPill).toHaveBeenCalledTimes(1);
    h.update({ kind: "upsert", agent: agent("a", { workspaceId: "w2" }) });
    expect(h.buttons[0].remove).toHaveBeenCalledOnce();
    expect(h.buttons[1].input.workspaceId).toBe("w2");
    h.snapshot([agent("b")]);
    expect(h.buttons[1].remove).toHaveBeenCalledOnce();
    h.update({ kind: "remove", agentId: "b" });
    expect(h.buttons[2].remove).toHaveBeenCalledOnce();
    h.update({ kind: "upsert", agent: agent("c") });
    h.update({ kind: "upsert", agent: agent("c", { archivedAt: "today" }) });
    expect(h.buttons[3].remove).toHaveBeenCalledOnce();
    h.update({ kind: "upsert", agent: agent("d") });
    h.cleanup();
    expect((h.list.mock.calls[0][0] as { signal: AbortSignal }).signal.aborted).toBe(true);
    expect(h.buttons[4].remove).toHaveBeenCalledOnce();
    h.update({ kind: "upsert", agent: agent("e") });
    expect(h.addComposerPill).toHaveBeenCalledTimes(5);
    h.cleanup();
    expect(h.buttons[4].remove).toHaveBeenCalledOnce();
  });
  it("does not register a late subscription after cleanup", async () => {
    const h = home();
    h.cleanup();
    await Promise.resolve();
    expect(h.subscribe).not.toHaveBeenCalled();
  });
  it("includes older pages while respecting a newer archive update", async () => {
    const h = home();
    await vi.waitFor(() => expect(h.subscribe).toHaveBeenCalledOnce());
    h.list.mockResolvedValueOnce({ entries: [{ agent: agent("older") }, { agent: agent("archived") }], pageInfo: { hasMore: false, nextCursor: null } } as never);
    h.snapshot([agent("a")], { hasMore: true, nextCursor: "page-2" });
    h.update({ kind: "upsert", agent: agent("archived", { archivedAt: "today" }) });
    await vi.waitFor(() => expect(h.addComposerPill).toHaveBeenCalledTimes(2));
    expect(h.buttons.map((b) => b.input.agentId)).toEqual(["a", "older"]);
    h.cleanup();
  });
  it("auto-reconnects on snapshot/error and shows a Reconnect composer pill while in error status", async () => {
    let observer!: { snapshot(input: any): void; update(input: any): void };
    const subscribe = vi.fn((value: typeof observer) => { observer = value; });
    const list = vi.fn(async () => ({ subscription: { subscribe } }));
    const rpc = vi.fn(async (_def?: { name?: string }, _input?: unknown) => ({ reconnected: [], skipped: [] }));
    const buttons: { remove: ReturnType<typeof vi.fn>; input: any }[] = [];
    const addComposerPill = vi.fn((input: any) => {
      const remove = vi.fn();
      buttons.push({ input, remove });
      return { update: vi.fn(), remove };
    });
    const cleanup = registerMuxHome({ paseo: { agents: { list } }, rpc, addComposerPill, openScreen: vi.fn() } as never);
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce());

    observer.snapshot({
      entries: [{ agent: agent("a", { status: "idle" }) }],
      pageInfo: { hasMore: false, nextCursor: null },
    });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({ name: "mux.chat.reconnect" }), {});
    expect(buttons.map((b) => b.input.id)).toEqual(["mux-home"]);

    // Transition to error -> triggers targeted reconnect + adds Reconnect pill
    observer.update({ type: "agent_update", payload: { kind: "upsert", agent: agent("a", { status: "error" }) } });
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({ name: "mux.chat.reconnect" }), { agentId: "a" });
    const reconnectButton = buttons.find((b) => b.input.id === "mux-reconnect");
    expect(reconnectButton).toBeDefined();

    // Clicking Reconnect invokes targeted mux.chat.reconnect with force: true
    reconnectButton!.input.button.behavior.onPress();
    expect(rpc).toHaveBeenCalledTimes(3);
    expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({ name: "mux.chat.reconnect" }), { agentId: "a", force: true });

    // Recovery back to idle removes the Reconnect pill while keeping the backend home pill
    observer.update({ type: "agent_update", payload: { kind: "upsert", agent: agent("a", { status: "idle", lastError: null }) } });
    expect(reconnectButton!.remove).toHaveBeenCalledOnce();

    // Paseo 0.19+ Provider connection closed sets status="closed" + lastError -> triggers reconnect + pill
    observer.update({
      type: "agent_update",
      payload: { kind: "upsert", agent: agent("a", { status: "closed", lastError: "Provider connection closed" }) },
    });
    expect(rpc).toHaveBeenCalledTimes(4);
    expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({ name: "mux.chat.reconnect" }), { agentId: "a" });
    expect(buttons.filter((b) => b.input.id === "mux-reconnect")).toHaveLength(2);
    cleanup();
  });
  it("shows a compact read-only model/thinking composer pill when runtimeInfo.model is reported", async () => {
    const h = home();
    await vi.waitFor(() => expect(h.subscribe).toHaveBeenCalledOnce());
    // native-default does not show a redundant badge
    h.snapshot([agent("a", { runtimeInfo: { model: "native-default", thinkingOptionId: null } })]);
    expect(h.buttons.map((b) => b.input.id)).toEqual(["mux-home"]);

    // Concrete model + thinking shows a compact badge
    h.update({ kind: "upsert", agent: agent("a", { runtimeInfo: { model: "anthropic/claude-opus-4-6", thinkingOptionId: "high" } }) });
    const modelPill1 = h.buttons.find((b) => b.input.id === "mux-model");
    expect(modelPill1?.input.button.label).toBe("claude-opus-4-6 · high");
    // Tapping it shows the full id and thinking level as read-only entries; it never navigates away (#21).
    expect(modelPill1?.input.button.behavior).toMatchObject({
      kind: "menu",
      items: [
        { kind: "item", id: "model", title: "Model: anthropic/claude-opus-4-6", disabled: true },
        { kind: "item", id: "thinking", title: "Thinking: high", disabled: true },
      ],
    });
    for (const item of modelPill1!.input.button.behavior.items) item.behavior.onPress();
    expect(h.openScreen).not.toHaveBeenCalled();

    // Model already ending with -high does not duplicate suffix
    h.update({ kind: "upsert", agent: agent("a", { runtimeInfo: { model: "google/gemini-4-neon-high", thinkingOptionId: "high" } }) });
    expect(modelPill1!.remove).toHaveBeenCalledOnce();
    const modelPill2 = h.buttons.filter((b) => b.input.id === "mux-model").at(-1);
    expect(modelPill2?.input.button.label).toBe("gemini-4-neon-high");

    // Same compact label but a different thinking level: the details menu is refreshed, not left stale
    h.update({ kind: "upsert", agent: agent("a", { runtimeInfo: { model: "google/gemini-4-neon-high", thinkingOptionId: null } }) });
    expect(modelPill2!.remove).toHaveBeenCalledOnce();
    const modelPill3 = h.buttons.filter((b) => b.input.id === "mux-model").at(-1);
    expect(modelPill3?.input.button.label).toBe("gemini-4-neon-high");
    expect(modelPill3?.input.button.behavior.items.map((item: { id: string }) => item.id)).toEqual(["model"]);

    // An unchanged update does not re-register the pill
    const pillCount = h.buttons.length;
    h.update({ kind: "upsert", agent: agent("a", { runtimeInfo: { model: "google/gemini-4-neon-high", thinkingOptionId: null } }) });
    expect(h.buttons.length).toBe(pillCount);

    // Archiving removes both home and model pills
    h.update({ kind: "upsert", agent: agent("a", { archivedAt: "today", runtimeInfo: { model: "google/gemini-4-neon-high" } }) });
    expect(modelPill3!.remove).toHaveBeenCalledOnce();
    h.cleanup();
  });

  it("does not register a standalone Quota composer pill on mux-agy chats and never auto-invokes quota refresh", async () => {
    let observer!: { snapshot(input: any): void; update(input: any): void };
    const subscribe = vi.fn((value: typeof observer) => { observer = value; });
    const list = vi.fn(async () => ({ subscription: { subscribe } }));
    const rpc = vi.fn(async (_def?: { name?: string }, _input?: unknown) => ({ reconnected: [], skipped: [] }));
    const buttons: { remove: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn>; input: any }[] = [];
    const addComposerPill = vi.fn((input: any) => {
      const remove = vi.fn();
      const update = vi.fn();
      buttons.push({ input, remove, update });
      return { update, remove };
    });
    const cleanup = registerMuxHome({ paseo: { agents: { list } }, rpc, addComposerPill, openScreen: vi.fn() } as never);
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce());

    observer.snapshot({
      entries: [
        { agent: agent("agy-1", { provider: "mux-agy", runtimeInfo: { model: "google/gemini-4-neon-high" } }) },
        { agent: agent("claude-1", { provider: "mux-claude" }) },
      ],
      pageInfo: { hasMore: false, nextCursor: null },
    });

    // Quota lives inside Paseo's Context Window metrics, not as a standalone composer pill.
    expect(buttons.filter((b) => b.input.agentId === "agy-1").map((b) => b.input.id)).toEqual([
      "mux-home",
      "mux-model",
    ]);
    expect(buttons.some((b) => b.input.id === "mux-quota")).toBe(false);
    expect(rpc.mock.calls.some((call) => (call[0] as { name?: string } | undefined)?.name?.startsWith("mux.quota.refresh"))).toBe(false);
    cleanup();
  });

  it("diffs snapshots in place without flickering unchanged pills and prunes missing agents", async () => {
    const h = home();
    await vi.waitFor(() => expect(h.subscribe).toHaveBeenCalledOnce());
    h.snapshot([
      agent("a", { runtimeInfo: { model: "anthropic/claude-opus-4-6", thinkingOptionId: "high" } }),
      agent("b"),
    ]);
    expect(h.addComposerPill).toHaveBeenCalledTimes(3); // a home, a model, b home

    // Re-receiving a snapshot with agent "a" unchanged keeps its pills without remove/re-add, and prunes "b".
    h.snapshot([
      agent("a", { runtimeInfo: { model: "anthropic/claude-opus-4-6", thinkingOptionId: "high" } }),
    ]);
    expect(h.addComposerPill).toHaveBeenCalledTimes(3);
    expect(h.buttons[0]!.remove).not.toHaveBeenCalled();
    expect(h.buttons[1]!.remove).not.toHaveBeenCalled();
    expect(h.buttons[2]!.remove).toHaveBeenCalledOnce();
    h.cleanup();
  });

  it("shows loading and failure notice on Reconnect pill when manual reconnect fails, and allows retry", async () => {
    let observer!: { snapshot(input: any): void; update(input: any): void };
    const subscribe = vi.fn((value: typeof observer) => { observer = value; });
    const list = vi.fn(async () => ({ subscription: { subscribe } }));
    const rpc = vi.fn()
      .mockResolvedValueOnce({ reconnected: [], skipped: [] }) // initial error auto-reconnect
      .mockRejectedValueOnce(new Error("daemon unreachable")) // first manual click fails
      .mockResolvedValueOnce({ reconnected: ["a"], skipped: [] }); // retry succeeds
    const buttons: { remove: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn>; input: any }[] = [];
    const addComposerPill = vi.fn((input: any) => {
      const remove = vi.fn();
      const update = vi.fn();
      buttons.push({ input, remove, update });
      return { update, remove };
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const cleanup = registerMuxHome({ paseo: { agents: { list } }, rpc, addComposerPill, openScreen: vi.fn() } as never);
      await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce());

      observer.update({ type: "agent_update", payload: { kind: "upsert", agent: agent("a", { status: "error" }) } });
      const reconnectButton = buttons.find((b) => b.input.id === "mux-reconnect")!;
      expect(reconnectButton).toBeDefined();

      // First manual press -> shows loading, then failure notice with error message
      reconnectButton.input.button.behavior.onPress();
      expect(reconnectButton.update).toHaveBeenNthCalledWith(1, {
        label: "Reconnecting…",
        title: "Reconnecting Mux chat…",
        disabled: true,
      });
      await vi.waitFor(() => {
        expect(reconnectButton.update).toHaveBeenNthCalledWith(2, {
          label: "Reconnect failed",
          title: "Reconnect failed: daemon unreachable. Tap to retry.",
          disabled: false,
        });
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("daemon unreachable"));

      // Second manual press -> succeeds and restores normal Reconnect label
      reconnectButton.input.button.behavior.onPress();
      await vi.waitFor(() => {
        expect(reconnectButton.update).toHaveBeenLastCalledWith({
          label: "Reconnect",
          title: "Reconnect Mux chat",
          disabled: false,
        });
      });
      cleanup();
    } finally {
      warn.mockRestore();
    }
  });

  it("treats resolved { reconnected: [], skipped: [agentId] } from manual Reconnect as a failure notice", async () => {
    let observer!: { snapshot(input: any): void; update(input: any): void };
    const subscribe = vi.fn((value: typeof observer) => { observer = value; });
    const list = vi.fn(async () => ({ subscription: { subscribe } }));
    const rpc = vi.fn()
      .mockResolvedValueOnce({ reconnected: [], skipped: [] }) // initial error auto-reconnect
      .mockResolvedValueOnce({ reconnected: [], skipped: ["a"] }); // manual reconnect skipped (backend/pane unavailable)
    const buttons: { remove: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn>; input: any }[] = [];
    const addComposerPill = vi.fn((input: any) => {
      const remove = vi.fn();
      const update = vi.fn();
      buttons.push({ input, remove, update });
      return { update, remove };
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const cleanup = registerMuxHome({ paseo: { agents: { list } }, rpc, addComposerPill, openScreen: vi.fn() } as never);
      await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce());

      observer.update({ type: "agent_update", payload: { kind: "upsert", agent: agent("a", { status: "error" }) } });
      const reconnectButton = buttons.find((b) => b.input.id === "mux-reconnect")!;
      expect(reconnectButton).toBeDefined();

      reconnectButton.input.button.behavior.onPress();
      expect(reconnectButton.update).toHaveBeenNthCalledWith(1, {
        label: "Reconnecting…",
        title: "Reconnecting Mux chat…",
        disabled: true,
      });
      await vi.waitFor(() => {
        expect(reconnectButton.update).toHaveBeenNthCalledWith(2, {
          label: "Reconnect failed",
          title: "Reconnect failed: backend or pane is unavailable. Tap to retry.",
          disabled: false,
        });
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("backend or pane is unavailable"));
      cleanup();
    } finally {
      warn.mockRestore();
    }
  });
});

/** A live agent-list subscription whose observer the test drives. */
function liveSubscription() {
  let observer: { snapshot(input: any): void; update(input: any): void; error?(error: unknown): void } | undefined;
  const subscribe = vi.fn((value: NonNullable<typeof observer>) => { observer = value; });
  const release = vi.fn(async () => {});
  return {
    subscription: { subscribe, release },
    subscribe,
    release,
    snapshot: (agents: object[], pageInfo = { hasMore: false, nextCursor: null as string | null }) =>
      observer!.snapshot({ entries: agents.map((value) => ({ agent: value })), pageInfo }),
    error: () => observer!.error?.(new Error("resync failed")),
  };
}

function observedHome(list: (options: any) => Promise<unknown>) {
  const buttons: { remove: ReturnType<typeof vi.fn>; input: any }[] = [];
  const addComposerPill = vi.fn((input: any) => {
    const remove = vi.fn();
    buttons.push({ input, remove });
    return { update: vi.fn(), remove };
  });
  const cleanup = registerMuxHome({ paseo: { agents: { list } }, addComposerPill, openScreen: vi.fn() } as never);
  return { buttons, addComposerPill, cleanup };
}

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

describe("Observing chats for the home buttons", () => {
  let warn: MockInstance<typeof console.warn>;
  let info: MockInstance<typeof console.info>;
  beforeEach(() => {
    vi.useFakeTimers();
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    info = vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    warn.mockRestore();
    info.mockRestore();
  });

  /** Advances fake time to the next agents.list call and returns how long that took. */
  const nextCallDelay = async (list: { mock: { calls: unknown[] } }) => {
    const calls = list.mock.calls.length;
    let waited = 0;
    while (list.mock.calls.length === calls) {
      await vi.advanceTimersByTimeAsync(500);
      waited += 500;
    }
    return waited;
  };

  it("retries the first agents.list after a failure, with backoff, and then shows the pills", async () => {
    const live = liveSubscription();
    const list = vi.fn()
      .mockRejectedValueOnce(new Error("daemon unreachable"))
      .mockResolvedValue({ subscription: live.subscription });
    const h = observedHome(list);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledExactlyOnceWith("[mux] Could not observe chats for home buttons; retrying");

    await vi.advanceTimersByTimeAsync(999);
    expect(list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[1][0]).toMatchObject({ page: { limit: 200 }, subscribe: {} });
    expect(live.subscribe).toHaveBeenCalledOnce();

    live.snapshot([agent("a")]);
    expect(h.buttons.map((b) => [b.input.id, b.input.agentId])).toEqual([["mux-home", "a"]]);
    expect(info).toHaveBeenCalledExactlyOnceWith("[mux] Observing chats for home buttons again");
    h.cleanup();
  });

  it("keeps retrying at the 30s cap until dispose, warning once", async () => {
    const list = vi.fn(async () => { throw new Error("daemon unreachable"); });
    const h = observedHome(list);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(1);
    const delays: number[] = [];
    for (let i = 0; i < 9; i++) delays.push(await nextCallDelay(list));
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, OBSERVE_RETRY_MAX_MS, OBSERVE_RETRY_MAX_MS, OBSERVE_RETRY_MAX_MS, OBSERVE_RETRY_MAX_MS]);
    expect(list).toHaveBeenCalledTimes(10);

    // An hour later it is still trying, once per cap, and has warned only for the first failure.
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(list).toHaveBeenCalledTimes(10 + (60 * 60_000) / OBSERVE_RETRY_MAX_MS);
    expect(warn).toHaveBeenCalledExactlyOnceWith("[mux] Could not observe chats for home buttons; retrying");
    expect(info).not.toHaveBeenCalled();

    // Dispose while waiting at the cap: the pending retry is cancelled and nothing else runs.
    const calls = list.mock.calls.length;
    expect(vi.getTimerCount()).toBe(1);
    h.cleanup();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(list).toHaveBeenCalledTimes(calls);
  });

  it("does not retry after dispose, whether the attempt is in flight or a retry is scheduled", async () => {
    // Disposed while the first attempt is still in flight.
    let rejectFirst!: (error: Error) => void;
    const inFlight = vi.fn(() => new Promise((_resolve, reject) => { rejectFirst = reject; }));
    const first = observedHome(inFlight);
    first.cleanup();
    rejectFirst(new Error("aborted"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(inFlight).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);

    // Disposed while a retry is waiting for its delay.
    const failing = vi.fn(async () => { throw new Error("daemon unreachable"); });
    const second = observedHome(failing);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    second.cleanup();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(failing).toHaveBeenCalledOnce();
  });

  it("never runs two observations at once and re-observes once when the live subscription fails", async () => {
    const live = liveSubscription();
    const next = liveSubscription();
    let resolveFirst!: (value: unknown) => void;
    const list = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce({ subscription: next.subscription });
    const h = observedHome(list);
    // A slow first attempt is never stacked with another one.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(list).toHaveBeenCalledOnce();

    resolveFirst({ subscription: live.subscription });
    await vi.advanceTimersByTimeAsync(0);
    live.snapshot([agent("a")]);
    expect(h.addComposerPill).toHaveBeenCalledOnce();
    // While the subscription is live, nothing else is started.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(list).toHaveBeenCalledOnce();

    // A failed resync kills the subscription: release it and observe again, once, however often it reports.
    live.error();
    live.error();
    expect(live.release).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(list).toHaveBeenCalledTimes(2);
    expect(next.subscribe).toHaveBeenCalledOnce();

    // The fresh snapshot keeps the existing pill instead of duplicating it.
    next.snapshot([agent("a")]);
    expect(h.addComposerPill).toHaveBeenCalledOnce();
    expect(h.buttons[0].remove).not.toHaveBeenCalled();
    h.cleanup();
  });
});

describe("The reconnect re-fetch of older chats", () => {
  type Page = { entries: { agent: object }[]; pageInfo: { hasMore: boolean; nextCursor: string | null } };
  type ListOptions = { subscribe?: object; page: { cursor?: string } };

  it("pages the whole directory once, then pages a reconnect snapshot only until held pills are accounted for", async () => {
    const live = liveSubscription();
    const pages: Record<string, Page> = {
      p2: { entries: [{ agent: agent("older") }, { agent: agent("x", { provider: "codex" }) }], pageInfo: { hasMore: true, nextCursor: "p3" } },
      p3: { entries: [{ agent: agent("y", { provider: "codex" }) }], pageInfo: { hasMore: false, nextCursor: null } },
    };
    const list = vi.fn(async (options: ListOptions) =>
      options.subscribe ? { subscription: live.subscription } : pages[options.page.cursor!]!);
    const cursors = () => list.mock.calls.map(([options]) => options.page.cursor).filter(Boolean);
    const h = observedHome(list);
    await vi.waitFor(() => expect(live.subscribe).toHaveBeenCalledOnce());
    const more = { hasMore: true, nextCursor: "p2" };

    // First snapshot: the whole directory is paged so older chats get their pills.
    live.snapshot([agent("a")], more);
    await vi.waitFor(() => expect(cursors()).toEqual(["p2", "p3"]));
    expect(h.buttons.map((b) => b.input.agentId)).toEqual(["a", "older"]);

    // Reconnect, every held pill on the first page: no older page is fetched.
    live.snapshot([agent("a"), agent("older")], more);
    await flush();
    expect(cursors()).toEqual(["p2", "p3"]);

    // Reconnect, a held pill only on page 2: paging stops there instead of reading page 3.
    live.snapshot([agent("a")], more);
    await vi.waitFor(() => expect(cursors()).toEqual(["p2", "p3", "p2"]));
    await flush();
    expect(cursors()).toEqual(["p2", "p3", "p2"]);
    expect(h.buttons[1].remove).not.toHaveBeenCalled();

    // Reconnect, a held chat gone from the server: the scan runs to the end and prunes its pill.
    pages.p2 = { entries: [{ agent: agent("x", { provider: "codex" }) }], pageInfo: { hasMore: true, nextCursor: "p3" } };
    live.snapshot([agent("a")], more);
    await vi.waitFor(() => expect(h.buttons[1].remove).toHaveBeenCalledOnce());
    expect(cursors()).toEqual(["p2", "p3", "p2", "p2", "p3"]);
    expect(h.buttons[0].remove).not.toHaveBeenCalled();
    expect(h.addComposerPill).toHaveBeenCalledTimes(2);
    h.cleanup();
  });

  it("pages the whole directory again when the first scan was superseded before it finished", async () => {
    const live = liveSubscription();
    let releasePage!: () => void;
    const list = vi.fn(async (options: ListOptions): Promise<unknown> => {
      if (options.subscribe) return { subscription: live.subscription };
      if (list.mock.calls.length === 2) await new Promise<void>((resolve) => { releasePage = resolve; });
      return { entries: [{ agent: agent("older") }], pageInfo: { hasMore: false, nextCursor: null } } satisfies Page;
    });
    const h = observedHome(list);
    await vi.waitFor(() => expect(live.subscribe).toHaveBeenCalledOnce());
    live.snapshot([agent("a")], { hasMore: true, nextCursor: "p2" });
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    // The reconnect snapshot lands before the first scan finished: it still pages for older chats.
    live.snapshot([agent("a")], { hasMore: true, nextCursor: "p2" });
    releasePage();
    await vi.waitFor(() => expect(h.buttons.map((b) => b.input.agentId)).toEqual(["a", "older"]));
    expect(list).toHaveBeenCalledTimes(3);
    h.cleanup();
  });
});
