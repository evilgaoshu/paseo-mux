import { readFile } from "node:fs/promises";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  dispatchBackendRequest,
  type BackendMethod,
  type BackendParams,
  type BackendRequestFn,
  type BackendResults,
  type PaneBackend,
} from "../server/backend/pane-backend.js";
import type { CompositeBackendClient, PaneBackendClient } from "../server/backend/composite.js";
import type {
  AgentInfo,
  AgentInfoResult,
  AgentListResult,
  AgentPromptedResult,
  AgentStartedResult,
  GuardedSendKeysResult,
  IntegrationListResult,
  OkResult,
  PaneListResult,
  PaneProcessIdentityResult,
  PaneProcessInfoResult,
  PaneReadResult,
  PingResult,
  TabCreatedResult,
  TabListResult,
  WorkspaceCreatedResult,
  WorkspaceListResult,
} from "../server/backend/protocol.js";
import type { HerdrCoreClient } from "../server/herdr-core/client.js";
import type { RexClient } from "../server/rex/client.js";
import type { TmuxClient } from "../server/tmux/client.js";

type IsExact<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type AssertTrue<T extends true> = T;
type IsUnknown<T> = unknown extends T ? ([T] extends [null] ? false : true) : false;

// Compile-time assertions: BackendParams and BackendResults share the exact same 21 keys and no result is `unknown`.
type _ExactMethodKeyMatch = AssertTrue<IsExact<keyof BackendParams, keyof BackendResults>>;
type _NoUnknownResult = AssertTrue<
  { [M in BackendMethod]: IsUnknown<BackendResults[M]> }[BackendMethod] extends false ? true : false
>;
const _typeAssertions: [_ExactMethodKeyMatch, _NoUnknownResult] = [true, true];

const SAMPLE_AGENT: AgentInfo = {
  terminal_id: "tmux:%1",
  name: "agent-1",
  agent: "claude",
  title: "Claude",
  terminal_title: "Claude",
  terminal_title_stripped: "Claude",
  display_agent: "claude",
  agent_status: "idle",
  screen_detection_skipped: false,
  state_labels: {},
  tokens: {},
  agent_session: null,
  workspace_id: "tmux:$0",
  tab_id: "tmux:@1",
  pane_id: "tmux:%1",
  focused: true,
  launch_pending: false,
  interactive_ready: true,
  state_change_seq: 1,
  completion_seq: null,
  cwd: "/work",
  foreground_cwd: "/work",
  revision: 1,
};

const SAMPLE_RESULTS: BackendResults = {
  ping: { type: "pong", version: "1.0.0", protocol: 1 },
  "integration.list": { type: "integration_list", integrations: [] },
  "workspace.list": { type: "workspace_list", workspaces: [] },
  "pane.observe_styled": { type: "pane_styled_screen", screen: null },
  "workspace.create": {
    type: "workspace_created",
    workspace: { workspace_id: "tmux:$0" },
    tab: { tab_id: "tmux:@1" },
    root_pane: {
      pane_id: "tmux:%1",
      terminal_id: "tmux:%1",
      workspace_id: "tmux:$0",
      tab_id: "tmux:@1",
      cwd: "/work",
      foreground_cwd: "/work",
    },
  },
  "workspace.close": { type: "ok" },
  "tab.list": { type: "tab_list", tabs: [] },
  "tab.create": {
    type: "tab_created",
    tab: { tab_id: "tmux:@1", workspace_id: "tmux:$0" },
    root_pane: {
      pane_id: "tmux:%1",
      terminal_id: "tmux:%1",
      workspace_id: "tmux:$0",
      tab_id: "tmux:@1",
      cwd: "/work",
      foreground_cwd: "/work",
    },
  },
  "tab.close": { type: "ok" },
  "pane.list": { type: "pane_list", panes: [] },
  "pane.close": { type: "ok" },
  "pane.process_info": {
    type: "pane_process_info",
    process_info: { pane_id: "tmux:%1", foreground_processes: [] },
  },
  "pane.process_identity": {
    type: "pane_process_identity",
    supported: true,
    remote: false,
    host: null,
    pid: 100,
    instanceId: "100@1",
    tty: "/dev/pts/1",
  },
  "pane.read": { type: "pane_read", read: { pane_id: "tmux:%1", text: "$ " } },
  "pane.send_keys": { type: "ok" },
  "pane.reset_terminal": { type: "ok" },
  "pane.interrupt": { type: "pane_interrupted", key: "esc", outcome: "stopped" },
  "pane.guarded_send_keys": { type: "ok", mode: "best-effort" },
  "pane.send_text": { type: "ok" },
  "agent.list": { type: "agent_list", agents: [SAMPLE_AGENT] },
  "agent.get": { type: "agent_info", agent: SAMPLE_AGENT },
  "agent.rename": { type: "agent_info", agent: SAMPLE_AGENT },
  "agent.start": { type: "agent_started", agent: SAMPLE_AGENT },
  "agent.prompt": { type: "agent_prompted", agent: SAMPLE_AGENT },
};

