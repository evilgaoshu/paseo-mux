/**
 * Which Paseo handle is used when. Paseo 0.23.0 gives each RPC and subscription a `context.paseo` that is closed when
 * the handler returns, and the plugin its own long-lived `server.paseo`; earlier Paseo hands everything one shared
 * `PaseoApi` and has no `server.paseo`.
 */
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf, persistenceOf } from "../server/binding.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { mayReloadChats, ownPaseoOf, PaseoHost, type PaseoSessionApi } from "../server/host.js";
import { registerManagementRpcs, type ManagementDeps } from "../server/rpc.js";
import { muxOverviewRpc, muxOverviewSub, muxPaneSeenRpc, type MuxOverview } from "../shared/rpc.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { registerSocketRpcs } from "./support/socket-backend.js";
import { CALL_SCOPE_ENDED, callScopedPaseo } from "./support/paseo-handles.js";

// Passes through; only lets a test see the dependencies `index.server.ts` wires up.
vi.mock("../server/rpc.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../server/rpc.js")>();
  return { ...actual, registerManagementRpcs: vi.fn(actual.registerManagementRpcs) };
});

afterEach(() => {
  vi.restoreAllMocks();
});

const handle = (): PaseoSessionApi => ({ agents: { ref: () => ({ respondToPermission: async () => {} }) } });

describe("PaseoHost", () => {
  it("keeps the plugin's own handle whatever a hook or handler passes", () => {
    const own = handle();
    const host = new PaseoHost(ownPaseoOf({ paseo: own }));
    expect(host.get()).toBe(own);
    host.capture(handle());
    expect(host.get()).toBe(own);
    host.dispose();
    host.capture(handle());
    expect(host.get()).toBeNull();
  });

  it("keeps the captured shared handle where Paseo has no server.paseo", () => {
    const shared = handle();
    const host = new PaseoHost(ownPaseoOf({ handle: () => {} }));
    expect(host.get()).toBeNull();
    host.capture(shared);
    expect(host.get()).toBe(shared);
  });
});

type Handler = (input: unknown, context: unknown) => unknown;

/** `contribute()` on a fake server; `capturedHost()` is the plugin's `PaseoHost` once a hook or RPC reached it. */
function contributeOn(server: Record<string, unknown>) {
  let host: PaseoHost | null = null;
  const capture = PaseoHost.prototype.capture;
  vi.spyOn(PaseoHost.prototype, "capture").mockImplementation(function (this: PaseoHost, paseo: PaseoSessionApi) {
    host = this;
    capture.call(this, paseo);
  });
  const rpcs: Handler[] = [];
  const hooks = new Map<string, Handler>();
  const stop = contribute({
    registerProvider: vi.fn(),
    registerSettings: () => ({ subscribe: () => () => {} }),
    handle: vi.fn((_contract: unknown, fn: Handler) => { rpcs.push(fn); }),
    addHook: vi.fn((name: string, fn: Handler) => { hooks.set(name, fn); return () => {}; }),
    ...server,
  } as unknown as PluginServerContext);
  return { rpcs, hooks, stop, capturedHost: () => host! };
}

describe("index.server.ts handle choice", () => {
  it("Paseo 0.23.0: a call-scoped handle never replaces server.paseo", async () => {
    const own = handle();
    const plugin = contributeOn({ paseo: own });
    try {
      const scoped = callScopedPaseo(handle());
      await Promise.resolve(plugin.rpcs[0]!({}, { paseo: scoped.paseo })).catch(() => {});
      scoped.dispose();
      expect(plugin.capturedHost().get()).toBe(own);
      await plugin.hooks.get("agent.turn.before")!({}, { paseo: handle() });
      expect(plugin.capturedHost().get()).toBe(own);
      // Work that outlives an RPC is given the same handle.
      expect(vi.mocked(registerManagementRpcs).mock.lastCall![1].longLivedPaseo!()).toBe(own);
    } finally {
      plugin.stop();
    }
  });

  it("Paseo before 0.23.0: the shared handle of an RPC stays in use after the call", async () => {
    const shared = handle();
    const plugin = contributeOn({});
    try {
      await Promise.resolve(plugin.rpcs[0]!({}, { paseo: shared })).catch(() => {});
      expect(plugin.capturedHost().get()).toBe(shared);
    } finally {
      plugin.stop();
    }
  });
});

const agent: AgentInfo = {
  terminal_id: "term-1", pane_id: "pane-1", agent: FAKE_HARNESS_ID, name: "demo", cwd: "/work", foreground_cwd: "/work",
  title: null, terminal_title: null, terminal_title_stripped: null, display_agent: "fake", agent_status: "idle",
  screen_detection_skipped: false, state_labels: {}, tokens: {},
  agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "s-1" },
  workspace_id: "w1", tab_id: "t1", focused: true, launch_pending: false, interactive_ready: true,
  state_change_seq: 0, completion_seq: null, revision: 0,
};

const adapter = makeFakeAdapter(new FakeTranscript());
const persistence = persistenceOf(bindingOf(agent, adapter));
const listed = () => ({
  entries: [{
    agent: {
      id: "chat-1", provider: `mux-${adapter.id}`, title: "Chat", cwd: "/work", archivedAt: null,
      updatedAt: "2026-12-29T00:00:00.000Z", lastUserMessageAt: null,
      persistence: { sessionId: `plugin:${JSON.stringify(persistence)}`, metadata: { pluginProviderPersistence: persistence } },
    },
  }],
  pageInfo: { hasMore: false, nextCursor: null },
});

