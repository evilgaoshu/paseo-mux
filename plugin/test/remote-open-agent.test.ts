import { DaemonRpcError } from "@getpaseo/client";
import { MutationObserver, QueriesObserver, QueryClient } from "@tanstack/query-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OVERVIEW_QUERY_KEY,
  type RemoteHostConnectionStatus,
  type RemoteHostSummary,
} from "../client/helpers.js";
import { rowActions, type RemoteHostTargetState } from "../client/helpers-row-actions.js";
import { MUX_METADATA_KEY, MUX_METADATA_VERSION } from "../shared/contracts.js";
import { MUX_BIND_OPTION, NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import {
  muxChatReadyRpc,
  muxPaneSeenRpc,
  overviewAgentSchema,
  overviewWorkspaceSchema,
  type OverviewAgent,
  type OverviewWorkspace,
} from "../shared/rpc.js";

type RemoteMachineStatus =
  | {
      readonly kind: "ready";
      readonly serverId: string;
      readonly hostLabel: string;
      readonly target: RemoteHostTargetState & { readonly serverId: string };
    }
  | {
      readonly kind: "loading";
      readonly serverId: string;
      readonly hostLabel: string;
    }
  | {
      readonly kind: "offline";
      readonly serverId: string;
      readonly hostLabel: string;
      readonly connectionStatus: RemoteHostConnectionStatus;
    }
  | {
      readonly kind: "missing-plugin";
      readonly serverId: string;
      readonly hostLabel: string;
    }
  | {
      readonly kind: "no-backend";
      readonly serverId: string;
      readonly hostLabel: string;
      readonly reason: string | null;
    }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "unmatched" }
  | {
      readonly kind: "query-error";
      readonly serverId: string;
      readonly hostLabel: string;
      readonly error: string;
    };

interface RemoteHostsState {
  readonly supported: boolean;
  readonly currentServerId: string | null;
  readonly byMachine: ReadonlyMap<string, RemoteMachineStatus>;
  readonly refreshRemote: (serverId?: string) => void;
  readonly markMissingPlugin: (serverId: string) => void;
  readonly recordOptimisticBind: (serverId: string, localTerminalId: string, remoteAgentId: string, harness: string) => void;
  readonly availableHosts?: readonly RemoteHostSummary[];
  readonly aliases?: Readonly<Record<string, string>>;
  readonly canEditAliases?: boolean;
  readonly savingAliases?: boolean;
  readonly aliasSaveError?: string | null;
  readonly setAlias?: (machine: string, serverId: string) => Promise<boolean>;
  readonly removeAlias?: (machine: string) => Promise<boolean>;
}

interface TestNavigation {
  openAgent: (input: { readonly agentId: string; readonly serverId?: string; readonly focusHost?: boolean }) => void;
  openWorkspace: (input: { readonly workspaceId: string }) => void;
}

interface HooksModule {
  CROSS_HOST_HISTORY_HINT: string;
  OPEN_AGENT_MUTATION_KEY: readonly ["mux", "open-agent"];
  isOpenAgentVariablesFor: (variables: unknown, terminalId: string) => boolean;
  useOpenAgentInFlight: (terminalId: string) => boolean;
  OPTIMISTIC_BIND_TTL_MS: number;
  REMOTE_HOST_QUERY_KEY_PREFIX: readonly ["mux", "remote-host"];
  REMOTE_HOST_REFETCH_MS: number;
  WINDOW_ATTENTION_CHECK_MS: number;
  WINDOW_IDLE_MS: number;
  remoteHostQueryKey: (serverId: string) => readonly ["mux", "remote-host", string];
  useRemoteHosts: (
    workspaces: readonly OverviewWorkspace[],
    currentServerId?: string | null,
    hostFilter?: string,
    backendFilter?: "all" | "herdr-core" | "rex" | "tmux",
  ) => RemoteHostsState;
  useOpenAgent: (
    navigation: TestNavigation,
    onChanged: () => void,
    remoteHosts?: RemoteHostsState | null,
  ) => {
    link: {
      isPending: boolean;
      isError: boolean;
      error: unknown;
      data: string | undefined;
      mutate: (input: { agent: OverviewAgent; label: string }) => void;
      mutateAsync: (input: { agent: OverviewAgent; label: string }) => Promise<string>;
    };
    open: (agent: OverviewAgent, label: string) => void;
  };
}

type EffectSlot = {
  deps: readonly unknown[] | undefined;
  cleanup?: (() => void) | undefined;
  effect: () => (() => void) | undefined;
};

interface HookRuntime {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ deps: readonly unknown[]; value: unknown }>;
  effects: EffectSlot[];
  onStateChange?: () => void;
}

let activeRuntime: HookRuntime | null = null;
let stateCursor = 0;
let refCursor = 0;
let memoCursor = 0;
let effectCursor = 0;
let pendingEffectIndices: number[] = [];

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((value, index) => !Object.is(value, prev[index]));
}

const reactHooks = {
  useState<T>(init: T | (() => T)): readonly [T, (next: T | ((prev: T) => T)) => void] {
    const runtime = activeRuntime!;
    const idx = stateCursor++;
    if (!(idx in runtime.states)) {
      runtime.states[idx] = typeof init === "function" ? (init as () => T)() : init;
    }
    const setState = (next: T | ((prev: T) => T)) => {
      const prev = runtime.states[idx] as T;
      const resolved = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
      if (!Object.is(prev, resolved)) {
        runtime.states[idx] = resolved;
        runtime.onStateChange?.();
      }
    };
    return [runtime.states[idx] as T, setState] as const;
  },
  useRef<T>(init: T): { current: T } {
    const runtime = activeRuntime!;
    const idx = refCursor++;
    if (!(idx in runtime.refs)) {
      runtime.refs[idx] = { current: init };
    }
    return runtime.refs[idx] as { current: T };
  },
  useMemo<T>(factory: () => T, deps: readonly unknown[]): T {
    const runtime = activeRuntime!;
    const idx = memoCursor++;
    const prev = runtime.memos[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      const value = factory();
      runtime.memos[idx] = { deps, value };
      return value;
    }
    return prev.value as T;
  },
  useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]): T {
    return reactHooks.useMemo(() => fn, deps);
  },
  useEffect(effect: () => (() => void) | undefined, deps?: readonly unknown[]): void {
    const runtime = activeRuntime!;
    const idx = effectCursor++;
    const prev = runtime.effects[idx];
    if (!prev) {
      runtime.effects[idx] = { deps, effect };
      pendingEffectIndices.push(idx);
    } else if (deps === undefined || depsChanged(prev.deps, deps)) {
      prev.deps = deps;
      prev.effect = effect;
      pendingEffectIndices.push(idx);
    }
  },
};

function mountHook<T>(renderFn: () => T): {
  readonly current: T;
  rerender: (nextFn?: () => T) => T;
  unmount: () => void;
} {
  let fn = renderFn;
  let latest!: T;
  let rendering = false;
  let dirty = false;
  let unmounted = false;

  const runtime: HookRuntime = {
    states: [],
    refs: [],
    memos: [],
    effects: [],
    onStateChange: () => {
      if (unmounted) return;
      if (rendering) {
        dirty = true;
        return;
      }
      runRender();
    },
  };

  function runRender(): T {
    rendering = true;
    try {
      let guard = 0;
      do {
        dirty = false;
        if (++guard > 25) throw new Error("Exceeded re-render limit in test hook harness");
        activeRuntime = runtime;
        stateCursor = 0;
        refCursor = 0;
        memoCursor = 0;
        effectCursor = 0;
        pendingEffectIndices = [];
        latest = fn();
        const toFlush = pendingEffectIndices;
        pendingEffectIndices = [];
        for (const idx of toFlush) {
          const slot = runtime.effects[idx]!;
          slot.cleanup?.();
          slot.cleanup = slot.effect();
        }
      } while (dirty && !unmounted);
      return latest;
    } finally {
      activeRuntime = null;
      rendering = false;
    }
  }

  runRender();

  return {
    get current() {
      return latest;
    },
    rerender(nextFn) {
      if (nextFn) fn = nextFn;
      return runRender();
    },
    unmount() {
      if (unmounted) return;
      unmounted = true;
      for (const slot of runtime.effects) {
        slot.cleanup?.();
      }
      runtime.effects = [];
    },
  };
}

let activeQueryClient: QueryClient;
let sdkMode: "modern" | "undefined-exports" | "throwing-getter" | "useHosts-throws" = "modern";
let mockHosts: readonly RemoteHostSummary[] = [];
let mockSettingsState: Record<string, unknown> | null = null;
let mockRemoteClients = new Map<string, MockRemoteClient>();
const getPaseoClientSpy = vi.fn((serverId: string) => {
  const client = mockRemoteClients.get(serverId);
  if (!client) throw new Error(`Host ${serverId} is not connected`);
  return client;
});
const useHostsSpy = vi.fn(() => {
  if (sdkMode === "useHosts-throws") {
    throw new Error("HostProvider is unavailable on this client");
  }
  return mockHosts;
});

let localPaseoMock: {
  workspaces: {
    open: ReturnType<typeof vi.fn>;
  };
};
let mockReadyRpc: ReturnType<typeof vi.fn>;
let mockPaneSeenRpc: ReturnType<typeof vi.fn>;

interface MockRemoteClient {
  agents: {
    list: ReturnType<typeof vi.fn>;
  };
  providers?: {
    listAvailable?: ReturnType<typeof vi.fn>;
  };
  workspaces: {
    open: ReturnType<typeof vi.fn>;
  };
}

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: reactHooks.useState,
    useRef: reactHooks.useRef,
    useMemo: reactHooks.useMemo,
    useCallback: reactHooks.useCallback,
    useEffect: reactHooks.useEffect,
  };
});

let mockPlatformOS: string | undefined = undefined;

vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
  Platform: {
    get OS() {
      return mockPlatformOS;
    },
  },
}));

vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => localPaseoMock,
  useRpc: (rpc: { name?: string }) => {
    if (rpc?.name === muxChatReadyRpc.name) return mockReadyRpc;
    if (rpc?.name === muxPaneSeenRpc.name) return mockPaneSeenRpc;
    return vi.fn(async () => ({}));
  },
  get useHosts() {
    if (sdkMode === "undefined-exports") return undefined;
    if (sdkMode === "throwing-getter") {
      throw new Error('[vitest] No "useHosts" export is defined on the "@getpaseo/plugin/client" mock');
    }
    return useHostsSpy;
  },
  get getPaseoClient() {
    if (sdkMode === "undefined-exports") return undefined;
    if (sdkMode === "throwing-getter") {
      throw new Error('[vitest] No "getPaseoClient" export is defined on the "@getpaseo/plugin/client" mock');
    }
    return getPaseoClientSpy;
  },
  get useSettings() {
    if (!mockSettingsState) return undefined;
    return () => mockSettingsState;
  },
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  copyText: vi.fn(async () => {}),
  useToast: () => mockToast,
}));

const mockToast = { show: vi.fn(), error: vi.fn() };

let lastUseQueriesInput: Array<Record<string, unknown>> | null = null;

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => activeQueryClient,
  useQuery: vi.fn(),
  // Not reactive (no re-render on change): enough for reading the count at render time.
  useIsMutating: (filters?: Record<string, unknown>) => activeQueryClient.isMutating(filters as never),
  useQueries: ({ queries }: { queries: Array<Record<string, unknown>> }) => {
    lastUseQueriesInput = queries;
    const defaulted = queries.map((opts) => activeQueryClient.defaultQueryOptions(opts as never));
    const [observer] = reactHooks.useState(() => new QueriesObserver(activeQueryClient, defaulted));
    const [, bump] = reactHooks.useState(0);
    reactHooks.useEffect(() => {
      const unsubscribe = observer.subscribe(() => {
        bump((n) => n + 1);
      });
      return () => {
        unsubscribe();
        observer.destroy();
      };
    }, [observer]);
    observer.setQueries(defaulted);
    // Match @tanstack/react-query v5 `useQueries` without `combine`: `trackResult()` allocates a new
    // outer array and per-query result wrappers on every render.
    return observer.getOptimisticResult(defaulted, undefined)[0].map((result) => ({ ...result }));
  },
  useMutation: (options: Record<string, unknown>) => {
    const [observer] = reactHooks.useState(() => new MutationObserver(activeQueryClient, options as never));
    const [, bump] = reactHooks.useState(0);
    observer.setOptions(options as never);
    reactHooks.useEffect(() => {
      return observer.subscribe(() => {
        bump((n) => n + 1);
      });
    }, [observer]);
    const current = observer.getCurrentResult();
    return {
      ...current,
      mutate: (vars: unknown, perCall?: unknown) => {
        observer.mutate(vars as never, perCall as never).catch(() => undefined);
      },
      mutateAsync: current.mutate,
    };
  },
}));

async function loadHooks(): Promise<HooksModule> {
  // Computed specifiers keep react-native ambient imports out of server tsconfig.json.
  const modPaths = ["../client/ui/hooks.js", "../client/ui/remote-hosts-probe.js", "../client/ui/remote-open.js", "../client/ui/window-focus.js"];
  const modules = await Promise.all(modPaths.map((modPath) => import(modPath) as Promise<Record<string, unknown>>));
  return Object.assign({}, ...modules) as HooksModule;
}

function makeAgent(overrides: Partial<OverviewAgent> = {}): OverviewAgent {
  const terminalId = overrides.terminalId ?? "hc:homelab/t3";
  return overviewAgentSchema.parse({
    backend: terminalId.startsWith("rex:") ? "rex" : terminalId.startsWith("tmux:") ? "tmux" : "herdr-core",
    terminalId,
    paneId: overrides.paneId ?? terminalId,
    name: null,
    title: "Quipu worker",
    kind: "agy",
    harness: "Antigravity",
    provider: "mux-agy",
    status: "idle",
    cwd: "/home/yue/repo/quipu",
    paseoAgentId: null,
    attachCommand: "herdr-core attach homelab/t3",
    attach: { command: "/usr/local/bin/herdr-core", args: ["attach", "homelab/t3"] },
    inputReady: null,
    canRestart: false,
    paneNumber: 1,
    finishedUnseen: true,
    ...overrides,
  });
}