function makeTypedBackend(withClosePane = true): PaneBackend {
  const backend: PaneBackend = {
    request: (method, params, options) => dispatchBackendRequest(backend, "test", method, params, options),
    capabilities: () => ({
      closePane: withClosePane,
      processIdentity: { local: true, remote: false },
      guardedWrite: "best-effort",
      terminalAttach: false,
      ansiScreenRead: false,
    }),
    ping: vi.fn(async () => SAMPLE_RESULTS.ping),
    integrationList: vi.fn(async () => SAMPLE_RESULTS["integration.list"]),
    listWorkspaces: vi.fn(async () => SAMPLE_RESULTS["workspace.list"]),
    createWorkspace: vi.fn(async () => SAMPLE_RESULTS["workspace.create"]),
    closeWorkspace: vi.fn(async () => SAMPLE_RESULTS["workspace.close"]),
    listTabs: vi.fn(async () => SAMPLE_RESULTS["tab.list"]),
    createTab: vi.fn(async () => SAMPLE_RESULTS["tab.create"]),
    closeTab: vi.fn(async () => SAMPLE_RESULTS["tab.close"]),
    listPanes: vi.fn(async () => SAMPLE_RESULTS["pane.list"]),
    ...(withClosePane ? { closePane: vi.fn(async () => SAMPLE_RESULTS["pane.close"]) } : {}),
    paneProcessInfo: vi.fn(async () => SAMPLE_RESULTS["pane.process_info"]),
    inspectProcessIdentity: vi.fn(async () => SAMPLE_RESULTS["pane.process_identity"]),
    readPane: vi.fn(async () => SAMPLE_RESULTS["pane.read"]),
    paneSendKeys: vi.fn(async () => SAMPLE_RESULTS["pane.send_keys"]),
    ...(withClosePane ? { resetTerminal: vi.fn(async () => SAMPLE_RESULTS["pane.reset_terminal"]) } : {}),
    guardedSendKeys: vi.fn(async () => SAMPLE_RESULTS["pane.guarded_send_keys"]),
    sendText: vi.fn(async () => SAMPLE_RESULTS["pane.send_text"]),
    agentList: vi.fn(async () => SAMPLE_RESULTS["agent.list"]),
    agentGet: vi.fn(async () => SAMPLE_RESULTS["agent.get"]),
    renameAgent: vi.fn(async () => SAMPLE_RESULTS["agent.rename"]),
    startAgent: vi.fn(async () => SAMPLE_RESULTS["agent.start"]),
    agentPrompt: vi.fn(async () => SAMPLE_RESULTS["agent.prompt"]),
  };
  return backend;
}

