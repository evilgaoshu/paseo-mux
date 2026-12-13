import { findSvgIconProblem } from "@getpaseo/plugin";
import { describe, expect, it } from "vitest";
import { agentLabel, agentSpeech, errorMessage, harnessBadgeSpec, remoteHostOf, statusFilterIconName, statusFilterIconTone, statusGlyph, statusLabel, statusTone } from "../client/helpers.js";
import { backendIconSvg, describeBackends } from "../client/helpers-backend.js";
import { companionNotice, isLocalPiAgent, offersPiInputEnable, showCompanionBanner } from "../client/helpers-companion.js";
import { archiveDuplicatesLabel, archiveFailureMessage, duplicateArchiveSkippedMessage, duplicateChatsToArchive, freshDuplicatesToArchive, paneCloseToast } from "../client/helpers-pane-actions.js";
import { folderFieldValue, needsHomeExpansion, paneText, plainRowTitle, plainState, tabText, validateFolder, workspaceText } from "../client/helpers-place.js";
import { agentBlockedReason, primaryRowAction, rowActions } from "../client/helpers-row-actions.js";

describe("client helpers", () => {
  it("labels, tones, and text-selector glyphs for statuses", () => {
    expect(statusLabel("blocked")).toBe("Blocked");
    expect(statusTone("working")).toBe("accent");
    expect(statusTone("unknown")).toBe("muted");
    expect(statusGlyph("working")).toBe("▶\uFE0E");
  });
  it("maps status filter chips to Lucide icon names and semantic tones (keeping All iconless)", () => {
    expect(statusFilterIconName("all")).toBeNull();
    expect(statusFilterIconName("blocked")).toBe("CircleAlert");
    expect(statusFilterIconName("finished")).toBe("CircleCheck");
    expect(statusFilterIconName("working")).toBe("Play");
    expect(statusFilterIconName("idle")).toBe("Circle");
    expect(statusFilterIconName("terminals")).toBe("Terminal");

    expect(statusFilterIconTone("all")).toBeNull();
    expect(statusFilterIconTone("blocked")).toBe("warning");
    expect(statusFilterIconTone("finished")).toBe("success");
    expect(statusFilterIconTone("working")).toBe("accent");
    expect(statusFilterIconTone("idle")).toBe("muted");
    expect(statusFilterIconTone("terminals")).toBe("muted");
  });
  it("provides valid monochrome Paseo inline SVGs for every backend chip", () => {
    const backends = ["herdr-core", "rex", "tmux"] as const;
    const svgs = backends.map((backend) => backendIconSvg(backend));
    for (const svg of svgs) {
      expect(findSvgIconProblem(svg)).toBeNull();
      expect(svg).toContain('fill="currentColor"');
    }
    expect(new Set(svgs).size).toBe(backends.length);
  });
  it("resolves harness badge specs and skips plain terminals", () => {
    expect(harnessBadgeSpec({ plain: true, kind: null, harness: null, provider: "mux-generic" })).toBeNull();
    expect(harnessBadgeSpec({ kind: "claude", harness: "Claude Code", provider: "mux-claude" })).toMatchObject({ id: "claude", icon: "Sparkles" });
    expect(harnessBadgeSpec({ kind: "codex", harness: "Codex", provider: "mux-codex" })).toMatchObject({ id: "codex", icon: "CodeXml" });
    expect(harnessBadgeSpec({ kind: "agy", harness: "Antigravity", provider: "mux-agy" })).toMatchObject({ id: "agy", icon: "Triangle" });
    expect(harnessBadgeSpec({ kind: "pi", harness: "Pi", provider: "mux-pi" })).toMatchObject({ id: "pi", glyph: "π" });
    expect(harnessBadgeSpec({ kind: "custom", harness: "Generic", provider: "mux-generic" })).toMatchObject({ id: "generic", icon: "Bot", label: "custom" });
  });
  it("badges the adapter that owns the chat, not the program detected in the pane", () => {
    // A chat bound under the generic adapter stays generic after the pane is detected as Claude.
    expect(harnessBadgeSpec({ kind: "claude", harness: "Generic", provider: "mux-generic" })).toMatchObject({ id: "generic", icon: "Bot", label: "claude" });
    expect(harnessBadgeSpec({ kind: "claude", harness: "Codex", provider: "mux-codex" })).toMatchObject({ id: "codex", label: "Codex" });
    expect(harnessBadgeSpec({ kind: "codex", harness: "Claude Code", provider: "mux-claude" })).toMatchObject({ id: "claude", label: "Claude Code" });
    expect(harnessBadgeSpec({ kind: "pi", harness: "Antigravity", provider: "mux-agy" })).toMatchObject({ id: "agy" });
  });
  it("falls back to the detected program only when no adapter owns the pane", () => {
    expect(harnessBadgeSpec({ kind: "claude", harness: null, provider: null })).toMatchObject({ id: "claude", label: "Claude Code" });
    expect(harnessBadgeSpec({ kind: "agy", harness: null, provider: null })).toMatchObject({ id: "agy", label: "Antigravity" });
    expect(harnessBadgeSpec({ kind: "opencode", harness: null, provider: null })).toMatchObject({ id: "generic", label: "opencode" });
    expect(harnessBadgeSpec({ kind: null, harness: null, provider: null })).toMatchObject({ id: "generic", label: "Agent" });
  });
  it("names the Paseo provider whose official icon the badge draws", () => {
    expect(harnessBadgeSpec({ kind: "claude", harness: "Claude Code", provider: "mux-claude" })?.provider).toBe("claude");
    expect(harnessBadgeSpec({ kind: "codex", harness: "Codex", provider: "mux-codex" })?.provider).toBe("codex");
    expect(harnessBadgeSpec({ kind: "agy", harness: "Antigravity", provider: "mux-agy" })?.provider).toBe("antigravity");
    expect(harnessBadgeSpec({ kind: "pi", harness: "Pi", provider: "mux-pi" })?.provider).toBe("pi");
    expect(harnessBadgeSpec({ kind: "OpenCode", harness: "Generic", provider: "mux-generic" })?.provider).toBe("opencode");
    expect(harnessBadgeSpec({ kind: null, harness: "Generic", provider: "mux-generic" })?.provider).toBeNull();
  });
  it("never draws an adapter's official icon on a chat the generic adapter drives", () => {
    for (const kind of ["claude", "codex", "agy", "antigravity", "pi"]) {
      expect(harnessBadgeSpec({ kind, harness: "Generic", provider: "mux-generic" })).toMatchObject({ id: "generic", provider: null });
    }
  });
  it("tells generic agents apart by the program they run", () => {
    const opencode = harnessBadgeSpec({ kind: "opencode", harness: "Generic", provider: "mux-generic" });
    const omp = harnessBadgeSpec({ kind: "omp", harness: "Generic", provider: "mux-generic" });
    expect(opencode?.label).toBe("opencode");
    expect(omp?.label).toBe("omp");
  });
  it("identifies local Pi agents vs remote or non-Pi agents", () => {
    const pi = { terminalId: "hc:t1", provider: "mux-pi", kind: "pi" };
    expect(isLocalPiAgent(pi)).toBe(true);
    expect(isLocalPiAgent({ terminalId: "tmux:%1", provider: null, kind: "pi" })).toBe(true);
    expect(isLocalPiAgent({ ...pi, terminalId: "hc:pi4/t1" })).toBe(false);
    expect(isLocalPiAgent({ terminalId: "hc:t2", provider: "mux-claude", kind: "claude" })).toBe(false);
  });
  it("offers Enable input only on read-only or degraded local Pi rows while the companion notice has an action", () => {
    const install = { title: "t", text: "x", action: "install" as const, actionLabel: "Install companion" };
    const unknown = { title: "t", text: "x", action: null, actionLabel: null };
    const pi = { terminalId: "hc:t1", provider: "mux-pi", kind: "pi", inputReady: false };
    expect(offersPiInputEnable(pi, install)).toBe(true);
    expect(offersPiInputEnable({ ...pi, inputReady: false, inputMode: "degraded" }, install)).toBe(true);
    expect(offersPiInputEnable({ ...pi, inputReady: true, inputMode: "companion" }, install)).toBe(false);
    expect(offersPiInputEnable({ ...pi, inputReady: null }, install)).toBe(false);
    expect(offersPiInputEnable({ ...pi, terminalId: "hc:pi4/t1" }, install)).toBe(false);
    expect(offersPiInputEnable(pi, unknown)).toBe(false);
    expect(offersPiInputEnable(pi, null)).toBe(false);
  });
  it("puts every companion notice but the read-only one on the overview when no row offers Enable input", () => {
    const notice = { title: "t", text: "x", action: "install" as const, actionLabel: "Update companion" };
    expect(showCompanionBanner({ state: "missing" }, notice, false)).toBe(false);
    expect(showCompanionBanner({ state: "outdated" }, notice, false)).toBe(true);
    expect(showCompanionBanner({ state: "outdated" }, notice, true)).toBe(false);
    expect(showCompanionBanner({ state: "foreign" }, notice, false)).toBe(true);
    expect(showCompanionBanner({ state: "unknown" }, { ...notice, action: null, actionLabel: null }, false)).toBe(true);
    expect(showCompanionBanner({ state: "current" }, null, false)).toBe(false);
  });
  it("validates folder", () => {
    expect(validateFolder("  ")).toBe("Enter a folder path");
    expect(validateFolder("/tmp")).toBeNull();
  });
  it("accepts ~ folders and detects when the daemon must expand them", () => {
    expect(validateFolder("~/code")).toBeNull();
    expect(needsHomeExpansion(" ~ ")).toBe(true);
    expect(needsHomeExpansion("~/code")).toBe(true);
    expect(needsHomeExpansion("~user/code")).toBe(false);
    expect(needsHomeExpansion("/abs/~")).toBe(false);
  });
  it("picked folders get one trailing slash", () => {
    expect(folderFieldValue("/a/b")).toBe("/a/b/");
    expect(folderFieldValue("/a/b/")).toBe("/a/b/");
  });
});

