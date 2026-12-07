import { describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { createTuiApprovalSupport, isOneTimeAllowOption, parseDialog } from "../server/harness/tui-approvals.js";
import { capabilitiesFor, HerdrHarnessSession } from "../server/session.js";
import { bindingOf } from "../server/binding.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import type { AgentInfo, AgentStatus } from "../server/backend/protocol.js";
import type { ApprovalContext, ConfigTarget, PaneObservation } from "../server/harness/types.js";
import { FakeTranscript, makeFakeAdapter, FAKE_HARNESS_ID } from "./fake-harness.js";

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "hc:t6",
    pane_id: "hc:t6",
    agent: FAKE_HARNESS_ID,
    name: "demo",
    cwd: "/work",
    foreground_cwd: "/work",
    title: null,
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "fake",
    agent_status: "blocked",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "s-1" },
    workspace_id: "hc:ws",
    tab_id: "hc:tab",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: null,
    revision: 1,
    ...overrides,
  };
}

describe("createTuiApprovalSupport", () => {
  it("advertises permission + timeline.plugin on claude, codex, and agy adapters", () => {
    for (const adapter of [claudeAdapter, codexAdapter, agyAdapter]) {
      expect(capabilitiesFor(adapter)).toEqual(expect.arrayContaining(["permission", "timeline.plugin"]));
    }
  });

  it("reads visible blocked dialog, re-verifies live blocked + PID before Allow (enter) / Deny (esc), and blocks stale clicks", async () => {
    const sentKeys: Array<{ pane_id: string; keys: string[] }> = [];
    let liveStatus: AgentStatus = "blocked";
    let livePid = 537866;
    let screenText = [
      "────────────────────────────",
      "Bash command",
      "  git status",
      "Do you want to proceed?",
      "❯ 1. Yes",
      "  2. No",
      "Esc to cancel · Enter to confirm",
    ].join("\n");

    const request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:t6", text: screenText } };
      if (method === "agent.get") return { type: "agent_info", agent: makeAgent({ agent_status: liveStatus }) };
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: { pane_id: "hc:t6", foreground_process_group_id: livePid, tty: "/dev/pts/5", foreground_processes: [{ pid: livePid, name: "claude" }] },
        };
      }
      if (method === "pane.send_keys") {
        sentKeys.push({ pane_id: String(params.pane_id), keys: params.keys as string[] });
        return { ok: true };
      }
      return {};
    });

    const controller = new AbortController();
    const pane: PaneObservation = {
      terminalId: "hc:t6",
      herdrSession: null,
      paneId: () => "hc:t6",
      request,
      signal: controller.signal,
    };
    const target: ConfigTarget = {
      pid: 537866,
      ref: { kind: "id", value: "s-1" },
      instanceId: "537866@1234",
    };
    const ctx = (): ApprovalContext => ({ pane, status: liveStatus });
    const support = createTuiApprovalSupport({ label: "Claude Code" });

    // 1. Blocked screen -> returns PendingApproval with parsed title & preview
    const snap1 = await support.snapshotApprovals!(target, null, controller.signal, ctx());
    expect(snap1).not.toBe("unsupported");
    if (snap1 === "unsupported") return;
    expect(snap1.pending).toHaveLength(1);
    const pending1 = snap1.pending[0]!;
    expect(pending1).toMatchObject({
      kind: "tool",
      toolName: "Claude Code",
      title: "Claude Code: Do you want to proceed?",
    });
    expect(pending1.kind).toBe("tool");
    if (pending1.kind === "tool") expect(pending1.reason).toContain("git status");

    // 2. Allow -> verifies live blocked + PID match, sends ["enter"]
    const allowRes = await support.resolveApproval!(target, pending1.id, { type: "allow" }, controller.signal, ctx());
    expect(allowRes).toMatchObject({ type: "resolved", outcome: { id: pending1.id, outcome: "approved", source: "paseo" } });
    expect(sentKeys).toEqual([{ pane_id: "hc:t6", keys: ["enter"] }]);

    // 3. Immediate poll before TUI redraws does NOT re-emit the exact same already-resolved dialog
    const snapGrace = await support.snapshotApprovals!(target, 1, controller.signal, ctx());
    expect(snapGrace !== "unsupported" && snapGrace.pending).toEqual([]);

    // 4. New sequential permission dialog -> fresh pending id -> Deny sends ["esc"]
    screenText = "Allow command?\n  npm test\n❯ 1. Yes\n  2. No";
    const snap2 = await support.snapshotApprovals!(target, 1, controller.signal, ctx());
    expect(snap2 !== "unsupported" && snap2.pending).toHaveLength(1);
    const pending2 = snap2 !== "unsupported" ? snap2.pending[0]! : null;
    expect(pending2!.id).not.toBe(pending1.id);
    const denyRes = await support.resolveApproval!(target, pending2!.id, { type: "deny" }, controller.signal, ctx());
    expect(denyRes).toMatchObject({ type: "resolved", outcome: { id: pending2!.id, outcome: "denied", source: "paseo" } });
    expect(sentKeys).toEqual([
      { pane_id: "hc:t6", keys: ["enter"] },
      { pane_id: "hc:t6", keys: ["esc"] },
    ]);

    // 5. Stale click when pane already transitioned to idle -> returns already_resolved, sends ZERO keys
    screenText = "Do you want to proceed?\n  rm -rf /tmp/x";
    const snap3 = await support.snapshotApprovals!(target, 2, controller.signal, ctx());
    const pending3 = snap3 !== "unsupported" ? snap3.pending[0]! : null;
    expect(pending3).not.toBeNull();
    liveStatus = "idle";
    const staleRes = await support.resolveApproval!(target, pending3!.id, { type: "allow" }, controller.signal, { pane, status: "blocked" });
    expect(staleRes).toMatchObject({ type: "rejected", code: "already_resolved" });
    expect(sentKeys).toHaveLength(2);

    // 6. PID mismatch -> returns identity_mismatch, sends ZERO keys
    liveStatus = "blocked";
    screenText = "Do you want to proceed?\n  echo hi";
    const snap4 = await support.snapshotApprovals!(target, 2, controller.signal, ctx());
    const pending4 = snap4 !== "unsupported" ? snap4.pending[0]! : null;
    livePid = 999999;
    const pidRes = await support.resolveApproval!(target, pending4!.id, { type: "allow" }, controller.signal, ctx());
    expect(pidRes).toMatchObject({ type: "rejected", code: "identity_mismatch" });
    expect(sentKeys).toHaveLength(2);
  });

  it("keeps pending.id stable across redraws (loading frame -> trust dialog -> status bar / spinner changes) so zero bogus 'Decided in the terminal' cards are emitted", async () => {
    const frames = [
      // Frame 1: initial draw before prompt text finishes rendering (fallback title)
      "Accessing workspace:\n/home/alice",
      // Frame 2: trust prompt appears
      "Accessing workspace:\n/home/alice\nDo you trust the contents of this project?\n> Yes, I trust this folder\n  No, exit",
      // Frame 3: footer / model status bar renders on next tick
      "Accessing workspace:\n/home/alice\nDo you trust the contents of this project?\n> Yes, I trust this folder\n  No, exit\n  ↑/↓ Navigate · enter Confirm\n  auto · Gemini 4 Neon · high",
      // Frame 4: minor spinner / padding change
      "Accessing workspace:\n/home/alice\nDo you trust the contents of this project?\n> Yes, I trust this folder\n  No, exit\n  ↑/↓ Navigate · enter Confirm\n  ⠋ auto · Gemini 4 Neon · high",
    ];
    let frameIndex = 0;
    const support = createTuiApprovalSupport({ label: "Antigravity" });
    const controller = new AbortController();
    const pane: PaneObservation = {
      terminalId: "hc:t11",
      herdrSession: null,
      paneId: () => "hc:t11",
      request: async (method) => {
        if (method === "pane.read") {
          const text = frames[Math.min(frameIndex, frames.length - 1)]!;
          frameIndex += 1;
          return { type: "pane_read", read: { pane_id: "hc:t11", text } };
        }
        return {};
      },
      signal: controller.signal,
    };
    const target: ConfigTarget = { pid: 893877, ref: { kind: "id", value: "pending:hc:t11" }, instanceId: "893877@1" };
    const ctx: ApprovalContext = { pane, status: "blocked" };

    const ids: string[] = [];
    let lastTitle = "";
    for (let i = 0; i < frames.length; i++) {
      const snap = await support.snapshotApprovals!(target, null, controller.signal, ctx);
      expect(snap).not.toBe("unsupported");
      if (snap === "unsupported") return;
      expect(snap.pending).toHaveLength(1);
      expect(snap.outcomes).toEqual([]);
      const first = snap.pending[0]!;
      ids.push(first.id);
      lastTitle = first.kind === "tool" ? (first.title ?? "") : "";
    }
    expect(new Set(ids).size).toBe(1);
    expect(lastTitle).toBe("Antigravity: Do you trust the contents of this project?");
  });

  describe("review regressions", () => {
    const PID = 4242;
    function harness(initial: string) {
      const sentKeys: string[][] = [];
      const state = { screen: initial, status: "blocked" as AgentStatus };
      const controller = new AbortController();
      const pane: PaneObservation = {
        terminalId: "hc:t9",
        herdrSession: null,
        paneId: () => "hc:t9",
        request: async (method: string, params: Record<string, unknown> = {}) => {
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:t9", text: state.screen } };
          if (method === "agent.get") return { type: "agent_info", agent: makeAgent({ terminal_id: "hc:t9", pane_id: "hc:t9", agent_status: state.status }) };
          if (method === "pane.process_info") {
            return { type: "pane_process_info", process_info: { pane_id: "hc:t9", foreground_process_group_id: PID, tty: "/dev/pts/9", foreground_processes: [{ pid: PID, name: "claude" }] } };
          }
          if (method === "pane.send_keys") {
            sentKeys.push(params.keys as string[]);
            return { ok: true };
          }
          return {};
        },
        signal: controller.signal,
      };
      const target: ConfigTarget = { pid: PID, ref: { kind: "id", value: "s-9" }, instanceId: `${PID}@1` };
      const support = createTuiApprovalSupport({ label: "Claude Code" });
      const ctx = (): ApprovalContext => ({ pane, status: state.status });
      const snap = async () => {
        const result = await support.snapshotApprovals!(target, null, controller.signal, ctx());
        if (result === "unsupported") throw new Error("unsupported");
        return result.pending;
      };
      const resolve = (id: string, type: "allow" | "deny") =>
        support.resolveApproval!(target, id, { type }, controller.signal, ctx());
      return { state, sentKeys, snap, resolve };
    }
    const dialog = (command: string, options = ["❯ 1. Yes", "  2. No"]) =>
      ["────────────────", "Bash command", `  ${command}`, "Do you want to proceed?", ...options, "Esc to cancel"].join("\n");

    it("refuses Allow when a different dialog replaced the one on the card, without writing a key", async () => {
      const h = harness(dialog("ls"));
      const [card] = await h.snap();
      h.state.screen = dialog("rm -rf build/");
      const res = await h.resolve(card!.id, "allow");
      expect(res).toMatchObject({ type: "rejected", code: "dialog_changed" });
      expect(h.sentKeys).toEqual([]);
      const [next] = await h.snap();
      expect(next!.id).not.toBe(card!.id);
      expect(next!.kind === "tool" && next!.reason).toContain("rm -rf build/");
    });

    it("gives same-question dialogs about different commands distinct card ids", async () => {
      const h = harness(dialog("ls"));
      const [first] = await h.snap();
      h.state.screen = dialog("git push --force");
      const [second] = await h.snap();
      expect(second!.id).not.toBe(first!.id);
    });

    it("keeps the card id across cursor moves and spinner redraws of the same dialog", async () => {
      const h = harness(dialog("ls"));
      const [first] = await h.snap();
      h.state.screen = dialog("ls", ["  1. Yes", "❯ 2. No"]) + "\n⠋ working";
      const [second] = await h.snap();
      expect(second!.id).toBe(first!.id);
    });

    it("refuses Allow when the cursor is on a persistent option", async () => {
      const screen = dialog("npm test", ["  1. Yes", "❯ 2. Yes, and don't ask again for npm commands", "  3. No"]);
      const h = harness(screen);
      const [card] = await h.snap();
      const res = await h.resolve(card!.id, "allow");
      expect(res).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      expect(h.sentKeys).toEqual([]);
      // Deny (Esc) is still allowed on the same dialog.
      expect(await h.resolve(card!.id, "deny")).toMatchObject({ type: "resolved" });
      expect(h.sentKeys).toEqual([["esc"]]);
    });

    it("refuses Allow when no selected option is visible", async () => {
      const h = harness(dialog("npm test", ["1. Yes", "2. No"]));
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, "allow")).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      expect(h.sentKeys).toEqual([]);
    });

    it("refuses Allow on a card that never showed a recognisable question", async () => {
      const h = harness("Loading…");
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, "allow")).toMatchObject({ type: "rejected", code: "dialog_changed" });
      expect(h.sentKeys).toEqual([]);
    });
  });

  describe("parseDialog", () => {
    it("captures Codex context below the question up to the options", () => {
      const parsed = parseDialog(
        ["Would you like to run the following command?", "  $ cargo test", "› 1. Yes, proceed (y)", "  2. No, and tell Codex what to do differently (esc)"].join("\n"),
        "Codex",
      );
      expect(parsed.title).toBe("Codex: Would you like to run the following command?");
      expect(parsed.key).toContain("$ cargo test");
      expect(parsed.key).not.toContain("proceed");
      expect(parsed.highlighted).toBe("Yes, proceed (y)");
    });

    it("classifies one-time vs persistent approvals", () => {
      for (const ok of ["Yes", "Yes, proceed (y)", "Yes, I trust this folder", "Allow once", "Allow"]) expect(isOneTimeAllowOption(ok)).toBe(true);
      for (const bad of [
        "Yes, and don't ask again for this command",
        "Yes, allow all edits during this session (shift+tab)",
        "Allow always",
        "No",
        "No, exit",
        null,
      ]) expect(isOneTimeAllowOption(bad)).toBe(false);
    });
  });

  it("formats backend-aware attach command in fallback blocked notice for herdr-core and tmux panes", async () => {
    const transcript = new FakeTranscript();
    transcript.set([{ id: "a1", kind: "assistant", text: "Hi" }]);
    const baseAdapter = makeFakeAdapter(transcript);
    const adapter = {
      ...baseAdapter,
      blockedHint: "Claude Code needs approval in the terminal — run: herdr agent attach <target>",
    };
    const agent = makeAgent({ terminal_id: "hc:t6", pane_id: "hc:t6", agent_status: "blocked" });
    const events: ProviderEvent[] = [];
    const session = new HerdrHarnessSession("s-hc", bindingOf(agent, adapter, null), {
      adapter,
      listAgents: async () => [agent],
      request: async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: { pane_id: "hc:t6", foreground_process_group_id: 77, tty: "/dev/pts/5", foreground_processes: [{ pid: 77, name: "fake" }] },
          };
        }
        return {};
      },
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (e) => events.push(e),
    });
    try {
      const cfg: ProviderSessionConfig = { cwd: "/work", env: { PASEO_AGENT_ID: "a-1" }, mcpServers: {}, settings: {}, persist: true };
      await session.open(cfg, "skip");
      await vi.waitFor(() =>
        expect(events.some((e) => e.type === "session.notice" && e.notice.id === "blocked")).toBe(true),
      );
      const notice = events.find((e) => e.type === "session.notice" && e.notice.id === "blocked");
      expect(notice?.type === "session.notice" ? notice.notice.description : "").toBe(
        "Claude Code needs approval in the terminal — run: herdr-core attach t6",
      );
    } finally {
      session.close();
    }
  });
});
