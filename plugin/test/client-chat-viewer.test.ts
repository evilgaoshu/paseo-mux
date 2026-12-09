import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { overviewAgentSchema, type OverviewAgent } from "../shared/rpc.js";

type EffectEntry = {
  deps: readonly unknown[] | undefined;
  cleanup?: (() => void) | void;
  effect: () => (() => void) | void;
};

let stateValues: unknown[] = [];
let stateIdx = 0;
let refValues: { current: unknown }[] = [];
let refIdx = 0;
let effectEntries: EffectEntry[] = [];
let effectIdx = 0;
let pendingEffects: number[] = [];

function resetHookRuntime() {
  for (const entry of effectEntries) entry.cleanup?.();
  stateValues = [];
  stateIdx = 0;
  refValues = [];
  refIdx = 0;
  effectEntries = [];
  effectIdx = 0;
  pendingEffects = [];
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function renderComponent<T>(fn: () => T): T {
  stateIdx = 0;
  refIdx = 0;
  effectIdx = 0;
  pendingEffects = [];
  const result = fn();
  for (const idx of pendingEffects) {
    const entry = effectEntries[idx]!;
    entry.cleanup?.();
    entry.cleanup = entry.effect();
  }
  return result;
}

let mockProvider: string | null = "mux-claude";
let mockForeground = true;
const mockMarkSeen = vi.fn(async (_input: Record<string, unknown>) => ({ cleared: true }));

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: <T,>(init: T | (() => T)) => {
      const idx = stateIdx++;
      if (!(idx in stateValues)) {
        stateValues[idx] = typeof init === "function" ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        stateValues[idx] = typeof next === "function" ? (next as (prev: T) => T)(stateValues[idx] as T) : next;
      };
      return [stateValues[idx] as T, setState] as const;
    },
    useRef: <T,>(init: T) => {
      const idx = refIdx++;
      if (!(idx in refValues)) refValues[idx] = { current: init };
      return refValues[idx] as { current: T };
    },
    useEffect: (effect: () => (() => void) | void, deps?: readonly unknown[]) => {
      const idx = effectIdx++;
      const prev = effectEntries[idx];
      if (!prev) {
        effectEntries[idx] = { deps, effect };
        pendingEffects.push(idx);
      } else if (deps === undefined || depsChanged(prev.deps, deps)) {
        prev.deps = deps;
        prev.effect = effect;
        pendingEffects.push(idx);
      }
    },
  };
});

vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: vi.fn() },
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useAgent: (_agentId: string, selector?: (agent: { provider: string }) => unknown) => {
    if (mockProvider === null) return null;
    const snap = { provider: mockProvider };
    return selector ? selector(snap) : snap;
  },
  usePaseo: () => ({}),
  useRpc: () => mockMarkSeen,
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  copyText: vi.fn(),
  useToast: () => ({ show: vi.fn(), error: vi.fn() }),
}));

vi.mock("@tanstack/react-query", () => ({
  useMutation: vi.fn(),
  useQuery: vi.fn(),
  useQueryClient: () => ({ setQueryData: vi.fn(), invalidateQueries: vi.fn() }),
}));

vi.mock("../client/ui/hooks.js", async () => {
  // Computed specifier: keep react-native ambient types out of server tsconfig.json.
  const hooksPath = "../client/ui/hooks.js";
  const actual = (await vi.importActual(hooksPath)) as Record<string, unknown>;
  return {
    ...actual,
    useAppForeground: () => mockForeground,
  };
});

beforeEach(() => {
  vi.useFakeTimers();
  mockProvider = "mux-claude";
  mockForeground = true;
  mockMarkSeen.mockReset().mockResolvedValue({ cleared: true });
  resetHookRuntime();
});

afterEach(() => {
  resetHookRuntime();
  vi.useRealTimers();
});

