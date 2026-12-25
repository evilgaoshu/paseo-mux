import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { agentLabel } from "../client/helpers.js";
import type { AgentInfo, PaneInfo } from "../server/backend/protocol.js";
import { bindingOf, persistenceOf } from "../server/binding.js";
import { discoverSessions } from "../server/discovery.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { createResolver } from "../server/harness/resolve.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { pickHcTitle } from "../server/herdr-core/parse.js";
import { registerManagementRpcs } from "../server/rpc.js";
import { MuxHarnessSession } from "../server/session.js";
import { createTmuxClient, TMUX_FIELD_SEP } from "../server/tmux/client.js";
import {
  chatTitle,
  displayTitle,
  isShellPs1Title,
  terminalTitleOf,
} from "../shared/labels.js";
import { muxOverviewRpc } from "../shared/rpc.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const SEP = TMUX_FIELD_SEP;

const cleanups: Array<() => void> = [];
const sessions: MuxHarnessSession[] = [];

afterEach(() => {
  for (const stop of cleanups.splice(0)) stop();
  for (const session of sessions.splice(0)) session.close();
  vi.useRealTimers();
});

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "hc:t1",
    pane_id: "hc:t1",
    name: null,
    agent: "agy",
    title: null,
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "agy",
    agent_status: "idle",
    screen_detection_skipped: true,
    state_labels: {},
    tokens: {},
    agent_session: null,
    workspace_id: "hc:ws:default",
    tab_id: "hc:tab:default:main",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: null,
    cwd: "/home/alice/repo",
    foreground_cwd: "/home/alice/repo",
    revision: 1,
    ...overrides,
  };
}

function makePane(overrides: Partial<PaneInfo> = {}): PaneInfo {
  return {
    pane_id: "hc:t1",
    terminal_id: "hc:t1",
    workspace_id: "hc:ws:default",
    tab_id: "hc:tab:default:main",
    focused: true,
    number: 1,
    cwd: "/home/alice/repo",
    foreground_cwd: "/home/alice/repo",
    restore_error: null,
    label: null,
    agent: "agy",
    title: null,
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "agy",
    agent_status: "idle",
    state_labels: {},
    tokens: {},
    agent_session: null,
    scroll: null,
    revision: 1,
    ...overrides,
  };
}

function paseoChat(
  id: string,
  harness: string,
  terminalId: string,
  title: string | null,
  extra: Record<string, unknown> = {},
) {
  const provider = `mux-${harness}`;
  return {
    id,
    provider,
    archivedAt: null,
    title,
    cwd: "/home/alice/repo",
    status: "idle",
    updatedAt: "2026-12-17T10:00:00Z",
    lastUserMessageAt: null,
    persistence: {
      provider,
      sessionId: "x",
      metadata: {
        pluginProviderPersistence: persistenceOf({
          harness,
          terminalId,
          agentName: null,
          sessionRef: null,
          cwd: "/home/alice/repo",
          submittedMessages: {},
        }),
      },
    },
    ...extra,
  };
}

function fakePaseo(entries: unknown[]) {
  return {
    agents: {
      list: async () => ({
        entries: entries.map((agent) => ({ agent })),
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      }),
    },
  };
}

