/**
 * A model name that only a gateway's replies use is carried into the `/clear` and `/new` draft. It must not reach a
 * process Mux starts, while a model the user picked always does.
 */
import { tmpdir } from "node:os";
import type { ProviderConnection, ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MUX_ORIGIN_OPTION } from "../shared/model.js";
import type { BackendMethod } from "../server/backend/pane-backend.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { buildClaudeCatalog } from "../server/harness/claude/models.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { resetAgentInPane, type ResetInPaneDeps } from "../server/reset.js";
import { FakeBackend, mockBackendRequest } from "./fake-backend.js";
import { createSocketProvider } from "./support/socket-backend.js";
import { noChats } from "./support/paseo-handles.js";
import { owning, savedChat } from "./support/origin-owner.js";

const GATEWAY = "acme-large-v2";
const CWD = tmpdir();
const RESUMED = ["claude", "--resume", "11111111-2222-3333-4444-555555555555", "--model", "sonnet"];

const fakeBackends: FakeBackend[] = [];
const connections: ProviderConnection[] = [];
afterEach(async () => {
  for (const connection of connections.splice(0)) await connection.close();
  for (const backend of fakeBackends.splice(0)) await backend.close();
});

/** One terminal: a Claude Code pane that can be restarted, and the arguments it was restarted with. */
function makeTerminal(argv: string[], reportsRef = false) {
  let pid = 100;
  let running = true;
  let ref: string | null = "old-session";
  let paneId = "tmux:%1";
  let gone = false;
  const startArgs: string[][] = [];
  const agent = () => ({
    terminal_id: paneId, pane_id: paneId, name: "claude-1", agent: "claude", agent_status: "idle", interactive_ready: true,
    workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0", cwd: CWD, focused: true, revision: 1,
    ...(ref ? { agent_session: { source: "tmux:claude", agent: "claude", kind: "id", value: ref } } : {}),
  });
  const request = mockBackendRequest(async (method, params) => {
    switch (method) {
      case "agent.list":
        return { type: "agent_list", agents: gone || !running ? [] : [agent()] };
      case "agent.get":
        return { type: "agent_info", agent: agent() };
      case "pane.list":
        return {
          type: "pane_list",
          panes: gone ? [] : [{
            pane_id: paneId, terminal_id: paneId, workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0", focused: true,
            agent_status: "idle", cwd: CWD, revision: 1,
          }],
        };
      case "pane.process_info":
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: paneId, shell_pid: 1, tty: "/dev/pts/1", foreground_process_group_id: running ? pid : 1,
            foreground_processes: running ? [{ pid, name: "claude", argv }] : [{ pid: 1, name: "zsh", argv: ["-zsh"] }],
          },
        };
      case "pane.read":
        return { type: "pane_read", read: { pane_id: paneId, text: "ready" } };
      case "pane.process_identity":
        return { type: "pane_process_identity", supported: true, remote: false, host: null, pid, instanceId: `inst-${pid}`, tty: "/dev/pts/1" };
      case "pane.send_keys":
        return { type: "keys_sent" };
      case "agent.start":
        startArgs.push((params as { args: string[] }).args);
        running = true;
        pid += 1;
        ref = reportsRef ? "restarted-session" : null;
        return { type: "agent_started", agent: agent() };
      default:
        throw new Error(`unexpected method ${method}`);
    }
  });
  const deps: ResetInPaneDeps = {
    request,
    signal: () => { running = false; },
    sleep: async () => {},
    readProcessInstanceId: async (p) => `inst-${p}`,
    inspectLocalProcess: async (p) => ({ pid: p, name: "zsh", argv: ["-zsh"], cmdline: "-zsh", instanceId: `inst-${p}` }),
  };
  return {
    request,
    deps,
    startArgs,
    close: () => { gone = true; },
    /** A pane Mux made with `launch`. */
    open: () => { gone = false; running = true; paneId = "tmux:%2"; },
    newSession: (id: string) => { ref = id; },
  };
}

function adapterWith(catalogModel: string, over: Partial<HarnessAdapter> = {}): HarnessAdapter {
  return {
    ...claudeAdapter,
    readCatalog: async () => buildClaudeCatalog({ configuredModel: catalogModel }),
    resolveTranscript: async () => null,
    inspectInput: async ({ pid }) => ({ pid, instanceId: `inst-${pid}` }),
    checkResetInput: async () => null,
    ...over,
  };
}