describe("agentLabel", () => {
  const base = { title: null, name: null, kind: "pi", terminalId: "term_1" };
  it("prefers the terminal title without its prompt glyph", () => {
    expect(agentLabel({ ...base, title: "π > What can you do" })).toBe("What can you do");
  });
  it("falls back to name, kind, then terminal id", () => {
    expect(agentLabel({ ...base, title: "π > ", name: "paseo-abc123" })).toBe("paseo-abc123");
    expect(agentLabel(base)).toBe("pi");
    expect(agentLabel({ ...base, kind: null })).toBe("term_1");
  });
  it("archives only the duplicates, never the row's primary chat", () => {
    expect(duplicateChatsToArchive({ paseoAgentId: "new", duplicateChatIds: ["old1", "old2"] })).toEqual(["old1", "old2"]);
    expect(duplicateChatsToArchive({ paseoAgentId: "new", duplicateChatIds: ["old1", "new", "old1", ""] })).toEqual(["old1"]);
    expect(duplicateChatsToArchive({ paseoAgentId: null, duplicateChatIds: [] })).toEqual([]);
  });
  describe("fresh duplicate re-check before archiving", () => {
    interface Row { terminalId: string; paneId: string; paseoAgentId: string | null; duplicateChatIds: string[] }
    const row = (over: Partial<Row> = {}): Row =>
      ({ terminalId: "t1", paneId: "p1", paseoAgentId: "owner", duplicateChatIds: ["dupA", "dupB"], ...over });
    const fresh = (workspaces: unknown[], over: Record<string, unknown> = {}) =>
      ({ connection: { status: "connected" as const }, chatError: null, workspaces, ...over }) as Parameters<typeof freshDuplicatesToArchive>[1];
    const overview = (...agents: Row[]) => fresh([{ tabs: [{ agents: [row({ terminalId: "other", paneId: "px", duplicateChatIds: ["dupA"] })] }, { agents }] }]);
    it("archives every shown duplicate when the fresh row is unchanged", () => {
      expect(freshDuplicatesToArchive(row(), overview(row()))).toEqual({ skip: null, archive: ["dupA", "dupB"] });
    });
    it("archives nothing when the owner changed, even if the shown ids are still listed or one is the new owner", () => {
      expect(freshDuplicatesToArchive(row(), overview(row({ paseoAgentId: "dupB", duplicateChatIds: ["owner", "dupA"] })))).toEqual({ skip: "owner-changed", archive: [] });
      expect(freshDuplicatesToArchive(row(), overview(row({ paseoAgentId: null })))).toEqual({ skip: "owner-changed", archive: [] });
    });
    it("skips a duplicate that is no longer listed and never adds one the user wasn't shown", () => {
      expect(freshDuplicatesToArchive(row(), overview(row({ duplicateChatIds: ["dupB", "dupNew"] })))).toEqual({ skip: null, archive: ["dupB"] });
    });
    it("archives nothing when no shown duplicate is left", () => {
      expect(freshDuplicatesToArchive(row(), overview(row({ duplicateChatIds: [] })))).toEqual({ skip: "none-left", archive: [] });
      expect(freshDuplicatesToArchive(row(), overview(row({ duplicateChatIds: ["dupNew"] })))).toEqual({ skip: "none-left", archive: [] });
    });
    it("archives nothing when the agent row is gone or the pane is not the same one", () => {
      expect(freshDuplicatesToArchive(row(), fresh([]))).toEqual({ skip: "agent-gone", archive: [] });
      expect(freshDuplicatesToArchive(row(), overview(row({ terminalId: "t2" })))).toEqual({ skip: "agent-gone", archive: [] });
      expect(freshDuplicatesToArchive(row(), overview(row({ paneId: "p2" })))).toEqual({ skip: "agent-gone", archive: [] });
    });
    it("finds the row in any workspace and tab, and never uses another agent's duplicates", () => {
      const workspaces = [{ tabs: [{ agents: [row({ terminalId: "t0", paneId: "p0", duplicateChatIds: ["dupA", "dupB"] })] }] }, { tabs: [{ agents: [] }, { agents: [row({ duplicateChatIds: ["dupB"] })] }] }];
      expect(freshDuplicatesToArchive(row(), fresh(workspaces))).toEqual({ skip: null, archive: ["dupB"] });
    });
    it("names the real cause when the fresh overview is degraded, before it looks at any row", () => {
      const rows = [{ tabs: [{ agents: [row({ paseoAgentId: null, duplicateChatIds: [] })] }] }];
      const muxDown = freshDuplicatesToArchive(row(), fresh([], { connection: { status: "unavailable", error: "The backend is not running" } }));
      expect(muxDown).toEqual({ skip: "mux-unavailable", archive: [], detail: "The backend is not running" });
      const noChats = freshDuplicatesToArchive(row(), fresh(rows, { chatError: "agents.list failed" }));
      expect(noChats).toEqual({ skip: "chats-unavailable", archive: [], detail: "agents.list failed" });
      if (muxDown.skip === null || noChats.skip === null) throw new Error("expected a skip");
      expect(duplicateArchiveSkippedMessage(muxDown)).toBe("Nothing archived: the backend couldn't be reached to check the chats (The backend is not running).");
      expect(duplicateArchiveSkippedMessage(noChats)).toBe("Nothing archived: Paseo's chat list is unavailable, so the chats can't be checked (agents.list failed).");
    });
    it("words each reason to skip", () => {
      expect(duplicateArchiveSkippedMessage({ skip: "owner-changed", archive: [] })).toContain("chat changed");
      expect(duplicateArchiveSkippedMessage({ skip: "agent-gone", archive: [] })).toContain("no longer listed");
      expect(duplicateArchiveSkippedMessage({ skip: "none-left", archive: [] })).toContain("already gone");
    });
  });
  it("names the first failure in a partial archive and says nothing when all worked", () => {
    expect(archiveFailureMessage(3, [{ error: "agent is busy" }, { error: "second" }])).toBe("Couldn't archive 2 of 3 duplicate chats: agent is busy");
    expect(archiveFailureMessage(1, [{ error: "Something went wrong" }])).toBe("Couldn't archive 1 of 1 duplicate chats: Something went wrong");
    expect(archiveFailureMessage(2, [])).toBeNull();
    expect(archiveFailureMessage(0, [])).toBeNull();
  });
  it("words the archive-duplicates action by count", () => {
    expect(archiveDuplicatesLabel(1)).toBe("Archive 1 duplicate chat");
    expect(archiveDuplicatesLabel(3)).toBe("Archive 3 duplicate chats");
  });
  it("formats paneCloseToast as success when all archives succeed or none ran, and warning on partial/full archive failure", () => {
    expect(paneCloseToast({ archived: [], archiveFailures: [] })).toEqual({ message: "Pane closed", variant: "success" });
    expect(paneCloseToast({ archived: ["c1"], archiveFailures: [] })).toEqual({ message: "Pane closed", variant: "success" });
    expect(paneCloseToast({ archived: ["c1"], archiveFailures: [{ error: "chat busy" }] })).toEqual({
      message: "Pane closed, but couldn't archive 1 of 2 linked chats: chat busy",
      variant: "warning",
    });
    expect(paneCloseToast({ archived: [], archiveFailures: [{ error: "permission denied" }] })).toEqual({
      message: "Pane closed, but couldn't archive 1 of 1 linked chat: permission denied",
      variant: "warning",
    });
  });
  it("says nothing about the companion when it is current, when Pi is off, or when the daemon sent no state", () => {
    expect(companionNotice({ state: "current", path: "/e/paseo-mux-pi-input.ts" }, true, true)).toBeNull();
    expect(companionNotice({ state: "outdated", path: "/e/paseo-mux-pi-input.ts" }, false, true)).toBeNull();
    expect(companionNotice(undefined, true, true)).toBeNull();
  });
  it("reports a missing companion only while Pi agents are on screen, and offers Install", () => {
    expect(companionNotice({ state: "missing", path: "/e/paseo-mux-pi-input.ts" }, true, false)).toBeNull();
    const missing = companionNotice({ state: "missing", path: "/e/paseo-mux-pi-input.ts" }, true, true)!;
    expect(missing).toMatchObject({ action: "install", actionLabel: "Install companion" });
    expect(missing.text).toContain("/e/paseo-mux-pi-input.ts");
  });
  it("offers Update for an outdated companion, Replace for a foreign file, and no action when the check failed", () => {
    expect(companionNotice({ state: "outdated", path: "/e/x.ts" }, true, false)).toMatchObject({ action: "install", actionLabel: "Update companion" });
    const foreign = companionNotice({ state: "foreign", path: "/e/x.ts" }, true, false)!;
    expect(foreign).toMatchObject({ action: "replace", actionLabel: "Replace file" });
    expect(foreign.text).toContain("Inspect it first");
    expect(companionNotice({ state: "unknown" }, true, true)).toMatchObject({ action: null });
  });
});