describe("shared/labels PS1 filtering and displayTitle (#439)", () => {
  it("detects shell PS1 user@host: path titles without false positives", () => {
    expect(isShellPs1Title("alice@devbox: ~/repo")).toBe(true);
    expect(isShellPs1Title("alice@devbox: ~")).toBe(true);
    expect(isShellPs1Title("root@prod-01:/var/log/app")).toBe(true);
    expect(isShellPs1Title("  user.1@host_2.local: /Users/user/code  ")).toBe(true);

    expect(isShellPs1Title("Claude Code")).toBe(false);
    expect(isShellPs1Title("π > Fix login race")).toBe(false);
    expect(isShellPs1Title("✳ Refactor auth")).toBe(false);
    expect(isShellPs1Title("Fix email@example.com: /api/users")).toBe(false);
    expect(isShellPs1Title("email@example.com: update docs")).toBe(false);
    expect(isShellPs1Title("alice@devbox")).toBe(false);
    expect(isShellPs1Title(null)).toBe(false);
    expect(isShellPs1Title(undefined)).toBe(false);
  });

  it("enforces Option 2b priority: filtered terminal title > bound chat title > name > null", () => {
    // 1. Dynamic non-PS1 terminal title beats bound chat title and name.
    expect(
      displayTitle(
        {
          terminal_title_stripped: "π > Fix login race",
          title: "paseo-123",
          name: "paseo-123",
        },
        "Old bound chat title",
      ),
    ).toBe("π > Fix login race");

    // 2. PS1 terminal_title_stripped falls through to non-PS1 agent.title (e.g. herdr-core status.msg).
    expect(
      displayTitle(
        {
          terminal_title_stripped: "alice@devbox: ~/repo",
          title: "Integration Plan",
          terminal_title: "alice@devbox: ~/repo",
          name: "paseo-123",
        },
        "Bound chat title",
      ),
    ).toBe("Integration Plan");

    // 3. PS1 terminal title (and agent.title equal to agent.name) falls back to bound chat title.
    expect(
      displayTitle(
        {
          terminal_title_stripped: "alice@devbox: ~/repo",
          title: "paseo-123",
          terminal_title: "alice@devbox: ~/repo",
          name: "paseo-123",
        },
        "My renamed agy chat",
      ),
    ).toBe("My renamed agy chat");

    // 4. Launch/rename title equal to agent.name (e.g. tmux select-pane -T paseo-xyz) yields to bound chat title.
    expect(
      displayTitle(
        {
          terminal_title_stripped: "paseo-xyz",
          title: "paseo-xyz",
          terminal_title: "paseo-xyz",
          name: "paseo-xyz",
        },
        "API migration",
      ),
    ).toBe("API migration");

    // 5. Prompt-glyph-only terminal title ("π > ") yields to bound chat title.
    expect(
      displayTitle(
        {
          terminal_title_stripped: "π > ",
          title: "π > ",
          name: "paseo-abc",
        },
        "My Pi session",
      ),
    ).toBe("My Pi session");

    // 6. Unbound PS1 pane falls back to agent.name, then null (allowing agentLabel to show kind/terminalId).
    expect(
      displayTitle(
        {
          terminal_title_stripped: "alice@devbox: ~/repo",
          title: null,
          terminal_title: "alice@devbox: ~/repo",
          name: "paseo-123",
        },
        null,
      ),
    ).toBe("paseo-123");
    expect(
      displayTitle(
        {
          terminal_title_stripped: "alice@devbox: ~/repo",
          title: null,
          terminal_title: "alice@devbox: ~/repo",
          name: null,
        },
        null,
      ),
    ).toBeNull();
    expect(
      agentLabel({
        title: displayTitle({ terminal_title_stripped: "alice@devbox: ~/repo", name: null }, null),
        name: null,
        kind: "agy",
        terminalId: "hc:t1",
      }),
    ).toBe("agy");
  });

  it("chatTitle filters PS1 terminal titles and matches terminalTitleOf", () => {
    const ps1Agent = makeAgent({
      terminal_title_stripped: "alice@devbox: ~/repo",
      terminal_title: "alice@devbox: ~/repo",
      name: "paseo-agy1",
    });
    expect(terminalTitleOf(ps1Agent)).toBeNull();
    expect(
      chatTitle({
        terminalTitle: "alice@devbox: ~/repo",
        transcriptTitle: "Transcript task",
        agentName: "paseo-agy1",
        harnessLabel: "Antigravity",
        paneId: "hc:t1",
      }),
    ).toBe("Transcript task");
    expect(
      chatTitle({
        terminalTitle: "alice@devbox: ~/repo",
        agentName: "paseo-agy1",
        harnessLabel: "Antigravity",
        paneId: "hc:t1",
      }),
    ).toBe("paseo-agy1");
    expect(
      chatTitle({
        terminalTitle: "alice@devbox: ~/repo",
        harnessLabel: "Antigravity",
        paneId: "hc:t1",
      }),
    ).toBe("Antigravity · pane hc:t1");
  });

  it("pickHcTitle never leaks PS1 into agent.title when name is absent", () => {
    expect(
      pickHcTitle(
        { address: "t1", title: "alice@devbox: ~/repo", status: { app: "antigravity-cli", state: "idle" } },
        null,
      ),
    ).toBeNull();
    expect(
      pickHcTitle(
        { address: "t1", title: "alice@devbox: ~/repo", status: { app: "antigravity-cli", state: "idle" } },
        "paseo-agy",
      ),
    ).toBe("paseo-agy");
  });
});