async function setup(options: { argv?: string[]; adapter?: HarnessAdapter; reportsRef?: boolean } = {}) {
  const terminal = makeTerminal(options.argv ?? ["claude", "--model", "sonnet"], options.reportsRef);
  const adapter = options.adapter ?? adapterWith("sonnet");
  const backend = await FakeBackend.create();
  fakeBackends.push(backend);
  for (const method of ["agent.list", "pane.list", "pane.process_info", "pane.process_identity", "pane.read"] satisfies BackendMethod[]) {
    backend.handle(method, (req, stream) => {
      void terminal.request(method, req.params).then((result) => stream.end(`${JSON.stringify({ id: req.id, result })}\n`));
    });
  }
  const launches: ProviderSessionConfig[] = [];
  const catalog = (await adapter.readCatalog!({}))!.models;
  const provider = createSocketProvider(adapter, async () => backend.socketPath, {
    ignoreDraftControlsProbe: true,
    openSessions: new OpenSessions(),
    getPaseo: () => ({
      agents: {
        ref: (id: string) => ({
          respondToPermission: async () => {},
          refresh: async () => ({
            agent: { id, archivedAt: new Date().toISOString(), persistence: savedChat("claude", "tmux:%1", { kind: "id", value: "old-session" }) },
          }),
        }),
        list: noChats,
      },
    }),
    resetInPane: (config, origin, signal) =>
      resetAgentInPane({ ...terminal.deps, catalogModels: catalog }, adapter, config, origin, signal),
    launch: async (config) => {
      launches.push(config);
      terminal.open();
      return {
        agentName: "claude-1", terminalId: "tmux:%2", paneId: "tmux:%2", tabId: "tmux:tab:@0", workspaceId: "tmux:ws:$0",
        createdWorkspace: false, cwd: config.cwd, sessionRef: null,
      };
    },
  });
  const connection = await provider.connect({ versions: [1], capabilities: ["session.list", "session.persistence", "prompt.message"] });
  connections.push(connection);
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));

  let seq = 0;
  const open = async (config: Partial<ProviderSessionConfig>, env: Record<string, string>) => {
    const id = `open-${++seq}`;
    await connection.send({
      type: "session.open", requestId: id, sessionId: id, history: "skip",
      config: { cwd: CWD, env, mcpServers: {}, settings: {}, persist: true, ...config },
    });
    await vi.waitFor(() => expect(events.some((e) => e.type === "session.ready" && e.requestId === id)).toBe(true), { timeout: 5_000 });
    return id;
  };
  /** A draft's controls probe; returns what it does to the draft's options (`undefined` = left as they are). */
  const probe = async (config: Partial<ProviderSessionConfig>) => {
    const id = await open(config, {});
    const state = events.find((e) => e.type === "session.config" && e.sessionId === id);
    return state?.type === "session.config" ? state.config.providerOptions?.[MUX_ORIGIN_OPTION] : undefined;
  };
  /** A new chat; returns the notices Paseo keeps from the opening (those before `session.ready`). */
  const create = async (config: Partial<ProviderSessionConfig>) => {
    const id = await open(config, { PASEO_AGENT_ID: "paseo-new" });
    const ready = events.findIndex((e) => e.type === "session.ready" && e.requestId === id);
    return events.slice(0, ready)
      .flatMap((e) => (e.type === "session.notice" && e.sessionId === id ? [e.notice.description ?? ""] : []))
      .join(" ");
  };
  return { terminal, launches, probe, create };
}

const origin = (model: string, thinkingOption = "high") => ({
  [MUX_ORIGIN_OPTION]: { terminalId: "tmux:%1", paneId: "tmux:%1", agentId: "paseo-old", model, thinkingOption },
});
const LEFT_OUT = `(${GATEWAY}) may not be one it can be started with, so Mux did not pass it.`;

