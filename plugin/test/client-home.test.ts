import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginTheme } from "@getpaseo/plugin";
import { bindMuxChat, createMuxTerminal, launchMuxAgent, openMuxTerminal, openNewPane } from "../client/actions.js";
import { availableLaunchAgents } from "../client/helpers.js";
import type { ThemeColors } from "../client/ui/theme-colors.js";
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
  it("reports an accurate Rex-app note for local and remote Rex panes without calling openMuxTerminal (QA-17)", async () => {
    const open = vi.fn();
    const localRex = await openNewPane({ workspaces: { open } } as never, { terminalId: "rex:block:b1", paneId: "rex:block:b1", cwd: "/repo", attach: null }, "/repo", "work");
    expect(localRex).toEqual({
      agentId: null,
      note: "Created a new pane in work. Rex panes can't be attached in Paseo — open it in the Rex app.",
    });
    const remoteRex = await openNewPane({ workspaces: { open } } as never, { terminalId: "rex:homelab/block:b2", paneId: "rex:homelab/block:b2", cwd: null, attach: null }, "/srv", "homelab-ws");
    expect(remoteRex).toEqual({
      agentId: null,
      note: "Created a new pane in homelab-ws. Rex panes can't be attached in Paseo — open it in the Rex app.",
    });
    expect(open).not.toHaveBeenCalled();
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

  it("forwards explicit model, thinkingOptionId, and modeId (including slash-qualified Pi model IDs) to workspace.agents.create", async () => {
    const createAgent = vi.fn(async () => ({ id: "chat-launched-3" }));
    const openProject = vi.fn(async (cwd: string) => ({ workspace: { id: "ws-launch", workspaceDirectory: cwd } }));
    const paseo = fakePaseo({ openProject, createAgent });
    try {
      await launchMuxAgent(paseo, "/repo", "mux-agy", {
        title: "repo",
        workspaceId: "hc:ws:1",
        model: "gemini-4-neon",
        thinkingOptionId: "high",
        modeId: "auto",
      });
      expect(createAgent).toHaveBeenLastCalledWith(expect.objectContaining({
        workspaceId: "ws-launch",
        config: expect.objectContaining({
          provider: "mux-agy",
          model: "gemini-4-neon",
          thinkingOptionId: "high",
          modeId: "auto",
          providerOptions: { muxWorkspaceId: "hc:ws:1" },
        }),
      }));

      // Slash-qualified Pi model IDs keep everything after the first `/` as the model ID.
      await launchMuxAgent(paseo, "/repo", "mux-pi", {
        model: "anthropic/claude-sonnet-4-6",
        thinkingOptionId: "medium",
      });
      expect(createAgent).toHaveBeenLastCalledWith(expect.objectContaining({
        config: expect.objectContaining({
          provider: "mux-pi",
          model: "anthropic/claude-sonnet-4-6",
          thinkingOptionId: "medium",
        }),
      }));
      const piCall = (createAgent.mock.calls as unknown[][]).at(-1)?.[0] as { config?: { modeId?: unknown } } | undefined;
      expect(piCall?.config?.modeId).toBeUndefined();

      // Blank values fall back to native-default and omit thinkingOptionId/modeId.
      await launchMuxAgent(paseo, "/repo", "mux-claude", {
        model: "   ",
        thinkingOptionId: "  ",
        modeId: "",
      });
      const blankCall = (createAgent.mock.calls as unknown[][]).at(-1)?.[0] as {
        config?: { model?: unknown; thinkingOptionId?: unknown; modeId?: unknown };
      } | undefined;
      expect(blankCall?.config?.model).toBe("native-default");
      expect(blankCall?.config?.thinkingOptionId).toBeUndefined();
      expect(blankCall?.config?.modeId).toBeUndefined();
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

type EffectEntry = {
  deps: readonly unknown[] | undefined;
  cleanup?: (() => void) | undefined;
  effect: () => (() => void) | undefined;
};

interface ComponentInstance {
  type: (props: Record<string, unknown>) => unknown;
  props: Record<string, unknown>;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ deps: readonly unknown[] | undefined; value: unknown }>;
  effects: EffectEntry[];
  child: ComponentInstance | null;
  unmounted: boolean;
}

interface ElementNode {
  type: unknown;
  props?: Record<string, unknown>;
}

let activeInstance: ComponentInstance | null = null;
let stateIdx = 0;
let refIdx = 0;
let memoIdx = 0;
let effectIdx = 0;
let pendingEffects: number[] = [];

const mountedRoots = new Set<ComponentInstance>();

function unmountInstance(inst: ComponentInstance | null): void {
  if (!inst || inst.unmounted) return;
  inst.unmounted = true;
  unmountInstance(inst.child);
  inst.child = null;
  for (const entry of inst.effects) entry.cleanup?.();
  inst.effects = [];
  mountedRoots.delete(inst);
}

function createInstance(
  type: (props: Record<string, unknown>) => unknown,
  props: Record<string, unknown>,
): ComponentInstance {
  const inst: ComponentInstance = {
    type,
    props,
    states: [],
    refs: [],
    memos: [],
    effects: [],
    child: null,
    unmounted: false,
  };
  mountedRoots.add(inst);
  return inst;
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function renderInstance(inst: ComponentInstance): unknown {
  const prevActive = activeInstance;
  const prevState = stateIdx;
  const prevRef = refIdx;
  const prevMemo = memoIdx;
  const prevEffect = effectIdx;
  const prevPending = pendingEffects;

  activeInstance = inst;
  stateIdx = 0;
  refIdx = 0;
  memoIdx = 0;
  effectIdx = 0;
  pendingEffects = [];

  const result = inst.type(inst.props);
  const toRun = pendingEffects;

  activeInstance = prevActive;
  stateIdx = prevState;
  refIdx = prevRef;
  memoIdx = prevMemo;
  effectIdx = prevEffect;
  pendingEffects = prevPending;

  let leaf: unknown = result;
  if (
    result &&
    typeof result === "object" &&
    "type" in result &&
    typeof (result as { type: unknown }).type === "function"
  ) {
    const el = result as { type: (props: Record<string, unknown>) => unknown; props?: Record<string, unknown> };
    const nextProps = el.props ?? {};
    if (inst.child && inst.child.type === el.type) {
      inst.child.props = nextProps;
    } else {
      unmountInstance(inst.child);
      inst.child = {
        type: el.type,
        props: nextProps,
        states: [],
        refs: [],
        memos: [],
        effects: [],
        child: null,
        unmounted: false,
      };
    }
    leaf = renderInstance(inst.child);
  } else if (inst.child) {
    unmountInstance(inst.child);
    inst.child = null;
  }

  for (const idx of toRun) {
    const entry = inst.effects[idx]!;
    entry.cleanup?.();
    entry.cleanup = entry.effect();
  }

  return leaf;
}

function resetAllMounted(): void {
  for (const root of [...mountedRoots]) unmountInstance(root);
  mountedRoots.clear();
  activeInstance = null;
  stateIdx = 0;
  refIdx = 0;
  memoIdx = 0;
  effectIdx = 0;
  pendingEffects = [];
}

interface MockAgentSnapshot {
  id: string;
  provider: string;
  workspaceId?: string | null;
  status?: string | null;
  archivedAt?: string | null;
  lastError?: string | null;
  runtimeInfo?: { model?: string | null; thinkingOptionId?: string | null } | null;
  cwd?: string | null;
  title?: string | null;
  metadata?: Readonly<Record<string, unknown>> | null;
}

interface MockFullAgent extends MockAgentSnapshot {
  lastError?: string | null;
  runtimeInfo?: { model?: string | null; thinkingOptionId?: string | null } | null;
}

const mockAgentSnapshots = new Map<string, MockAgentSnapshot | null>();
const mockFullAgents = new Map<string, MockFullAgent | null>();
const mockAgentUpdateHandlers = new Map<string, Set<(update: { kind: string; agent?: MockFullAgent; agentId?: string }) => void>>();

const mockAgentsList = vi.fn();
const mockAgentRefresh = vi.fn(async (agentId: string) => {
  const full = mockFullAgents.get(agentId) ?? null;
  return full ? { agent: full } : null;
});
const mockAgentReload = vi.fn(async (_agentId: string) => ({}));
const mockProvidersListModels = vi.fn(async (_provider: string) => ({ models: [{ id: "native-default" }] }));
const mockProvidersRefresh = vi.fn(async (_opts: unknown) => ({}));
const mockReconnectRpc = vi.fn(async (_input: unknown): Promise<unknown> => ({ reconnected: [], skipped: [] }));
const mockResyncRpc = vi.fn(
  async (_input: unknown): Promise<unknown> => ({ synced: true, status: "idle", reason: "idle", errorCleared: true }),
);
const mockToastError = vi.fn();
const mockToastShow = vi.fn();
let mockRpcSupported = true;
let mockResyncRpcSupported = true;
let mockToastSupported = true;
let mockPaseoInstance: Record<string, unknown>;

function makeMockPaseo() {
  return {
    agents: {
      list: mockAgentsList,
      ref: (agentId: string) => ({
        id: agentId,
        current: () => null,
        refresh: () => mockAgentRefresh(agentId),
        reload: () => mockAgentReload(agentId),
        subscribe: (handler: (update: { kind: string; agent?: MockFullAgent; agentId?: string }) => void) => {
          let set = mockAgentUpdateHandlers.get(agentId);
          if (!set) {
            set = new Set();
            mockAgentUpdateHandlers.set(agentId, set);
          }
          set.add(handler);
          return () => {
            set?.delete(handler);
          };
        },
      }),
    },
    providers: {
      listModels: mockProvidersListModels,
      refresh: mockProvidersRefresh,
    },
  };
}

mockPaseoInstance = makeMockPaseo();

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: <T,>(init: T | (() => T)) => {
      const inst = activeInstance!;
      const idx = stateIdx++;
      if (!(idx in inst.states)) {
        inst.states[idx] = typeof init === "function" ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        if (inst.unmounted) return;
        inst.states[idx] =
          typeof next === "function" ? (next as (prev: T) => T)(inst.states[idx] as T) : next;
      };
      return [inst.states[idx] as T, setState] as const;
    },
    useRef: <T,>(init: T) => {
      const inst = activeInstance!;
      const idx = refIdx++;
      if (!(idx in inst.refs)) inst.refs[idx] = { current: init };
      return inst.refs[idx] as { current: T };
    },
    useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => {
      const inst = activeInstance!;
      const idx = memoIdx++;
      const prev = inst.memos[idx];
      if (!prev || deps === undefined || depsChanged(prev.deps, deps)) {
        const value = factory();
        inst.memos[idx] = { deps, value };
        return value;
      }
      return prev.value as T;
    },
    useEffect: (effect: () => (() => void) | undefined, deps?: readonly unknown[]) => {
      const inst = activeInstance!;
      const idx = effectIdx++;
      const prev = inst.effects[idx];
      if (!prev) {
        inst.effects[idx] = { deps, effect };
        pendingEffects.push(idx);
      } else if (deps === undefined || depsChanged(prev.deps, deps)) {
        prev.deps = deps;
        prev.effect = effect;
        pendingEffects.push(idx);
      }
    },
    useCallback: <T,>(fn: T) => fn,
  };
});

const appStateListeners = new Set<(state: string) => void>();
const appStateMock: {
  currentState: string | undefined;
  addEventListener: ReturnType<typeof vi.fn>;
} = {
  currentState: "active",
  addEventListener: vi.fn((_event: string, listener: (state: string) => void) => {
    appStateListeners.add(listener);
    return { remove: vi.fn(() => { appStateListeners.delete(listener); }) };
  }),
};

function setMockAppState(next: string): void {
  appStateMock.currentState = next;
  for (const listener of [...appStateListeners]) listener(next);
}

vi.mock("react-native", () => ({
  AppState: appStateMock,
  Platform: { OS: "web", select: (opts: { default?: string }) => opts.default ?? "monospace" },
  Text: "Text",
  View: "View",
}));

const mockOverviewRpc = vi.fn(async (_input?: unknown): Promise<unknown> => ({ workspaces: [] }));
const mockFoldersSuggestRpc = vi.fn(async (_input?: unknown): Promise<unknown> => ({ resolved: "/home/me", entries: [] }));

vi.mock("@getpaseo/plugin/client", () => ({
  useAgent: (agentId: string, selector?: (agent: MockAgentSnapshot) => unknown) => {
    const snap = mockAgentSnapshots.get(agentId) ?? null;
    if (!snap) return null;
    return selector ? selector(snap) : snap;
  },
  usePaseo: () => mockPaseoInstance,
  useRpc: (contract?: { name?: string }) => {
    if (contract?.name === "mux.overview") return mockOverviewRpc;
    if (contract?.name === "mux.folders.suggest") return mockFoldersSuggestRpc;
    if (contract?.name === "mux.chat.resync") return mockRpcSupported && mockResyncRpcSupported ? mockResyncRpc : undefined;
    return mockRpcSupported ? mockReconnectRpc : undefined;
  },
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  ComposerPill: "ComposerPill",
  Icon: "Icon",
  useToast: () => (mockToastSupported ? { error: mockToastError, show: mockToastShow } : undefined),
}));

const DARK_COLORS: ThemeColors = {
  surface0: "#181B1A",
  surface1: "#1E2120",
  surface2: "#272A29",
  border: "#252B2A",
  foreground: "#fafafa",
  foregroundMuted: "#A1A5A4",
  accent: "#20744A",
  accentForeground: "#ffffff",
  statusSuccess: "#6cb17b",
  statusWarning: "#c09664",
  statusDanger: "#d8847b",
};

const darkTheme = { colors: DARK_COLORS } as unknown as PluginTheme;

async function loadHomeModule() {
  // Computed specifier: server tsconfig checks tests without JSX; Vitest resolves the .tsx at run time.
  const modPath = "../client/home.js";
  return (await import(modPath)) as {
    MAX_RUNTIME_MODEL_BADGE_LENGTH: number;
    AGENT_DETAIL_FOREGROUND_COOLDOWN_MS: number;
    AUTO_RECONNECT_FOREGROUND_COOLDOWN_MS: number;
    formatReconnectSkipReason: (reason: unknown) => string;
    needsReconnect: (agent: { status?: string | null; lastError?: string | null } | null | undefined) => boolean;
    MuxHomePill: (props: Record<string, unknown>) => unknown;
    MuxTerminalPill: (props: Record<string, unknown>) => unknown;
    MuxReconnectPill: (props: Record<string, unknown>) => unknown;
  };
}

function makePillProps(overrides: Record<string, unknown> = {}) {
  return {
    agentId: "agent-1",
    workspaceId: "ws-1",
    theme: darkTheme,
    host: { id: "local", label: "Local" },
    layout: { compact: false, platform: "web" },
    openScreen: vi.fn(),
    openPopover: vi.fn(),
    ...overrides,
  };
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("Declarative Mux composer pills", () => {
  beforeEach(() => {
    resetAllMounted();
    appStateListeners.clear();
    appStateMock.currentState = "active";
    appStateMock.addEventListener.mockClear();
    Reflect.deleteProperty(globalThis, "document");
    mockAgentSnapshots.clear();
    mockFullAgents.clear();
    mockAgentUpdateHandlers.clear();
    mockAgentsList.mockClear();
    mockAgentRefresh.mockClear();
    mockAgentReload.mockClear();
    mockProvidersListModels.mockClear();
    mockProvidersRefresh.mockClear();
    mockReconnectRpc.mockReset();
    mockReconnectRpc.mockResolvedValue({ reconnected: [], skipped: [] });
    mockResyncRpc.mockReset();
    mockResyncRpc.mockResolvedValue({ synced: true, status: "idle", reason: "idle", errorCleared: true });
    mockToastError.mockClear();
    mockToastShow.mockClear();
    mockRpcSupported = true;
    mockResyncRpcSupported = true;
    mockToastSupported = true;
    mockPaseoInstance = makeMockPaseo();
  });

  afterEach(() => {
    resetAllMounted();
    Reflect.deleteProperty(globalThis, "document");
    vi.useRealTimers();
  });

  it("evaluates reconnect predicates with exact rules", async () => {
    const { needsReconnect } = await loadHomeModule();
    expect(needsReconnect(null)).toBe(false);
    expect(needsReconnect({ status: "idle", lastError: "old error" })).toBe(false);
    expect(needsReconnect({ status: "error", lastError: null })).toBe(true);
    expect(needsReconnect({ status: "closed", lastError: null })).toBe(false);
    expect(needsReconnect({ status: "closed", lastError: "Provider connection closed" })).toBe(true);
  });

  it("renders MuxHomePill only for unarchived Mux chats and opens OVERVIEW_SCREEN_ID", async () => {
    const { MuxHomePill } = await loadHomeModule();
    expect(typeof MuxHomePill).toBe("function");

    // Live Mux chat renders Home pill and opens mux-overview on press.
    mockAgentSnapshots.set("mux-1", { id: "mux-1", provider: "mux-claude", workspaceId: "ws-1", status: "idle" });
    const openScreen = vi.fn();
    const muxRoot = createInstance(MuxHomePill, makePillProps({ agentId: "mux-1", openScreen }));
    const pill = renderInstance(muxRoot) as ElementNode;
    expect(pill).not.toBeNull();
    expect(pill.type).toBe("ComposerPill");
    expect(pill.props).toMatchObject({
      icon: "House",
      label: "Mux",
      title: "Open Mux home",
      onPress: expect.any(Function),
    });
    (pill.props!.onPress as () => void)();
    expect(openScreen).toHaveBeenCalledExactlyOnceWith({ screenId: "mux-overview" });

    // Non-Mux native chat renders null.
    mockAgentSnapshots.set("native-1", { id: "native-1", provider: "codex", workspaceId: "ws-1", status: "idle" });
    const nativeRoot = createInstance(MuxHomePill, makePillProps({ agentId: "native-1" }));
    expect(renderInstance(nativeRoot)).toBeNull();

    // Archived Mux chat renders null.
    mockAgentSnapshots.set("arch-1", { id: "arch-1", provider: "mux-pi", workspaceId: "ws-1", archivedAt: "2026-12-12T00:00:00Z" });
    const archivedRoot = createInstance(MuxHomePill, makePillProps({ agentId: "arch-1" }));
    expect(renderInstance(archivedRoot)).toBeNull();

    // Missing snapshot or empty workspaceId renders null.
    const missingRoot = createInstance(MuxHomePill, makePillProps({ agentId: "missing-1" }));
    expect(renderInstance(missingRoot)).toBeNull();
    const noWsRoot = createInstance(MuxHomePill, makePillProps({ agentId: "mux-1", workspaceId: "" }));
    expect(renderInstance(noWsRoot)).toBeNull();

    expect(mockAgentsList).not.toHaveBeenCalled();
  });

  it("deduplicates single-agent refresh across MuxTerminalPill and MuxReconnectPill and refreshes catalog for unlisted models/thinking across mux-* providers", async () => {
    const { MuxTerminalPill, MuxReconnectPill } = await loadHomeModule();
    const sharedSnapshot: MockAgentSnapshot = { id: "pi-1", provider: "mux-pi", workspaceId: "ws-1", status: "idle" };
    mockAgentSnapshots.set("pi-1", sharedSnapshot);
    mockFullAgents.set("pi-1", {
      id: "pi-1",
      provider: "mux-pi",
      workspaceId: "ws-1",
      status: "idle",
      cwd: "/repo",
      runtimeInfo: { model: "newapi/deepseek-v4.1-flash", thinkingOptionId: "medium" },
      metadata: { mux: { backend: "tmux", terminalId: "tmux:%0", paneId: "tmux:%0", workspaceId: "tmux:ws:$0" } },
    });

    const terminalRoot = createInstance(MuxTerminalPill, makePillProps({ agentId: "pi-1" }));
    const reconnectRoot = createInstance(MuxReconnectPill, makePillProps({ agentId: "pi-1" }));
    renderInstance(terminalRoot);
    renderInstance(reconnectRoot);
    await flushMicrotasks();

    // Both pills share one single-agent refresh for the same snapshot.
    expect(mockAgentRefresh).toHaveBeenCalledExactlyOnceWith("pi-1");
    expect(mockAgentsList).not.toHaveBeenCalled();

    // Re-render with fetched runtimeInfo -> triggers catalog refresh for unlisted runtime model + thinking.
    expect(renderInstance(reconnectRoot)).toBeNull();
    await flushMicrotasks();
    expect(mockProvidersRefresh).toHaveBeenCalledExactlyOnceWith({ providers: ["mux-pi"] });

    // Non-Pi Mux chats also trigger catalog refresh when their runtime model/thinking is missing from Paseo's list.
    mockAgentSnapshots.set("claude-1", { id: "claude-1", provider: "mux-claude", workspaceId: "ws-1", status: "idle" });
    mockFullAgents.set("claude-1", {
      id: "claude-1",
      provider: "mux-claude",
      workspaceId: "ws-1",
      status: "idle",
      runtimeInfo: { model: "claude-opus-4-6", thinkingOptionId: "high" },
    });
    const claudeRoot = createInstance(MuxReconnectPill, makePillProps({ agentId: "claude-1" }));
    renderInstance(claudeRoot);
    await flushMicrotasks();
    renderInstance(claudeRoot);
    await flushMicrotasks();
    expect(mockProvidersRefresh).toHaveBeenCalledWith({ providers: ["mux-claude"] });
  });

  it("renders MuxTerminalPill only for terminalAttach-capable backends (hiding Rex) and opens terminal", async () => {
    const { MuxTerminalPill } = await loadHomeModule();
    expect(typeof MuxTerminalPill).toBe("function");

    // Rex chat hides the Terminal pill (`terminalAttach === false`).
    mockAgentSnapshots.set("rex-a", {
      id: "rex-a",
      provider: "mux-codex",
      workspaceId: "ws-1",
      status: "idle",
      cwd: "/repo",
      metadata: { mux: { backend: "rex", terminalId: "rex:block:b1", paneId: "rex:block:b1", workspaceId: "rex:ws:1" } },
    });
    expect(renderInstance(createInstance(MuxTerminalPill, makePillProps({ agentId: "rex-a" })))).toBeNull();

    // tmux / herdr-core live chat renders Terminal ComposerPill.
    const termCreate = vi.fn(async () => ({ id: "paseo-term-1" }));
    const openWs = vi.fn(async () => ({ id: "ws-1", terminals: { create: termCreate } }));
    mockPaseoInstance = { ...makeMockPaseo(), workspaces: { open: openWs } } as never;
    mockAgentSnapshots.set("tmux-a", {
      id: "tmux-a",
      provider: "mux-claude",
      workspaceId: "ws-1",
      status: "idle",
      cwd: "/repo",
      title: "Fix tests",
      metadata: { mux: { backend: "tmux", terminalId: "tmux:%0", paneId: "tmux:%0", workspaceId: "tmux:ws:$0" } },
    });
    const pill = renderInstance(createInstance(MuxTerminalPill, makePillProps({ agentId: "tmux-a" }))) as ElementNode;
    expect(pill).not.toBeNull();
    expect(pill.props).toMatchObject({
      icon: "Terminal",
      label: "Terminal",
      title: "Terminal (tmux:%0 · local)",
    });

    (pill.props!.onPress as () => void)();
    await flushMicrotasks();
    expect(openWs).toHaveBeenCalledWith("/repo");
    expect(termCreate).toHaveBeenCalledWith({
      name: "tmux: Fix tests",
      command: "tmux",
      args: ["-u", "attach-session", "-t", "$0", ";", "select-pane", "-t", "%0"],
    });
  });

  it("passes on a change of the goal status alone", async () => {
    const { useMuxAgentDetail } = (await loadHomeModule()) as unknown as {
      useMuxAgentDetail: (agentId: string) => { muxMeta?: { goalStatus?: string | null } | null } | null;
    };
    mockPaseoInstance = makeMockPaseo() as never;
    // A snapshot without metadata, as Paseo 0.20 gives pills: the status comes from the subscribed detail.
    mockAgentSnapshots.set("goal-1", { id: "goal-1", provider: "mux-claude", status: "idle", workspaceId: "ws-1" });
    const read = () => useMuxAgentDetail("goal-1")?.muxMeta?.goalStatus ?? "none";
    const probe = createInstance(read, {});
    renderInstance(probe);
    const shownWith = (goalStatus: string | null) => {
      const agent = {
        id: "goal-1", provider: "mux-claude", status: "idle", workspaceId: "ws-1",
        metadata: { mux: { backend: "tmux", terminalId: "tmux:%0", paneId: "tmux:%0", workspaceId: "tmux:ws:$0", goalStatus } },
      };
      for (const update of mockAgentUpdateHandlers.get("goal-1")!) update({ kind: "upsert", agent } as never);
      return renderInstance(probe);
    };
    expect(shownWith(null)).toBe("none");
    expect(shownWith("active")).toBe("active");
    expect(shownWith("paused")).toBe("paused");
  });

  it("appends the background shell count to the Terminal pill label only when at least one shell runs (#543)", async () => {
    const { MuxTerminalPill } = await loadHomeModule();
    mockPaseoInstance = makeMockPaseo() as never;
    const labelFor = (id: string, backgroundShellCount?: unknown, backgroundTaskCount?: unknown): string => {
      mockAgentSnapshots.set(id, {
        id,
        provider: "mux-claude",
        workspaceId: "ws-1",
        status: "idle",
        cwd: "/repo",
        metadata: {
          mux: {
            backend: "tmux", terminalId: "tmux:%0", paneId: "tmux:%0", workspaceId: "tmux:ws:$0",
            ...(backgroundShellCount !== undefined ? { backgroundShellCount } : {}),
            ...(backgroundTaskCount !== undefined ? { backgroundTaskCount } : {}),
          },
        },
      });
      const pill = renderInstance(createInstance(MuxTerminalPill, makePillProps({ agentId: id }))) as ElementNode;
      expect(pill.props).toMatchObject({ icon: "Terminal", title: "Terminal (tmux:%0 · local)" });
      return pill.props!.label as string;
    };
    expect(labelFor("bg-1", 1)).toBe("Terminal · 1 shell");
    expect(labelFor("bg-2", 2)).toBe("Terminal · 2 shells");
    // 0, unknown (null), absent (older server) and malformed values leave the label unchanged.
    expect(labelFor("bg-3", 0)).toBe("Terminal");
    expect(labelFor("bg-4", null)).toBe("Terminal");
    expect(labelFor("bg-5")).toBe("Terminal");
    expect(labelFor("bg-6", "2")).toBe("Terminal");
    expect(labelFor("bg-7", -1)).toBe("Terminal");
    // Mixed agents and shells: the footer names only the total (#709).
    expect(labelFor("bg-8", null, 4)).toBe("Terminal · 4 background tasks");
    expect(labelFor("bg-9", 1, 0)).toBe("Terminal · 1 shell");
    expect(labelFor("bg-10", null, "4")).toBe("Terminal");
  });

  it("shows MuxReconnectPill on error or closed+lastError, auto-reconnects once, and handles manual loading/failure/retry", async () => {
    const { MuxReconnectPill } = await loadHomeModule();
    expect(typeof MuxReconnectPill).toBe("function");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Healthy Mux chat renders null and does not call reconnect RPC.
      mockAgentSnapshots.set("a", { id: "a", provider: "mux-pi", workspaceId: "ws-1", status: "idle" });
      mockFullAgents.set("a", { id: "a", provider: "mux-pi", workspaceId: "ws-1", status: "idle", lastError: null });
      const root = createInstance(MuxReconnectPill, makePillProps({ agentId: "a" }));
      expect(renderInstance(root)).toBeNull();
      await flushMicrotasks();
      expect(mockReconnectRpc).not.toHaveBeenCalled();

      // Transition to error -> shows Reconnect pill and fires non-forced auto-reconnect once.
      mockReconnectRpc
        .mockResolvedValueOnce({ reconnected: [], skipped: [] }) // auto-reconnect
        .mockRejectedValueOnce(new Error("daemon unreachable")) // first manual click rejects
        .mockResolvedValueOnce({ reconnected: [], skipped: ["a"] }) // second manual click skipped
        .mockResolvedValueOnce({ reconnected: ["a"], skipped: [] }); // third manual click succeeds

      mockAgentSnapshots.set("a", { id: "a", provider: "mux-pi", workspaceId: "ws-1", status: "error" });
      mockFullAgents.set("a", { id: "a", provider: "mux-pi", workspaceId: "ws-1", status: "error", lastError: null });
      const errPill = renderInstance(root) as ElementNode;
      expect(errPill).not.toBeNull();
      expect(errPill.type).toBe("ComposerPill");
      expect(errPill.props).toMatchObject({
        icon: "RefreshCw",
        label: "Reconnect",
        title: "Reconnect Mux chat",
        disabled: false,
      });
      expect(mockReconnectRpc).toHaveBeenCalledTimes(1);
      expect(mockReconnectRpc).toHaveBeenLastCalledWith({ agentId: "a" });

      // Re-rendering while still in error does not spam auto-reconnect.
      renderInstance(root);
      expect(mockReconnectRpc).toHaveBeenCalledTimes(1);

      // 1st manual press -> immediate loading state, then rejection failure notice.
      (errPill.props!.onPress as () => void)();
      expect(mockReconnectRpc).toHaveBeenCalledTimes(2);
      expect(mockReconnectRpc).toHaveBeenLastCalledWith({ agentId: "a", force: true });
      const loadingPill = renderInstance(root) as ElementNode;
      expect(loadingPill.props).toMatchObject({
        label: "Reconnecting…",
        title: "Reconnecting Mux chat…",
        disabled: true,
      });
      await flushMicrotasks();
      const failedPill = renderInstance(root) as ElementNode;
      expect(failedPill.props).toMatchObject({
        label: "Reconnect failed",
        title: "Reconnect failed: daemon unreachable. Tap to retry.",
        disabled: false,
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("daemon unreachable"));

      // 2nd manual press -> resolved `{ reconnected: [], skipped: ["a"] }` treated as failure notice.
      (failedPill.props!.onPress as () => void)();
      await flushMicrotasks();
      const skippedPill = renderInstance(root) as ElementNode;
      expect(skippedPill.props).toMatchObject({
        label: "Reconnect failed",
        title: "Reconnect failed: backend or pane is unavailable. Tap to retry.",
        disabled: false,
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("backend or pane is unavailable"));

      // 3rd manual press -> succeeds and restores normal Reconnect label.
      (skippedPill.props!.onPress as () => void)();
      await flushMicrotasks();
      const restoredPill = renderInstance(root) as ElementNode;
      expect(restoredPill.props).toMatchObject({
        label: "Reconnect",
        title: "Reconnect Mux chat",
        disabled: false,
      });

      // Recovery back to idle hides the pill.
      mockAgentSnapshots.set("a", { id: "a", provider: "mux-pi", workspaceId: "ws-1", status: "idle" });
      mockFullAgents.set("a", { id: "a", provider: "mux-pi", workspaceId: "ws-1", status: "idle", lastError: null });
      expect(renderInstance(root)).toBeNull();

      // Paseo 0.19+ Provider connection closed sets status="closed" + lastError (fetched via ref.refresh) -> shows pill & auto-reconnects.
      mockReconnectRpc.mockResolvedValueOnce({ reconnected: [], skipped: [] });
      mockAgentSnapshots.set("a", { id: "a", provider: "mux-pi", workspaceId: "ws-1", status: "closed" });
      mockFullAgents.set("a", {
        id: "a",
        provider: "mux-pi",
        workspaceId: "ws-1",
        status: "closed",
        lastError: "Provider connection closed",
      });
      // Before refresh resolves, lastError is unknown -> null.
      expect(renderInstance(root)).toBeNull();
      await flushMicrotasks();
      // After refresh resolves with lastError -> Reconnect pill appears and auto-reconnects.
      const closedPill = renderInstance(root) as ElementNode;
      expect(closedPill).not.toBeNull();
      expect(closedPill.props).toMatchObject({ label: "Reconnect" });
      expect(mockReconnectRpc).toHaveBeenLastCalledWith({ agentId: "a" });
    } finally {
      warn.mockRestore();
    }
  });

  it("falls back to paseo.agents.ref(agentId).reload() when reconnect RPC is unavailable and never unarchives an archived agent", async () => {
    const { MuxReconnectPill } = await loadHomeModule();
    mockRpcSupported = false;
    mockAgentSnapshots.set("a", { id: "a", provider: "mux-claude", workspaceId: "ws-1", status: "error" });
    mockFullAgents.set("a", { id: "a", provider: "mux-claude", workspaceId: "ws-1", status: "error", lastError: null });
    const root = createInstance(MuxReconnectPill, makePillProps({ agentId: "a" }));
    const pill = renderInstance(root) as ElementNode;
    expect(pill).not.toBeNull();
    await flushMicrotasks();
    expect(mockAgentReload).toHaveBeenCalledExactlyOnceWith("a");
    (pill.props!.onPress as () => void)();
    await flushMicrotasks();
    expect(mockAgentReload).toHaveBeenCalledTimes(2);

    // If the live daemon snapshot reports `archivedAt`, the fallback must refuse to call `reload()`.
    mockFullAgents.set("a", {
      id: "a",
      provider: "mux-claude",
      workspaceId: "ws-1",
      status: "error",
      lastError: null,
      archivedAt: "2026-12-23T00:00:00.000Z",
    });
    (pill.props!.onPress as () => void)();
    await flushMicrotasks();
    expect(mockAgentReload).toHaveBeenCalledTimes(2);
  });

  it("maps server reconnect skipReasons, shows error toast on manual click failure only, and stays silent on auto-reconnect failure (#247, #251)", async () => {
    const { formatReconnectSkipReason, MuxReconnectPill } = await loadHomeModule();
    expect(formatReconnectSkipReason("already_connected")).toBe("chat is already connected");
    expect(formatReconnectSkipReason("in_flight")).toBe("reconnect is already in progress");
    expect(formatReconnectSkipReason("cooldown")).toBe("reconnect was just attempted; try again in a moment");
    expect(formatReconnectSkipReason("backend_unavailable")).toBe("terminal backend is unavailable");
    expect(formatReconnectSkipReason("pane_unavailable")).toBe("pane or agent is no longer available");
    expect(formatReconnectSkipReason("reload_failed")).toBe("failed to reload the chat");
    expect(formatReconnectSkipReason("stopped")).toBe("Mux plugin is stopping");
    expect(formatReconnectSkipReason(undefined)).toBe("backend or pane is unavailable");
    expect(formatReconnectSkipReason("future_unknown_reason")).toBe("backend or pane is unavailable");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Simulate an older daemon without `mux.chat.resync` so manual `already_connected` exercises legacy copy.
      mockResyncRpcSupported = false;
      // Auto-reconnect rejection MUST NOT show a toast!
      mockReconnectRpc
        .mockRejectedValueOnce(new Error("auto failure"))
        .mockResolvedValueOnce({ reconnected: [], skipped: ["a"], skipReasons: { a: "already_connected" } })
        .mockResolvedValueOnce({ reconnected: [], skipped: ["a"], skipReasons: { a: "backend_unavailable" } })
        .mockResolvedValueOnce({ reconnected: [], skipped: ["a"], skipReasons: { a: "reload_failed" } })
        .mockResolvedValueOnce({ reconnected: [], skipped: ["a"] }) // legacy daemon without skipReasons
        .mockRejectedValueOnce(new Error("rpc timeout"))
        .mockResolvedValueOnce({ reconnected: ["a"], skipped: [] });

      mockAgentSnapshots.set("a", { id: "a", provider: "mux-claude", workspaceId: "ws-1", status: "error" });
      mockFullAgents.set("a", { id: "a", provider: "mux-claude", workspaceId: "ws-1", status: "error", lastError: null });
      const root = createInstance(MuxReconnectPill, makePillProps({ agentId: "a" }));
      const initialPill = renderInstance(root) as ElementNode;
      await flushMicrotasks();
      expect(mockToastError).not.toHaveBeenCalled();

      // Auto-reconnect skipped on another agent also MUST NOT show a toast.
      mockReconnectRpc.mockResolvedValueOnce({ reconnected: [], skipped: ["b"], skipReasons: { b: "pane_unavailable" } });
      mockAgentSnapshots.set("b", { id: "b", provider: "mux-claude", workspaceId: "ws-1", status: "error" });
      mockFullAgents.set("b", { id: "b", provider: "mux-claude", workspaceId: "ws-1", status: "error", lastError: null });
      // Restore queue order for "a" after checking auto-skip on "b"
      mockReconnectRpc.mockReset();
      mockReconnectRpc
        .mockResolvedValueOnce({ reconnected: [], skipped: ["b"], skipReasons: { b: "pane_unavailable" } })
        .mockResolvedValueOnce({ reconnected: [], skipped: ["a"], skipReasons: { a: "already_connected" } })
        .mockResolvedValueOnce({ reconnected: [], skipped: ["a"], skipReasons: { a: "backend_unavailable" } })
        .mockResolvedValueOnce({ reconnected: [], skipped: ["a"], skipReasons: { a: "reload_failed" } })
        .mockResolvedValueOnce({ reconnected: [], skipped: ["a"] })
        .mockRejectedValueOnce(new Error("rpc timeout"))
        .mockResolvedValueOnce({ reconnected: ["a"], skipped: [] });

      const rootB = createInstance(MuxReconnectPill, makePillProps({ agentId: "b" }));
      renderInstance(rootB);
      await flushMicrotasks();
      expect(mockToastError).not.toHaveBeenCalled();

      // Manual click 1: already_connected -> specific reason in title AND toast.error
      (initialPill.props!.onPress as () => void)();
      await flushMicrotasks();
      const pill1 = renderInstance(root) as ElementNode;
      expect(pill1.props).toMatchObject({
        label: "Reconnect failed",
        title: "Reconnect failed: chat is already connected. Tap to retry.",
      });
      expect(mockToastError).toHaveBeenLastCalledWith("Reconnect failed: chat is already connected");

      // Manual click 2: backend_unavailable
      (pill1.props!.onPress as () => void)();
      await flushMicrotasks();
      const pill2 = renderInstance(root) as ElementNode;
      expect(pill2.props).toMatchObject({
        title: "Reconnect failed: terminal backend is unavailable. Tap to retry.",
      });
      expect(mockToastError).toHaveBeenLastCalledWith("Reconnect failed: terminal backend is unavailable");

      // Manual click 3: reload_failed
      (pill2.props!.onPress as () => void)();
      await flushMicrotasks();
      const pill3 = renderInstance(root) as ElementNode;
      expect(pill3.props).toMatchObject({
        title: "Reconnect failed: failed to reload the chat. Tap to retry.",
      });
      expect(mockToastError).toHaveBeenLastCalledWith("Reconnect failed: failed to reload the chat");

      // Manual click 4: legacy daemon without skipReasons -> fallback copy + toast
      (pill3.props!.onPress as () => void)();
      await flushMicrotasks();
      const pill4 = renderInstance(root) as ElementNode;
      expect(pill4.props).toMatchObject({
        title: "Reconnect failed: backend or pane is unavailable. Tap to retry.",
      });
      expect(mockToastError).toHaveBeenLastCalledWith("Reconnect failed: backend or pane is unavailable");

      // Manual click 5: RPC rejection -> error message in toast
      (pill4.props!.onPress as () => void)();
      await flushMicrotasks();
      const pill5 = renderInstance(root) as ElementNode;
      expect(pill5.props).toMatchObject({
        title: "Reconnect failed: rpc timeout. Tap to retry.",
      });
      expect(mockToastError).toHaveBeenLastCalledWith("Reconnect failed: rpc timeout");
      const toastCountBeforeSuccess = mockToastError.mock.calls.length;

      // Manual click 6: succeeds -> no new error toast
      (pill5.props!.onPress as () => void)();
      await flushMicrotasks();
      expect(mockToastError).toHaveBeenCalledTimes(toastCountBeforeSuccess);

      // Old host without toast API degrades cleanly without throwing
      mockToastSupported = false;
      mockReconnectRpc.mockResolvedValueOnce({ reconnected: [], skipped: ["a"], skipReasons: { a: "in_flight" } });
      const pillAfterSuccess = renderInstance(root) as ElementNode;
      (pillAfterSuccess.props!.onPress as () => void)();
      await flushMicrotasks();
      expect((renderInstance(root) as ElementNode).props).toMatchObject({
        label: "Reconnect failed",
        title: "Reconnect failed: reconnect is already in progress. Tap to retry.",
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("gates useMuxAgentDetail and catalog refresh on foreground state across AppState & visibilityState with cooldown on foreground catch-up (#251)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const visibilityListeners = new Set<() => void>();
    const fakeDocument = {
      visibilityState: "hidden",
      addEventListener: vi.fn((_type: string, cb: () => void) => { visibilityListeners.add(cb); }),
      removeEventListener: vi.fn((_type: string, cb: () => void) => { visibilityListeners.delete(cb); }),
    };
    Object.defineProperty(globalThis, "document", { value: fakeDocument, configurable: true, writable: true });
    const setVisibility = (next: "visible" | "hidden") => {
      fakeDocument.visibilityState = next;
      for (const listener of [...visibilityListeners]) listener();
    };

    const { AGENT_DETAIL_FOREGROUND_COOLDOWN_MS, MuxTerminalPill, MuxReconnectPill } = await loadHomeModule();

    // Mounted while Web tab is hidden -> zero refresh or catalog requests sent!
    const snap1: MockAgentSnapshot = { id: "bg-1", provider: "mux-pi", workspaceId: "ws-1", status: "idle" };
    mockAgentSnapshots.set("bg-1", snap1);
    mockFullAgents.set("bg-1", {
      id: "bg-1",
      provider: "mux-pi",
      workspaceId: "ws-1",
      status: "idle",
      cwd: "/repo",
      runtimeInfo: { model: "anthropic/claude-opus-4-6", thinkingOptionId: "high" },
      metadata: { mux: { backend: "tmux", terminalId: "tmux:%1", paneId: "tmux:%1", workspaceId: "tmux:ws:$0" } },
    });

    const terminalRoot = createInstance(MuxTerminalPill, makePillProps({ agentId: "bg-1" }));
    const reconnectRoot = createInstance(MuxReconnectPill, makePillProps({ agentId: "bg-1" }));
    renderInstance(terminalRoot);
    renderInstance(reconnectRoot);
    await flushMicrotasks();
    expect(mockAgentRefresh).not.toHaveBeenCalled();
    expect(mockProvidersListModels).not.toHaveBeenCalled();

    // Snapshot updates while still hidden -> still zero requests!
    mockAgentSnapshots.set("bg-1", { id: "bg-1", provider: "mux-pi", workspaceId: "ws-1", status: "running" });
    renderInstance(terminalRoot);
    renderInstance(reconnectRoot);
    await flushMicrotasks();
    expect(mockAgentRefresh).not.toHaveBeenCalled();

    // Tab becomes visible -> exactly ONE shared catch-up refresh across both pills (and catalog refresh catches up).
    setVisibility("visible");
    renderInstance(terminalRoot);
    renderInstance(reconnectRoot);
    await flushMicrotasks();
    expect(mockAgentRefresh).toHaveBeenCalledTimes(1);
    renderInstance(reconnectRoot);
    await flushMicrotasks();
    expect(mockProvidersRefresh).toHaveBeenCalledTimes(1);

    // Rapid background -> foreground flap within cooldown (via RN AppState) -> ZERO extra refresh requests!
    setMockAppState("background");
    renderInstance(terminalRoot);
    renderInstance(reconnectRoot);
    vi.advanceTimersByTime(AGENT_DETAIL_FOREGROUND_COOLDOWN_MS - 1_000);
    setMockAppState("active");
    renderInstance(terminalRoot);
    renderInstance(reconnectRoot);
    await flushMicrotasks();
    expect(mockAgentRefresh).toHaveBeenCalledTimes(1);

    // Background -> foreground AFTER cooldown elapsed -> ONE shared catch-up refresh!
    setMockAppState("background");
    renderInstance(terminalRoot);
    renderInstance(reconnectRoot);
    vi.advanceTimersByTime(AGENT_DETAIL_FOREGROUND_COOLDOWN_MS);
    setMockAppState("active");
    renderInstance(terminalRoot);
    renderInstance(reconnectRoot);
    await flushMicrotasks();
    expect(mockAgentRefresh).toHaveBeenCalledTimes(2);

    // If a new snapshot arrived while backgrounded and user returns WITHIN cooldown, catch up once immediately
    // (still deduplicated across both pills) so runtimeInfo/lastError never stay stale.
    setMockAppState("background");
    renderInstance(terminalRoot);
    renderInstance(reconnectRoot);
    mockAgentSnapshots.set("bg-1", { id: "bg-1", provider: "mux-pi", workspaceId: "ws-1", status: "closed" });
    renderInstance(terminalRoot);
    renderInstance(reconnectRoot);
    expect(mockAgentRefresh).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1_000);
    setMockAppState("active");
    renderInstance(terminalRoot);
    renderInstance(reconnectRoot);
    await flushMicrotasks();
    expect(mockAgentRefresh).toHaveBeenCalledTimes(3);
  });

  it("gates MuxReconnectPill auto-reconnect on foreground with cooldown while never restricting manual user clicks (#251)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000);
    const { AUTO_RECONNECT_FOREGROUND_COOLDOWN_MS, MuxReconnectPill } = await loadHomeModule();

    // Enter error state while RN AppState is background -> ZERO auto-reconnect!
    appStateMock.currentState = "background";
    mockAgentSnapshots.set("rec-bg", { id: "rec-bg", provider: "mux-claude", workspaceId: "ws-1", status: "error" });
    mockFullAgents.set("rec-bg", { id: "rec-bg", provider: "mux-claude", workspaceId: "ws-1", status: "error", lastError: null });

    const root = createInstance(MuxReconnectPill, makePillProps({ agentId: "rec-bg" }));
    const bgPill = renderInstance(root) as ElementNode;
    expect(bgPill).not.toBeNull();
    await flushMicrotasks();
    expect(mockReconnectRpc).not.toHaveBeenCalled();

    // User manual click MUST NEVER be restricted even if backgrounded or within cooldown!
    (bgPill.props!.onPress as () => void)();
    expect(mockReconnectRpc).toHaveBeenCalledTimes(1);
    expect(mockReconnectRpc).toHaveBeenLastCalledWith({ agentId: "rec-bg", force: true });
    await flushMicrotasks();

    // Return to foreground -> fires ONE non-forced auto-reconnect.
    setMockAppState("active");
    renderInstance(root);
    await flushMicrotasks();
    expect(mockReconnectRpc).toHaveBeenCalledTimes(2);
    expect(mockReconnectRpc).toHaveBeenLastCalledWith({ agentId: "rec-bg" });

    // Rapid background -> foreground within cooldown -> ZERO extra auto-reconnects.
    setMockAppState("background");
    renderInstance(root);
    vi.advanceTimersByTime(AUTO_RECONNECT_FOREGROUND_COOLDOWN_MS - 1_000);
    setMockAppState("active");
    renderInstance(root);
    await flushMicrotasks();
    expect(mockReconnectRpc).toHaveBeenCalledTimes(2);

    // Manual click immediately during cooldown STILL works immediately!
    const fgPill = renderInstance(root) as ElementNode;
    (fgPill.props!.onPress as () => void)();
    expect(mockReconnectRpc).toHaveBeenCalledTimes(3);
    expect(mockReconnectRpc).toHaveBeenLastCalledWith({ agentId: "rec-bg", force: true });
    await flushMicrotasks();

    // Background -> foreground AFTER cooldown elapsed while still in error -> ONE catch-up auto-reconnect!
    setMockAppState("background");
    renderInstance(root);
    vi.advanceTimersByTime(AUTO_RECONNECT_FOREGROUND_COOLDOWN_MS);
    setMockAppState("active");
    renderInstance(root);
    await flushMicrotasks();
    expect(mockReconnectRpc).toHaveBeenCalledTimes(4);
    expect(mockReconnectRpc).toHaveBeenLastCalledWith({ agentId: "rec-bg" });
  });

  it.each([
    ["errored", { status: "error", lastError: null }],
    ["closed with an error", { status: "closed", lastError: "Provider connection closed" }],
  ])("offers no Reconnect or Sync status on a read-only chat that %s, and reconnects nothing by itself", async (_name, state) => {
    const { MuxReconnectPill } = await loadHomeModule();
    const agentId = `ro-${state.status}`;
    const metadata = { mux: { backend: "tmux", terminalId: "tmux:%0", paneId: "tmux:%0", workspaceId: "tmux:ws:$0", outcome: "readonly" } };
    const snapshot = { id: agentId, provider: "mux-claude", workspaceId: "ws-1", metadata, ...state };
    mockAgentSnapshots.set(agentId, snapshot);
    mockFullAgents.set(agentId, snapshot);

    const root = createInstance(MuxReconnectPill, makePillProps({ agentId }));
    renderInstance(root);
    await flushMicrotasks();
    expect(renderInstance(root)).toBeNull();
    expect(mockReconnectRpc).not.toHaveBeenCalled();
    expect(mockResyncRpc).not.toHaveBeenCalled();
  });

  it("switches MuxReconnectPill to Sync status on already_connected, invokes mux.chat.resync, and handles unknown/readonly/stopped/disconnected/rejection", async () => {
    const { MuxReconnectPill } = await loadHomeModule();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // 1. Auto-check returning already_connected silently switches pill to "Sync status" (no error toast).
      mockReconnectRpc.mockResolvedValueOnce({
        reconnected: [],
        skipped: ["sync-a"],
        skipReasons: { "sync-a": "already_connected" },
      });
      mockAgentSnapshots.set("sync-a", { id: "sync-a", provider: "mux-claude", workspaceId: "ws-1", status: "error" });
      mockFullAgents.set("sync-a", { id: "sync-a", provider: "mux-claude", workspaceId: "ws-1", status: "error", lastError: null });

      const root = createInstance(MuxReconnectPill, makePillProps({ agentId: "sync-a" }));
      renderInstance(root);
      await flushMicrotasks();
      expect(mockToastError).not.toHaveBeenCalled();

      const syncPill = renderInstance(root) as ElementNode;
      expect(syncPill.props).toMatchObject({
        icon: "RefreshCw",
        label: "Sync status",
        title: "Sync chat status with the terminal",
        disabled: false,
      });

      // Tapping Sync status shows "Syncing…" (disabled) while in-flight, then settles to idle on `{ synced: true, status: "idle" }`.
      let resolveResync!: (value: unknown) => void;
      mockResyncRpc.mockImplementationOnce(
        () => new Promise((resolve) => { resolveResync = resolve; }),
      );
      (syncPill.props!.onPress as () => void)();
      expect(mockResyncRpc).toHaveBeenCalledExactlyOnceWith({ agentId: "sync-a" });
      const syncingPill = renderInstance(root) as ElementNode;
      expect(syncingPill.props).toMatchObject({
        label: "Syncing…",
        title: "Syncing chat status with the terminal…",
        disabled: true,
      });
      resolveResync({ synced: true, status: "idle", reason: "idle", errorCleared: true });
      await flushMicrotasks();
      expect(mockToastError).not.toHaveBeenCalled();
      const settledPill = renderInstance(root) as ElementNode;
      expect(settledPill.props).toMatchObject({
        label: "Sync status",
        title: "Sync chat status with the terminal",
        disabled: false,
      });

      // 2. Resync returning "unknown" keeps "Sync status" label with retry title and shows error toast.
      mockResyncRpc.mockResolvedValueOnce({ synced: true, status: "unknown", reason: "status_unknown", errorCleared: false });
      (settledPill.props!.onPress as () => void)();
      await flushMicrotasks();
      const unknownPill = renderInstance(root) as ElementNode;
      expect(unknownPill.props).toMatchObject({
        label: "Sync status",
        title: "Turn state is still unknown; check the terminal, then tap Sync status to retry.",
        disabled: false,
      });
      expect(mockToastError).toHaveBeenLastCalledWith(
        "Sync status failed: turn state is still unknown; check the terminal.",
      );

      // 3. Resync returning "readonly", "stopped", and rejection report clear error toasts.
      mockResyncRpc.mockResolvedValueOnce({ synced: false, status: "readonly", reason: "session_readonly" });
      (unknownPill.props!.onPress as () => void)();
      await flushMicrotasks();
      expect(mockToastError).toHaveBeenLastCalledWith("Sync status failed: chat is read-only.");

      mockResyncRpc.mockResolvedValueOnce({ synced: false, status: "stopped", reason: "stopped" });
      ((renderInstance(root) as ElementNode).props!.onPress as () => void)();
      await flushMicrotasks();
      expect(mockToastError).toHaveBeenLastCalledWith("Sync status failed: Mux plugin is stopping.");

      mockResyncRpc.mockRejectedValueOnce(new Error("rpc unavailable"));
      ((renderInstance(root) as ElementNode).props!.onPress as () => void)();
      await flushMicrotasks();
      expect(mockToastError).toHaveBeenLastCalledWith("Sync status failed: rpc unavailable");

      // 4. Resync returning "disconnected" falls back to Reconnect once without infinite ping-pong.
      mockResyncRpc.mockResolvedValueOnce({ synced: false, status: "disconnected", reason: "not_connected" });
      mockReconnectRpc.mockResolvedValueOnce({ reconnected: ["sync-a"], skipped: [] });
      ((renderInstance(root) as ElementNode).props!.onPress as () => void)();
      await flushMicrotasks();
      expect(mockReconnectRpc).toHaveBeenLastCalledWith({ agentId: "sync-a", force: true });
      const backToReconnectPill = renderInstance(root) as ElementNode;
      expect(backToReconnectPill.props).toMatchObject({
        label: "Reconnect",
        title: "Reconnect Mux chat",
        disabled: false,
      });

      // 5. Manual click on Reconnect getting already_connected immediately invokes mux.chat.resync (and stops if resync returns disconnected).
      mockReconnectRpc.mockResolvedValueOnce({
        reconnected: [],
        skipped: ["sync-a"],
        skipReasons: { "sync-a": "already_connected" },
      });
      mockResyncRpc.mockResolvedValueOnce({ synced: false, status: "disconnected", reason: "not_connected" });
      const reconnectCallsBefore = mockReconnectRpc.mock.calls.length;
      const resyncCallsBefore = mockResyncRpc.mock.calls.length;
      (backToReconnectPill.props!.onPress as () => void)();
      await flushMicrotasks();
      expect(mockReconnectRpc).toHaveBeenCalledTimes(reconnectCallsBefore + 1);
      expect(mockResyncRpc).toHaveBeenCalledTimes(resyncCallsBefore + 1);
      expect((renderInstance(root) as ElementNode).props).toMatchObject({ label: "Reconnect" });

      // 6. Disconnected closed+lastError chat stays "Reconnect" (never switches to "Sync status").
      mockReconnectRpc.mockResolvedValueOnce({
        reconnected: [],
        skipped: ["closed-1"],
        skipReasons: { "closed-1": "pane_unavailable" },
      });
      mockAgentSnapshots.set("closed-1", {
        id: "closed-1",
        provider: "mux-pi",
        workspaceId: "ws-1",
        status: "closed",
        lastError: "Provider connection closed",
      });
      const closedRoot = createInstance(MuxReconnectPill, makePillProps({ agentId: "closed-1" }));
      renderInstance(closedRoot);
      await flushMicrotasks();
      const closedPill = renderInstance(closedRoot) as ElementNode;
      expect(closedPill.props).toMatchObject({
        label: "Reconnect",
        title: "Reconnect Mux chat",
      });
    } finally {
      warn.mockRestore();
    }
  });
});