describe("mux.overview title resolution across herdr-core and tmux (#439)", () => {
  it("herdr-core: filters PS1, uses bound chat title (and reflects renames), keeps Claude/Pi dynamic titles, and degrades on chat list failure", async () => {
    const agents: AgentInfo[] = [
      // agy with PS1 title and Paseo name, bound to a chat
      makeAgent({
        terminal_id: "hc:t-agy-bound",
        pane_id: "hc:t-agy-bound",
        agent: "agy",
        name: "paseo-agy1",
        title: "paseo-agy1",
        terminal_title: "alice@devbox: ~/repo",
        terminal_title_stripped: "alice@devbox: ~/repo",
      }),
      // agy with PS1 title, unbound, no name
      makeAgent({
        terminal_id: "hc:t-agy-unbound",
        pane_id: "hc:t-agy-unbound",
        agent: "agy",
        name: null,
        title: null,
        terminal_title: "alice@devbox: ~/other",
        terminal_title_stripped: "alice@devbox: ~/other",
      }),
      // claude with dynamic terminal title, bound to a chat with an older title
      makeAgent({
        terminal_id: "hc:t-claude",
        pane_id: "hc:t-claude",
        agent: "claude",
        name: "paseo-claude1",
        title: "✳ Fix OAuth callback",
        terminal_title: "✳ Fix OAuth callback",
        terminal_title_stripped: "✳ Fix OAuth callback",
      }),
      // agy with PS1 terminal_title_stripped but meaningful herdr-core status.msg in title
      makeAgent({
        terminal_id: "hc:t-hc-status",
        pane_id: "hc:t-hc-status",
        agent: "agy",
        name: null,
        title: "Design Doc Review",
        terminal_title: "alice@devbox: ~/repo",
        terminal_title_stripped: "alice@devbox: ~/repo",
      }),
    ];
    const panes: PaneInfo[] = [
      makePane({ pane_id: "hc:t-agy-bound", terminal_id: "hc:t-agy-bound", label: "alice@devbox: ~/repo" }),
      makePane({ pane_id: "hc:t-agy-unbound", terminal_id: "hc:t-agy-unbound", label: "alice@devbox: ~/other" }),
      makePane({ pane_id: "hc:t-claude", terminal_id: "hc:t-claude", agent: "claude", label: "paseo-claude1" }),
      makePane({ pane_id: "hc:t-hc-status", terminal_id: "hc:t-hc-status", label: "Design Doc Review" }),
    ];

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stop = registerManagementRpcs(
      {
        handle: ((contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          handlers.set(contract.name, handler);
        }) as never,
      },
      {
        readSettings: async () => ({ piEnabled: true }),
        harnesses: [agyAdapter, claudeAdapter, piAdapter],
        backend: {
          connect: async () => ({ version: "1.0.0" }),
          request: mockBackendRequest(async (method) => {
            if (method === "workspace.list") {
              return {
                type: "workspace_list",
                workspaces: [
                  {
                    workspace_id: "hc:ws:default",
                    number: 1,
                    label: "repo",
                    focused: true,
                    pane_count: panes.length,
                    tab_count: 1,
                    active_tab_id: "hc:tab:default:main",
                    agent_status: "idle",
                  },
                ],
              };
            }
            if (method === "tab.list") {
              return {
                type: "tab_list",
                tabs: [
                  {
                    tab_id: "hc:tab:default:main",
                    workspace_id: "hc:ws:default",
                    number: 1,
                    label: "main",
                    focused: true,
                    pane_count: panes.length,
                    agent_status: "idle",
                  },
                ],
              };
            }
            if (method === "pane.list") return { type: "pane_list", panes };
            if (method === "agent.list") return { type: "agent_list", agents };
            if (method === "pane.process_info") {
              return {
                type: "pane_process_info",
                process_info: { pane_id: "hc:t1", foreground_unknown: true, foreground_processes: [] },
              };
            }
            return { type: "ok" };
          }),
        },
        companionStatus: async () => ({ state: "current", path: "/fake/pi.ts" }),
      },
    );
    cleanups.push(stop);

    const callOverview = async (paseo: unknown) =>
      muxOverviewRpc.output.parse(await handlers.get(muxOverviewRpc.name)!({}, { paseo }));

    // Initial overview with bound chats
    const first = await callOverview(
      fakePaseo([
        paseoChat("chat-agy", "agy", "hc:t-agy-bound", "Debug billing webhook"),
        paseoChat("chat-claude", "claude", "hc:t-claude", "Old Claude chat title"),
        paseoChat("chat-hc-status", "agy", "hc:t-hc-status", "Old status chat title"),
      ]),
    );
    const byId = new Map(first.workspaces[0]!.tabs[0]!.agents.map((row) => [row.terminalId, row]));

    // Bound agy pane with PS1 title displays the bound Paseo chat title; PS1 paneLabel is filtered out.
    expect(byId.get("hc:t-agy-bound")?.title).toBe("Debug billing webhook");
    expect(byId.get("hc:t-agy-bound")?.paneLabel).toBeNull();
    expect(agentLabel(byId.get("hc:t-agy-bound")!)).toBe("Debug billing webhook");

    // Unbound nameless agy pane with PS1 title has null title and falls back to kind in agentLabel.
    expect(byId.get("hc:t-agy-unbound")?.title).toBeNull();
    expect(byId.get("hc:t-agy-unbound")?.paneLabel).toBeNull();
    expect(agentLabel(byId.get("hc:t-agy-unbound")!)).toBe("agy");

    // Claude dynamic non-PS1 terminal title beats the bound chat title.
    expect(byId.get("hc:t-claude")?.title).toBe("✳ Fix OAuth callback");
    expect(agentLabel(byId.get("hc:t-claude")!)).toBe("Fix OAuth callback");

    // herdr-core meaningful status.msg in agent.title beats both PS1 terminal_title_stripped and bound chat title.
    expect(byId.get("hc:t-hc-status")?.title).toBe("Design Doc Review");

    // Renaming the bound Paseo chat is immediately reflected on the agy overview row.
    const renamed = await callOverview(
      fakePaseo([
        paseoChat("chat-agy", "agy", "hc:t-agy-bound", "Billing v2 rollout"),
        paseoChat("chat-claude", "claude", "hc:t-claude", "Renamed Claude chat"),
      ]),
    );
    const renamedById = new Map(renamed.workspaces[0]!.tabs[0]!.agents.map((row) => [row.terminalId, row]));
    expect(renamedById.get("hc:t-agy-bound")?.title).toBe("Billing v2 rollout");
    expect(renamedById.get("hc:t-claude")?.title).toBe("✳ Fix OAuth callback");

    // Failed paseo.agents.list degrades safely ("a failed read is unknown"): PS1 is still filtered and falls back to name/null.
    const degraded = await callOverview({
      agents: { list: async () => { throw new Error("paseo offline"); } },
    });
    expect(degraded.chatError).toBe("paseo offline");
    const degradedById = new Map(degraded.workspaces[0]!.tabs[0]!.agents.map((row) => [row.terminalId, row]));
    expect(degradedById.get("hc:t-agy-bound")?.title).toBe("paseo-agy1");
    expect(degradedById.get("hc:t-agy-unbound")?.title).toBeNull();
    expect(degradedById.get("hc:t-claude")?.title).toBe("✳ Fix OAuth callback");
  });

  it("tmux: filters PS1 without falling back to windowName ('zsh'), uses bound chat title over PS1 and launch name, and preserves Pi dynamic title", async () => {
    const tmux = createTmuxClient({
      snapshotCacheTtlMs: 0,
      execTmux: async (args) => {
        if (args[0] === "-V") return { stdout: "tmux 3.4\n", stderr: "" };
        if (args[0] === "list-sessions") {
          return { stdout: ["$0", "work", "1", "1", "3"].join(SEP) + "\n", stderr: "" };
        }
        if (args[0] === "list-windows") {
          return { stdout: ["@0", "$0", "0", "zsh", "1", "3"].join(SEP) + "\n", stderr: "" };
        }
        if (args[0] === "list-panes") {
          return {
            stdout:
              [
                // %1: agy with shell PS1 title and windowName="zsh"
                ["%1", "$0", "work", "@0", "zsh", "0", "1", "/home/alice/repo", "101", "/dev/pts/1", "agy", "0", "0", "0", "120", "40", "alice@devbox: ~/repo"].join(SEP),
                // %2: agy launched by Paseo via `select-pane -T paseo-tmux1`
                ["%2", "$0", "work", "@0", "zsh", "1", "0", "/home/alice/repo", "102", "/dev/pts/2", "agy", "0", "0", "0", "120", "40", "paseo-tmux1"].join(SEP),
                // %3: pi with dynamic terminal title
                ["%3", "$0", "work", "@0", "zsh", "2", "0", "/home/alice/repo", "103", "/dev/pts/3", "pi", "0", "0", "0", "120", "40", "π > Ship release"].join(SEP),
              ].join("\n") + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") return { stdout: "> \n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => {
        const cmd = seed.paneId === "tmux:%3" ? "pi" : "agy";
        return {
          pane_id: seed.paneId,
          shell_pid: seed.panePid,
          foreground_process_group_id: seed.panePid + 1000,
          tty: seed.paneTty,
          foreground_processes: [
            { pid: seed.panePid + 1000, name: cmd, argv0: cmd, argv: [cmd], cmdline: cmd, cwd: "/home/alice/repo" },
          ],
        };
      },
    });

    // Single-pane pane.list also strips PS1 from title & label while preserving raw terminal_title*.
    const singlePane = (await tmux.request("pane.list", { pane_id: "tmux:%1" })) as { panes: PaneInfo[] };
    expect(singlePane.panes[0]?.title).toBeNull();
    expect(singlePane.panes[0]?.label).toBeNull();
    expect(singlePane.panes[0]?.terminal_title_stripped).toBe("alice@devbox: ~/repo");

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stop = registerManagementRpcs(
      {
        handle: ((contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          handlers.set(contract.name, handler);
        }) as never,
      },
      {
        readSettings: async () => ({ piEnabled: true }),
        harnesses: [agyAdapter, piAdapter],
        backend: {
          connect: async () => ({ version: "tmux 3.4" }),
          request: tmux.request.bind(tmux),
        },
        companionStatus: async () => ({ state: "current", path: "/fake/pi.ts" }),
      },
    );
    cleanups.push(stop);

    const callOverview = async (paseo: unknown) =>
      muxOverviewRpc.output.parse(await handlers.get(muxOverviewRpc.name)!({}, { paseo }));

    // Bound chats: %1 (PS1) and %2 (paseo-tmux1 launch name) both reflect their bound Paseo chat titles; %3 keeps Pi dynamic title.
    const boundOverview = await callOverview(
      fakePaseo([
        paseoChat("c1", "agy", "tmux:%1", "Investigate memory leak"),
        paseoChat("c2", "agy", "tmux:%2", "Write migration script"),
        paseoChat("c3", "pi", "tmux:%3", "Old Pi chat title"),
      ]),
    );
    const rows = new Map(boundOverview.workspaces[0]!.tabs[0]!.agents.map((row) => [row.terminalId, row]));
    expect(rows.get("tmux:%1")?.title).toBe("Investigate memory leak");
    expect(rows.get("tmux:%1")?.paneLabel).toBeNull();
    expect(rows.get("tmux:%2")?.title).toBe("Write migration script");
    expect(rows.get("tmux:%3")?.title).toBe("π > Ship release");
    expect(agentLabel(rows.get("tmux:%3")!)).toBe("Ship release");

    // Unbound: %1 does NOT show PS1 or "zsh"; %2 falls back to "paseo-tmux1".
    const unboundOverview = await callOverview(fakePaseo([]));
    const unboundRows = new Map(unboundOverview.workspaces[0]!.tabs[0]!.agents.map((row) => [row.terminalId, row]));
    expect(unboundRows.get("tmux:%1")?.title).toBeNull();
    expect(agentLabel(unboundRows.get("tmux:%1")!)).toBe("agy");
    expect(unboundRows.get("tmux:%2")?.title).toBe("paseo-tmux1");
    expect(agentLabel(unboundRows.get("tmux:%2")!)).toBe("paseo-tmux1");
  });
});

describe("Import discovery & session import title consistency (#439)", () => {
  it("skips PS1 terminal titles in discoverSessions and MuxHarnessSession import title row and never lists a plain shell", async () => {
    const store = new FakeTranscript();
    store.set([{ id: "u1", kind: "user", text: "hi" }]);
    const adapter = makeFakeAdapter(store);
    const ps1Agent = makeAgent({
      terminal_id: "hc:t-import",
      pane_id: "hc:t-import",
      agent: adapter.id,
      name: "paseo-import1",
      title: null,
      terminal_title: "alice@devbox: ~/repo",
      terminal_title_stripped: "alice@devbox: ~/repo",
      agent_session: null,
    });

    const [listed] = await discoverSessions(
      adapter,
      [ps1Agent],
      { type: "sessions", requestId: "r1", limit: 5 },
      { resolver: createResolver([adapter]) },
    );
    expect(listed?.title).toBe("paseo-import1");

    // Overview (unbound) agrees with the Import session list.
    expect(displayTitle(ps1Agent, null)).toBe("paseo-import1");

    const lazyAdapter: HarnessAdapter = { ...adapter, sessionRefTiming: "lazy" };
    // MuxHarnessSession synthetic import title row also skips PS1 and matches Import list.
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s-import", bindingOf(ps1Agent, lazyAdapter), {
      adapter: lazyAdapter,
      listAgents: async () => [ps1Agent],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:t-import", text: "$ " } };
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "hc:t-import",
              shell_pid: 100,
              foreground_process_group_id: 200,
              tty: "/dev/ttys001",
              foreground_processes: [{ pid: 200, name: "agy", argv0: "agy", argv: ["agy"] }],
            },
          };
        }
        return { type: "ok" };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
      bindHistoryDelayMs: 0,
    });
    sessions.push(session);
    await session.open({ cwd: "/home/alice/repo", env: {}, mcpServers: {}, settings: {}, persist: true }, "replay");
    session.flushHistory();
    const firstUserRow = events.find(
      (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
        e.type === "timeline.item" && e.item.type === "user_message",
    );
    expect(firstUserRow && firstUserRow.item.type === "user_message" ? firstUserRow.item.text.split("\n")[0] : null).toBe(
      "paseo-import1",
    );

    // Plain shell pane with a non-PS1 secret title is no agent, so Import never lists it.
    const plainShell = makeAgent({
      terminal_id: "hc:t-shell",
      pane_id: "hc:t-shell",
      agent: null,
      name: null,
      title: "curl -H 'Authorization: Bearer secret'",
      terminal_title: "curl -H 'Authorization: Bearer secret'",
      terminal_title_stripped: "curl -H 'Authorization: Bearer secret'",
      agent_session: null,
    });
    const shellListed = await discoverSessions(
      adapter,
      [plainShell],
      { type: "sessions", requestId: "r2", limit: 5 },
      { resolver: createResolver([adapter]) },
    );
    expect(shellListed).toEqual([]);
  });
});

