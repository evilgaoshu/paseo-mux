import { describe, expect, it, vi } from "vitest";
import { bindHerdrChat, bindNewPane, createHerdrChat, launchHerdrAgent, openHerdrTerminal } from "../client/actions.js";
import { availableLaunchAgents } from "../client/helpers.js";
import { registerHerdrHome } from "../client/home.js";
import { createPaseoApi } from "@getpaseo/client";

describe("createHerdrChat", () => {
  const pane = { label: "proj", paneId: "w9:p1", terminalId: "t-9", cwd: "/repo", shellInput: true };
  it("opens a Herdr workspace and binds a chat to its pane; it never asks Paseo to launch the Pi provider", async () => {
    // Exercise the real SDK: mocking workspace.agents.create hid its provider/model validation.
    const createAgent = vi.fn(async () => ({ id: "chat-1" }));
    const openProject = vi.fn(async () => ({ workspace: { id: "folder-workspace", workspaceDirectory: "/repo" } }));
    const createWorkspace = vi.fn(async () => pane);
    const ready = vi.fn(async () => ({ flushed: 0 }));
    const paseo = createPaseoApi({ openProject, createAgent } as never);
    try {
      expect(await createHerdrChat(paseo, ready, " /repo ", createWorkspace)).toEqual({ agentId: "chat-1", note: null });
      expect(createWorkspace).toHaveBeenCalledExactlyOnceWith("/repo");
      expect(createAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        config: expect.objectContaining({ provider: "herdr-generic", providerOptions: { herdrBind: { terminalId: "t-9", paneId: "w9:p1", allowShell: true } } }),
      }));
      expect(JSON.stringify(createAgent.mock.calls)).not.toContain("herdr-pi");
      expect(ready).toHaveBeenCalledExactlyOnceWith({ terminalId: "t-9" });
    } finally { await paseo.dispose(); }
  });
  it("opens the pane but binds nothing while shell input is off, and says so", async () => {
    const open = vi.fn();
    const result = await createHerdrChat({ workspaces: { open } } as never, async () => ({}), "/repo", async () => ({ ...pane, shellInput: false }));
    expect(result.agentId).toBeNull();
    expect(result.note).toMatch(/Opened a new terminal in proj/);
    expect(open).not.toHaveBeenCalled();
  });
  it("opens the new pane as a Paseo terminal when shell input is off and the pane can be attached", async () => {
    const create = vi.fn(async () => ({}));
    const open = vi.fn(async () => ({ id: "paseo-ws", terminals: { create } }));
    const attach = { command: "/bin/herdr", args: ["terminal", "attach", "t-9"] };
    const result = await createHerdrChat({ workspaces: { open } } as never, async () => ({}), "/repo", async () => ({ ...pane, shellInput: false, attach }));
    expect(result).toEqual({ agentId: null, workspaceId: "paseo-ws", note: null });
    expect(open).toHaveBeenCalledExactlyOnceWith("/repo");
    expect(create).toHaveBeenCalledExactlyOnceWith({ name: "Herdr: proj", command: "/bin/herdr", args: ["terminal", "attach", "t-9"] });
  });
  it("still prefers a bound chat when shell input is on, whatever the pane can attach", async () => {
    const createAgent = vi.fn(async () => ({ id: "chat-5" }));
    const openProject = vi.fn(async () => ({ workspace: { id: "w", workspaceDirectory: "/repo" } }));
    const paseo = createPaseoApi({ openProject, createAgent } as never);
    try {
      const attach = { command: "/bin/herdr", args: ["terminal", "attach", "t-9"] };
      expect(await createHerdrChat(paseo, async () => ({}), "/repo", async () => ({ ...pane, attach }))).toEqual({ agentId: "chat-5", note: null });
    } finally { await paseo.dispose(); }
  });
  it("names the settings path in the note when the pane can't be opened as a terminal either", async () => {
    const result = await createHerdrChat({} as never, async () => ({}), "/repo", async () => ({ ...pane, shellInput: false, attach: null }));
    expect(result.agentId).toBeNull();
    expect(result.note).toContain("Settings > Plugins > paseo-mux > Allow shell input");
  });
  it("says so when the terminal can't be opened after the pane exists", async () => {
    const open = vi.fn(async () => { throw new Error("Folder unavailable"); });
    const attach = { command: "/bin/herdr", args: [] };
    await expect(createHerdrChat({ workspaces: { open } } as never, async () => ({}), "/repo", async () => ({ ...pane, shellInput: false, attach }))).rejects.toThrow(/Opened a new terminal in proj, but couldn't open it here: Folder unavailable/);
  });
  it("resolves a ~ folder through the daemon and passes the absolute path on", async () => {
    const resolve = vi.fn(async () => "/home/me/proj");
    const createWorkspace = vi.fn(async () => ({ ...pane, shellInput: false }));
    await createHerdrChat({} as never, async () => ({}), " ~/proj ", createWorkspace, resolve);
    expect(resolve).toHaveBeenCalledWith("~/proj");
    expect(createWorkspace).toHaveBeenCalledExactlyOnceWith("/home/me/proj");
    await expect(createHerdrChat({} as never, async () => ({}), "~/x", createWorkspace, async () => null)).rejects.toThrow("absolute");
    expect(createWorkspace).toHaveBeenCalledTimes(1);
  });
  it("refuses an empty folder before creating anything, and explains a failed attach after the pane exists", async () => {
    const createWorkspace = vi.fn(async () => pane);
    await expect(createHerdrChat({} as never, async () => ({}), "  ", createWorkspace)).rejects.toThrow("Enter a folder path");
    expect(createWorkspace).not.toHaveBeenCalled();
    const open = vi.fn(async () => { throw new Error("Folder unavailable"); });
    await expect(createHerdrChat({ workspaces: { open } } as never, async () => ({}), "/gone", createWorkspace)).rejects.toThrow(/Opened a new terminal in proj, but couldn't attach a chat to it: Folder unavailable/);
  });
});

