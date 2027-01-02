import { describe, expect, it } from "vitest";
import { paneCloseCopy } from "../client/helpers-close-copy.js";
import { indexOverview } from "../client/view-index.js";
import { flattenOverview } from "../client/view.js";
import { overviewAgentSchema, type OverviewAgent, type OverviewWorkspace } from "../shared/rpc.js";

function pane(extra: Partial<OverviewAgent> = {}): OverviewAgent {
  return overviewAgentSchema.parse({
    terminalId: "hc:t1",
    paneId: "hc:t1",
    name: null,
    title: "Fix login",
    kind: "claude",
    harness: "Claude Code",
    provider: "mux-claude",
    status: "idle",
    cwd: "/repo",
    paseoAgentId: null,
    attachCommand: "",
    attach: null,
    inputReady: true,
    canRestart: true,
    ...extra,
  });
}

const shell = (extra: Partial<OverviewAgent> = {}) =>
  pane({ plain: true, kind: null, harness: null, provider: null, status: "unknown", program: "bash", ...extra });

function copy(agent: OverviewAgent, over: Partial<Parameters<typeof paneCloseCopy>[0]> = {}) {
  return paneCloseCopy({
    agent,
    label: "Fix login",
    tab: { number: 4, label: "4" },
    tabPanes: 1,
    remoteMachine: null,
    hasRemoteChat: false,
    unverifiedReason: null,
    ...over,
  });
}

const resumable = {
  closeIdentity: {
    plain: false,
    agentKind: "claude",
    sessionRef: { kind: "id", value: "s-1" },
    pid: 10,
    processInstanceId: "10@1",
    shellPid: 9,
    shellInstanceId: "9@1",
  },
  lastAssistantAt: "2026-12-30T00:00:00.000Z",
};

const LAST_PANE = "The tab closes too if this is its last pane.";

describe("paneCloseCopy", () => {
  it("puts a working or blocked agent first, in place of the plain what-stops sentence", () => {
    expect(copy(pane({ status: "working" }))).toEqual({
      title: "Close Fix login?",
      warning: "Claude Code is still working and will be cut off.",
      body: [LAST_PANE],
    });
    expect(copy(pane({ status: "blocked", harness: null })).warning).toBe("The agent is waiting for your answer and will be stopped.");
  });

  it("says what stops", () => {
    for (const status of ["idle", "done", "unknown"] as const) {
      expect(copy(pane({ status }))).toMatchObject({ warning: null, body: [`Claude Code will quit. ${LAST_PANE}`] });
    }
    expect(copy(shell()).body).toEqual([`bash and anything still running in it will stop. ${LAST_PANE}`]);
    expect(copy(shell({ program: null })).body).toEqual([`Everything running in this pane will stop. ${LAST_PANE}`]);
    // A plain pane has no agent to cut off, whatever its status says.
    expect(copy(shell({ status: "working" })).warning).toBeNull();
  });

  it("promises the tab closes only on tmux, which lists every pane of a tab", () => {
    const line = (agent: OverviewAgent, over: Parameters<typeof copy>[1] = {}) => copy(agent, over).body[0];
    const tmux = shell({ terminalId: "tmux:%1", paneId: "tmux:%1" });
    expect(line(tmux)).toContain("Tab 4 closes too.");
    expect(line(tmux, { tab: { number: 2, label: "server" } })).toContain('Tab "server" closes too.');
    for (const terminalId of ["hc:t1", "rex:block:1"]) {
      expect(line(shell({ terminalId, paneId: terminalId }))).toContain(LAST_PANE);
    }
    expect(line(tmux, { tabPanes: 2 })).toContain("The other pane in tab 4 stays open.");
    expect(line(shell(), { tabPanes: 3, tab: { number: 2, label: "server" } })).toContain('The other 2 panes in tab "server" stay open.');
  });

  it("mentions resuming only for a local agent with a saved conversation", () => {
    const resume = "You can resume this conversation from +\u00a0New.";
    const says = (agent: OverviewAgent, over: Parameters<typeof copy>[1] = {}) => copy(agent, over).body.join(" ").includes(resume);
    expect(says(pane(resumable))).toBe(true);
    expect(says(pane({ ...resumable, status: "working" }))).toBe(true);
    expect(says(pane({ ...resumable, lastAssistantAt: null }))).toBe(false);
    expect(says(pane({ ...resumable, closeIdentity: { ...resumable.closeIdentity, sessionRef: null } }))).toBe(false);
    expect(says(pane({ ...resumable, closeIdentity: undefined }))).toBe(false);
    expect(says(pane({ ...resumable, provider: null }))).toBe(false);
    expect(says(pane({ ...resumable, plain: true }))).toBe(false);
    expect(says(pane(resumable), { remoteMachine: "box" })).toBe(false);
  });

  it("names the remote machine, and the chat there that stays", () => {
    const remote = copy(pane(), { remoteMachine: "box", hasRemoteChat: true });
    expect(remote.title).toBe("Close Fix login on box?");
    expect(remote.body[0]).toContain("The linked chat on box is not archived.");
    expect(copy(pane(), { remoteMachine: "box" }).body[0]).not.toContain("linked chat");
  });

  it("replaces the normal text when the server could not check the pane", () => {
    expect(copy(pane({ status: "working" }), { unverifiedReason: "Could not inspect the live process in this pane." })).toEqual({
      title: "Couldn't confirm what's running here",
      warning: null,
      body: ["Could not inspect the live process in this pane.", "Nothing was closed. Closing now stops whatever is running there."],
    });
  });

  it("counts a tab's panes once each when tmux grouped sessions list them twice", () => {
    const agent = shell({ terminalId: "tmux:%1", paneId: "tmux:%1" });
    const workspaces = [
      { workspaceId: "tmux:ws:1", number: 1, label: "a", cwd: null, tabs: [{ tabId: "tmux:tab:@0", number: 0, label: "bash", agents: [agent, agent] }] },
    ] as unknown as OverviewWorkspace[];
    expect(flattenOverview(workspaces)[0]!.tabPanes).toBe(1);
    expect(indexOverview(workspaces).items[0]!.tabPanes).toBe(1);
  });
});