describe("The backend names", () => {
  it("workspace, tab and pane use the backend's own wording, never W/T/P codes", () => {
    expect(workspaceText({ number: 3, label: "misc" })).toBe("misc");
    expect(workspaceText({ number: 3, label: " " })).toBe("workspace 3");
    expect(workspaceText({ number: 1, label: "spd13862ad3edfd4ee5e397e0da563fec9" })).toBe("workspace 1");
    expect(workspaceText({ number: 1, label: "0" })).toBe("workspace 0");
    expect(tabText({ number: 26, label: "codexbar" })).toBe("codexbar");
    expect(tabText({ number: 2, label: "2" })).toBe("tab 2");
    expect(tabText({ number: 4, label: "tb9a1a48f556e58615e22659e46ffe030c" })).toBe("tab 4");
    expect(paneText({ paneLabel: "logs", paneNumber: 1 }, 1)).toBe("logs");
    expect(paneText({ paneLabel: null, paneNumber: 2 }, 1)).toBe("");
    expect(paneText({ paneLabel: null, paneNumber: 2 }, 3)).toBe("pane 2");
    expect(paneText({ paneLabel: null, paneNumber: null }, 3)).toBe("");
  });
  it("plainRowTitle names a plain row once", () => {
    expect(plainRowTitle({ isShell: false, program: "vim" }, "vim")).toEqual({ state: "vim", name: null });
    expect(plainRowTitle({ isShell: true, program: "zsh" }, "zsh")).toEqual({ state: "zsh", name: null });
    expect(plainRowTitle({ isShell: true, program: "zsh" }, "dev shell")).toEqual({ state: "Shell", name: "dev shell" });
    expect(plainRowTitle({ isShell: false, program: null }, "term_1")).toEqual({ state: "Terminal", name: "term_1" });
  });
  it("plainState says Shell or the program, never an agent status", () => {
    expect(plainState({ isShell: true, program: "zsh" })).toBe("Shell");
    expect(plainState({ isShell: false, program: "vim" })).toBe("vim");
    expect(plainState({ isShell: false, program: null })).toBe("Terminal");
  });
});