async function loadChatViewer() {
  // Computed specifier: server tsconfig checks tests without JSX; Vitest resolves chat-viewer.tsx at runtime.
  const modPath = "../client/chat-viewer.js";
  return (await import(modPath)) as {
    CHAT_VIEWER_RENEW_MS: number;
    MuxChatViewer: (props: Record<string, unknown>) => null;
  };
}

describe("MuxChatViewer", () => {
  it("sends viewing:true on mount, renews every 20s, and sends viewing:false on background and unmount", async () => {
    const { CHAT_VIEWER_RENEW_MS, MuxChatViewer } = await loadChatViewer();
    const out = renderComponent(() => MuxChatViewer({ agentId: "agent-1", workspaceId: "ws-1" }));
    expect(out).toBeNull();
    expect(mockMarkSeen).toHaveBeenCalledTimes(1);
    const firstCall = mockMarkSeen.mock.calls[0]![0];
    expect(firstCall).toMatchObject({ agentId: "agent-1", viewing: true });
    expect(typeof firstCall.viewerId).toBe("string");
    const viewerId = firstCall.viewerId as string;

    vi.advanceTimersByTime(CHAT_VIEWER_RENEW_MS);
    expect(mockMarkSeen).toHaveBeenCalledTimes(2);
    expect(mockMarkSeen.mock.calls[1]![0]).toEqual({ agentId: "agent-1", viewing: true, viewerId });

    // Backgrounding releases the lease and stops renewal.
    mockForeground = false;
    renderComponent(() => MuxChatViewer({ agentId: "agent-1", workspaceId: "ws-1" }));
    expect(mockMarkSeen).toHaveBeenCalledTimes(3);
    expect(mockMarkSeen.mock.calls[2]![0]).toEqual({ agentId: "agent-1", viewing: false, viewerId });

    vi.advanceTimersByTime(CHAT_VIEWER_RENEW_MS * 3);
    expect(mockMarkSeen).toHaveBeenCalledTimes(3);

    // Returning to foreground re-acquires with the same viewerId; unmount releases.
    mockForeground = true;
    renderComponent(() => MuxChatViewer({ agentId: "agent-1", workspaceId: "ws-1" }));
    expect(mockMarkSeen).toHaveBeenCalledTimes(4);
    expect(mockMarkSeen.mock.calls[3]![0]).toEqual({ agentId: "agent-1", viewing: true, viewerId });

    resetHookRuntime();
    expect(mockMarkSeen).toHaveBeenCalledTimes(5);
    expect(mockMarkSeen.mock.calls[4]![0]).toEqual({ agentId: "agent-1", viewing: false, viewerId });
  });

  it("does nothing for non-mux providers and swallows RPC rejections cleanly", async () => {
    const { MuxChatViewer } = await loadChatViewer();
    mockProvider = "claude";
    renderComponent(() => MuxChatViewer({ agentId: "agent-native", workspaceId: "ws-1" }));
    expect(mockMarkSeen).not.toHaveBeenCalled();

    resetHookRuntime();
    mockProvider = "mux-pi";
    mockMarkSeen.mockRejectedValue(new Error("unknown rpc mux.pane.seen"));
    expect(() => renderComponent(() => MuxChatViewer({ agentId: "agent-pi", workspaceId: "ws-1" }))).not.toThrow();
    await Promise.resolve();
    expect(mockMarkSeen).toHaveBeenCalledTimes(1);
  });

  it("releases the viewer lease when the desktop/web window blurs and re-acquires on focus", async () => {
    const listeners = new Map<string, Set<() => void>>();
    let hasFocus = false;
    const origDoc = (globalThis as { document?: unknown }).document;
    const origWin = (globalThis as { window?: unknown }).window;
    (globalThis as { document?: unknown }).document = { hasFocus: () => hasFocus };
    (globalThis as { window?: unknown }).window = {
      addEventListener: (type: string, fn: () => void) => {
        const set = listeners.get(type) ?? new Set<() => void>();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: () => void) => {
        listeners.get(type)?.delete(fn);
      },
    };
    try {
      const { CHAT_VIEWER_RENEW_MS, MuxChatViewer } = await loadChatViewer();
      // Initially unfocused desktop window: must NOT acquire viewer lease.
      renderComponent(() => MuxChatViewer({ agentId: "agent-1", workspaceId: "ws-1" }));
      expect(mockMarkSeen).not.toHaveBeenCalled();

      // Window gains focus -> acquires lease.
      hasFocus = true;
      for (const fn of listeners.get("focus") ?? []) fn();
      renderComponent(() => MuxChatViewer({ agentId: "agent-1", workspaceId: "ws-1" }));
      expect(mockMarkSeen).toHaveBeenCalledTimes(1);
      const viewerId = mockMarkSeen.mock.calls[0]![0].viewerId as string;
      expect(mockMarkSeen.mock.calls[0]![0]).toEqual({ agentId: "agent-1", viewing: true, viewerId });

      // Window blurs (user switches apps) -> releases lease and stops renewing.
      hasFocus = false;
      for (const fn of listeners.get("blur") ?? []) fn();
      renderComponent(() => MuxChatViewer({ agentId: "agent-1", workspaceId: "ws-1" }));
      expect(mockMarkSeen).toHaveBeenCalledTimes(2);
      expect(mockMarkSeen.mock.calls[1]![0]).toEqual({ agentId: "agent-1", viewing: false, viewerId });

      vi.advanceTimersByTime(CHAT_VIEWER_RENEW_MS * 3);
      expect(mockMarkSeen).toHaveBeenCalledTimes(2);

      // Unmount cleans up window listeners cleanly.
      resetHookRuntime();
      expect(listeners.get("focus")?.size ?? 0).toBe(0);
      expect(listeners.get("blur")?.size ?? 0).toBe(0);
    } finally {
      if (origDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = origDoc;
      if (origWin === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = origWin;
    }
  });
});

describe("clearFinishedUnseenInOverview", () => {
  const makeAgent = (id: string, extra: Partial<OverviewAgent> = {}): OverviewAgent =>
    overviewAgentSchema.parse({
      terminalId: id,
      paneId: `p-${id}`,
      name: null,
      title: id,
      kind: "pi",
      harness: "Pi",
      provider: "mux-pi",
      status: "idle",
      cwd: "/repo",
      paseoAgentId: null,
      attachCommand: "x",
      attach: null,
      inputReady: true,
      canRestart: false,
      ...extra,
    });

  it("optimistically clears finishedUnseen only for matching panes and preserves reference when unchanged", async () => {
    // Computed specifier: keep react-native ambient types out of server tsconfig.json.
    const hooksPath = "../client/ui/hooks.js";
    const { clearFinishedUnseenInOverview } = (await import(hooksPath)) as {
      clearFinishedUnseenInOverview: <T>(data: T, match: { terminalId?: string; agentId?: string }) => T;
    };
    const overview = {
      workspaces: [
        {
          tabs: [
            {
              agents: [
                makeAgent("hc:t1", { finishedUnseen: true, paseoAgentId: "a1" }),
                makeAgent("hc:t2", { finishedUnseen: true, paseoAgentId: "a2" }),
              ],
            },
          ],
        },
      ],
    };

    const byTerminal = clearFinishedUnseenInOverview(overview, { terminalId: "hc:t1" });
    expect(byTerminal).not.toBe(overview);
    expect(byTerminal.workspaces[0]!.tabs[0]!.agents[0]!.finishedUnseen).toBe(false);
    expect(byTerminal.workspaces[0]!.tabs[0]!.agents[1]!.finishedUnseen).toBe(true);

    // Clearing an already-seen pane returns the same object reference.
    expect(clearFinishedUnseenInOverview(byTerminal, { terminalId: "hc:t1" })).toBe(byTerminal);

    // Clearing by paseoAgentId also works.
    const byAgent = clearFinishedUnseenInOverview(byTerminal, { agentId: "a2" });
    expect(byAgent.workspaces[0]!.tabs[0]!.agents[1]!.finishedUnseen).toBe(false);
  });
});