function makeWorkspace(agents: readonly OverviewAgent[], id = "hc:ws:quipu"): OverviewWorkspace {
  return overviewWorkspaceSchema.parse({
    backend: "herdr-core",
    workspaceId: id,
    number: 1,
    label: "quipu",
    focused: true,
    cwd: "/home/yue/repo/quipu",
    status: "idle",
    tabs: [
      {
        tabId: `${id}:tab-1`,
        number: 1,
        label: "main",
        focused: true,
        status: "idle",
        agents: [...agents],
      },
    ],
  });
}

function muxMetadata(terminalId: string, extra: Record<string, unknown> = {}) {
  return {
    [MUX_METADATA_KEY]: {
      version: MUX_METADATA_VERSION,
      backend: "herdr-core",
      terminalId,
      paneId: terminalId,
      workspaceId: "hc:ws:quipu",
      harness: "agy",
      outcome: "active",
      sessionRef: { kind: "id", value: `sess-${terminalId}` },
      ...extra,
    },
  };
}

function makeRemoteAgentEntry(input: {
  id: string;
  terminalId?: string;
  updatedAt?: string;
  lastUserMessageAt?: string | null;
  archivedAt?: string | null;
  outcome?: "active" | "readonly";
  metadata?: Record<string, unknown>;
}) {
  return {
    agent: {
      id: input.id,
      provider: "mux-agy",
      cwd: "/home/yue/repo/quipu",
      status: "idle",
      createdAt: "2026-12-10T01:00:00.000Z",
      updatedAt: input.updatedAt ?? "2026-12-10T02:00:00.000Z",
      lastUserMessageAt: input.lastUserMessageAt ?? null,
      archivedAt: input.archivedAt ?? null,
      metadata:
        input.metadata ??
        (input.terminalId
          ? muxMetadata(input.terminalId, input.outcome ? { outcome: input.outcome } : {})
          : {}),
    },
    project: {},
  };
}

function makeMockRemoteClient(options: {
  entries?: ReturnType<typeof makeRemoteAgentEntry>[];
  providers?: Array<{ provider: string; available: boolean; error?: string | null }> | "throw" | "omit";
  createdAgentId?: string;
  createError?: unknown;
} = {}): MockRemoteClient & { workspaceAgentsCreate: ReturnType<typeof vi.fn> } {
  const workspaceAgentsCreate = vi.fn(async () => {
    if (options.createError) throw options.createError;
    return { id: options.createdAgentId ?? "remote-created-1" };
  });
  const client: MockRemoteClient & { workspaceAgentsCreate: ReturnType<typeof vi.fn> } = {
    agents: {
      list: vi.fn(async () => ({
        requestId: "req-list",
        entries: options.entries ?? [],
        pageInfo: { hasMore: false, nextCursor: null },
      })),
    },
    workspaces: {
      open: vi.fn(async (cwd: string) => ({
        id: `ws:${cwd}`,
        agents: { create: workspaceAgentsCreate },
      })),
    },
    workspaceAgentsCreate,
  };
  if (options.providers !== "omit") {
    client.providers = {
      listAvailable:
        options.providers === "throw"
          ? vi.fn(async () => {
              throw new Error("providers.listAvailable RPC unsupported");
            })
          : vi.fn(async () => ({
              requestId: "req-prov",
              fetchedAt: "2026-12-10T02:00:00.000Z",
              providers: options.providers ?? [
                { provider: "claude", available: true },
                { provider: "mux-agy", available: true },
                { provider: "mux-claude", available: true },
                { provider: "mux-codex", available: true },
                { provider: "mux-pi", available: false },
              ],
            })),
    };
  }
  return client;
}

function makeNavigation() {
  const openAgent =
    vi.fn<(input: { readonly agentId: string; readonly serverId?: string; readonly focusHost?: boolean }) => void>();
  const openWorkspace = vi.fn<(input: { readonly workspaceId: string }) => void>();
  return {
    openAgent,
    openWorkspace,
  };
}

const mountedCleanups: Array<() => void> = [];

function trackMount<T>(renderFn: () => T) {
  const handle = mountHook(renderFn);
  mountedCleanups.push(() => handle.unmount());
  return handle;
}

beforeEach(() => {
  activeQueryClient = new QueryClient();
  mockPlatformOS = undefined;
  sdkMode = "modern";
  mockHosts = [];
  mockSettingsState = null;
  mockRemoteClients = new Map();
  lastUseQueriesInput = null;
  getPaseoClientSpy.mockClear();
  useHostsSpy.mockClear();
  mockToast.show.mockClear();
  mockToast.error.mockClear();

  const localAgentsCreate = vi.fn(async () => ({ id: "local-created-1" }));
  localPaseoMock = {
    workspaces: {
      open: vi.fn(async (cwd: string) => ({
        id: `local-ws:${cwd}`,
        agents: { create: localAgentsCreate },
      })),
    },
  };
  mockReadyRpc = vi.fn(async () => ({ flushed: 1 }));
  mockPaneSeenRpc = vi.fn(async () => ({ cleared: true }));
});

afterEach(() => {
  while (mountedCleanups.length > 0) {
    mountedCleanups.pop()?.();
  }
  activeQueryClient.clear();
  Reflect.deleteProperty(globalThis, "document");
  Reflect.deleteProperty(globalThis, "window");
  vi.useRealTimers();
});