import { overviewAgentSchema } from "../shared/rpc.js";
import type { FlatAgent } from "../client/view.js";

const flat = (extra: object = {}, id = "t1", where: Partial<Pick<FlatAgent, "workspace" | "tab" | "tabPanes">> = {}): FlatAgent => ({
  agent: overviewAgentSchema.parse({
    terminalId: id, paneId: `w1:${id}`, name: null, title: id, kind: "pi", harness: "Pi", provider: "mux-pi", status: "idle", cwd: "/repo",
    paseoAgentId: null, attachCommand: "herdr agent attach x", attach: { command: "/bin/herdr", args: ["agent", "attach", "x"] }, inputReady: null, canRestart: false, paneNumber: 1, ...extra,
  }),
  workspace: { id: "w1", number: 1, label: "alpha-api", cwd: "/repo" },
  tab: { id: "tab1", number: 1, label: "tests" },
  tabPanes: 1,
  ...where,
});
const plainPane = (extra: object = {}, id = "sh1", where: Partial<Pick<FlatAgent, "workspace" | "tab" | "tabPanes">> = {}) =>
  flat({ kind: null, harness: null, provider: "mux-generic", status: "unknown", title: null, plain: true, isShell: true, program: "zsh", ...extra }, id, where);

describe("rowActions", () => {
  const go = { canNavigate: true };
  it("gives an agent with a chat Open existing agent, and one without a chat Open agent (bind), plus Open in terminal", () => {
    expect(rowActions(flat({ paseoAgentId: "chat" }).agent, go)).toEqual({ openAgent: "open", openTerminal: true, restart: false, closePane: true });
    expect(rowActions(flat().agent, go)).toMatchObject({ openAgent: "bind", closePane: true });
  });
  it("gives a plain terminal Open existing terminal and no chat button", () => {
    expect(rowActions(plainPane({ program: "vim", isShell: false }).agent, go)).toEqual({ openAgent: null, openTerminal: true, restart: false, closePane: true });
  });
  it("offers nothing that needs navigation without it, nor a terminal without an attach command, and shows restart when possible", () => {
    expect(rowActions(flat({ paseoAgentId: "c" }).agent, { ...go, canNavigate: false })).toMatchObject({ openAgent: null, openTerminal: false, closePane: true });
    expect(rowActions(flat({ attach: null }).agent, go).openTerminal).toBe(false);
    expect(rowActions(flat({ canRestart: true }).agent, go).restart).toBe(true);
  });
  it("disables chat and restart for unmatched remote herdr-core panes while keeping terminal attach and closePane available", () => {
    expect(remoteHostOf("hc:homelab/t3")).toBe("homelab");
    expect(remoteHostOf("hc:homelab/ws:default")).toBe("homelab");
    expect(remoteHostOf("hc:homelab/tab:default:main")).toBe("homelab");
    expect(remoteHostOf("hc:t1n")).toBeNull();
    expect(remoteHostOf("hc:ws:default")).toBeNull();
    expect(remoteHostOf("tmux:%1")).toBeNull();
    expect(workspaceText({ number: 2, label: "hc:homelab/ws:sp0123456789abcdef" })).toBe("workspace 2");
    expect(tabText({ number: 3, label: "hc:homelab/tab:0123456789abcdef" })).toBe("tab 3");
    const remote = flat({ terminalId: "hc:homelab/t3", cwd: "/home/yue/repo/quipu", canRestart: true }).agent;
    expect(rowActions(remote, go)).toEqual({ openAgent: null, openTerminal: true, restart: false, closePane: true });
    expect(primaryRowAction(rowActions(remote, go))).toBe("openTerminal");
    // A remote pane that already has a chat still opens it: nothing needs binding on this machine.
    const bound = flat({ terminalId: "hc:homelab/t3", cwd: "/home/yue/repo/quipu", paseoAgentId: "chat" }).agent;
    expect(rowActions(bound, go)).toEqual({ openAgent: "open", openTerminal: true, restart: false, closePane: true });
    expect(primaryRowAction(rowActions(bound, go))).toBe("openAgent");
  });
});