describe("BackendResults typed contract", () => {
  it("maps every BackendMethod to an exact concrete result type with zero unknown returns", async () => {
    expect(_typeAssertions).toEqual([true, true]);

    const backend = makeTypedBackend(true);
    const request: BackendRequestFn = backend.request;
    expectTypeOf(request("ping")).toEqualTypeOf<Promise<PingResult>>();
    expectTypeOf(request("integration.list")).toEqualTypeOf<Promise<IntegrationListResult>>();
    expectTypeOf(request("workspace.list")).toEqualTypeOf<Promise<WorkspaceListResult>>();
    expectTypeOf(request("workspace.create", { cwd: "/work" })).toEqualTypeOf<Promise<WorkspaceCreatedResult>>();
    expectTypeOf(request("workspace.close", { workspace_id: "w1" })).toEqualTypeOf<Promise<OkResult>>();
    expectTypeOf(request("tab.list")).toEqualTypeOf<Promise<TabListResult>>();
    expectTypeOf(request("tab.create", { workspace_id: "w1" })).toEqualTypeOf<Promise<TabCreatedResult>>();
    expectTypeOf(request("tab.close", { tab_id: "t1" })).toEqualTypeOf<Promise<OkResult>>();
    expectTypeOf(request("pane.list")).toEqualTypeOf<Promise<PaneListResult>>();
    expectTypeOf(request("pane.close", { pane_id: "p1" })).toEqualTypeOf<Promise<OkResult>>();
    expectTypeOf(request("pane.process_info", { pane_id: "p1" })).toEqualTypeOf<Promise<PaneProcessInfoResult>>();
    expectTypeOf(request("pane.process_identity", { pane_id: "p1" })).toEqualTypeOf<Promise<PaneProcessIdentityResult>>();
    expectTypeOf(request("pane.read", { pane_id: "p1" })).toEqualTypeOf<Promise<PaneReadResult>>();
    expectTypeOf(request("pane.send_keys", { pane_id: "p1", keys: ["enter"] })).toEqualTypeOf<Promise<OkResult>>();
    expectTypeOf(request("pane.reset_terminal", { pane_id: "p1", expected_pid: 42 })).toEqualTypeOf<Promise<OkResult>>();
    expectTypeOf(
      request("pane.guarded_send_keys", { pane_id: "p1", keys: ["enter"], expected_screen_hash: "h" }),
    ).toEqualTypeOf<Promise<GuardedSendKeysResult>>();
    expectTypeOf(request("pane.send_text", { pane_id: "p1", text: "hi" })).toEqualTypeOf<Promise<OkResult>>();
    expectTypeOf(request("agent.list")).toEqualTypeOf<Promise<AgentListResult>>();
    expectTypeOf(request("agent.get", { target: "p1" })).toEqualTypeOf<Promise<AgentInfoResult>>();
    expectTypeOf(request("agent.rename", { target: "p1", name: "dev" })).toEqualTypeOf<Promise<AgentInfoResult>>();
    expectTypeOf(request("agent.start", { kind: "claude" })).toEqualTypeOf<Promise<AgentStartedResult>>();
    expectTypeOf(request("agent.prompt", { target: "p1", text: "hi" })).toEqualTypeOf<Promise<AgentPromptedResult>>();

    // All backend classes and interfaces share the same BackendRequestFn contract.
    expectTypeOf<PaneBackend["request"]>().toEqualTypeOf<BackendRequestFn>();
    expectTypeOf<PaneBackendClient["request"]>().toEqualTypeOf<BackendRequestFn>();
    expectTypeOf<CompositeBackendClient["request"]>().toEqualTypeOf<BackendRequestFn>();
    expectTypeOf<HerdrCoreClient["request"]>().toEqualTypeOf<BackendRequestFn>();
    expectTypeOf<RexClient["request"]>().toEqualTypeOf<BackendRequestFn>();
    expectTypeOf<TmuxClient["request"]>().toEqualTypeOf<BackendRequestFn>();

    // Dispatch helper returns Promise<BackendResults[M]> for concrete methods.
    expectTypeOf(dispatchBackendRequest(backend, "test", "pane.read", { pane_id: "p1" })).toEqualTypeOf<
      Promise<PaneReadResult>
    >();
    expectTypeOf(dispatchBackendRequest(backend, "test", "agent.start", { kind: "pi" })).toEqualTypeOf<
      Promise<AgentStartedResult>
    >();
    expectTypeOf(dispatchBackendRequest(backend, "test", "pane.send_keys", { pane_id: "p1", keys: [] })).toEqualTypeOf<
      Promise<OkResult>
    >();
    await expect(request("ping")).resolves.toEqual(SAMPLE_RESULTS.ping);
  });

  it("contains zero Promise<unknown> in pane-backend.ts", async () => {
    const src = await readFile(new URL("../server/backend/pane-backend.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/Promise<unknown>/);
  });
});

describe("dispatchBackendRequest runtime routing and defensive conversion", () => {
  it("dispatches all 21 BackendMethods with typed results and forwards RequestOptions", async () => {
    const b = makeTypedBackend(true);
    const signal = new AbortController().signal;
    const opts = { signal };

    expect(await dispatchBackendRequest(b, "test", "ping", undefined, opts)).toEqual(SAMPLE_RESULTS.ping);
    expect(b.ping).toHaveBeenCalledWith(opts);

    expect(await dispatchBackendRequest(b, "test", "integration.list", undefined, opts)).toEqual(
      SAMPLE_RESULTS["integration.list"],
    );
    expect(b.integrationList).toHaveBeenCalledWith(opts);

    expect(await dispatchBackendRequest(b, "test", "workspace.list", undefined, opts)).toEqual(
      SAMPLE_RESULTS["workspace.list"],
    );
    expect(b.listWorkspaces).toHaveBeenCalledWith(opts);

    expect(
      await dispatchBackendRequest(b, "test", "workspace.create", { cwd: "/work", label: "proj", focus: true }, opts),
    ).toEqual(SAMPLE_RESULTS["workspace.create"]);
    expect(b.createWorkspace).toHaveBeenCalledWith({ cwd: "/work", label: "proj" }, opts);

    expect(await dispatchBackendRequest(b, "test", "workspace.close", { workspace_id: "tmux:$0" }, opts)).toEqual(
      SAMPLE_RESULTS["workspace.close"],
    );
    expect(b.closeWorkspace).toHaveBeenCalledWith("tmux:$0", opts);

    expect(await dispatchBackendRequest(b, "test", "tab.list", { workspace_id: "tmux:$0" }, opts)).toEqual(
      SAMPLE_RESULTS["tab.list"],
    );
    expect(b.listTabs).toHaveBeenCalledWith(opts);

    expect(
      await dispatchBackendRequest(b, "test", "tab.create", { workspace_id: "tmux:$0", cwd: "/work", label: "tab" }, opts),
    ).toEqual(SAMPLE_RESULTS["tab.create"]);
    expect(b.createTab).toHaveBeenCalledWith({ workspaceId: "tmux:$0", cwd: "/work", label: "tab" }, opts);

    expect(await dispatchBackendRequest(b, "test", "tab.close", { tab_id: "tmux:@1" }, opts)).toEqual(
      SAMPLE_RESULTS["tab.close"],
    );
    expect(b.closeTab).toHaveBeenCalledWith("tmux:@1", opts);

    expect(await dispatchBackendRequest(b, "test", "pane.list", {}, opts)).toEqual(SAMPLE_RESULTS["pane.list"]);
    expect(b.listPanes).toHaveBeenCalledWith(opts, false);
    expect(await dispatchBackendRequest(b, "test", "pane.list", { fresh: true }, opts)).toEqual(SAMPLE_RESULTS["pane.list"]);
    expect(b.listPanes).toHaveBeenLastCalledWith(opts, true);
    expect(await dispatchBackendRequest(b, "test", "pane.list", { fresh: true, pane_id: "tmux:%1" }, opts)).toEqual(
      SAMPLE_RESULTS["pane.list"],
    );
    expect(b.listPanes).toHaveBeenLastCalledWith(opts, true, "tmux:%1");

    expect(await dispatchBackendRequest(b, "test", "pane.close", { pane_id: "tmux:%1" }, opts)).toEqual(
      SAMPLE_RESULTS["pane.close"],
    );
    expect(b.closePane).toHaveBeenCalledWith("tmux:%1", opts);
    expect(
      await dispatchBackendRequest(b, "test", "pane.close", { pane_id: "tmux:%1", expected_pid: 4242 }, opts),
    ).toEqual(SAMPLE_RESULTS["pane.close"]);
    expect(b.closePane).toHaveBeenLastCalledWith("tmux:%1", { ...opts, expectedPid: 4242 });

    expect(
      await dispatchBackendRequest(b, "test", "pane.process_info", { pane_id: "tmux:%1", cached: true }, opts),
    ).toEqual(SAMPLE_RESULTS["pane.process_info"]);
    expect(b.paneProcessInfo).toHaveBeenCalledWith("tmux:%1", opts, true);

    expect(
      await dispatchBackendRequest(b, "test", "pane.process_identity", { pane_id: "tmux:%1", cached: true }, opts),
    ).toEqual(SAMPLE_RESULTS["pane.process_identity"]);
    expect(b.inspectProcessIdentity).toHaveBeenCalledWith("tmux:%1", opts, true);

    expect(
      await dispatchBackendRequest(
        b,
        "test",
        "pane.read",
        { pane_id: "tmux:%1", source: "recent", lines: 25, strip_ansi: false },
        opts,
      ),
    ).toEqual(SAMPLE_RESULTS["pane.read"]);
    expect(b.readPane).toHaveBeenCalledWith("tmux:%1", { source: "recent", lines: 25, stripAnsi: false }, opts);

    expect(
      await dispatchBackendRequest(b, "test", "pane.send_keys", { pane_id: "tmux:%1", keys: ["esc", "enter"] }, opts),
    ).toEqual(SAMPLE_RESULTS["pane.send_keys"]);
    expect(b.paneSendKeys).toHaveBeenCalledWith("tmux:%1", ["esc", "enter"], opts);

    expect(
      await dispatchBackendRequest(b, "test", "pane.reset_terminal", { pane_id: "rex:block:b-1", expected_pid: 4242 }, opts),
    ).toEqual(SAMPLE_RESULTS["pane.reset_terminal"]);
    expect(b.resetTerminal).toHaveBeenCalledWith("rex:block:b-1", { ...opts, expectedPid: 4242 });

    expect(
      await dispatchBackendRequest(
        b,
        "test",
        "pane.guarded_send_keys",
        { pane_id: "tmux:%1", keys: ["enter"], expected_screen_hash: "abc", expected_pid: 7 },
        opts,
      ),
    ).toEqual(SAMPLE_RESULTS["pane.guarded_send_keys"]);
    expect(b.guardedSendKeys).toHaveBeenCalledWith("tmux:%1", "abc", ["enter"], { ...opts, expectedPid: 7 });

    expect(
      await dispatchBackendRequest(b, "test", "pane.send_text", { pane_id: "tmux:%1", text: "hi", bracketed: true }, opts),
    ).toEqual(SAMPLE_RESULTS["pane.send_text"]);
    expect(b.sendText).toHaveBeenCalledWith("tmux:%1", "hi", opts, true);

    expect(await dispatchBackendRequest(b, "test", "agent.list", { terminal_id: "tmux:%1" }, opts)).toEqual(
      SAMPLE_RESULTS["agent.list"],
    );
    expect(b.agentList).toHaveBeenCalledWith(opts, "tmux:%1");
    expect(await dispatchBackendRequest(b, "test", "agent.list", { terminal_id: "tmux:%1", pane_only: true }, opts)).toEqual(
      SAMPLE_RESULTS["agent.list"],
    );
    expect(b.agentList).toHaveBeenLastCalledWith(opts, "tmux:%1", true);

    expect(await dispatchBackendRequest(b, "test", "agent.get", { target: "tmux:%1" }, opts)).toEqual(
      SAMPLE_RESULTS["agent.get"],
    );
    expect(b.agentGet).toHaveBeenCalledWith("tmux:%1", opts);

    expect(await dispatchBackendRequest(b, "test", "agent.rename", { target: "tmux:%1", name: "reviewer" }, opts)).toEqual(
      SAMPLE_RESULTS["agent.rename"],
    );
    expect(b.renameAgent).toHaveBeenCalledWith("tmux:%1", "reviewer", opts);

    expect(
      await dispatchBackendRequest(
        b,
        "test",
        "agent.start",
        {
          kind: "claude",
          name: "paseo-1",
          pane_id: "tmux:%1",
          workspace_id: "tmux:$0",
          tab_id: "tmux:@1",
          cwd: "/work",
          args: ["--model", "opus"],
          timeout_ms: 30_000,
        },
        opts,
      ),
    ).toEqual(SAMPLE_RESULTS["agent.start"]);
    expect(b.startAgent).toHaveBeenCalledWith(
      {
        name: "paseo-1",
        kind: "claude",
        paneId: "tmux:%1",
        workspaceId: "tmux:$0",
        tabId: "tmux:@1",
        cwd: "/work",
        args: ["--model", "opus"],
      },
      opts,
    );

    expect(
      await dispatchBackendRequest(
        b,
        "test",
        "agent.prompt",
        { target: "tmux:%1", text: "hello", allowWorking: true },
        opts,
      ),
    ).toEqual(SAMPLE_RESULTS["agent.prompt"]);
    expect(b.agentPrompt).toHaveBeenCalledWith({ target: "tmux:%1", text: "hello", allowWorking: true }, opts);
  });

  it("defensively coerces missing and mistyped runtime parameters across all methods", async () => {
    const b = makeTypedBackend(true);
    const untypedDispatch = dispatchBackendRequest as unknown as (
      backend: PaneBackend,
      backendName: string,
      method: string,
      params?: Record<string, unknown>,
    ) => Promise<unknown>;

    await untypedDispatch(b, "test", "workspace.create", { cwd: 42, label: false });
    expect(b.createWorkspace).toHaveBeenLastCalledWith({ cwd: undefined, label: undefined }, {});

    await untypedDispatch(b, "test", "workspace.close");
    expect(b.closeWorkspace).toHaveBeenLastCalledWith("", {});
    await untypedDispatch(b, "test", "workspace.close", { workspace_id: 123 });
    expect(b.closeWorkspace).toHaveBeenLastCalledWith("123", {});

    await untypedDispatch(b, "test", "tab.create", { workspace_id: null, cwd: 1, label: {} });
    expect(b.createTab).toHaveBeenLastCalledWith({ workspaceId: undefined, cwd: undefined, label: undefined }, {});

    await untypedDispatch(b, "test", "tab.close");
    expect(b.closeTab).toHaveBeenLastCalledWith("", {});

    await untypedDispatch(b, "test", "pane.close", { pane_id: 99 });
    expect(b.closePane).toHaveBeenLastCalledWith("99", {});
    const closeCallsBeforeBadPid = vi.mocked(b.closePane!).mock.calls.length;
    for (const badPid of ["4242", 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, null]) {
      await expect(
        untypedDispatch(b, "test", "pane.close", { pane_id: "p1", expected_pid: badPid }),
      ).rejects.toMatchObject({ code: "invalid_params" });
    }
    expect(vi.mocked(b.closePane!).mock.calls.length).toBe(closeCallsBeforeBadPid);

    await untypedDispatch(b, "test", "pane.process_info", { pane_id: undefined, cached: "true" });
    expect(b.paneProcessInfo).toHaveBeenLastCalledWith("", {}, false);

    await untypedDispatch(b, "test", "pane.read", {
      pane_id: undefined,
      source: 123,
      lines: "40",
      strip_ansi: "false",
    });
    expect(b.readPane).toHaveBeenLastCalledWith("", { source: undefined, lines: undefined, stripAnsi: true }, {});

    await untypedDispatch(b, "test", "pane.send_keys", { pane_id: "p1", keys: "not-an-array" });
    expect(b.paneSendKeys).toHaveBeenLastCalledWith("p1", [], {});
    await untypedDispatch(b, "test", "pane.send_keys", { pane_id: "p1", keys: ["esc", 7, true] });
    expect(b.paneSendKeys).toHaveBeenLastCalledWith("p1", ["esc", "7", "true"], {});

    await untypedDispatch(b, "test", "pane.send_text", { pane_id: "p1", text: undefined, bracketed: "yes" });
    expect(b.sendText).toHaveBeenLastCalledWith("p1", "", {}, false);
    await untypedDispatch(b, "test", "pane.send_text", { pane_id: "p1", text: 404, bracketed: true });
    expect(b.sendText).toHaveBeenLastCalledWith("p1", "404", {}, true);
    await untypedDispatch(b, "test", "pane.send_text", {
      pane_id: "p1",
      text: "/tmp/a.png",
      bracketed: true,
      expected_pid: 4242,
    });
    expect(b.sendText).toHaveBeenLastCalledWith("p1", "/tmp/a.png", { expectedPid: 4242 }, true);
    const sendTextCallsBeforeBadPid = vi.mocked(b.sendText).mock.calls.length;
    for (const badPid of ["4242", 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, null]) {
      await expect(
        untypedDispatch(b, "test", "pane.send_text", {
          pane_id: "p1",
          text: "/tmp/a.png",
          bracketed: true,
          expected_pid: badPid,
        }),
      ).rejects.toMatchObject({ code: "invalid_params" });
    }
    expect(vi.mocked(b.sendText).mock.calls.length).toBe(sendTextCallsBeforeBadPid);

    await untypedDispatch(b, "test", "agent.list", { terminal_id: 55 });
    expect(b.agentList).toHaveBeenLastCalledWith({}, undefined);

    await untypedDispatch(b, "test", "agent.get");
    expect(b.agentGet).toHaveBeenLastCalledWith("", {});

    await untypedDispatch(b, "test", "agent.rename", { target: "t1", name: 123 });
    expect(b.renameAgent).toHaveBeenLastCalledWith("t1", null, {});

    await untypedDispatch(b, "test", "agent.start", {
      name: 1,
      kind: undefined,
      pane_id: 2,
      workspace_id: 3,
      tab_id: 4,
      cwd: 5,
      args: "not-array",
    });
    expect(b.startAgent).toHaveBeenLastCalledWith(
      {
        name: undefined,
        kind: "",
        paneId: undefined,
        workspaceId: undefined,
        tabId: undefined,
        cwd: undefined,
        args: [],
      },
      {},
    );
    await untypedDispatch(b, "test", "agent.start", { kind: "codex", args: ["-m", 5] });
    expect(b.startAgent).toHaveBeenLastCalledWith(
      {
        name: undefined,
        kind: "codex",
        paneId: undefined,
        workspaceId: undefined,
        tabId: undefined,
        cwd: undefined,
        args: ["-m", "5"],
      },
      {},
    );

    await untypedDispatch(b, "test", "agent.prompt", { target: undefined, text: 99, allowWorking: "true" });
    expect(b.agentPrompt).toHaveBeenLastCalledWith({ target: "", text: "99" }, {});
  });

  it("rejects pane.close when optional closePane is unimplemented and rejects unknown methods", async () => {
    const b = makeTypedBackend(false);
    await expect(dispatchBackendRequest(b, "tmux", "pane.close", { pane_id: "tmux:%1" })).rejects.toMatchObject({
      name: "BackendError",
      code: "unknown_method",
      message: "tmux backend does not implement method: pane.close",
    });
    await expect(dispatchBackendRequest(b, "tmux", "pane.reset_terminal", { pane_id: "tmux:%1" })).rejects.toMatchObject({
      name: "BackendError",
      code: "unknown_method",
      message: "tmux backend does not implement method: pane.reset_terminal",
    });
    await expect(
      dispatchBackendRequest(b, "herdr-core", "unknown.op" as BackendMethod),
    ).rejects.toMatchObject({
      name: "BackendError",
      code: "unknown_method",
      message: "herdr-core backend does not implement method: unknown.op",
    });
  });

  it("reports a parameter coercion failure as a rejection, never a synchronous throw", async () => {
    const b = makeTypedBackend(false);
    const hostile = { workspace_id: Object.create(null) as unknown as string };
    let pending: Promise<unknown> | undefined;
    expect(() => {
      pending = dispatchBackendRequest(b, "tmux", "workspace.close", hostile);
    }).not.toThrow();
    await expect(pending).rejects.toBeInstanceOf(TypeError);
    expect(b.closeWorkspace).not.toHaveBeenCalled();
  });
});