/** A full `context.paseo`: `reload` records into `reloads`. */
function chatPaseo(reloads: string[], list: () => Promise<unknown> = async () => listed()) {
  return {
    agents: {
      list,
      ref: (id: string) => ({
        refresh: async () => ({ agent: { id, status: "idle" } }),
        reload: async () => { reloads.push(id); },
      }),
    },
  };
}

function rpcRig(longLivedPaseo?: ManagementDeps["longLivedPaseo"]) {
  const handlers = new Map<string, Handler>();
  const stop = registerSocketRpcs(
    { handle: ((contract: { name: string }, fn: Handler) => { handlers.set(contract.name, fn); }) as never },
    {
      socketPath: "/tmp/mux-test.sock",
      readSettings: async () => ({ piEnabled: true }),
      request: mockBackendRequest((method) => {
        if (method === "agent.list") return { type: "agent_list", agents: [agent] };
        if (method === "pane.list") return { type: "pane_list", panes: [] };
        if (method === "tab.list") return { type: "tab_list", tabs: [] };
        if (method === "workspace.list") return { type: "workspace_list", workspaces: [] };
        return {};
      }),
      harnesses: [adapter],
      openSessions: new OpenSessions(),
      ...(longLivedPaseo ? { longLivedPaseo } : {}),
    },
  );
  return { handlers, stop };
}

/** Runs `handler` as Paseo 0.23.0 does: the call's handle is closed as soon as the handler returns. */
async function invokeScoped(handler: Handler, input: unknown, paseo: unknown, account?: { permissions: string[] }) {
  const scoped = callScopedPaseo(paseo as PaseoSessionApi);
  // `reload` is not part of the structural type the fake wraps, so wrap it the same way here.
  let closed = false;
  const scopedPaseo = {
    agents: {
      ...scoped.paseo.agents,
      ref: (id: string) => {
        const inner = (paseo as ReturnType<typeof chatPaseo>).agents.ref(id);
        return {
          ...scoped.paseo.agents.ref(id),
          reload: async () => {
            if (closed) throw new Error(CALL_SCOPE_ENDED);
            await inner.reload();
          },
        };
      },
    },
  };
  try {
    return await handler(input, { paseo: scopedPaseo, ...(account ? { account } : {}) });
  } finally {
    closed = true;
    scoped.dispose();
  }
}

describe("automatic reconnect started by mux.overview", () => {
  const overview = async (permissions?: string[]) => {
    const ownReloads: string[] = [];
    const callReloads: string[] = [];
    const rig = rpcRig(() => chatPaseo(ownReloads));
    try {
      await invokeScoped(rig.handlers.get(muxOverviewRpc.name)!, {}, chatPaseo(callReloads), permissions && { permissions });
      await new Promise((resolve) => setImmediate(resolve));
      return { ownReloads, callReloads };
    } finally {
      rig.stop();
    }
  };

  it("finishes on the long-lived handle after the call's handle is closed", async () => {
    await expect(overview(["daemon.manage", "workspace.write"])).resolves.toEqual({ ownReloads: ["chat-1"], callReloads: [] });
  });

  it("is not started for a caller who may not reload chats", async () => {
    await expect(overview(["daemon.manage", "workspace.read"])).resolves.toEqual({ ownReloads: [], callReloads: [] });
  });

  it("is allowed where Paseo reports no account (before 0.23.0)", () => {
    expect(mayReloadChats({})).toBe(true);
    expect(mayReloadChats({ account: { permissions: [] } })).toBe(false);
  });
});

describe("requests shared between callers", () => {
  it("mux.pane.seen: a caller never waits on a list made with another caller's handle", async () => {
    const rig = rpcRig();
    try {
      let failFirst!: (error: Error) => void;
      const firstList = vi.fn(() => new Promise<never>((_resolve, reject) => { failFirst = reject; }));
      const secondList = vi.fn(async () => listed());
      const seen = rig.handlers.get(muxPaneSeenRpc.name)!;
      const first = seen({ agentId: "chat-0", viewing: true, viewerId: "v0" }, { paseo: chatPaseo([], firstList) });
      await vi.waitFor(() => expect(firstList).toHaveBeenCalled());
      const second = seen({ agentId: "chat-1", viewing: true, viewerId: "v1" }, { paseo: chatPaseo([], secondList) });
      await vi.waitFor(() => expect(secondList).toHaveBeenCalled(), { timeout: 500 });
      failFirst(new Error(CALL_SCOPE_ENDED));
      await Promise.all([first, second]);
    } finally {
      rig.stop();
    }
  });

  it("mux.overview.subscribe: a viewer that leaves while its chats are read does not spoil the others' snapshot", async () => {
    const rig = rpcRig();
    try {
      const subscribe = (list: () => Promise<unknown>) => {
        const controller = new AbortController();
        const pushed: MuxOverview[] = [];
        void rig.handlers.get(muxOverviewSub.name)!({}, {
          paseo: chatPaseo([], list),
          push: async (snapshot: MuxOverview) => { pushed.push(snapshot); },
          signal: controller.signal,
        });
        return { pushed, leave: () => controller.abort() };
      };
      let closeLead!: () => void;
      const leadList = vi.fn(() => new Promise<never>((_resolve, reject) => {
        closeLead = () => reject(new Error(CALL_SCOPE_ENDED));
      }));
      const lead = subscribe(leadList);
      const other = subscribe(async () => listed());
      await vi.waitFor(() => expect(leadList).toHaveBeenCalled());
      lead.leave();
      closeLead();
      await vi.waitFor(() => expect(other.pushed.length).toBeGreaterThan(0));
      expect(other.pushed.map((snapshot) => snapshot.chatError)).toEqual([null]);
      other.leave();
    } finally {
      rig.stop();
    }
  });
});