describe("agentBlockedReason", () => {
  it("blocks agents in a remote workspace (its folder is on another machine) and in one without a folder", () => {
    expect(agentBlockedReason(null)).toBeNull();
    expect(agentBlockedReason({ cwd: "/repo", remoteMachines: [] })).toBeNull();
    expect(agentBlockedReason({ cwd: "/home/yue/repo", remoteMachines: ["homelab"] })).toMatch(/runs on homelab.*would run on this machine.*homelab's own Paseo/);
    expect(agentBlockedReason({ cwd: "/repo", remoteMachines: ["homelab", "pi4"] })).toMatch(/runs on other machines.*their own Paseo/);
    expect(agentBlockedReason({ cwd: null, remoteMachines: [] })).toMatch(/no folder/);
    expect(agentBlockedReason({ id: "rex:homelab/session:s1", backend: "rex", cwd: "/srv/app", remoteMachines: ["homelab"] })).toContain("Create a pane in Rex instead");
    expect(agentBlockedReason({ id: "hc:homelab/ws:sp1", backend: "herdr-core", cwd: "/srv/app", remoteMachines: ["homelab"] })).toContain("Open a terminal here instead");
  });
});

describe("describeBackends", () => {
  it("shows local primary counts with separate (+M remote) when positive and omits 0 or unknown remote counts (QA-19)", () => {
    expect(
      describeBackends({
        mode: "auto",
        herdrCore: { enabled: true, available: true, version: "0.2.0", terminals: 7, remoteTerminals: 17, error: null },
        rex: { enabled: true, available: true, version: "1.0.0", sessions: 2, remoteSessions: 3, error: null },
        tmux: { enabled: true, available: true, version: "3.4", sessions: 1, error: null },
      }),
    ).toEqual([
      "Backend mode: Auto (herdr-core + Rex (Experimental) + tmux)",
      "herdr-core: connected (0.2.0) · 7 terminals (+17 remote)",
      "Rex (Experimental): connected (1.0.0) · 2 sessions (+3 remote)",
      "tmux: available (3.4) · 1 session",
    ]);

    expect(
      describeBackends({
        mode: "auto",
        herdrCore: { enabled: true, available: true, version: "0.2.0", terminals: 1, remoteTerminals: 0, error: null },
        rex: { enabled: true, available: true, version: "1.0.0", sessions: 1, error: null },
        tmux: { enabled: true, available: true, version: "3.4", sessions: 0, error: null },
      }),
    ).toEqual([
      "Backend mode: Auto (herdr-core + Rex (Experimental) + tmux)",
      "herdr-core: connected (0.2.0) · 1 terminal",
      "Rex (Experimental): connected (1.0.0) · 1 session",
      "tmux: available (3.4) · 0 sessions",
    ]);
  });
});

describe("primary row action", () => {
  const go = { canNavigate: true };
  it("a row tap does one thing: chat first, else terminal", () => {
    expect(primaryRowAction(rowActions(flat({ paseoAgentId: "chat", canRestart: true }).agent, go))).toBe("openAgent");
    expect(primaryRowAction(rowActions(flat({ canRestart: true }).agent, go))).toBe("openAgent");
    expect(primaryRowAction(rowActions(flat({ provider: null }).agent, go))).toBe("openTerminal");
    expect(primaryRowAction(rowActions(plainPane({ paseoAgentId: "chat" }).agent, go))).toBe("openAgent");
    expect(primaryRowAction(rowActions(plainPane().agent, go))).toBe("openTerminal");
    expect(primaryRowAction(rowActions(plainPane({ attach: null }).agent, go))).toBeNull();
    expect(primaryRowAction(rowActions(flat({ paseoAgentId: "chat" }).agent, { ...go, canNavigate: false }))).toBeNull();
  });

  it("announces degraded fallback and read-only input state distinctly in agentSpeech", () => {
    const hidden = { kind: "hidden" } as const;
    const now = Date.parse("2026-11-28T12:00:00Z");
    expect(agentSpeech(flat({ inputReady: false, inputMode: "degraded" }), "Fallback Pi", hidden, now)).toContain("degraded, backend fallback without companion");
    expect(agentSpeech(flat({ inputReady: false, inputMode: "readonly" }), "Old Pi", hidden, now)).toContain("read-only, input unavailable");
    expect(agentSpeech(flat({ inputReady: false }), "Old Pi", hidden, now)).toContain("read-only, input unavailable");
    expect(agentSpeech(flat({ inputReady: true, inputMode: "companion" }), "Live Pi", hidden, now)).not.toMatch(/read-only|degraded/);
    expect(agentSpeech(flat({ inputReady: null }), "Shell", hidden, now)).not.toMatch(/read-only|degraded/);
  });
});

describe("errorMessage", () => {
  it("prefers DaemonRpcError-shaped userMessage over raw protocol metadata", () => {
    const rpcErr = Object.assign(
      new Error("Folder does not exist requestType=plugin.rpc.invoke.request code=handler_error"),
      {
        name: "DaemonRpcError",
        requestType: "plugin.rpc.invoke.request",
        code: "handler_error",
        userMessage: "Folder does not exist",
      },
    );
    expect(errorMessage(rpcErr)).toBe("Folder does not exist");
  });

  it("strips trailing requestType=/code= metadata suffixes from plain Errors and strings", () => {
    expect(errorMessage(new Error("Pane not found requestType=plugin.rpc.invoke.request code=handler_error"))).toBe("Pane not found");
    expect(errorMessage(new Error("Backend unavailable requestType=plugin.rpc.invoke.request"))).toBe("Backend unavailable");
    expect(errorMessage("Not allowed code=handler_error")).toBe("Not allowed");
    expect(errorMessage("requestType=plugin.rpc.invoke.request code=handler_error")).toBe("Something went wrong");
  });

  it("preserves clean error messages and falls back when empty or unknown", () => {
    expect(errorMessage(new Error("Couldn't connect to tmux"))).toBe("Couldn't connect to tmux");
    expect(errorMessage("Try again")).toBe("Try again");
    expect(errorMessage(new Error(""))).toBe("Something went wrong");
    expect(errorMessage(null)).toBe("Something went wrong");
  });
});