describe("openHerdrTerminal", () => {
  it("opens the folder's workspace and runs the attach command in a terminal without a shell", async () => {
    const create = vi.fn(async () => ({}));
    const open = vi.fn(async () => ({ id: "ws-1", terminals: { create } }));
    const id = await openHerdrTerminal({ workspaces: { open } } as never, { cwd: "/repo", attach: { command: "/bin/herdr", args: ["agent", "attach", "x"] }, name: "Herdr: x" });
    expect(id).toBe("ws-1");
    expect(create).toHaveBeenCalledExactlyOnceWith({ name: "Herdr: x", command: "/bin/herdr", args: ["agent", "attach", "x"] });
  });
  it("refuses a pane with no attach command or no folder before touching Paseo", async () => {
    const open = vi.fn();
    await expect(openHerdrTerminal({ workspaces: { open } } as never, { cwd: "/repo", attach: null, name: "x" })).rejects.toThrow(/can't be opened as a terminal/);
    await expect(openHerdrTerminal({ workspaces: { open } } as never, { cwd: null, attach: { command: "h", args: [] }, name: "x" })).rejects.toThrow(/can't be opened as a terminal/);
    expect(open).not.toHaveBeenCalled();
  });
});

describe("bindNewPane", () => {
  it("falls back to the workspace folder when Herdr reports none for the pane, and binds nothing without any folder", async () => {
    const createAgent = vi.fn(async () => ({ id: "chat-7" }));
    const openProject = vi.fn(async () => ({ workspace: { id: "ws", workspaceDirectory: "/ws" } }));
    const paseo = createPaseoApi({ openProject, createAgent } as never);
    try {
      const fresh = { terminalId: "t", paneId: "p", cwd: null, shellInput: true };
      expect(await bindNewPane(paseo, async () => ({}), fresh, "/ws", "api")).toEqual({ agentId: "chat-7", note: null });
      expect(openProject).toHaveBeenCalledExactlyOnceWith("/ws", undefined);
      expect((await bindNewPane(paseo, async () => ({}), fresh, null, "api")).agentId).toBeNull();
    } finally { await paseo.dispose(); }
  });
});

describe("launchHerdrAgent & availableLaunchAgents", () => {
  it("filters launchable agents according to enabledHarnesses and piEnabled", () => {
    expect(availableLaunchAgents(undefined, true).map((a) => a.provider)).toEqual([
      "herdr-agy",
      "herdr-claude",
      "herdr-codex",
      "herdr-pi",
    ]);
    expect(availableLaunchAgents({ agy: true, claude: true, codex: false, pi: false }).map((a) => a.provider)).toEqual([
      "herdr-agy",
      "herdr-claude",
    ]);
    expect(availableLaunchAgents(undefined, false).map((a) => a.provider)).toEqual([
      "herdr-agy",
      "herdr-claude",
      "herdr-codex",
    ]);
  });

  it("launches the selected agent provider in Paseo via workspace.agents.create without herdrBind, expanding ~ and validating folder", async () => {
    const createAgent = vi.fn(async () => ({ id: "chat-launched-1" }));
    const openProject = vi.fn(async (cwd: string) => ({ workspace: { id: "ws-launch", workspaceDirectory: cwd } }));
    const paseo = createPaseoApi({ openProject, createAgent } as never);
    try {
      const res = await launchHerdrAgent(paseo, " ~/repo ", "herdr-claude", {
        resolve: async (q) => (q === "~/repo" ? "/home/alice/repo" : null),
      });
      expect(res).toEqual({ agentId: "chat-launched-1", note: null });
      expect(openProject).toHaveBeenCalledExactlyOnceWith("/home/alice/repo", undefined);
      expect(createAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        workspaceId: "ws-launch",
        config: expect.objectContaining({
          provider: "herdr-claude",
          model: "native-default",
          cwd: "/home/alice/repo",
          title: "repo",
        }),
      }));
      // Must NOT pass herdrBind — this is a real agent launch, not a bind to an existing pane!
      const callArg = (createAgent.mock.calls as unknown[][])[0]?.[0] as { config?: { providerOptions?: unknown } } | undefined;
      expect(callArg?.config?.providerOptions).toBeUndefined();

      await expect(launchHerdrAgent(paseo, "   ", "herdr-agy")).rejects.toThrow("Enter a folder path");
      await expect(launchHerdrAgent(paseo, "~/missing", "herdr-codex", { resolve: async () => null })).rejects.toThrow(/absolute/);
    } finally {
      await paseo.dispose();
    }
  });
});