describe("useRemoteHosts", () => {
  it("probes online matched herdr-core and Rex hosts while ignoring local herdr-core, local Rex, and tmux panes", async () => {
    const { useRemoteHosts } = await loadHooks();
    mockHosts = [
      { serverId: "srv_local", label: "MacBook Pro", status: "online" },
      { serverId: "srv_homelab", label: "homelab", status: "online" },
    ];
    const remoteClient = makeMockRemoteClient({
      entries: [
        makeRemoteAgentEntry({ id: "remote-agent-t3", terminalId: "hc:t3" }),
        makeRemoteAgentEntry({
          id: "remote-archived",
          terminalId: "hc:t6",
          archivedAt: "2026-12-10T03:00:00.000Z",
        }),
        makeRemoteAgentEntry({
          id: "remote-frozen",
          terminalId: "hc:t14",
          outcome: "readonly",
        }),
      ],
    });
    mockRemoteClients.set("srv_homelab", remoteClient);

    const boundRemotePane = makeAgent({ terminalId: "hc:homelab/t3", paneId: "hc:homelab/t3" });
    const unboundRemotePane = makeAgent({ terminalId: "hc:homelab/t6", paneId: "hc:homelab/t6" });
    const localHcPane = makeAgent({ terminalId: "hc:t1", paneId: "hc:t1" });
    const localRexPane = makeAgent({ terminalId: "rex:block:local-1", paneId: "rex:block:local-1", attach: null });
    const rexRemotePane = makeAgent({
      terminalId: "rex:yue@100.112.26.64/block:b1",
      paneId: "rex:yue@100.112.26.64/block:b1",
      attach: null,
    });
    const tmuxPane = makeAgent({ terminalId: "tmux:%1", paneId: "tmux:%1" });

    const workspaces = [
      makeWorkspace([boundRemotePane, unboundRemotePane, localHcPane, localRexPane, rexRemotePane, tmuxPane]),
    ];

    const hook = trackMount(() => useRemoteHosts(workspaces, "srv_local"));

    // Starts loading for matched homelab and reports unmatched for the unconfigured Rex host; local/tmux panes never enter.
    expect(hook.current.supported).toBe(true);
    expect(hook.current.currentServerId).toBe("srv_local");
    expect([...hook.current.byMachine.keys()]).toEqual(["homelab", "yue@100.112.26.64"]);
    expect(hook.current.byMachine.get("yue@100.112.26.64")).toEqual({ kind: "unmatched" });

    await vi.waitFor(() => {
      expect(hook.current.byMachine.get("homelab")?.kind).toBe("ready");
    });

    // Only matched online hosts trigger getPaseoClient; unmatched Rex host and local/tmux panes do not.
    expect(getPaseoClientSpy).toHaveBeenCalledTimes(1);
    expect(getPaseoClientSpy).toHaveBeenCalledWith("srv_homelab");

    const status = hook.current.byMachine.get("homelab");
    expect(status?.kind).toBe("ready");
    if (status?.kind !== "ready") throw new Error("Expected ready");
    expect(status.serverId).toBe("srv_homelab");
    expect(status.hostLabel).toBe("homelab");
    expect(status.target.serverId).toBe("srv_homelab");
    expect(status.target.muxCapable).toBe(true);
    expect(status.target.boundAgents?.get("hc:t3")?.[0]?.agentId).toBe("remote-agent-t3");
    expect(status.target.boundAgents?.has("hc:t6")).toBe(false);
    // A frozen chat stays indexed (ranked after active ones), as a local frozen chat stays its pane's chat.
    expect(status.target.boundAgents?.get("hc:t14")?.map((chat) => [chat.agentId, chat.outcome])).toEqual([["remote-frozen", "readonly"]]);

    // Verify compatibility with rowActions for bound ("open") vs unbound ("bind").
    expect(
      rowActions(boundRemotePane, {
        canNavigate: true,
        remoteTarget: status.target,
        currentServerId: hook.current.currentServerId,
      }),
    ).toMatchObject({
      openAgent: "open",
      serverId: "srv_homelab",
      remoteAgentId: "remote-agent-t3",
    });
    expect(
      rowActions(unboundRemotePane, {
        canNavigate: true,
        remoteTarget: status.target,
        currentServerId: hook.current.currentServerId,
      }),
    ).toMatchObject({
      openAgent: "bind",
      serverId: "srv_homelab",
      remoteAgentId: null,
    });
  });

  it("paginates remote client.agents.list across cursors and deduplicates repeated entries", async () => {
    const { useRemoteHosts } = await loadHooks();
    mockHosts = [{ serverId: "srv_B", label: "homelab", status: "online" }];
    const remoteClient = makeMockRemoteClient();
    remoteClient.agents.list
      .mockResolvedValueOnce({
        requestId: "p1",
        entries: [
          makeRemoteAgentEntry({
            id: "dup-agent",
            terminalId: "hc:t1",
            updatedAt: "2026-12-10T01:00:00.000Z",
          }),
          makeRemoteAgentEntry({
            id: "page1-agent",
            terminalId: "hc:t2",
            updatedAt: "2026-12-10T02:00:00.000Z",
          }),
        ],
        pageInfo: { hasMore: true, nextCursor: "cur-2" },
      })
      .mockResolvedValueOnce({
        requestId: "p2",
        entries: [
          // Newer snapshot on page 2 shows dup-agent was archived.
          makeRemoteAgentEntry({
            id: "dup-agent",
            terminalId: "hc:t1",
            updatedAt: "2026-12-10T04:00:00.000Z",
            archivedAt: "2026-12-10T04:00:00.000Z",
          }),
          makeRemoteAgentEntry({
            id: "page2-agent",
            terminalId: "hc:t3",
            updatedAt: "2026-12-10T03:00:00.000Z",
          }),
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      });
    mockRemoteClients.set("srv_B", remoteClient);

    const workspaces = [makeWorkspace([makeAgent({ terminalId: "hc:homelab/t3" })])];
    const hook = trackMount(() => useRemoteHosts(workspaces, "srv_A"));

    await vi.waitFor(() => {
      expect(hook.current.byMachine.get("homelab")?.kind).toBe("ready");
    });

    expect(remoteClient.agents.list).toHaveBeenCalledTimes(2);
    expect(remoteClient.agents.list).toHaveBeenNthCalledWith(1, { page: { limit: 200 } });
    expect(remoteClient.agents.list).toHaveBeenNthCalledWith(2, { page: { limit: 200, cursor: "cur-2" } });

    const status = hook.current.byMachine.get("homelab");
    if (status?.kind !== "ready") throw new Error("Expected ready");
    expect(status.target.boundAgents?.has("hc:t1")).toBe(false);
    expect(status.target.boundAgents?.get("hc:t2")?.[0]?.agentId).toBe("page1-agent");
    expect(status.target.boundAgents?.get("hc:t3")?.[0]?.agentId).toBe("page2-agent");
  });

  it("handles providers.listAvailable without mux-*, with mux-*, and throwing/missing fallback", async () => {
    const { useRemoteHosts } = await loadHooks();
    mockHosts = [
      { serverId: "srv_no_mux", label: "nomux", status: "online" },
      { serverId: "srv_throws_prov", label: "oldprov", status: "online" },
      { serverId: "srv_no_prov_api", label: "noprov", status: "online" },
    ];

    mockRemoteClients.set(
      "srv_no_mux",
      makeMockRemoteClient({
        providers: [
          { provider: "claude", available: true },
          { provider: "codex", available: true },
        ],
      }),
    );
    mockRemoteClients.set(
      "srv_throws_prov",
      makeMockRemoteClient({
        providers: "throw",
        entries: [makeRemoteAgentEntry({ id: "a1", terminalId: "hc:t1" })],
      }),
    );
    mockRemoteClients.set(
      "srv_no_prov_api",
      makeMockRemoteClient({
        providers: "omit",
      }),
    );

    const workspaces = [
      makeWorkspace([
        makeAgent({ terminalId: "hc:nomux/t1" }),
        makeAgent({ terminalId: "hc:oldprov/t1" }),
        makeAgent({ terminalId: "hc:noprov/t1" }),
      ]),
    ];

    const hook = trackMount(() => useRemoteHosts(workspaces, "srv_local"));

    await vi.waitFor(() => {
      expect(hook.current.byMachine.get("nomux")?.kind).toBe("missing-plugin");
      expect(hook.current.byMachine.get("oldprov")?.kind).toBe("ready");
      expect(hook.current.byMachine.get("noprov")?.kind).toBe("ready");
    });

    expect(hook.current.byMachine.get("nomux")).toEqual({
      kind: "missing-plugin",
      serverId: "srv_no_mux",
      hostLabel: "nomux",
    });

    const oldProv = hook.current.byMachine.get("oldprov");
    if (oldProv?.kind !== "ready") throw new Error("Expected ready");
    expect(oldProv.target.muxCapable).toBe(true);
    expect(oldProv.target.muxProviders).toBeUndefined();
    expect(oldProv.target.boundAgents?.get("hc:t1")?.[0]?.agentId).toBe("a1");

    const noProv = hook.current.byMachine.get("noprov");
    if (noProv?.kind !== "ready") throw new Error("Expected ready");
    expect(noProv.target.muxCapable).toBe(true);
    expect(noProv.target.muxProviders).toBeUndefined();
  });

  it("leaves providers reported unavailable out of a remote host's mux providers", async () => {
    const { useRemoteHosts } = await loadHooks();
    mockHosts = [
      { serverId: "srv_homelab", label: "homelab", status: "online" },
      { serverId: "srv_muxdown", label: "muxdown", status: "online" },
    ];
    // Default provider list: mux-agy/claude/codex available, mux-pi reported unavailable.
    mockRemoteClients.set("srv_homelab", makeMockRemoteClient());
    mockRemoteClients.set(
      "srv_muxdown",
      makeMockRemoteClient({
        providers: [
          { provider: "claude", available: true },
          { provider: "mux-agy", available: false, error: null },
          { provider: "mux-pi", available: false, error: "No terminal backend is reachable: herdr-core socket missing" },
        ],
      }),
    );

    const piPane = makeAgent({ terminalId: "hc:homelab/t1", kind: "pi", harness: "Pi", provider: "mux-pi" });
    const workspaces = [makeWorkspace([piPane, makeAgent({ terminalId: "hc:muxdown/t1" })])];

    const hook = trackMount(() => useRemoteHosts(workspaces, "srv_local"));

    await vi.waitFor(() => {
      expect(hook.current.byMachine.get("homelab")?.kind).toBe("ready");
      expect(hook.current.byMachine.get("muxdown")?.kind).toBe("no-backend");
    });
    // paseo-mux is installed there (it lists mux-* providers), but none is usable: not "missing-plugin". The first
    // reason a provider gave is kept for the hint.
    expect(hook.current.byMachine.get("muxdown")).toEqual({
      kind: "no-backend",
      serverId: "srv_muxdown",
      hostLabel: "muxdown",
      reason: "No terminal backend is reachable: herdr-core socket missing",
    });

    const homelab = hook.current.byMachine.get("homelab");
    if (homelab?.kind !== "ready") throw new Error("Expected ready");
    expect([...(homelab.target.muxProviders ?? [])].sort()).toEqual(["mux-agy", "mux-claude", "mux-codex"]);
    // The unavailable harness isn't offered a bind on that host.
    expect(rowActions(piPane, { canNavigate: true, remoteTarget: homelab.target, currentServerId: "srv_local" }).openAgent).toBeNull();
  });

  it("isolates per-host query errors so one failing remote host never affects other remote hosts", async () => {
    vi.useFakeTimers();
    const { useRemoteHosts } = await loadHooks();
    mockHosts = [
      { serverId: "srv_healthy", label: "homelab", status: "online" },
      { serverId: "srv_broken_list", label: "lacc", status: "online" },
      { serverId: "srv_broken_borrow", label: "jpcc", status: "online" },
    ];

    mockRemoteClients.set(
      "srv_healthy",
      makeMockRemoteClient({
        entries: [makeRemoteAgentEntry({ id: "ok-chat", terminalId: "hc:t3" })],
      }),
    );
    const brokenListClient = makeMockRemoteClient();
    brokenListClient.agents.list.mockRejectedValue(new Error("WebSocket tunnel timed out"));
    mockRemoteClients.set("srv_broken_list", brokenListClient);
    // Notice srv_broken_borrow is intentionally omitted from mockRemoteClients so getPaseoClient throws synchronously.

    const workspaces = [
      makeWorkspace([
        makeAgent({ terminalId: "hc:homelab/t3" }),
        makeAgent({ terminalId: "hc:lacc/t1" }),
        makeAgent({ terminalId: "hc:jpcc/t2" }),
      ]),
    ];

    const hook = trackMount(() => useRemoteHosts(workspaces, "srv_local"));

    // Advance past OVERVIEW_RETRY_COUNT (1 retry after 1000ms) so failing queries settle into error state.
    await vi.advanceTimersByTimeAsync(1_200);

    expect(hook.current.byMachine.get("homelab")?.kind).toBe("ready");
    const healthy = hook.current.byMachine.get("homelab");
    if (healthy?.kind !== "ready") throw new Error("Expected healthy host ready");
    expect(healthy.target.boundAgents?.get("hc:t3")?.[0]?.agentId).toBe("ok-chat");

    expect(hook.current.byMachine.get("lacc")).toEqual({
      kind: "query-error",
      serverId: "srv_broken_list",
      hostLabel: "lacc",
      error: "WebSocket tunnel timed out",
    });
    expect(hook.current.byMachine.get("jpcc")).toEqual({
      kind: "query-error",
      serverId: "srv_broken_borrow",
      hostLabel: "jpcc",
      error: "Host srv_broken_borrow is not connected",
    });

    // A failed background refetch of a host that already loaded keeps its last good data: still ready, chats still open.
    const healthyClient = mockRemoteClients.get("srv_healthy")!;
    healthyClient.agents.list.mockRejectedValue(new Error("Wi-Fi dropped"));
    void activeQueryClient.invalidateQueries({ queryKey: ["mux", "remote-host", "srv_healthy"] });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(healthyClient.agents.list.mock.calls.length).toBeGreaterThan(1);
    const stillHealthy = hook.current.byMachine.get("homelab");
    if (stillHealthy?.kind !== "ready") throw new Error("Expected the last good data to keep homelab ready");
    expect(stillHealthy.target.boundAgents?.get("hc:t3")?.[0]?.agentId).toBe("ok-chat");
  });

  it("classifies offline, ambiguous, unmatched, and self-excluded (currentServerId) hosts without probing them", async () => {
    const { useRemoteHosts } = await loadHooks();
    mockHosts = [
      { serverId: "srv_self", label: "selfbox", status: "online" },
      { serverId: "srv_off", label: "sgcc", status: "offline" },
      { serverId: "srv_conn", label: "connecting-box", status: "connecting" },
      { serverId: "srv_dup_1", label: "dup", status: "online" },
      { serverId: "srv_dup_2", label: "dup", status: "offline" },
      // One host's label is another host's serverId: both online, but neither may claim `clash`.
      { serverId: "srv_clash", label: "clash", status: "online" },
      { serverId: "clash", label: "elsewhere", status: "online" },
    ];

    const workspaces = [
      makeWorkspace([
        makeAgent({ terminalId: "hc:selfbox/t1" }),
        makeAgent({ terminalId: "hc:sgcc/t2" }),
        makeAgent({ terminalId: "hc:connecting-box/t3" }),
        makeAgent({ terminalId: "hc:dup/t4" }),
        makeAgent({ terminalId: "hc:unknown-box/t5" }),
        makeAgent({ terminalId: "hc:clash/t6" }),
      ]),
    ];

    const hook = trackMount(() => useRemoteHosts(workspaces, "srv_self"));

    expect(getPaseoClientSpy).not.toHaveBeenCalled();
    // Self host is excluded -> unmatched.
    expect(hook.current.byMachine.get("selfbox")).toEqual({ kind: "unmatched" });
    expect(hook.current.byMachine.get("sgcc")).toEqual({
      kind: "offline",
      serverId: "srv_off",
      hostLabel: "sgcc",
      connectionStatus: "offline",
    });
    expect(hook.current.byMachine.get("connecting-box")).toEqual({
      kind: "offline",
      serverId: "srv_conn",
      hostLabel: "connecting-box",
      connectionStatus: "connecting",
    });
    expect(hook.current.byMachine.get("dup")).toEqual({ kind: "ambiguous" });
    expect(hook.current.byMachine.get("unknown-box")).toEqual({ kind: "unmatched" });
    expect(hook.current.byMachine.get("clash")).toEqual({ kind: "ambiguous" });
  });

  it("degrades cleanly to supported=false and unmatched on older Paseo clients or unmocked SDK exports", async () => {
    const { useRemoteHosts } = await loadHooks();
    const workspaces = [makeWorkspace([makeAgent({ terminalId: "hc:homelab/t3" })])];

    for (const mode of ["undefined-exports", "throwing-getter", "useHosts-throws"] as const) {
      sdkMode = mode;
      const hook = trackMount(() => useRemoteHosts(workspaces, "srv_local"));
      expect(hook.current.supported).toBe(false);
      expect(hook.current.byMachine.get("homelab")).toEqual({ kind: "unmatched" });
      // Re-rendering preserves hook order and remains stable.
      hook.rerender(() => useRemoteHosts(workspaces, "srv_local"));
      expect(hook.current.supported).toBe(false);
      expect(() => hook.current.refreshRemote()).not.toThrow();
      hook.unmount();
    }
  });

  it("keeps RemoteHostsState, byMachine, per-machine entries, and queries referentially stable across parent re-renders and unchanged polls, while updating immediately on real changes", async () => {
    const { useRemoteHosts } = await loadHooks();
    mockHosts = [
      { serverId: "srv_local", label: "MacBook Pro", status: "online" },
      { serverId: "srv_homelab", label: "homelab", status: "online" },
      { serverId: "srv_sgcc", label: "sgcc", status: "offline" },
    ];
    const remoteClient = makeMockRemoteClient({
      entries: [makeRemoteAgentEntry({ id: "remote-agent-t3", terminalId: "hc:t3" })],
    });
    mockRemoteClients.set("srv_homelab", remoteClient);

    let workspaces = [
      makeWorkspace([
        makeAgent({ terminalId: "hc:homelab/t3" }),
        makeAgent({ terminalId: "hc:sgcc/t6" }),
      ]),
    ];

    const hook = trackMount(() => useRemoteHosts(workspaces, "srv_local"));
    await vi.waitFor(() => {
      expect(hook.current.byMachine.get("homelab")?.kind).toBe("ready");
    });

    const first = hook.current;
    const firstQueries = lastUseQueriesInput;
    const firstHomelab = first.byMachine.get("homelab");
    const firstSgcc = first.byMachine.get("sgcc");

    // 1. Parent re-render (e.g. search/filter/sheet state change) with fresh useQueries & useHosts array wrappers:
    mockHosts = mockHosts.map((host) => ({ ...host }));
    const second = hook.rerender();
    expect(Object.is(first, second)).toBe(true);
    expect(Object.is(first.byMachine, second.byMachine)).toBe(true);
    expect(Object.is(firstQueries, lastUseQueriesInput)).toBe(true);

    // 2. Cloned `[...workspaces]` from a 10s useOverview poll with unchanged remote hc machines:
    workspaces = [
      makeWorkspace([
        makeAgent({ terminalId: "hc:homelab/t3", status: "working" }),
        makeAgent({ terminalId: "hc:sgcc/t6", status: "done" }),
      ]),
    ];
    const third = hook.rerender();
    expect(Object.is(first, third)).toBe(true);
    expect(Object.is(first.byMachine, third.byMachine)).toBe(true);
    expect(Object.is(firstQueries, lastUseQueriesInput)).toBe(true);

    // 3. Remote poll refetch returning identical bound chats & providers also preserves references:
    hook.current.refreshRemote("srv_homelab");
    await vi.waitFor(() => {
      expect(remoteClient.agents.list).toHaveBeenCalledTimes(2);
    });
    const afterIdenticalRefetch = hook.current;
    expect(Object.is(first, afterIdenticalRefetch)).toBe(true);
    expect(Object.is(first.byMachine, afterIdenticalRefetch.byMachine)).toBe(true);

    // 4. Real change #1: optimistic bind updates homelab & byMachine immediately, while unaffected sgcc keeps its object ref!
    hook.current.recordOptimisticBind("srv_homelab", "hc:t14", "opt-agent-14", "agy");
    const afterOpt = hook.current;
    expect(Object.is(first, afterOpt)).toBe(false);
    expect(Object.is(first.byMachine, afterOpt.byMachine)).toBe(false);
    expect(Object.is(firstHomelab, afterOpt.byMachine.get("homelab"))).toBe(false);
    expect(Object.is(firstSgcc, afterOpt.byMachine.get("sgcc"))).toBe(true);

    // 5. Real change #2: new bound chat returned from remote agents.list updates reference immediately:
    remoteClient.agents.list.mockResolvedValue({
      requestId: "changed-list",
      entries: [
        makeRemoteAgentEntry({ id: "remote-agent-t3", terminalId: "hc:t3" }),
        makeRemoteAgentEntry({ id: "remote-agent-t9", terminalId: "hc:t9" }),
      ],
      pageInfo: { hasMore: false, nextCursor: null },
    });
    hook.current.refreshRemote("srv_homelab");
    await vi.waitFor(() => {
      const st = hook.current.byMachine.get("homelab");
      expect(st?.kind === "ready" && st.target.boundAgents?.get("hc:t9")?.[0]?.agentId).toBe("remote-agent-t9");
    });
    const afterNewChat = hook.current;
    expect(Object.is(afterOpt, afterNewChat)).toBe(false);
    expect(Object.is(afterOpt.byMachine, afterNewChat.byMachine)).toBe(false);

    // 6. Real change #3: markMissingPlugin transitions homelab to missing-plugin immediately:
    hook.current.markMissingPlugin("srv_homelab");
    const afterMissing = hook.current;
    expect(Object.is(afterNewChat, afterMissing)).toBe(false);
    expect(afterMissing.byMachine.get("homelab")?.kind).toBe("missing-plugin");

    // 7. Real change #4: host connection status transition (offline -> connecting) updates reference immediately:
    mockHosts = [
      { serverId: "srv_local", label: "MacBook Pro", status: "online" },
      { serverId: "srv_homelab", label: "homelab", status: "online" },
      { serverId: "srv_sgcc", label: "sgcc", status: "connecting" },
    ];
    const afterHostStatus = hook.rerender();
    expect(Object.is(afterMissing, afterHostStatus)).toBe(false);
    expect(afterHostStatus.byMachine.get("sgcc")).toEqual({
      kind: "offline",
      serverId: "srv_sgcc",
      hostLabel: "sgcc",
      connectionStatus: "connecting",
    });
  });

  it("polls remote hosts only within the Host filter, keeping each host's query key and cached probe across filter switches", async () => {
    const { remoteHostQueryKey, useRemoteHosts } = await loadHooks();
    mockHosts = [
      { serverId: "srv_local", label: "MacBook Pro", status: "online" },
      { serverId: "srv_homelab", label: "homelab", status: "online" },
      { serverId: "srv_sgcc", label: "sgcc", status: "online" },
    ];
    const homelab = makeMockRemoteClient({
      entries: [makeRemoteAgentEntry({ id: "remote-agent-t3", terminalId: "hc:t3" })],
    });
    const sgcc = makeMockRemoteClient();
    mockRemoteClients.set("srv_homelab", homelab);
    mockRemoteClients.set("srv_sgcc", sgcc);
    const workspaces = [
      makeWorkspace([
        makeAgent({ terminalId: "hc:t1" }),
        makeAgent({ terminalId: "hc:homelab/t3" }),
        makeAgent({ terminalId: "hc:sgcc/t6" }),
      ]),
    ];
    const queryShape = () =>
      (lastUseQueriesInput ?? []).map((opts) => ({ queryKey: opts.queryKey, enabled: opts.enabled }));

    // "local": no remote host is probed at all, though each keeps its (disabled) query.
    let hostFilter = "local";
    const hook = trackMount(() => useRemoteHosts(workspaces, "srv_local", hostFilter));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getPaseoClientSpy).not.toHaveBeenCalled();
    expect(queryShape()).toEqual([
      { queryKey: remoteHostQueryKey("srv_homelab"), enabled: false },
      { queryKey: remoteHostQueryKey("srv_sgcc"), enabled: false },
    ]);
    expect(lastUseQueriesInput?.every((opts) => opts.refetchInterval === false)).toBe(true);
    // A manual refresh under "local" doesn't reach any remote host either.
    hook.current.refreshRemote();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getPaseoClientSpy).not.toHaveBeenCalled();

    // One remote host: only that host is probed.
    hostFilter = "homelab";
    hook.rerender();
    await vi.waitFor(() => {
      expect(hook.current.byMachine.get("homelab")?.kind).toBe("ready");
    });
    expect(queryShape()).toEqual([
      { queryKey: remoteHostQueryKey("srv_homelab"), enabled: true },
      { queryKey: remoteHostQueryKey("srv_sgcc"), enabled: false },
    ]);
    expect(getPaseoClientSpy.mock.calls.map(([serverId]) => serverId)).toEqual(["srv_homelab"]);
    expect(sgcc.agents.list).not.toHaveBeenCalled();
    expect(hook.current.byMachine.get("sgcc")?.kind).toBe("loading");
    hook.current.refreshRemote();
    await vi.waitFor(() => {
      expect(homelab.agents.list).toHaveBeenCalledTimes(2);
    });
    expect(sgcc.agents.list).not.toHaveBeenCalled();

    // "all": every matched online host polls.
    hostFilter = "all";
    hook.rerender();
    await vi.waitFor(() => {
      expect(hook.current.byMachine.get("sgcc")?.kind).toBe("ready");
    });
    expect(queryShape().map((query) => query.enabled)).toEqual([true, true]);

    // Back to "local": polling stops, but the cached probes keep rendering under the same keys.
    hostFilter = "local";
    hook.rerender();
    expect(queryShape()).toEqual([
      { queryKey: remoteHostQueryKey("srv_homelab"), enabled: false },
      { queryKey: remoteHostQueryKey("srv_sgcc"), enabled: false },
    ]);
    expect(hook.current.byMachine.get("homelab")?.kind).toBe("ready");
    expect(hook.current.byMachine.get("sgcc")?.kind).toBe("ready");
    const homelabCalls = homelab.agents.list.mock.calls.length;
    const sgccCalls = sgcc.agents.list.mock.calls.length;
    hook.current.refreshRemote();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(homelab.agents.list).toHaveBeenCalledTimes(homelabCalls);
    expect(sgcc.agents.list).toHaveBeenCalledTimes(sgccCalls);
  });

  it("polls no remote host under a tmux or Rex Backend filter, and polls as the Host filter says under herdr-core", async () => {
    const { remoteHostQueryKey, useRemoteHosts } = await loadHooks();
    mockHosts = [
      { serverId: "srv_local", label: "MacBook Pro", status: "online" },
      { serverId: "srv_homelab", label: "homelab", status: "online" },
    ];
    const homelab = makeMockRemoteClient({
      entries: [makeRemoteAgentEntry({ id: "remote-agent-t3", terminalId: "hc:t3" })],
    });
    mockRemoteClients.set("srv_homelab", homelab);
    const workspaces = [makeWorkspace([makeAgent({ terminalId: "hc:t1" }), makeAgent({ terminalId: "hc:homelab/t3" })])];
    const queryShape = () =>
      (lastUseQueriesInput ?? []).map((opts) => ({ queryKey: opts.queryKey, enabled: opts.enabled }));

    // tmux: the remote host keeps its (disabled) query but is never probed, not even by a manual refresh.
    let backendFilter: "all" | "herdr-core" | "rex" | "tmux" = "tmux";
    const hook = trackMount(() => useRemoteHosts(workspaces, "srv_local", "all", backendFilter));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getPaseoClientSpy).not.toHaveBeenCalled();
    expect(queryShape()).toEqual([{ queryKey: remoteHostQueryKey("srv_homelab"), enabled: false }]);
    expect(lastUseQueriesInput?.every((opts) => opts.refetchInterval === false)).toBe(true);
    hook.current.refreshRemote();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getPaseoClientSpy).not.toHaveBeenCalled();

    // Rex: the same.
    backendFilter = "rex";
    hook.rerender();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(queryShape()).toEqual([{ queryKey: remoteHostQueryKey("srv_homelab"), enabled: false }]);
    expect(getPaseoClientSpy).not.toHaveBeenCalled();

    // herdr-core: remote panes are back in scope, so the host polls.
    backendFilter = "herdr-core";
    hook.rerender();
    await vi.waitFor(() => {
      expect(hook.current.byMachine.get("homelab")?.kind).toBe("ready");
    });
    expect(queryShape()).toEqual([{ queryKey: remoteHostQueryKey("srv_homelab"), enabled: true }]);
    expect(homelab.agents.list).toHaveBeenCalledTimes(1);

    // Back to tmux: polling stops, the cached probe keeps rendering, and a refresh doesn't reach the host.
    backendFilter = "tmux";
    hook.rerender();
    expect(queryShape()).toEqual([{ queryKey: remoteHostQueryKey("srv_homelab"), enabled: false }]);
    expect(hook.current.byMachine.get("homelab")?.kind).toBe("ready");
    hook.current.refreshRemote();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(homelab.agents.list).toHaveBeenCalledTimes(1);
  });

  it("probes online matched Rex hosts and gates polling per backend filter across herdr-core and Rex hosts", async () => {
    const { remoteHostQueryKey, useRemoteHosts } = await loadHooks();
    mockHosts = [
      { serverId: "srv_local", label: "MacBook Pro", status: "online" },
      { serverId: "srv_homelab", label: "homelab", status: "online" },
      { serverId: "srv_rexbox", label: "yue@100.112.26.64", status: "online" },
    ];
    const homelab = makeMockRemoteClient({
      entries: [makeRemoteAgentEntry({ id: "hc-chat-1", terminalId: "hc:t3" })],
    });
    const rexbox = makeMockRemoteClient({
      entries: [
        makeRemoteAgentEntry({
          id: "rex-chat-1",
          metadata: muxMetadata("rex:block:b1", { backend: "rex", workspaceId: "rex:session:s1" }),
        }),
      ],
    });
    mockRemoteClients.set("srv_homelab", homelab);
    mockRemoteClients.set("srv_rexbox", rexbox);

    const workspaces = [
      makeWorkspace([makeAgent({ terminalId: "hc:homelab/t3", paneId: "hc:homelab/t3" })]),
      makeWorkspace(
        [makeAgent({ terminalId: "rex:yue@100.112.26.64/block:b1", paneId: "rex:yue@100.112.26.64/block:b1", attach: null })],
        "rex:yue@100.112.26.64/session:s1",
      ),
    ];
    const queryShape = () =>
      (lastUseQueriesInput ?? []).map((opts) => ({ queryKey: opts.queryKey, enabled: opts.enabled }));

    // Under Rex filter: only the Rex host polls; the herdr-core-only host stays disabled.
    let backendFilter: "all" | "herdr-core" | "rex" | "tmux" = "rex";
    const hook = trackMount(() => useRemoteHosts(workspaces, "srv_local", "all", backendFilter));
    await vi.waitFor(() => {
      expect(hook.current.byMachine.get("yue@100.112.26.64")?.kind).toBe("ready");
    });
    expect(queryShape()).toEqual([
      { queryKey: remoteHostQueryKey("srv_homelab"), enabled: false },
      { queryKey: remoteHostQueryKey("srv_rexbox"), enabled: true },
    ]);
    expect(rexbox.agents.list).toHaveBeenCalledTimes(1);
    expect(homelab.agents.list).not.toHaveBeenCalled();

    const rexStatus = hook.current.byMachine.get("yue@100.112.26.64");
    if (rexStatus?.kind !== "ready") throw new Error("Expected ready");
    expect(rexStatus.target.boundAgents?.get("rex:block:b1")?.[0]?.agentId).toBe("rex-chat-1");

    // Under herdr-core filter: herdr-core host polls and Rex-only host stops polling.
    backendFilter = "herdr-core";
    hook.rerender();
    await vi.waitFor(() => {
      expect(hook.current.byMachine.get("homelab")?.kind).toBe("ready");
    });
    expect(queryShape()).toEqual([
      { queryKey: remoteHostQueryKey("srv_homelab"), enabled: true },
      { queryKey: remoteHostQueryKey("srv_rexbox"), enabled: false },
    ]);

    // Under tmux filter: neither polls.
    backendFilter = "tmux";
    hook.rerender();
    expect(queryShape()).toEqual([
      { queryKey: remoteHostQueryKey("srv_homelab"), enabled: false },
      { queryKey: remoteHostQueryKey("srv_rexbox"), enabled: false },
    ]);
  });

  it("pauses remote-host polling when a visible desktop window is blurred or idle, refreshes in-scope hosts immediately on focus return, and preserves RN/mobile fallback (#154)", async () => {
    vi.useFakeTimers();
    mockPlatformOS = "web";
    let hasFocus = true;
    const winListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<() => void>>();
    Object.defineProperty(globalThis, "document", {
      value: {
        visibilityState: "visible",
        hasFocus: () => hasFocus,
        addEventListener: vi.fn((type: string, fn: () => void) => {
          const set = docListeners.get(type) ?? new Set<() => void>();
          set.add(fn);
          docListeners.set(type, set);
        }),
        removeEventListener: vi.fn((type: string, fn: () => void) => {
          docListeners.get(type)?.delete(fn);
        }),
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: {
        addEventListener: vi.fn((type: string, fn: () => void) => {
          const set = winListeners.get(type) ?? new Set<() => void>();
          set.add(fn);
          winListeners.set(type, set);
        }),
        removeEventListener: vi.fn((type: string, fn: () => void) => {
          winListeners.get(type)?.delete(fn);
        }),
      },
      configurable: true,
      writable: true,
    });
    const dispatchWin = (type: string) => {
      for (const fn of winListeners.get(type) ?? []) fn();
    };

    const { REMOTE_HOST_REFETCH_MS, WINDOW_ATTENTION_CHECK_MS, WINDOW_IDLE_MS, useRemoteHosts } = await loadHooks();
    mockHosts = [
      { serverId: "srv_local", label: "MacBook Pro", status: "online" },
      { serverId: "srv_homelab", label: "homelab", status: "online" },
      { serverId: "srv_sgcc", label: "sgcc", status: "online" },
    ];
    const homelab = makeMockRemoteClient({
      entries: [makeRemoteAgentEntry({ id: "remote-agent-t3", terminalId: "hc:t3" })],
    });
    const sgcc = makeMockRemoteClient();
    mockRemoteClients.set("srv_homelab", homelab);
    mockRemoteClients.set("srv_sgcc", sgcc);
    const workspaces = [
      makeWorkspace([makeAgent({ terminalId: "hc:homelab/t3" }), makeAgent({ terminalId: "hc:sgcc/t6" })]),
    ];

    // Filter to homelab only so we also verify out-of-scope hosts stay untouched on focus return.
    const hook = trackMount(() => useRemoteHosts(workspaces, "srv_local", "homelab"));
    await vi.advanceTimersByTimeAsync(0);
    expect(hook.current.byMachine.get("homelab")?.kind).toBe("ready");
    expect(homelab.agents.list).toHaveBeenCalledTimes(1);
    expect(sgcc.agents.list).not.toHaveBeenCalled();
    expect(typeof lastUseQueriesInput?.[0]?.refetchInterval).toBe("function");

    // Blur while visible: periodic polling stops (`refetchInterval: false`), cached status stays rendered, zero polls fire.
    hasFocus = false;
    dispatchWin("blur");
    expect(lastUseQueriesInput?.[0]?.enabled).toBe(true);
    expect(lastUseQueriesInput?.[0]?.refetchInterval).toBe(false);
    expect(hook.current.byMachine.get("homelab")?.kind).toBe("ready");
    await vi.advanceTimersByTimeAsync(REMOTE_HOST_REFETCH_MS * 3);
    expect(homelab.agents.list).toHaveBeenCalledTimes(1);
    expect(sgcc.agents.list).not.toHaveBeenCalled();

    // Focus returns: refreshes ONLY in-scope homelab immediately and resumes polling.
    hasFocus = true;
    dispatchWin("focus");
    await vi.advanceTimersByTimeAsync(0);
    expect(homelab.agents.list).toHaveBeenCalledTimes(2);
    expect(sgcc.agents.list).not.toHaveBeenCalled();
    expect(typeof lastUseQueriesInput?.[0]?.refetchInterval).toBe("function");

    // Blur, then focus returns via cross-origin iframe (`hasFocus()` without `window` `focus`): wakes and refreshes.
    hasFocus = false;
    dispatchWin("blur");
    expect(lastUseQueriesInput?.[0]?.refetchInterval).toBe(false);
    hasFocus = true;
    await vi.advanceTimersByTimeAsync(WINDOW_ATTENTION_CHECK_MS);
    expect(homelab.agents.list).toHaveBeenCalledTimes(3);
    expect(typeof lastUseQueriesInput?.[0]?.refetchInterval).toBe("function");

    // Idle for WINDOW_IDLE_MS pauses remote polling; input wakes and refreshes immediately.
    await vi.advanceTimersByTimeAsync(WINDOW_IDLE_MS);
    expect(lastUseQueriesInput?.[0]?.refetchInterval).toBe(false);
    const countAtIdle = homelab.agents.list.mock.calls.length;
    await vi.advanceTimersByTimeAsync(REMOTE_HOST_REFETCH_MS * 3);
    expect(homelab.agents.list).toHaveBeenCalledTimes(countAtIdle);

    dispatchWin("pointerdown");
    await vi.advanceTimersByTimeAsync(0);
    expect(homelab.agents.list).toHaveBeenCalledTimes(countAtIdle + 1);
    expect(typeof lastUseQueriesInput?.[0]?.refetchInterval).toBe("function");

    // Mobile/RN (`Platform.OS === "ios"`) ignores `document.hasFocus() === false` and keeps polling active.
    hook.unmount();
    mockPlatformOS = "ios";
    hasFocus = false;
    const mobileHook = trackMount(() => useRemoteHosts(workspaces, "srv_local", "homelab"));
    await vi.advanceTimersByTimeAsync(0);
    expect(mobileHook.current.byMachine.get("homelab")?.kind).toBe("ready");
    expect(lastUseQueriesInput?.[0]?.enabled).toBe(true);
    expect(typeof lastUseQueriesInput?.[0]?.refetchInterval).toBe("function");
  });
});