describe("StatePoller notifications use bound chat title over PS1 (#439)", () => {
  it("polled approval notification shows bound Paseo chat title instead of shell PS1", async () => {
    vi.useFakeTimers();
    let currentAgent = makeAgent({
      terminal_id: "hc:t-poll",
      pane_id: "hc:t-poll",
      agent: "agy",
      name: "paseo-poll1",
      title: "paseo-poll1",
      terminal_title: "alice@devbox: ~/repo",
      terminal_title_stripped: "alice@devbox: ~/repo",
      agent_status: "working",
      state_change_seq: 1,
    });
    const sent: Array<{ title: string; body: string }> = [];
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stop = registerManagementRpcs(
      {
        handle: ((contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          handlers.set(contract.name, handler);
        }) as never,
      },
      {
        readSettings: async () => ({ piEnabled: true, notificationsEnabled: true }),
        harnesses: [agyAdapter],
        statePollMs: 1_000,
        statePollLeaseMs: 60_000,
        notifications: {
          send: async (input) => {
            sent.push({ title: input.title, body: input.body });
            return { status: "sent" as const, notificationId: `n-${sent.length}` };
          },
        },
        backend: {
          connect: async () => ({ version: "1.0.0" }),
          request: mockBackendRequest(async (method) => {
            if (method === "workspace.list") {
              return {
                type: "workspace_list",
                workspaces: [
                  {
                    workspace_id: "hc:ws:default",
                    number: 1,
                    label: "repo",
                    focused: true,
                    pane_count: 1,
                    tab_count: 1,
                    active_tab_id: "hc:tab:default:main",
                    agent_status: currentAgent.agent_status,
                  },
                ],
              };
            }
            if (method === "tab.list") {
              return {
                type: "tab_list",
                tabs: [
                  {
                    tab_id: "hc:tab:default:main",
                    workspace_id: "hc:ws:default",
                    number: 1,
                    label: "main",
                    focused: true,
                    pane_count: 1,
                    agent_status: currentAgent.agent_status,
                  },
                ],
              };
            }
            if (method === "pane.list") {
              return { type: "pane_list", panes: [makePane({ pane_id: "hc:t-poll", terminal_id: "hc:t-poll" })] };
            }
            if (method === "agent.list") return { type: "agent_list", agents: [currentAgent] };
            if (method === "pane.process_info") {
              return {
                type: "pane_process_info",
                process_info: { pane_id: "hc:t-poll", foreground_unknown: true, foreground_processes: [] },
              };
            }
            return { type: "ok" };
          }),
        },
        companionStatus: async () => ({ state: "current", path: "/fake/pi.ts" }),
      },
    );
    cleanups.push(stop);

    // Seed overview with bound chat title so terminalIdToChatTitle is populated and foreground poll starts.
    await handlers.get(muxOverviewRpc.name)!({}, { paseo: fakePaseo([paseoChat("chat-poll", "agy", "hc:t-poll", "Deploy staging")]) });
    expect(sent).toHaveLength(0);

    // Transition working -> blocked; the next state poll dispatches the notification using the bound chat title.
    currentAgent = { ...currentAgent, agent_status: "blocked", state_change_seq: 2 };
    await vi.advanceTimersByTimeAsync(1_100);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.title).toBe("Deploy staging needs you");
  });
});