describe("a carried-over model name when the old pane is gone", () => {
  it("is marked by the draft probe and left out of the new pane, and the chat is told", async () => {
    const rig = await setup();
    rig.terminal.close();
    const marked = await rig.probe({ model: GATEWAY, providerOptions: origin(GATEWAY) });
    expect(marked).toEqual({ model: GATEWAY });
    const notice = await rig.create({ model: GATEWAY, thinkingOption: "low", providerOptions: { [MUX_ORIGIN_OPTION]: marked as { model: string } } });
    expect(rig.launches).toEqual([expect.objectContaining({ thinkingOption: "low" })]);
    expect(rig.launches[0]!.model).toBeUndefined();
    expect(notice).toContain(LEFT_OUT);
  });

  it("is left out too when the origin still arrives with the create", async () => {
    const rig = await setup();
    rig.terminal.close();
    const notice = await rig.create({ model: GATEWAY, providerOptions: origin(GATEWAY) });
    expect(rig.launches).toHaveLength(1);
    expect(rig.launches[0]!.model).toBeUndefined();
    expect(notice).toContain(LEFT_OUT);
  });

  interface Kept {
    picked: string;
    carried: string;
    /** The model in Claude Code's settings, which the static catalog lists. */
    catalog?: string;
    /** `null`: the probe drops the whole origin. */
    marker?: null;
    anyName?: boolean;
  }
  it.each<[string, Kept]>([
    ["a model picked in the draft", { picked: "sonnet", carried: GATEWAY }],
    ["a name the static catalog lists", { picked: GATEWAY, carried: GATEWAY, catalog: GATEWAY }],
    ["a name that can be asked for", { picked: "claude-opus-4-6", carried: "claude-opus-4-6", marker: null }],
    ["an adapter that knows no such names", { picked: GATEWAY, carried: GATEWAY, marker: null, anyName: true }],
  ])("keeps %s", async (_name, test) => {
    const rig = await setup({
      adapter: adapterWith(test.catalog ?? "sonnet", test.anyName ? { canRequestModel: undefined } : {}),
    });
    rig.terminal.close();
    const marked = await rig.probe({ model: test.carried, providerOptions: origin(test.carried) });
    expect(marked).toEqual(test.marker === null ? null : { model: test.carried });
    const notice = await rig.create({
      model: test.picked,
      providerOptions: marked ? { [MUX_ORIGIN_OPTION]: marked as { model: string } } : {},
    });
    expect(rig.launches.map((config) => config.model)).toEqual([test.picked]);
    expect(notice).not.toContain("did not pass it");
  });

  it("reads the catalog before judging a marked draft that nothing has read it for", async () => {
    const rig = await setup({ adapter: adapterWith(GATEWAY) });
    await rig.create({ model: GATEWAY, providerOptions: { [MUX_ORIGIN_OPTION]: { model: GATEWAY } } });
    expect(rig.launches.map((config) => config.model)).toEqual([GATEWAY]);
  });

  it("passes the gateway's name for a plain + New", async () => {
    const rig = await setup();
    const notice = await rig.create({ model: GATEWAY });
    expect(rig.launches.map((config) => config.model)).toEqual([GATEWAY]);
    expect(notice).not.toContain("did not pass it");
  });
});

describe("a carried-over model name when the old pane is reset", () => {
  const signal = () => new AbortController().signal;
  const reset = (terminal: ReturnType<typeof makeTerminal>, adapter: HarnessAdapter, config: Partial<ProviderSessionConfig>) =>
    resetAgentInPane(
      { ...terminal.deps, catalogModels: buildClaudeCatalog({ configuredModel: "sonnet" }).models },
      adapter,
      { cwd: CWD, env: {}, mcpServers: {}, settings: {}, persist: true, ...config },
      { terminalId: "tmux:%1", paneId: "tmux:%1", model: GATEWAY, thinkingOption: "high", owner: owning("old-session") },
      signal(),
    );

  it("changes nothing about an in-process /clear", async () => {
    const terminal = makeTerminal(["claude"]);
    const adapter = adapterWith("sonnet", {
      submitInProcessReset: async () => {
        terminal.newSession("new-session");
        return { type: "accepted" };
      },
    });
    const result = await reset(terminal, adapter, { model: GATEWAY, thinkingOption: "high" });
    expect(result).toMatchObject({ sessionRef: { value: "new-session" } });
    expect(result).not.toHaveProperty("omittedModel");
    expect(terminal.startArgs).toEqual([]);
  });

  it.each([
    ["the pane's own --model flag", ["claude", "--model", "sonnet"], ["--model", "sonnet", "--effort", "low"]],
    ["the default model", ["claude"], ["--effort", "low"]],
  ])("restarts with %s and the changed thinking level", async (_name, argv, expected) => {
    const terminal = makeTerminal(argv);
    const result = await reset(terminal, adapterWith("sonnet"), { model: GATEWAY, thinkingOption: "low" });
    expect(terminal.startArgs).toEqual([expected]);
    expect(result).toMatchObject({ omittedModel: GATEWAY });
  });

  it.each([
    ["no session yet", false],
    ["its session at once", true],
  ])("is restarted once by the eager reset (%s), and the first message still tells the chat", async (_name, reportsRef) => {
    // A resumed session cannot be cleared in place.
    const rig = await setup({ argv: RESUMED, reportsRef });
    const draft = { model: GATEWAY, thinkingOption: "high", providerOptions: origin(GATEWAY) };
    await rig.probe(draft);
    await vi.waitFor(() => expect(rig.terminal.startArgs).toHaveLength(1), { timeout: 5_000 });
    const notice = await rig.create(draft);
    expect(rig.terminal.startArgs).toEqual([["--model", "sonnet", "--effort", "high"]]);
    expect(rig.launches).toEqual([]);
    expect(notice).toContain(LEFT_OUT);
  });
});