describe("useOpenAgent", () => {
  it("opens an already-bound remote herdr-core chat via navigation.openAgent({ agentId, serverId }) and marks the pane seen", async () => {
    const { useOpenAgent, useRemoteHosts } = await loadHooks();
    mockHosts = [{ serverId: "srv_homelab", label: "homelab", status: "online" }];
    mockRemoteClients.set(
      "srv_homelab",
      makeMockRemoteClient({
        entries: [makeRemoteAgentEntry({ id: "remote-chat-42", terminalId: "hc:t3" })],
      }),
    );

    const pane = makeAgent({ terminalId: "hc:homelab/t3", paneId: "hc:homelab/t3", finishedUnseen: true });
    const workspaces = [makeWorkspace([pane])];
    const navigation = makeNavigation();
    const onChanged = vi.fn();

    // Seed the local overview cache: the remote pane's "finished, unseen" state lives in this daemon and is cleared on open.
    activeQueryClient.setQueryData(OVERVIEW_QUERY_KEY, { workspaces });

    const hook = trackMount(() => {
      const remoteHosts = useRemoteHosts(workspaces, "srv_local");
      const openAgent = useOpenAgent(navigation, onChanged, remoteHosts);
      return { remoteHosts, openAgent };
    });

    await vi.waitFor(() => {
      expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("ready");
    });

    hook.current.openAgent.open(pane, "Quipu worker");

    expect(navigation.openAgent).toHaveBeenCalledTimes(1);
    expect(navigation.openAgent).toHaveBeenCalledWith({
      agentId: "remote-chat-42",
      serverId: "srv_homelab",
    });
    expect(mockPaneSeenRpc).toHaveBeenCalledWith({ terminalId: "hc:homelab/t3" });
    expect(onChanged).not.toHaveBeenCalled();
    expect(localPaseoMock.workspaces.open).not.toHaveBeenCalled();

    // If navigation.openAgent throws synchronously, open() catches cleanly without crashing.
    navigation.openAgent.mockImplementationOnce(() => {
      throw new Error("Host switch rejected");
    });
    expect(() => hook.current.openAgent.open(pane, "Quipu worker")).not.toThrow();
    // ...and says so instead of failing silently.
    expect(mockToast.error).toHaveBeenCalledTimes(1);
    expect(mockToast.error).toHaveBeenCalledWith("Couldn't open the chat on the other host: Host switch rejected");
  });

  it("binds an unbound remote herdr-core pane on target host with restored hc:<addr>, marks it seen, skips the ready RPC, and preserves optimistic bind across immediate pre-mirror refetch", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T05:00:00.000Z"));
    const { OPTIMISTIC_BIND_TTL_MS, useOpenAgent, useRemoteHosts } = await loadHooks();
    mockHosts = [{ serverId: "srv_homelab", label: "homelab", status: "online" }];

    // First agents.list: unbound. Second agents.list (triggered immediately by refreshRemote after bind):
    // returns newly created chat WITHOUT metadata.mux yet (mirror still pending on remote host).
    const remoteClient = makeMockRemoteClient({ createdAgentId: "newly-bound-99" });
    remoteClient.agents.list
      .mockResolvedValueOnce({
        requestId: "initial",
        entries: [],
        pageInfo: { hasMore: false, nextCursor: null },
      })
      .mockResolvedValueOnce({
        requestId: "pre-mirror-refetch",
        entries: [
          makeRemoteAgentEntry({
            id: "newly-bound-99",
            metadata: {},
            archivedAt: null,
          }),
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      });
    mockRemoteClients.set("srv_homelab", remoteClient);

    const pane = makeAgent({
      terminalId: "hc:homelab/t14",
      paneId: "hc:homelab/t14",
      provider: "mux-agy",
      cwd: "/home/yue/repo/quipu",
      paseoAgentId: null,
    });
    const workspaces = [makeWorkspace([pane])];
    const navigation = makeNavigation();
    const onChanged = vi.fn();

    const hook = trackMount(() => {
      const remoteHosts = useRemoteHosts(workspaces, "srv_local");
      const openAgent = useOpenAgent(navigation, onChanged, remoteHosts);
      return { remoteHosts, openAgent };
    });

    await vi.waitFor(() => {
      expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("ready");
    });

    hook.current.openAgent.open(pane, "Attach quipu");

    await vi.waitFor(() => {
      expect(navigation.openAgent).toHaveBeenCalledTimes(1);
    });

    // Created on REMOTE host with restored local terminalId & paneId ("hc:t14"), never on local host.
    expect(localPaseoMock.workspaces.open).not.toHaveBeenCalled();
    expect(remoteClient.workspaces.open).toHaveBeenCalledWith("/home/yue/repo/quipu");
    expect(remoteClient.workspaceAgentsCreate).toHaveBeenCalledWith({
      title: "Attach quipu",
      config: {
        provider: `mux-agy/${NATIVE_DEFAULT_MODEL}`,
        options: {
          [MUX_BIND_OPTION]: {
            terminalId: "hc:t14",
            paneId: "hc:t14",
          },
        },
      },
    });

    // The local mux.chat.ready is NOT called (the chat lives on the remote daemon); the pane is marked seen locally and
    // the local overview refreshes, as for a local bind.
    expect(mockReadyRpc).not.toHaveBeenCalled();
    expect(mockPaneSeenRpc).toHaveBeenCalledWith({ terminalId: "hc:homelab/t14" });
    expect(onChanged).toHaveBeenCalledTimes(1);

    // Immediate refetch on srv_homelab ran, and optimistic bind survived the pre-mirror snapshot!
    await vi.advanceTimersByTimeAsync(0);
    expect(remoteClient.agents.list).toHaveBeenCalledTimes(2);
    expect(navigation.openAgent).toHaveBeenCalledWith({
      agentId: "newly-bound-99",
      serverId: "srv_homelab",
    });

    const afterPreMirror = hook.current.remoteHosts.byMachine.get("homelab");
    if (afterPreMirror?.kind !== "ready") throw new Error("Expected ready");
    expect(afterPreMirror.target.boundAgents?.get("hc:t14")?.[0]?.agentId).toBe("newly-bound-99");

    // Subsequent tap immediately routes as cross-host "open" -> newly-bound-99 instead of creating a duplicate chat!
    hook.current.openAgent.open(pane, "Attach quipu");
    expect(remoteClient.workspaceAgentsCreate).toHaveBeenCalledTimes(1);
    expect(navigation.openAgent).toHaveBeenCalledTimes(2);
    expect(navigation.openAgent).toHaveBeenLastCalledWith({
      agentId: "newly-bound-99",
      serverId: "srv_homelab",
    });

    // If a later poll reports newly-bound-99 as archived, the optimistic bind is dropped immediately.
    remoteClient.agents.list.mockResolvedValueOnce({
      requestId: "archived-refetch",
      entries: [
        makeRemoteAgentEntry({
          id: "newly-bound-99",
          metadata: {},
          archivedAt: "2026-12-10T05:00:05.000Z",
        }),
      ],
      pageInfo: { hasMore: false, nextCursor: null },
    });
    hook.current.remoteHosts.refreshRemote("srv_homelab");
    await vi.advanceTimersByTimeAsync(0);
    expect(remoteClient.agents.list).toHaveBeenCalledTimes(3);
    const afterArchived = hook.current.remoteHosts.byMachine.get("homelab");
    if (afterArchived?.kind !== "ready") throw new Error("Expected ready");
    expect(afterArchived.target.boundAgents?.has("hc:t14")).toBe(false);

    // Also verify TTL expiration when an optimistic bind is never mirrored within OPTIMISTIC_BIND_TTL_MS.
    hook.current.remoteHosts.recordOptimisticBind("srv_homelab", "hc:t99", "ephemeral-agent", "agy");
    const withEphemeral = hook.current.remoteHosts.byMachine.get("homelab");
    if (withEphemeral?.kind !== "ready") throw new Error("Expected ready");
    expect(withEphemeral.target.boundAgents?.get("hc:t99")?.[0]?.agentId).toBe("ephemeral-agent");

    vi.setSystemTime(new Date(Date.now() + OPTIMISTIC_BIND_TTL_MS + 1_000));
    remoteClient.agents.list.mockResolvedValueOnce({
      requestId: "ttl-expired-refetch",
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null },
    });
    hook.current.remoteHosts.refreshRemote("srv_homelab");
    await vi.advanceTimersByTimeAsync(0);
    expect(remoteClient.agents.list).toHaveBeenCalledTimes(4);
    const afterTtl = hook.current.remoteHosts.byMachine.get("homelab");
    if (afterTtl?.kind !== "ready") throw new Error("Expected ready");
    expect(afterTtl.target.boundAgents?.has("hc:t99")).toBe(false);
  });

  it("hints that history arrives later after a cross-host attach, but not after a local one or a declined host switch", async () => {
    const { CROSS_HOST_HISTORY_HINT, useOpenAgent, useRemoteHosts } = await loadHooks();
    mockHosts = [{ serverId: "srv_homelab", label: "homelab", status: "online" }];
    const remoteClient = makeMockRemoteClient({ createdAgentId: "remote-new-1" });
    mockRemoteClients.set("srv_homelab", remoteClient);

    const remotePane = makeAgent({ terminalId: "hc:homelab/t21", paneId: "hc:homelab/t21" });
    const localPane = makeAgent({ terminalId: "tmux:%7", paneId: "tmux:%7", provider: "mux-claude", cwd: "/tmp/x" });
    const workspaces = [makeWorkspace([remotePane, localPane])];
    const navigation = makeNavigation();

    const hook = trackMount(() => {
      const remoteHosts = useRemoteHosts(workspaces, "srv_local");
      const openAgent = useOpenAgent(navigation, vi.fn(), remoteHosts);
      return { remoteHosts, openAgent };
    });
    await vi.waitFor(() => {
      expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("ready");
    });

    hook.current.openAgent.open(remotePane, "Attach");
    await vi.waitFor(() => {
      expect(navigation.openAgent).toHaveBeenCalledWith({ agentId: "remote-new-1", serverId: "srv_homelab" });
    });
    expect(mockToast.show).toHaveBeenCalledTimes(1);
    expect(mockToast.show).toHaveBeenCalledWith(CROSS_HOST_HISTORY_HINT, { variant: "info" });
    expect(mockToast.error).not.toHaveBeenCalled();

    // A local bind waits for mux.chat.ready itself: no hint.
    hook.current.openAgent.open(localPane, "Local");
    await vi.waitFor(() => {
      expect(navigation.openAgent).toHaveBeenLastCalledWith({ agentId: "local-created-1" });
    });
    expect(mockToast.show).toHaveBeenCalledTimes(1);

    // The chat was attached but the host shell declined the switch: an error toast, not the history hint.
    const otherPane = makeAgent({ terminalId: "hc:homelab/t22", paneId: "hc:homelab/t22" });
    navigation.openAgent.mockImplementationOnce(() => {
      throw new Error("Host switch rejected");
    });
    hook.current.openAgent.open(otherPane, "Attach other");
    await vi.waitFor(() => {
      expect(mockToast.error).toHaveBeenCalledWith("Couldn't open the chat on the other host: Host switch rejected");
    });
    expect(mockToast.show).toHaveBeenCalledTimes(1);
  });

  it("toasts a failed attach even after the instance that started it unmounted", async () => {
    const { useOpenAgent, useRemoteHosts } = await loadHooks();
    mockHosts = [{ serverId: "srv_homelab", label: "homelab", status: "online" }];
    let rejectCreate!: (error: Error) => void;
    const remoteClient = makeMockRemoteClient();
    remoteClient.workspaceAgentsCreate.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectCreate = reject; }),
    );
    mockRemoteClients.set("srv_homelab", remoteClient);

    const pane = makeAgent({ terminalId: "hc:homelab/t31", paneId: "hc:homelab/t31" });
    const workspaces = [makeWorkspace([pane])];
    const navigation = makeNavigation();
    const hook = trackMount(() => {
      const remoteHosts = useRemoteHosts(workspaces, "srv_local");
      const openAgent = useOpenAgent(navigation, vi.fn(), remoteHosts);
      return { remoteHosts, openAgent };
    });
    await vi.waitFor(() => {
      expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("ready");
    });

    hook.current.openAgent.open(pane, "Attach");
    await vi.waitFor(() => {
      expect(remoteClient.workspaceAgentsCreate).toHaveBeenCalledTimes(1);
    });
    // The sheet that started the attach closes before it fails.
    hook.unmount();
    rejectCreate(new Error("Remote workspace is gone"));

    await vi.waitFor(() => {
      expect(mockToast.error).toHaveBeenCalledWith("Couldn't open a chat: Remote workspace is gone");
    });
    expect(mockToast.error).toHaveBeenCalledTimes(1);
    expect(navigation.openAgent).not.toHaveBeenCalled();
    expect(mockToast.show).not.toHaveBeenCalled();
  });

  it("attaches once on a double tap or a tap from a second instance (row and sheet) while the first attach is in flight", async () => {
    const { OPEN_AGENT_MUTATION_KEY, isOpenAgentVariablesFor, useOpenAgent, useOpenAgentInFlight, useRemoteHosts } =
      await loadHooks();
    mockHosts = [{ serverId: "srv_homelab", label: "homelab", status: "online" }];
    let resolveCreate!: (value: { id: string }) => void;
    const remoteClient = makeMockRemoteClient();
    remoteClient.workspaceAgentsCreate.mockImplementationOnce(
      () => new Promise((resolve) => { resolveCreate = resolve; }),
    );
    mockRemoteClients.set("srv_homelab", remoteClient);

    const pane = makeAgent({ terminalId: "hc:homelab/t41", paneId: "hc:homelab/t41" });
    const otherPane = makeAgent({ terminalId: "hc:homelab/t42", paneId: "hc:homelab/t42" });
    const localPane = makeAgent({ terminalId: "tmux:%9", paneId: "tmux:%9", provider: "mux-claude", cwd: "/tmp/y" });
    const workspaces = [makeWorkspace([pane, otherPane, localPane])];
    const navigation = makeNavigation();
    const mount = () =>
      trackMount(() => {
        const remoteHosts = useRemoteHosts(workspaces, "srv_local");
        const openAgent = useOpenAgent(navigation, vi.fn(), remoteHosts);
        const inFlight = useOpenAgentInFlight(pane.terminalId);
        return { remoteHosts, openAgent, inFlight };
      });
    const row = mount();
    const sheet = mount();
    await vi.waitFor(() => {
      expect(row.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("ready");
      expect(sheet.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("ready");
    });
    expect(sheet.current.inFlight).toBe(false);

    // Two taps before any re-render (the captured `open` still sees isPending === false), then a tap in the sheet.
    const { open } = row.current.openAgent;
    open(pane, "Attach");
    open(pane, "Attach");
    sheet.current.openAgent.open(pane, "Attach");
    await vi.waitFor(() => {
      expect(remoteClient.workspaceAgentsCreate).toHaveBeenCalledTimes(1);
    });
    expect(sheet.rerender().inFlight).toBe(true);
    const pending = activeQueryClient.getMutationCache().findAll({ mutationKey: OPEN_AGENT_MUTATION_KEY, status: "pending" });
    expect(pending).toHaveLength(1);
    expect(isOpenAgentVariablesFor(pending[0]!.state.variables, pane.terminalId)).toBe(true);
    expect(isOpenAgentVariablesFor(pending[0]!.state.variables, otherPane.terminalId)).toBe(false);

    // Another pane is not blocked by this one's attach.
    sheet.current.openAgent.open(otherPane, "Attach other");
    await vi.waitFor(() => {
      expect(remoteClient.workspaceAgentsCreate).toHaveBeenCalledTimes(2);
    });

    resolveCreate({ id: "remote-once-1" });
    await vi.waitFor(() => {
      expect(navigation.openAgent).toHaveBeenCalledWith({ agentId: "remote-once-1", serverId: "srv_homelab" });
    });
    expect(sheet.rerender().inFlight).toBe(false);
    expect(remoteClient.workspaceAgentsCreate).toHaveBeenCalledTimes(2);

    // The local bind path has the same guard.
    let resolveLocal!: (value: { id: string }) => void;
    const localCreate = vi.fn(() => new Promise<{ id: string }>((resolve) => { resolveLocal = resolve; }));
    localPaseoMock.workspaces.open.mockImplementation(async (cwd: string) => ({ id: `local-ws:${cwd}`, agents: { create: localCreate } }));
    const { open: openLocal } = row.current.openAgent;
    openLocal(localPane, "Local");
    openLocal(localPane, "Local");
    sheet.current.openAgent.open(localPane, "Local");
    await vi.waitFor(() => {
      expect(localCreate).toHaveBeenCalledTimes(1);
    });
    resolveLocal({ id: "local-once-1" });
    await vi.waitFor(() => {
      expect(navigation.openAgent).toHaveBeenLastCalledWith({ agentId: "local-once-1" });
    });
    expect(localCreate).toHaveBeenCalledTimes(1);
  });

  it("matches open-agent mutation variables by pane terminal id only", async () => {
    const { isOpenAgentVariablesFor } = await loadHooks();
    expect(isOpenAgentVariablesFor({ agent: { terminalId: "hc:a/t1" }, label: "x" }, "hc:a/t1")).toBe(true);
    expect(isOpenAgentVariablesFor({ agent: { terminalId: "hc:a/t2" } }, "hc:a/t1")).toBe(false);
    expect(isOpenAgentVariablesFor({ agent: null }, "hc:a/t1")).toBe(false);
    expect(isOpenAgentVariablesFor({}, "hc:a/t1")).toBe(false);
    expect(isOpenAgentVariablesFor(undefined, "hc:a/t1")).toBe(false);
    expect(isOpenAgentVariablesFor("hc:a/t1", "hc:a/t1")).toBe(false);
  });

  it("keeps the bound pane's sessionRef on the optimistic chat, so a pane that moved to another session isn't routed to it", async () => {
    const { useOpenAgent, useRemoteHosts } = await loadHooks();
    mockHosts = [{ serverId: "srv_homelab", label: "homelab", status: "online" }];
    // Every agents.list is empty: the new chat never shows up before the optimistic bind is checked.
    const remoteClient = makeMockRemoteClient({ createdAgentId: "bound-77" });
    mockRemoteClients.set("srv_homelab", remoteClient);

    const sessionA = { kind: "id", value: "sess-A" };
    const pane = makeAgent({ terminalId: "hc:homelab/t14", paneId: "hc:homelab/t14", sessionRef: sessionA });
    const workspaces = [makeWorkspace([pane])];
    const navigation = makeNavigation();

    const hook = trackMount(() => {
      const remoteHosts = useRemoteHosts(workspaces, "srv_local");
      const openAgent = useOpenAgent(navigation, vi.fn(), remoteHosts);
      return { remoteHosts, openAgent };
    });

    await vi.waitFor(() => {
      expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("ready");
    });

    hook.current.openAgent.open(pane, "Attach quipu");

    await vi.waitFor(() => {
      expect(navigation.openAgent).toHaveBeenCalledWith({ agentId: "bound-77", serverId: "srv_homelab" });
    });

    const status = hook.current.remoteHosts.byMachine.get("homelab");
    if (status?.kind !== "ready") throw new Error("Expected ready");
    expect(status.target.boundAgents?.get("hc:t14")).toEqual([
      { agentId: "bound-77", harness: "agy", sessionRef: sessionA, outcome: "active", activityMs: expect.any(Number) },
    ]);

    // The same session still opens the new chat...
    expect(rowActions(pane, { canNavigate: true, remoteTarget: status.target, currentServerId: "srv_local" })).toMatchObject({
      openAgent: "open",
      serverId: "srv_homelab",
      remoteAgentId: "bound-77",
    });
    // ...but after `/new` in that pane, the optimistic chat belongs to the old conversation: offer a bind instead.
    const afterNew = { ...pane, sessionRef: { kind: "id", value: "sess-B" } };
    expect(rowActions(afterNew, { canNavigate: true, remoteTarget: status.target, currentServerId: "srv_local" })).toMatchObject({
      openAgent: "bind",
      serverId: "srv_homelab",
      remoteAgentId: null,
    });

    // A bind recorded without a known session keeps a null sessionRef (it matches whatever the pane runs).
    hook.current.remoteHosts.recordOptimisticBind("srv_homelab", "hc:t15", "bound-78", "agy");
    const withUnknown = hook.current.remoteHosts.byMachine.get("homelab");
    if (withUnknown?.kind !== "ready") throw new Error("Expected ready");
    expect(withUnknown.target.boundAgents?.get("hc:t15")?.[0]?.sessionRef).toBeNull();
  });

  it("transitions remote host to missing-plugin when providers.listAvailable threw and agents.create rejects with missing provider, without false-triggering on folder errors", async () => {
    const { useOpenAgent, useRemoteHosts } = await loadHooks();
    mockHosts = [
      { serverId: "srv_fallback", label: "homelab", status: "online" },
      { serverId: "srv_folder_err", label: "sgcc", status: "online" },
    ];

    const missingProviderClient = makeMockRemoteClient({
      providers: "throw",
      createError: new DaemonRpcError({
        requestId: "req-create-1",
        requestType: "create_agent",
        code: "create_failed",
        error: "Unknown provider: mux-agy",
      }),
    });
    const folderErrClient = makeMockRemoteClient({
      providers: "throw",
      createError: new DaemonRpcError({
        requestId: "req-create-2",
        requestType: "create_agent",
        code: "create_failed",
        error: "Workspace folder /home/yue/repo/missing does not exist",
      }),
    });
    mockRemoteClients.set("srv_fallback", missingProviderClient);
    mockRemoteClients.set("srv_folder_err", folderErrClient);

    const paneHomelab = makeAgent({ terminalId: "hc:homelab/t3", paneId: "hc:homelab/t3" });
    const paneSgcc = makeAgent({ terminalId: "hc:sgcc/t4", paneId: "hc:sgcc/t4" });
    const workspaces = [makeWorkspace([paneHomelab, paneSgcc])];
    const navigation = makeNavigation();
    const onChanged = vi.fn();

    const hook = trackMount(() => {
      const remoteHosts = useRemoteHosts(workspaces, "srv_local");
      const openAgent = useOpenAgent(navigation, onChanged, remoteHosts);
      return { remoteHosts, openAgent };
    });

    await vi.waitFor(() => {
      expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("ready");
      expect(hook.current.remoteHosts.byMachine.get("sgcc")?.kind).toBe("ready");
    });

    // 1. Non-provider error on sgcc surfaces on link.error but keeps sgcc "ready" (NOT missing-plugin).
    hook.current.openAgent.open(paneSgcc, "Folder fail");
    await vi.waitFor(() => {
      expect(hook.current.openAgent.link.isError).toBe(true);
    });
    expect(String(hook.current.openAgent.link.error)).toContain("Workspace folder");
    expect(hook.current.remoteHosts.byMachine.get("sgcc")?.kind).toBe("ready");

    // 2. Unknown provider error on homelab marks srv_fallback as missing-plugin AND surfaces link.error.
    hook.current.openAgent.open(paneHomelab, "Provider fail");
    await vi.waitFor(() => {
      expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("missing-plugin");
    });
    expect(hook.current.remoteHosts.byMachine.get("homelab")).toEqual({
      kind: "missing-plugin",
      serverId: "srv_fallback",
      hostLabel: "homelab",
    });
    expect(String(hook.current.openAgent.link.error)).toContain("Unknown provider: mux-agy");
    expect(navigation.openAgent).not.toHaveBeenCalled();

    // 3. Explicit refreshRemote("srv_fallback") after installing paseo-mux clears missing-plugin and recovers to ready.
    missingProviderClient.providers = {
      listAvailable: vi.fn(async () => ({
        requestId: "req-prov-recovered",
        fetchedAt: "2026-12-10T05:10:00.000Z",
        providers: [{ provider: "mux-agy", available: true }],
      })),
    };
    hook.current.remoteHosts.refreshRemote("srv_fallback");
    await vi.waitFor(() => {
      expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("ready");
    });
  });

  it("keeps a missing-plugin mark while the host lists the same mux providers, and ignores harness errors that mention 'not installed'", async () => {
    const { useOpenAgent, useRemoteHosts } = await loadHooks();
    mockHosts = [
      { serverId: "srv_registry", label: "homelab", status: "online" },
      { serverId: "srv_companion", label: "sgcc", status: "online" },
    ];
    const registryClient = makeMockRemoteClient({
      providers: [{ provider: "mux-agy", available: true }],
      createError: Object.assign(new Error("Provider mux-agy not found"), { code: "provider_not_found" }),
    });
    const companionClient = makeMockRemoteClient({
      providers: [{ provider: "mux-agy", available: true }],
      createError: new Error("Provider mux-agy: The Pi input companion is not installed"),
    });
    mockRemoteClients.set("srv_registry", registryClient);
    mockRemoteClients.set("srv_companion", companionClient);

    const paneHomelab = makeAgent({ terminalId: "hc:homelab/t3", paneId: "hc:homelab/t3" });
    const paneSgcc = makeAgent({ terminalId: "hc:sgcc/t4", paneId: "hc:sgcc/t4" });
    const workspaces = [makeWorkspace([paneHomelab, paneSgcc])];
    const navigation = makeNavigation();
    const hook = trackMount(() => {
      const remoteHosts = useRemoteHosts(workspaces, "srv_local");
      const openAgent = useOpenAgent(navigation, vi.fn(), remoteHosts);
      return { remoteHosts, openAgent };
    });
    await vi.waitFor(() => {
      expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("ready");
      expect(hook.current.remoteHosts.byMachine.get("sgcc")?.kind).toBe("ready");
    });

    // A harness error that happens to say "not installed" is not a missing paseo-mux.
    hook.current.openAgent.open(paneSgcc, "Companion fail");
    await vi.waitFor(() => expect(hook.current.openAgent.link.isError).toBe(true));
    expect(hook.current.remoteHosts.byMachine.get("sgcc")?.kind).toBe("ready");

    hook.current.openAgent.open(paneHomelab, "Registry fail");
    await vi.waitFor(() => expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("missing-plugin"));

    // The next poll lists the same providers: the mark stays, so the failing bind isn't offered again.
    const listsBefore = registryClient.agents.list.mock.calls.length;
    await activeQueryClient.invalidateQueries({ queryKey: ["mux", "remote-host", "srv_registry"] });
    await vi.waitFor(() => expect(registryClient.agents.list.mock.calls.length).toBeGreaterThan(listsBefore));
    expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("missing-plugin");

    // paseo-mux is updated on the host (its provider list changes): the mark clears on the next poll.
    registryClient.providers = {
      listAvailable: vi.fn(async () => ({
        requestId: "req-prov-updated",
        fetchedAt: "2026-12-10T05:10:00.000Z",
        providers: [{ provider: "mux-agy", available: true }, { provider: "mux-claude", available: true }],
      })),
    };
    await activeQueryClient.invalidateQueries({ queryKey: ["mux", "remote-host", "srv_registry"] });
    await vi.waitFor(() => expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("ready"));
  });

  it("offers no bind on a host whose paseo-mux has no available backend, and keeps the terminal as its action", async () => {
    const { useOpenAgent, useRemoteHosts } = await loadHooks();
    mockHosts = [{ serverId: "srv_nobackend", label: "homelab", status: "online" }];
    const client = makeMockRemoteClient({
      providers: [
        { provider: "mux-claude", available: false, error: "No terminal backend is reachable" },
        { provider: "mux-pi", available: false, error: "No terminal backend is reachable" },
      ],
    });
    mockRemoteClients.set("srv_nobackend", client);

    const pane = makeAgent({ terminalId: "hc:homelab/t3", paneId: "hc:homelab/t3", cwd: "/home/yue/repo/quipu" });
    const workspaces = [makeWorkspace([pane])];
    const navigation = makeNavigation();
    const hook = trackMount(() => {
      const remoteHosts = useRemoteHosts(workspaces, "srv_local");
      const openAgent = useOpenAgent(navigation, vi.fn(), remoteHosts);
      return { remoteHosts, openAgent };
    });
    await vi.waitFor(() => expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("no-backend"));

    // The row gets no remote target, so it offers the terminal only.
    expect(rowActions(pane, { canNavigate: true, remoteTarget: null, currentServerId: "srv_local" })).toMatchObject({
      openAgent: null,
      openTerminal: true,
    });
    // Opening the chat anyway does nothing: no remote create, no navigation, no local bind.
    hook.current.openAgent.open(pane, "No backend");
    await Promise.resolve();
    expect(client.workspaces.open).not.toHaveBeenCalled();
    expect(client.workspaceAgentsCreate).not.toHaveBeenCalled();
    expect(navigation.openAgent).not.toHaveBeenCalled();
    expect(hook.current.openAgent.link.isPending).toBe(false);
  });

  it("shows no-backend over an earlier missing-plugin mark once a newer probe lists paseo-mux, keeping the mark for the same providers", async () => {
    const { useOpenAgent, useRemoteHosts } = await loadHooks();
    mockHosts = [{ serverId: "srv_registry", label: "homelab", status: "online" }];
    const registryClient = makeMockRemoteClient({
      providers: [{ provider: "mux-agy", available: true }],
      createError: Object.assign(new Error("Provider mux-agy not found"), { code: "provider_not_found" }),
    });
    mockRemoteClients.set("srv_registry", registryClient);

    const pane = makeAgent({ terminalId: "hc:homelab/t3", paneId: "hc:homelab/t3" });
    const workspaces = [makeWorkspace([pane])];
    const hook = trackMount(() => {
      const remoteHosts = useRemoteHosts(workspaces, "srv_local");
      const openAgent = useOpenAgent(makeNavigation(), vi.fn(), remoteHosts);
      return { remoteHosts, openAgent };
    });
    await vi.waitFor(() => expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("ready"));

    // A missing-provider rejection still means "paseo-mux missing".
    hook.current.openAgent.open(pane, "Registry fail");
    await vi.waitFor(() => expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("missing-plugin"));

    // A newer probe lists paseo-mux's providers, all unavailable: the plugin is there, its backend isn't.
    registryClient.providers = {
      listAvailable: vi.fn(async () => ({
        requestId: "req-prov-nobackend",
        fetchedAt: "2026-12-10T05:10:00.000Z",
        providers: [{ provider: "mux-agy", available: false, error: "No terminal backend is reachable" }],
      })),
    };
    await activeQueryClient.invalidateQueries({ queryKey: ["mux", "remote-host", "srv_registry"] });
    await vi.waitFor(() =>
      expect(hook.current.remoteHosts.byMachine.get("homelab")).toEqual({
        kind: "no-backend",
        serverId: "srv_registry",
        hostLabel: "homelab",
        reason: "No terminal backend is reachable",
      }),
    );

    // The backend comes back with the same providers the failed bind saw: the mark still holds, so no bind is offered.
    registryClient.providers = {
      listAvailable: vi.fn(async () => ({
        requestId: "req-prov-back",
        fetchedAt: "2026-12-10T05:11:00.000Z",
        providers: [{ provider: "mux-agy", available: true }],
      })),
    };
    await activeQueryClient.invalidateQueries({ queryKey: ["mux", "remote-host", "srv_registry"] });
    await vi.waitFor(() => expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("missing-plugin"));
  });

  it("preserves 100% existing local open and bind behavior (markPaneSeen, mux.chat.ready, onChanged, local navigation)", async () => {
    const { useOpenAgent, useRemoteHosts } = await loadHooks();
    mockHosts = [{ serverId: "srv_local", label: "MacBook Pro", status: "online" }];

    const boundLocal = makeAgent({
      terminalId: "hc:t1",
      paneId: "hc:t1",
      paseoAgentId: "local-existing-7",
      finishedUnseen: true,
    });
    const unboundLocal = makeAgent({
      terminalId: "tmux:%2",
      paneId: "tmux:%2",
      provider: "mux-claude",
      cwd: "/Users/yue/Repo/paseo-mux",
      paseoAgentId: null,
      finishedUnseen: true,
    });
    const workspaces = [makeWorkspace([boundLocal, unboundLocal])];
    activeQueryClient.setQueryData(OVERVIEW_QUERY_KEY, { workspaces });

    const navigation = makeNavigation();
    const onChanged = vi.fn();

    const hook = trackMount(() => {
      const remoteHosts = useRemoteHosts(workspaces, "srv_local");
      const openAgent = useOpenAgent(navigation, onChanged, remoteHosts);
      return { remoteHosts, openAgent };
    });

    // Local open: calls markPaneSeen and navigation.openAgent({ agentId }) (no serverId).
    hook.current.openAgent.open(boundLocal, "Local bound");
    expect(mockPaneSeenRpc).toHaveBeenCalledTimes(1);
    expect(mockPaneSeenRpc).toHaveBeenCalledWith({ terminalId: "hc:t1" });
    expect(navigation.openAgent).toHaveBeenCalledTimes(1);
    expect(navigation.openAgent).toHaveBeenLastCalledWith({ agentId: "local-existing-7" });

    // Local bind: creates on localPaseoMock, calls mux.chat.ready, markPaneSeen, onChanged, and navigation.openAgent({ agentId }).
    hook.current.openAgent.open(unboundLocal, "Local attach");
    await vi.waitFor(() => {
      expect(navigation.openAgent).toHaveBeenCalledTimes(2);
    });
    expect(localPaseoMock.workspaces.open).toHaveBeenCalledWith("/Users/yue/Repo/paseo-mux");
    expect(mockReadyRpc).toHaveBeenCalledWith({ terminalId: "tmux:%2" });
    expect(mockPaneSeenRpc).toHaveBeenCalledWith({ terminalId: "tmux:%2" });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(navigation.openAgent).toHaveBeenLastCalledWith({ agentId: "local-created-1" });
  });

  it("opens an already-bound remote Rex chat via navigation.openAgent({ agentId, serverId }) and marks the pane seen", async () => {
    const { useOpenAgent, useRemoteHosts } = await loadHooks();
    mockHosts = [{ serverId: "srv_rex", label: "yue@100.112.26.64", status: "online" }];
    mockRemoteClients.set(
      "srv_rex",
      makeMockRemoteClient({
        entries: [
          makeRemoteAgentEntry({
            id: "remote-rex-chat-1",
            metadata: muxMetadata("rex:block:550e8400-e29b-41d4-a716-446655440000", {
              backend: "rex",
              workspaceId: "rex:session:s-1",
            }),
          }),
        ],
      }),
    );

    const pane = makeAgent({
      terminalId: "rex:yue@100.112.26.64/block:550e8400-e29b-41d4-a716-446655440000",
      paneId: "rex:yue@100.112.26.64/block:550e8400-e29b-41d4-a716-446655440000",
      attach: null,
      finishedUnseen: true,
    });
    const workspaces = [makeWorkspace([pane], "rex:yue@100.112.26.64/session:s-1")];
    activeQueryClient.setQueryData(OVERVIEW_QUERY_KEY, { workspaces });

    const navigation = makeNavigation();
    const onChanged = vi.fn();

    const hook = trackMount(() => {
      const remoteHosts = useRemoteHosts(workspaces, "srv_local");
      const openAgent = useOpenAgent(navigation, onChanged, remoteHosts);
      return { remoteHosts, openAgent };
    });

    await vi.waitFor(() => {
      expect(hook.current.remoteHosts.byMachine.get("yue@100.112.26.64")?.kind).toBe("ready");
    });

    hook.current.openAgent.open(pane, "Rex worker");

    expect(navigation.openAgent).toHaveBeenCalledTimes(1);
    expect(navigation.openAgent).toHaveBeenCalledWith({
      agentId: "remote-rex-chat-1",
      serverId: "srv_rex",
    });
    expect(mockPaneSeenRpc).toHaveBeenCalledTimes(1);
    expect(mockPaneSeenRpc).toHaveBeenCalledWith({
      terminalId: "rex:yue@100.112.26.64/block:550e8400-e29b-41d4-a716-446655440000",
    });
    expect(localPaseoMock.workspaces.open).not.toHaveBeenCalled();
    expect(mockReadyRpc).not.toHaveBeenCalled();
  });

  it("binds an unbound remote Rex pane on target host with restored rex:block:<uuid>, skips ready RPC, and records optimistic bind", async () => {
    const { CROSS_HOST_HISTORY_HINT, useOpenAgent, useRemoteHosts } = await loadHooks();
    mockHosts = [{ serverId: "srv_homelab", label: "homelab", status: "online" }];
    const remoteClient = makeMockRemoteClient({
      entries: [],
      createdAgentId: "remote-rex-bound-9",
    });
    mockRemoteClients.set("srv_homelab", remoteClient);

    const pane = makeAgent({
      terminalId: "rex:homelab/block:b-9",
      paneId: "rex:homelab/block:b-9",
      attach: null,
      cwd: "/home/yue/repo/quipu",
      finishedUnseen: true,
    });
    const workspaces = [makeWorkspace([pane], "rex:homelab/session:s-1")];
    activeQueryClient.setQueryData(OVERVIEW_QUERY_KEY, { workspaces });

    const navigation = makeNavigation();
    const onChanged = vi.fn();

    const hook = trackMount(() => {
      const remoteHosts = useRemoteHosts(workspaces, "srv_local");
      const openAgent = useOpenAgent(navigation, onChanged, remoteHosts);
      return { remoteHosts, openAgent };
    });

    await vi.waitFor(() => {
      expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("ready");
    });

    hook.current.openAgent.open(pane, "Rex attach");

    await vi.waitFor(() => {
      expect(navigation.openAgent).toHaveBeenCalledTimes(1);
    });

    expect(remoteClient.workspaces.open).toHaveBeenCalledWith("/home/yue/repo/quipu");
    expect(remoteClient.workspaceAgentsCreate).toHaveBeenCalledWith({
      title: "Rex attach",
      config: {
        provider: `mux-agy/${NATIVE_DEFAULT_MODEL}`,
        options: {
          [MUX_BIND_OPTION]: {
            terminalId: "rex:block:b-9",
            paneId: "rex:block:b-9",
          },
        },
      },
    });
    expect(localPaseoMock.workspaces.open).not.toHaveBeenCalled();
    expect(mockReadyRpc).not.toHaveBeenCalled();
    expect(mockPaneSeenRpc).toHaveBeenCalledWith({ terminalId: "rex:homelab/block:b-9" });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(navigation.openAgent).toHaveBeenCalledWith({
      agentId: "remote-rex-bound-9",
      serverId: "srv_homelab",
    });
    expect(mockToast.show).toHaveBeenCalledWith(CROSS_HOST_HISTORY_HINT, { variant: "info" });

    // Optimistic bind survives an immediate pre-mirror refetch and resolves rowActions to "open".
    await vi.waitFor(() => {
      expect(remoteClient.agents.list.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    const status = hook.current.remoteHosts.byMachine.get("homelab");
    if (status?.kind !== "ready") throw new Error("Expected ready");
    expect(status.target.boundAgents?.get("rex:block:b-9")?.[0]?.agentId).toBe("remote-rex-bound-9");
    expect(
      rowActions(pane, {
        canNavigate: true,
        remoteTarget: status.target,
        currentServerId: "srv_local",
      }),
    ).toMatchObject({
      openAgent: "open",
      serverId: "srv_homelab",
      remoteAgentId: "remote-rex-bound-9",
    });
  });

  it("refuses cross-host bind for unmappable Rex ids (session id, malformed block) and offline/missing-plugin Rex hosts", async () => {
    const { useOpenAgent, useRemoteHosts } = await loadHooks();
    mockHosts = [
      { serverId: "srv_homelab", label: "homelab", status: "online" },
      { serverId: "srv_offline", label: "offline-box", status: "offline" },
    ];
    const missingErr = new DaemonRpcError({
      requestId: "req-rex-missing",
      requestType: "create_agent",
      code: "provider_not_found",
      error: "Provider mux-agy not found",
    });
    const remoteClient = makeMockRemoteClient({
      entries: [],
      providers: "omit",
      createError: missingErr,
    });
    mockRemoteClients.set("srv_homelab", remoteClient);

    const sessionIdPane = makeAgent({
      terminalId: "rex:homelab/session:s-1",
      paneId: "rex:homelab/session:s-1",
      attach: null,
    });
    const malformedPane = makeAgent({
      terminalId: "rex:homelab/block:..bad",
      paneId: "rex:homelab/block:..bad",
      attach: null,
    });
    const offlinePane = makeAgent({
      terminalId: "rex:offline-box/block:b-1",
      paneId: "rex:offline-box/block:b-1",
      attach: null,
    });
    const validRexPane = makeAgent({
      terminalId: "rex:homelab/block:b-1",
      paneId: "rex:homelab/block:b-1",
      attach: null,
    });
    const workspaces = [makeWorkspace([sessionIdPane, malformedPane, offlinePane, validRexPane], "rex:homelab/session:s-1")];
    const navigation = makeNavigation();
    const onChanged = vi.fn();

    const hook = trackMount(() => {
      const remoteHosts = useRemoteHosts(workspaces, "srv_local");
      const openAgent = useOpenAgent(navigation, onChanged, remoteHosts);
      return { remoteHosts, openAgent };
    });

    await vi.waitFor(() => {
      expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("ready");
      expect(hook.current.remoteHosts.byMachine.get("offline-box")?.kind).toBe("offline");
    });

    // Session ID, malformed block ID, and offline host are no-ops (neither remote nor local bind runs).
    hook.current.openAgent.open(sessionIdPane, "Bad session id");
    hook.current.openAgent.open(malformedPane, "Malformed block");
    hook.current.openAgent.open(offlinePane, "Offline rex");
    expect(remoteClient.workspaces.open).not.toHaveBeenCalled();
    expect(localPaseoMock.workspaces.open).not.toHaveBeenCalled();
    expect(navigation.openAgent).not.toHaveBeenCalled();

    // Valid Rex bind failing with provider_not_found marks the host missing-plugin.
    hook.current.openAgent.open(validRexPane, "Missing plugin rex");
    await vi.waitFor(() => {
      expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("missing-plugin");
    });
    expect(mockToast.error).toHaveBeenCalled();
  });

  it("keeps renewing the local daemon lease via cross-host bridge after opening a remote chat even after MuxOverviewScreen unmounts (#154)", async () => {
    const { useOpenAgent, useRemoteHosts } = await loadHooks();
    const { createCrossHostViewerParticipant, registerCrossHostViewerRpc } = await import("../client/cross-host-viewer.js");

    mockHosts = [{ serverId: "srv_homelab", label: "homelab", status: "online" }];
    mockRemoteClients.set(
      "srv_homelab",
      makeMockRemoteClient({
        entries: [makeRemoteAgentEntry({ id: "remote-chat-55", terminalId: "hc:t3" })],
      }),
    );

    const pane = makeAgent({ terminalId: "hc:homelab/t3", paneId: "hc:homelab/t3", finishedUnseen: true });
    const workspaces = [makeWorkspace([pane])];
    const navigation = makeNavigation();
    const onChanged = vi.fn();

    const localBridgeRpc = vi.fn(async () => ({ cleared: true }));
    const unregisterRpc = registerCrossHostViewerRpc(localBridgeRpc);
    const remotePeer = createCrossHostViewerParticipant();

    try {
      const hook = trackMount(() => {
        const remoteHosts = useRemoteHosts(workspaces, "srv_local");
        const openAgent = useOpenAgent(navigation, onChanged, remoteHosts);
        return { remoteHosts, openAgent };
      });

      await vi.waitFor(() => {
        expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("ready");
      });

      hook.current.openAgent.open(pane, "Quipu worker");
      expect(navigation.openAgent).toHaveBeenCalledWith({ agentId: "remote-chat-55", serverId: "srv_homelab" });

      // Simulate navigating away from MuxOverviewScreen to the remote chat tab (unmounts useRemoteHosts / useOpenAgent).
      hook.unmount();

      // Remote host's MuxChatViewer mounts and sends active heartbeats (even before localTerminalId is known).
      remotePeer.publishView("heartbeat", {
        hostId: "srv_homelab",
        hostLabel: "homelab",
        agentId: "remote-chat-55",
        localTerminalId: null,
        viewerId: "v-remote-55",
        settled: false,
      });
      expect(localBridgeRpc).toHaveBeenCalledTimes(1);
      expect(localBridgeRpc).toHaveBeenLastCalledWith({
        terminalId: "hc:homelab/t3",
        viewing: true,
        viewerId: "xh-v-remote-55",
        seq: 1,
      });

      // Remote host releases on blur/close -> local daemon lease is released cleanly.
      remotePeer.releaseView("remote-chat-55", "v-remote-55");
      expect(localBridgeRpc).toHaveBeenCalledTimes(2);
      expect(localBridgeRpc).toHaveBeenLastCalledWith({
        terminalId: "hc:homelab/t3",
        viewing: false,
        viewerId: "xh-v-remote-55",
        seq: 2,
      });
    } finally {
      remotePeer.dispose();
      unregisterRpc();
    }
  });

  it("honors remoteHostAliases in useRemoteHosts + useOpenAgent across herdr-core & Rex, validates setAlias/removeAlias, and keeps memo stability (#248)", async () => {
    const { useRemoteHosts, useOpenAgent } = await loadHooks();
    const saveMock = vi.fn(async (nextValues: Record<string, unknown>, _revision: string) => {
      if (mockSettingsState) {
        mockSettingsState = { ...mockSettingsState, revision: "rev-next", values: nextValues };
      }
      return true;
    });
    mockSettingsState = {
      status: "ready",
      revision: "rev-1",
      saving: false,
      saveError: null,
      values: {
        backendMode: "auto",
        defaultLaunchBackend: "auto",
        herdrCoreSocketPath: "",
        rexBin: "",
        enablePi: true,
        enableClaude: true,
        enableCodex: true,
        enableAgy: true,
        compactTimeline: true,
        notificationsEnabled: true,
        remoteHostAliases: {
          homelab: "srv_box",
          "yue@100.112.26.64": "srv_box",
          ghost: "srv_deleted",
          selfAlias: "srv_local",
        },
      },
      save: saveMock,
      reload: vi.fn(),
      reset: vi.fn(),
    };
    mockHosts = [
      { serverId: "srv_local", label: "MacBook Pro", status: "online" },
      { serverId: "srv_box", label: "My Home Server", status: "online" },
      { serverId: "srv_ghost_label", label: "ghost", status: "online" },
    ];
    const remoteClient = makeMockRemoteClient({
      entries: [makeRemoteAgentEntry({ id: "remote-hc-chat", terminalId: "hc:t3" })],
      providers: [{ provider: "mux-agy", available: true }],
      createdAgentId: "remote-rex-bound",
    });
    mockRemoteClients.set("srv_box", remoteClient);

    const hcPane = makeAgent({ terminalId: "hc:homelab/t3", paneId: "hc:homelab/t3" });
    const rexPane = makeAgent({
      backend: "rex",
      terminalId: "rex:yue@100.112.26.64/block:b-1",
      paneId: "rex:yue@100.112.26.64/block:b-1",
      attach: null,
      attachCommand: "",
    });
    const ghostPane = makeAgent({ terminalId: "hc:ghost/t9", paneId: "hc:ghost/t9" });
    const selfAliasPane = makeAgent({ terminalId: "hc:selfAlias/t10", paneId: "hc:selfAlias/t10" });
    const workspaces = [makeWorkspace([hcPane, rexPane, ghostPane, selfAliasPane])];
    const navigation = makeNavigation();
    const onChanged = vi.fn();

    const hook = trackMount(() => {
      const remoteHosts = useRemoteHosts(workspaces, "srv_local");
      const openAgent = useOpenAgent(navigation, onChanged, remoteHosts);
      return { remoteHosts, openAgent };
    });

    await vi.waitFor(() => {
      expect(hook.current.remoteHosts.byMachine.get("homelab")?.kind).toBe("ready");
      expect(hook.current.remoteHosts.byMachine.get("yue@100.112.26.64")?.kind).toBe("ready");
    });

    // Missing alias ("ghost" -> "srv_deleted") does NOT fall back to exact label match ("srv_ghost_label").
    expect(hook.current.remoteHosts.byMachine.get("ghost")).toEqual({ kind: "unmatched" });
    // Self-host alias ("selfAlias" -> "srv_local") is rejected as unmatched.
    expect(hook.current.remoteHosts.byMachine.get("selfAlias")).toEqual({ kind: "unmatched" });
    // Both backends share one deduplicated probe against `srv_box`.
    expect(remoteClient.agents.list).toHaveBeenCalledTimes(1);
    // `availableHosts` excludes `srv_local`.
    expect(hook.current.remoteHosts.availableHosts?.map((h) => h.serverId)).toEqual(["srv_box", "srv_ghost_label"]);

    // Memo stability holds across re-renders with fresh array/object clones.
    const beforeRerender = hook.current.remoteHosts;
    mockHosts = mockHosts.map((h) => ({ ...h }));
    mockSettingsState = {
      ...mockSettingsState,
      values: {
        ...(mockSettingsState.values as Record<string, unknown>),
        remoteHostAliases: {
          "yue@100.112.26.64": "srv_box",
          homelab: "srv_box",
          ghost: "srv_deleted",
          selfAlias: "srv_local",
        },
      },
    };
    hook.rerender();
    expect(Object.is(beforeRerender, hook.current.remoteHosts)).toBe(true);

    // Opening aliased herdr-core pane navigates to the bound chat on `srv_box` and keeps `hc:homelab/t3` for seen sync.
    hook.current.openAgent.open(hcPane, "HC agent");
    expect(navigation.openAgent).toHaveBeenCalledWith({ agentId: "remote-hc-chat", serverId: "srv_box" });
    expect(mockPaneSeenRpc).toHaveBeenCalledWith({ terminalId: "hc:homelab/t3" });

    // Attaching aliased Rex pane binds on `srv_box` using restored local ID `rex:block:b-1`.
    hook.current.openAgent.open(rexPane, "Rex agent");
    await vi.waitFor(() => {
      expect(navigation.openAgent).toHaveBeenCalledWith({ agentId: "remote-rex-bound", serverId: "srv_box" });
    });
    expect(mockPaneSeenRpc).toHaveBeenCalledWith({ terminalId: "rex:yue@100.112.26.64/block:b-1" });

    // setAlias rejects current host and unknown host without calling settings.save.
    expect(await hook.current.remoteHosts.setAlias!("ghost", "srv_local")).toBe(false);
    expect(await hook.current.remoteHosts.setAlias!("ghost", "srv_nope")).toBe(false);
    expect(saveMock).not.toHaveBeenCalled();

    // setAlias persists a valid non-current serverId with revision.
    expect(await hook.current.remoteHosts.setAlias!("ghost", "srv_box")).toBe(true);
    expect(saveMock).toHaveBeenCalledWith(
      expect.objectContaining({
        remoteHostAliases: expect.objectContaining({ ghost: "srv_box", homelab: "srv_box" }),
      }),
      "rev-1",
    );
    hook.rerender();
    expect(hook.current.remoteHosts.byMachine.get("ghost")?.kind).toBe("ready");

    // removeAlias removes the entry and saves.
    expect(await hook.current.remoteHosts.removeAlias!("ghost")).toBe(true);
    hook.rerender();
    // With alias removed, exact label match ("ghost" -> srv_ghost_label) applies again.
    expect(hook.current.remoteHosts.byMachine.get("ghost")?.kind).not.toBe("unmatched");
  });
});