describe("bindHerdrChat", () => {
  const agent = { terminalId: "term-1", paneId: "w1:p2", provider: "herdr-pi", cwd: "/repo" };
  it("creates a chat bound to the running agent in its folder's workspace, then asks for its history", async () => {
    const createAgent = vi.fn(async () => ({ id: "chat-2" }));
    const openProject = vi.fn(async () => ({ workspace: { id: "folder-workspace", workspaceDirectory: "/repo" } }));
    const ready = vi.fn(async () => ({ flushed: 1 }));
    const paseo = createPaseoApi({ openProject, createAgent } as never);
    try {
      expect(await bindHerdrChat(paseo, ready, agent, "Fix tests")).toBe("chat-2");
      expect(createAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        workspaceId: "folder-workspace",
        config: expect.objectContaining({ provider: "herdr-pi", model: "native-default", cwd: "/repo", title: "Fix tests",
          providerOptions: { herdrBind: { terminalId: "term-1", paneId: "w1:p2" } } }),
      }));
      expect(ready).toHaveBeenCalledExactlyOnceWith({ terminalId: "term-1" });
      expect(ready.mock.invocationCallOrder[0]).toBeGreaterThan(createAgent.mock.invocationCallOrder[0]);
    } finally { await paseo.dispose(); }
  });

  it("binds a pane with no agent as shell input", async () => {
    const createAgent = vi.fn(async () => ({ id: "chat-4" }));
    const paseo = createPaseoApi({ openProject: async () => ({ workspace: { id: "w", workspaceDirectory: "/repo" } }), createAgent } as never);
    try {
      await bindHerdrChat(paseo, async () => ({}), { ...agent, provider: "herdr-generic", plain: true }, "zsh");
      expect(createAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        config: expect.objectContaining({ providerOptions: { herdrBind: { terminalId: "term-1", paneId: "w1:p2", allowShell: true } } }),
      }));
    } finally { await paseo.dispose(); }
  });

  it("still opens the chat when the history request fails, and refuses an agent without a provider", async () => {
    const paseo = createPaseoApi({
      openProject: async () => ({ workspace: { id: "w", workspaceDirectory: "/repo" } }),
      createAgent: async () => ({ id: "chat-3" }),
    } as never);
    try {
      expect(await bindHerdrChat(paseo, async () => { throw new Error("offline"); }, agent, "x")).toBe("chat-3");
      await expect(bindHerdrChat(paseo, async () => ({}), { ...agent, provider: null }, "x")).rejects.toThrow(/can't be opened/);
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
  const cleanup = registerHerdrHome({ paseo: { agents: { list } }, addComposerPill, openScreen } as never);
  return { list, subscribe, buttons, addComposerPill, openScreen, cleanup,
    snapshot: (agents: object[], pageInfo = { hasMore: false, nextCursor: null as string | null }) => observer.snapshot({ entries: agents.map((agent) => ({ agent })), pageInfo }),
    update: (payload: object) => observer.update({ type: "agent_update", payload }),
  };
}
const agent = (id: string, extra: object = {}) => ({ id, provider: "herdr-pi", workspaceId: "w1", archivedAt: null, ...extra });

describe("Herdr home buttons", () => {
  it("only adds buttons to Herdr chats and opens the global home", async () => {
    const h = home();
    await vi.waitFor(() => expect(h.subscribe).toHaveBeenCalledOnce());
    h.snapshot([agent("a"), agent("b", { provider: "codex" }), agent("c", { archivedAt: "today" }), agent("d", { workspaceId: null })]);
    expect(h.addComposerPill).toHaveBeenCalledOnce();
    expect(h.buttons[0].input).toMatchObject({ agentId: "a", workspaceId: "w1" });
    h.buttons[0].input.button.behavior.onPress();
    expect(h.openScreen).toHaveBeenCalledExactlyOnceWith({ screenId: "herdr-overview" });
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
    const rpc = vi.fn(async () => ({ reconnected: [], skipped: [] }));
    const buttons: { remove: ReturnType<typeof vi.fn>; input: any }[] = [];
    const addComposerPill = vi.fn((input: any) => {
      const remove = vi.fn();
      buttons.push({ input, remove });
      return { update: vi.fn(), remove };
    });
    const cleanup = registerHerdrHome({ paseo: { agents: { list } }, rpc, addComposerPill, openScreen: vi.fn() } as never);
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce());

    observer.snapshot({
      entries: [{ agent: agent("a", { status: "idle" }) }],
      pageInfo: { hasMore: false, nextCursor: null },
    });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({ name: "herdr.chat.reconnect" }), {});
    expect(buttons.map((b) => b.input.id)).toEqual(["herdr-home"]);

    // Transition to error -> triggers targeted reconnect + adds Reconnect pill
    observer.update({ type: "agent_update", payload: { kind: "upsert", agent: agent("a", { status: "error" }) } });
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({ name: "herdr.chat.reconnect" }), { agentId: "a" });
    const reconnectButton = buttons.find((b) => b.input.id === "herdr-reconnect");
    expect(reconnectButton).toBeDefined();

    // Clicking Reconnect invokes targeted herdr.chat.reconnect with force: true
    reconnectButton!.input.button.behavior.onPress();
    expect(rpc).toHaveBeenCalledTimes(3);
    expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({ name: "herdr.chat.reconnect" }), { agentId: "a", force: true });

    // Recovery back to idle removes the Reconnect pill while keeping Herdr home pill
    observer.update({ type: "agent_update", payload: { kind: "upsert", agent: agent("a", { status: "idle", lastError: null }) } });
    expect(reconnectButton!.remove).toHaveBeenCalledOnce();

    // Paseo 0.19+ Provider connection closed sets status="closed" + lastError -> triggers reconnect + pill
    observer.update({
      type: "agent_update",
      payload: { kind: "upsert", agent: agent("a", { status: "closed", lastError: "Provider connection closed" }) },
    });
    expect(rpc).toHaveBeenCalledTimes(4);
    expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({ name: "herdr.chat.reconnect" }), { agentId: "a" });
    expect(buttons.filter((b) => b.input.id === "herdr-reconnect")).toHaveLength(2);
    cleanup();
  });
  it("shows a compact read-only model/thinking composer pill when runtimeInfo.model is reported", async () => {
    const h = home();
    await vi.waitFor(() => expect(h.subscribe).toHaveBeenCalledOnce());
    // native-default does not show a redundant badge
    h.snapshot([agent("a", { runtimeInfo: { model: "native-default", thinkingOptionId: null } })]);
    expect(h.buttons.map((b) => b.input.id)).toEqual(["herdr-home"]);

    // Concrete model + thinking shows a compact badge
    h.update({ kind: "upsert", agent: agent("a", { runtimeInfo: { model: "anthropic/claude-opus-4-6", thinkingOptionId: "high" } }) });
    const modelPill1 = h.buttons.find((b) => b.input.id === "herdr-model");
    expect(modelPill1?.input.button.label).toBe("claude-opus-4-6 · high");

    // Model already ending with -high does not duplicate suffix
    h.update({ kind: "upsert", agent: agent("a", { runtimeInfo: { model: "google/gemini-4-neon-high", thinkingOptionId: "high" } }) });
    expect(modelPill1!.remove).toHaveBeenCalledOnce();
    const modelPill2 = h.buttons.filter((b) => b.input.id === "herdr-model").at(-1);
    expect(modelPill2?.input.button.label).toBe("gemini-4-neon-high");

    // Archiving removes both home and model pills
    h.update({ kind: "upsert", agent: agent("a", { archivedAt: "today", runtimeInfo: { model: "google/gemini-4-neon-high" } }) });
    expect(modelPill2!.remove).toHaveBeenCalledOnce();
    h.cleanup();
  });

  it("shows a manual-only Quota composer pill on herdr-agy chats, guards against double-tap, and never auto-invokes refresh", async () => {
    let observer!: { snapshot(input: any): void; update(input: any): void };
    const subscribe = vi.fn((value: typeof observer) => { observer = value; });
    const list = vi.fn(async () => ({ subscription: { subscribe } }));
    let resolveQuota!: (value: unknown) => void;
    const rpc = vi.fn((def: { name: string }) => {
      if (def.name === "herdr.quota.refresh-agy") {
        return new Promise((resolve) => { resolveQuota = resolve; });
      }
      return Promise.resolve({ reconnected: [], skipped: [] });
    });
    const buttons: { remove: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn>; input: any }[] = [];
    const addComposerPill = vi.fn((input: any) => {
      const remove = vi.fn();
      const update = vi.fn();
      buttons.push({ input, remove, update });
      return { update, remove };
    });
    const cleanup = registerHerdrHome({ paseo: { agents: { list } }, rpc, addComposerPill, openScreen: vi.fn() } as never);
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce());

    observer.snapshot({
      entries: [
        { agent: agent("agy-1", { provider: "herdr-agy", runtimeInfo: { model: "google/gemini-4-neon-high" } }) },
        { agent: agent("claude-1", { provider: "herdr-claude" }) },
      ],
      pageInfo: { hasMore: false, nextCursor: null },
    });

    // Only herdr-agy gets the Quota pill, registered right after Herdr (BEFORE herdr-model so it stays visible on mobile), and never auto-invoked!
    expect(buttons.filter((b) => b.input.agentId === "agy-1").map((b) => b.input.id)).toEqual([
      "herdr-home",
      "herdr-quota",
      "herdr-model",
    ]);
    const quotaButtons = buttons.filter((b) => b.input.id === "herdr-quota");
    expect(quotaButtons).toHaveLength(1);
    expect(quotaButtons[0]!.input).toMatchObject({
      agentId: "agy-1",
      button: { label: "Quota", icon: "Gauge", title: "Refresh Antigravity quota" },
    });
    expect(rpc.mock.calls.some((call) => call[0]?.name === "herdr.quota.refresh-agy")).toBe(false);

    // Double-tapping while in-flight fires exactly ONE RPC call without mutating button.update mid-press
    const firstTap = quotaButtons[0]!.input.button.behavior.onPress();
    const secondTap = quotaButtons[0]!.input.button.behavior.onPress();
    expect(rpc.mock.calls.filter((call) => call[0]?.name === "herdr.quota.refresh-agy")).toHaveLength(1);
    expect(quotaButtons[0]!.update).not.toHaveBeenCalled();

    resolveQuota({ fiveHour: { usedPercent: 18 } });
    await Promise.all([firstTap, secondTap]);

    // Rejected RPC propagates so Paseo displays a native error toast, while still releasing the in-flight guard
    rpc.mockRejectedValueOnce(new Error("Quota was refreshed recently; wait 45s before refreshing again."));
    await expect(quotaButtons[0]!.input.button.behavior.onPress()).rejects.toThrow(/wait 45s/i);

    // Archiving removes the Quota pill cleanly
    observer.update({ type: "agent_update", payload: { kind: "upsert", agent: agent("agy-1", { provider: "herdr-agy", archivedAt: "today" }) } });
    expect(quotaButtons[0]!.remove).toHaveBeenCalledOnce();
    cleanup();
  });

  it("Quota composer pill throws an explicit error when client.rpc is unavailable instead of returning silently", async () => {
    let observer!: { snapshot(input: any): void; update(input: any): void };
    const subscribe = vi.fn((value: typeof observer) => { observer = value; });
    const list = vi.fn(async () => ({ subscription: { subscribe } }));
    const buttons: { remove: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn>; input: any }[] = [];
    const addComposerPill = vi.fn((input: any) => {
      const remove = vi.fn();
      const update = vi.fn();
      buttons.push({ input, remove, update });
      return { update, remove };
    });
    const cleanup = registerHerdrHome({ paseo: { agents: { list } }, addComposerPill, openScreen: vi.fn() } as never);
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce());

    observer.snapshot({
      entries: [{ agent: agent("agy-2", { provider: "herdr-agy" }) }],
      pageInfo: { hasMore: false, nextCursor: null },
    });

    const quotaPill = buttons.find((b) => b.input.id === "herdr-quota")!;
    await expect(quotaPill.input.button.behavior.onPress()).rejects.toThrow(/Quota refresh RPC is unavailable/i);
    cleanup();
  });
});
