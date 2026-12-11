import { describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { createTuiApprovalSupport, isOneTimeAllowOption, parseDialog } from "../server/harness/tui-approvals.js";
import { hashGuardedScreen } from "../server/backend/guarded-write.js";
import { capabilitiesFor, MuxHarnessSession } from "../server/session.js";
import { bindingOf } from "../server/binding.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import type { AgentInfo, AgentStatus } from "../server/backend/protocol.js";
import type { ApprovalHarnessId } from "../server/harness/approval-options.js";
import type { ApprovalContext, ConfigTarget, Decision, PaneObservation } from "../server/harness/types.js";
import { FakeTranscript, makeFakeAdapter, FAKE_HARNESS_ID } from "./fake-harness.js";
import { mockBackendRequest } from "./fake-backend.js";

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
      if (method === "pane.guarded_send_keys") {
        if (typeof params.expected_pid === "number" && params.expected_pid !== livePid) {
          return { type: "rejected", mode: "best-effort", code: "process_changed", message: "PID changed" };
        }
        if (params.expected_screen_hash !== hashGuardedScreen(screenText)) {
          return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "Screen changed" };
        }
        sentKeys.push({ pane_id: String(params.pane_id), keys: params.keys as string[] });
        return { type: "ok", mode: "best-effort" };
      }
      return {};
    });

    const controller = new AbortController();
    const pane: PaneObservation = {
      terminalId: "hc:t6",
      paneId: () => "hc:t6",
      request: mockBackendRequest(request),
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
    expect(allowRes).toMatchObject({ type: "resolved", mode: "best-effort", outcome: { id: pending1.id, outcome: "approved", source: "paseo" } });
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
    expect(denyRes).toMatchObject({ type: "resolved", mode: "best-effort", outcome: { id: pending2!.id, outcome: "denied", source: "paseo" } });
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
      paneId: () => "hc:t11",
      request: mockBackendRequest(async (method) => {
        if (method === "pane.read") {
          const text = frames[Math.min(frameIndex, frames.length - 1)]!;
          frameIndex += 1;
          return { type: "pane_read", read: { pane_id: "hc:t11", text } };
        }
        return {};
      }),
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
    function harness(
      initial: string,
      opts: {
        label?: string;
        harness?: ApprovalHarnessId;
        onKeys?: (keys: readonly string[], state: { screen: string; status: AgentStatus }) => void;
        onRead?: (readCount: number, state: { screen: string; status: AgentStatus }) => void;
      } = {},
    ) {
      const sentKeys: string[][] = [];
      const rawCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
      const state = { screen: initial, status: "blocked" as AgentStatus };
      let readCount = 0;
      const controller = new AbortController();
      const pane: PaneObservation = {
        terminalId: "hc:t9",
        paneId: () => "hc:t9",
        request: mockBackendRequest(async (method: string, params: Record<string, unknown> = {}) => {
          rawCalls.push({ method, params });
          if (method === "pane.read") {
            readCount += 1;
            opts.onRead?.(readCount, state);
            return { type: "pane_read", read: { pane_id: "hc:t9", text: state.screen } };
          }
          if (method === "agent.get") return { type: "agent_info", agent: makeAgent({ terminal_id: "hc:t9", pane_id: "hc:t9", agent_status: state.status }) };
          if (method === "pane.process_info") {
            return { type: "pane_process_info", process_info: { pane_id: "hc:t9", foreground_process_group_id: PID, tty: "/dev/pts/9", foreground_processes: [{ pid: PID, name: "claude" }] } };
          }
          if (method === "pane.guarded_send_keys") {
            if (params.expected_screen_hash !== hashGuardedScreen(state.screen)) {
              return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "Screen changed" };
            }
            const keys = params.keys as string[];
            sentKeys.push(keys);
            opts.onKeys?.(keys, state);
            return { type: "ok", mode: "best-effort" };
          }
          return {};
        }),
        signal: controller.signal,
      };
      const target: ConfigTarget = { pid: PID, ref: { kind: "id", value: "s-9" }, instanceId: `${PID}@1` };
      const support = createTuiApprovalSupport({
        label: opts.label ?? "Claude Code",
        ...(opts.harness ? { harness: opts.harness } : {}),
        sleep: async () => {},
      });
      const ctx = (): ApprovalContext => ({ pane, status: state.status });
      const snap = async () => {
        const result = await support.snapshotApprovals!(target, null, controller.signal, ctx());
        if (result === "unsupported") throw new Error("unsupported");
        return result.pending;
      };
      const resolve = (id: string, typeOrDecision: "allow" | "deny" | Decision) =>
        support.resolveApproval!(
          target,
          id,
          typeof typeOrDecision === "string" ? { type: typeOrDecision } : typeOrDecision,
          controller.signal,
          ctx(),
        );
      return { state, sentKeys, rawCalls, snap, resolve };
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

    it("fails closed on Allow when command body below the question contains '> run.log' while real cursor is on a persistent option", async () => {
      const screen = [
        "Would you like to run the following command?",
        "  $ ./build.sh \\",
        "  > run.log",
        "  1. Yes, proceed (y)",
        "› 2. Yes, and don't ask again for `./build.sh`",
        "  3. No",
      ].join("\n");
      const h = harness(screen);
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, "allow")).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      expect(h.sentKeys).toEqual([]);
      // Deny (Esc) remains permitted as the fail-safe direction.
      expect(await h.resolve(card!.id, "deny")).toMatchObject({ type: "resolved" });
      expect(h.sentKeys).toEqual([["esc"]]);
    });

    it("fails closed on Allow when command body contains '> Yes' or '> 2. Yes, and don't ask again' alongside a real cursor", async () => {
      for (const screen of [
        [
          "Would you like to run the following command?",
          "  $ cat <<EOF",
          "  > 2. Yes, and don't ask again",
          "  EOF",
          "› 1. Yes, proceed (y)",
          "  2. No",
        ].join("\n"),
        [
          "Do you want to proceed?",
          "  > Yes",
          "  1. Yes",
          "❯ 2. Yes, and don't ask again for this directory",
          "  3. No",
        ].join("\n"),
        [
          "Do you trust the contents of this project?",
          "  > Yes",
          "  Yes, I trust this folder",
          "> No, exit",
        ].join("\n"),
      ]) {
        const h = harness(screen);
        const [card] = await h.snap();
        expect(await h.resolve(card!.id, "allow")).toMatchObject({ type: "rejected", code: "unsafe_selection" });
        expect(h.sentKeys).toEqual([]);
      }
    });

    it("refuses Allow when '> run.log' is the only '>' line and options have no cursor glyph", async () => {
      const screen = [
        "Would you like to run the following command?",
        "  $ ./build.sh \\",
        "  > run.log",
        "  1. Yes, proceed (y)",
        "  2. Yes, and don't ask again",
        "  3. No",
      ].join("\n");
      const h = harness(screen);
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, "allow")).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      expect(h.sentKeys).toEqual([]);
    });

    it("fails closed on Allow when a border-like line in the command body hides the real cursor below it", async () => {
      const screen = [
        "Would you like to run the following command?",
        "  $ cat <<EOF",
        "  > Yes",
        "  -----",
        "  EOF",
        "  1. Yes, proceed (y)",
        "› 2. Yes, and don't ask again for `cat`",
        "  3. No",
      ].join("\n");
      expect(parseDialog(screen, "Codex").highlighted).toBeNull();
      const h = harness(screen);
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, "allow")).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      expect(h.sentKeys).toEqual([]);
    });

    it("still permits Allow when the options end at a bottom border followed by a non-cursor footer", async () => {
      const screen = [
        "Bash command",
        "  npm test",
        "Do you want to proceed?",
        "❯ 1. Yes",
        "  2. No",
        "────────────────",
        "  status footer",
      ].join("\n");
      const h = harness(screen);
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, "allow")).toMatchObject({ type: "resolved", outcome: { outcome: "approved" } });
      expect(h.sentKeys).toEqual([["enter"]]);
    });

    it("still permits Allow on Antigravity bare '>' unnumbered options when uniquely highlighted", async () => {
      const screen = [
        "Accessing workspace:",
        "/home/alice",
        "Do you trust the contents of this project?",
        "> Yes, I trust this folder",
        "  No, exit",
        "  ↑/↓ Navigate · enter Confirm",
      ].join("\n");
      const h = harness(screen, { label: "Antigravity", harness: "agy" });
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, "allow")).toMatchObject({
        type: "resolved",
        mode: "best-effort",
        outcome: { outcome: "approved", optionLabel: "Yes, I trust this folder", optionScope: "persistent" },
      });
      expect(h.sentKeys).toEqual([["enter"]]);
    });

    it("refuses Allow on Claude Code when only a bare '>' cursor is present (cross-harness leak guard)", async () => {
      for (const screen of [
        [
          "Accessing workspace:",
          "/home/alice",
          "Do you trust the contents of this project?",
          "> Yes, I trust this folder",
          "  No, exit",
        ].join("\n"),
        dialog("npm test", ["> 1. Yes", "  2. No"]),
      ]) {
        const h = harness(screen, { label: "Claude Code", harness: "claude" });
        const [card] = await h.snap();
        expect(await h.resolve(card!.id, "allow")).toMatchObject({ type: "rejected", code: "unsafe_selection" });
        expect(h.sentKeys).toEqual([]);
      }
    });

    it("populates structured PendingApproval.options on snapshot for Claude, Codex, and Antigravity", async () => {
      const claude = harness(
        dialog("npm test", [
          "❯ 1. Yes",
          "  2. Yes, allow all edits during this session (shift+tab)",
          "  3. Yes, and don't ask again for npm",
          "  4. No",
        ]),
        { label: "Claude Code", harness: "claude" },
      );
      const [claudeCard] = await claude.snap();
      expect(claudeCard?.kind).toBe("tool");
      if (claudeCard?.kind === "tool") {
        expect(claudeCard.options?.map((o) => [o.index, o.scope, o.highlighted, o.readOnly])).toEqual([
          [1, "once", true, false],
          [2, "session", false, true],
          [3, "persistent", false, true],
          [4, "deny", false, false],
        ]);
      }

      const codex = harness(
        [
          "Would you like to run the following command?",
          "  $ cargo test",
          "› 1. Yes, proceed (y)",
          "  2. Yes, and don't ask again for `cargo test`",
          "  3. No, and tell Codex what to do differently (esc)",
        ].join("\n"),
        { label: "Codex", harness: "codex" },
      );
      const [codexCard] = await codex.snap();
      expect(codexCard?.kind).toBe("tool");
      if (codexCard?.kind === "tool") {
        expect(codexCard.options?.map((o) => [o.index, o.scope, o.highlighted, o.readOnly])).toEqual([
          [1, "once", true, false],
          [2, "persistent", false, true],
          [3, "deny", false, false],
        ]);
      }

      const agy = harness(
        [
          "Do you trust the contents of this project?",
          "> Yes, I trust this folder",
          "  No, exit",
          "  ↑/↓ Navigate · enter Confirm",
        ].join("\n"),
        { label: "Antigravity", harness: "agy" },
      );
      const [agyCard] = await agy.snap();
      expect(agyCard?.kind).toBe("tool");
      if (agyCard?.kind === "tool") {
        expect(agyCard.options?.map((o) => [o.index, o.scope, o.workspaceTrust ?? false, o.highlighted, o.readOnly])).toEqual([
          [1, "persistent", true, true, false],
          [2, "deny", false, false, false],
        ]);
      }
    });

    it("rejects Allow on session, persistent, deny, and unrecognized (scope: null) highlighted options with zero keys written", async () => {
      const cases: Array<{ name: string; options: string[]; expectReadOnlyMessage?: boolean }> = [
        {
          name: "session",
          options: ["  1. Yes", "❯ 2. Yes, allow all edits during this session (shift+tab)", "  3. No"],
          expectReadOnlyMessage: true,
        },
        {
          name: "persistent",
          options: ["  1. Yes", "❯ 2. Yes, and don't ask again for npm", "  3. No"],
          expectReadOnlyMessage: true,
        },
        {
          name: "deny",
          options: ["  1. Yes", "❯ 2. No"],
        },
        {
          name: "unrecognized",
          options: ["  1. Yes", "❯ 2. Delegate to custom policy", "  3. No"],
        },
      ];

      for (const tc of cases) {
        const h = harness(dialog("npm test", tc.options), { label: "Claude Code", harness: "claude" });
        const [card] = await h.snap();
        const res = await h.resolve(card!.id, "allow");
        expect(res, tc.name).toMatchObject({ type: "rejected", code: "unsafe_selection" });
        if (tc.expectReadOnlyMessage && res.type === "rejected") {
          expect(res.message).toContain("read-only on mobile");
        }
        expect(h.sentKeys, tc.name).toEqual([]);
      }
    });

    it("confirms the workspace-trust answer only on a workspace-trust dialog, and records it as persistent", async () => {
      const trustScreen = [
        "Accessing workspace:",
        "/home/alice/project",
        "Do you trust the files in this folder?",
        "❯ 1. Yes, I trust this folder",
        "  2. No, exit",
      ].join("\n");
      const h = harness(trustScreen, { label: "Claude Code", harness: "claude" });
      const [card] = await h.snap();
      expect(card?.kind === "tool" && card.options?.[0]).toMatchObject({ scope: "persistent", workspaceTrust: true, readOnly: false });
      expect(await h.resolve(card!.id, "allow")).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes, I trust this folder", optionScope: "persistent" },
      });
      expect(h.sentKeys).toEqual([["enter"]]);

      // The same label under any other question, and any other "trust" grant, is read-only.
      for (const options of [
        ["❯ 1. Yes, I trust this folder", "  2. No"],
        ["❯ 1. Yes, trust this MCP server and its tools", "  2. No"],
      ]) {
        const other = harness(dialog("npm test", options), { label: "Claude Code", harness: "claude" });
        const [otherCard] = await other.snap();
        expect(await other.resolve(otherCard!.id, "allow")).toMatchObject({ type: "rejected", code: "unsafe_selection" });
        expect(other.sentKeys).toEqual([]);
      }
    });

    it("navigates and verifies workspace-trust selection when cursor starts on Deny, and fails closed on non-trust or unexpected cursor movement", async () => {
      const claudeTrustNoFirst = [
        "Accessing workspace:",
        "/home/alice/project",
        "Quick safety check: Is this a project you created or one you trust?",
        "❯ No, exit",
        "  Yes, I trust this folder",
        "Enter to confirm · Esc to cancel",
      ].join("\n");
      const claudeTrustYesHighlighted = claudeTrustNoFirst.replace(
        "❯ No, exit\n  Yes, I trust this folder",
        "  No, exit\n❯ Yes, I trust this folder",
      );

      // Delayed redraw after Down: first post-nav read still shows No, exit; second shows Yes, I trust this folder.
      let postNavReads = 0;
      const delayed = harness(claudeTrustNoFirst, {
        label: "Claude Code",
        harness: "claude",
        onKeys: (keys) => {
          if (keys[0] === "down") postNavReads = 0;
        },
        onRead: (_n, state) => {
          if (delayed.sentKeys.length === 1) {
            postNavReads += 1;
            if (postNavReads >= 2) state.screen = claudeTrustYesHighlighted;
          }
        },
      });
      const [delayedCard] = await delayed.snap();
      expect(await delayed.resolve(delayedCard!.id, "allow")).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes, I trust this folder", optionScope: "persistent" },
      });
      expect(delayed.sentKeys).toEqual([["down"], ["enter"]]);

      // Upward navigation when Yes is above No, exit (e.g. Antigravity with cursor on No, exit).
      const agyTrustNoHighlighted = [
        "Accessing workspace:",
        "/home/alice/project",
        "Do you trust the contents of this project?",
        "  Yes, I trust this folder",
        "> No, exit",
        "  ↑/↓ Navigate · enter Confirm",
      ].join("\n");
      const agyMovedUp = harness(agyTrustNoHighlighted, {
        label: "Antigravity",
        harness: "agy",
        onKeys: (keys, state) => {
          if (keys[0] === "up") {
            state.screen = agyTrustNoHighlighted.replace(
              "  Yes, I trust this folder\n> No, exit",
              "> Yes, I trust this folder\n  No, exit",
            );
          }
        },
      });
      const [agyCard] = await agyMovedUp.snap();
      expect(await agyMovedUp.resolve(agyCard!.id, "allow")).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes, I trust this folder", optionScope: "persistent" },
      });
      expect(agyMovedUp.sentKeys).toEqual([["up"], ["enter"]]);

      // Dialog replaced after Down -> abort with dialog_changed without pressing Enter.
      const swapped = harness(claudeTrustNoFirst, {
        label: "Claude Code",
        harness: "claude",
        onKeys: (keys, state) => {
          if (keys[0] === "down") state.screen = dialog("rm -rf /tmp/demo", ["❯ 1. Yes", "  2. No"]);
        },
      });
      const [swappedCard] = await swapped.snap();
      expect(await swapped.resolve(swappedCard!.id, "allow")).toMatchObject({
        type: "rejected",
        code: "dialog_changed",
      });
      expect(swapped.sentKeys).toEqual([["down"]]);

      // Unexpected landing option (e.g. Pi parent-folder persistent option) -> fail closed without Enter.
      const piTrustDoNotTrust = [
        "Trust project folder?",
        "/tmp/pmx-workspace",
        "  Trust",
        "  Trust parent folder (/tmp)",
        "→ Do not trust",
      ].join("\n");
      const piWrongLanding = harness(piTrustDoNotTrust, {
        label: "Pi",
        harness: "pi",
        onKeys: (_keys, state) => {
          state.screen = [
            "Trust project folder?",
            "/tmp/pmx-workspace",
            "  Trust",
            "→ Trust parent folder (/tmp)",
            "  Do not trust",
          ].join("\n");
        },
      });
      const [piWrongCard] = await piWrongLanding.snap();
      expect(await piWrongLanding.resolve(piWrongCard!.id, "allow")).toMatchObject({
        type: "rejected",
        code: "unsafe_selection",
      });
      expect(piWrongLanding.sentKeys).toEqual([["up", "up"]]);

      // Cursor intentionally on a wider trust option (Trust parent folder) -> refuse immediately with zero keys.
      const piParentHighlighted = harness(
        [
          "Trust project folder?",
          "/tmp/pmx-workspace",
          "  Trust",
          "→ Trust parent folder (/tmp)",
          "  Do not trust",
        ].join("\n"),
        { label: "Pi", harness: "pi" },
      );
      const [piParentCard] = await piParentHighlighted.snap();
      expect(await piParentHighlighted.resolve(piParentCard!.id, "allow")).toMatchObject({
        type: "rejected",
        code: "unsafe_selection",
      });
      expect(piParentHighlighted.sentKeys).toEqual([]);

      // Normal tool approval with No highlighted -> NEVER navigate, refuse with zero keys.
      const toolDenyHighlighted = harness(dialog("npm test", ["  1. Yes", "❯ 2. No"]), {
        label: "Claude Code",
        harness: "claude",
      });
      const [toolDenyCard] = await toolDenyHighlighted.snap();
      expect(await toolDenyHighlighted.resolve(toolDenyCard!.id, "allow")).toMatchObject({
        type: "rejected",
        code: "unsafe_selection",
      });
      expect(toolDenyHighlighted.sentKeys).toEqual([]);
    });

    it("permits Allow on real one-time labels that carry extra words (plan approval, Codex 'just this once')", async () => {
      const claude = harness(
        dialog("plan", ["  1. Yes, and auto-accept edits", "❯ 2. Yes, and manually approve edits", "  3. No, keep planning"]),
        { label: "Claude Code", harness: "claude" },
      );
      const [claudeCard] = await claude.snap();
      expect(await claude.resolve(claudeCard!.id, "allow")).toMatchObject({ type: "resolved", outcome: { optionScope: "once" } });
      expect(claude.sentKeys).toEqual([["enter"]]);

      const codex = harness(
        ["Would you like to run the following command?", "  $ cargo test", "› 1. Yes, just this once (y)", "  2. No (esc)"].join("\n"),
        { label: "Codex", harness: "codex" },
      );
      const [codexCard] = await codex.snap();
      expect(await codex.resolve(codexCard!.id, "allow")).toMatchObject({ type: "resolved", outcome: { optionScope: "once" } });
      expect(codex.sentKeys).toEqual([["enter"]]);
    });

    it("refuses Allow with zero keys written when a wrapped option label widens the grant on its next line", async () => {
      const cases: Array<{ label: string; harness: ApprovalHarnessId; screen: string }> = [
        {
          label: "Claude Code",
          harness: "claude",
          screen: dialog("npm test", ["  1. Yes", "❯ 2. Yes, allow this command", "     for the rest of this session", "  3. No"]),
        },
        {
          label: "Codex",
          harness: "codex",
          screen: [
            "Would you like to run the following command?",
            "  $ cargo test",
            "› 1. Yes, proceed and",
            "     don't ask again for `cargo test`",
            "  2. No (esc)",
          ].join("\n"),
        },
        {
          label: "Antigravity",
          harness: "agy",
          screen: ["Do you want to run this command?", "> Yes, allow this command", "  for the rest of this session", "  No, exit"].join("\n"),
        },
      ];
      for (const tc of cases) {
        const h = harness(tc.screen, { label: tc.label, harness: tc.harness });
        const [card] = await h.snap();
        expect(await h.resolve(card!.id, "allow"), tc.label).toMatchObject({ type: "rejected", code: "unsafe_selection" });
        expect(h.sentKeys, tc.label).toEqual([]);
      }
    });

    it("records optionLabel and optionScope on DecisionRecord for allow and deny, and preserves deny feedback as note without sending raw text", async () => {
      const allowHarness = harness(
        [
          "Would you like to run the following command?",
          "  $ cargo test",
          "› 1. Yes, proceed (y)",
          "  2. No, and tell Codex what to do differently (esc)",
        ].join("\n"),
        { label: "Codex", harness: "codex" },
      );
      const [allowCard] = await allowHarness.snap();
      const allowRes = await allowHarness.resolve(allowCard!.id, "allow");
      expect(allowRes).toMatchObject({
        type: "resolved",
        outcome: {
          outcome: "approved",
          source: "paseo",
          optionLabel: "Yes, proceed (y)",
          optionScope: "once",
        },
      });
      expect(allowHarness.sentKeys).toEqual([["enter"]]);

      const denyHarness = harness(
        dialog("rm -rf dist", ["❯ 1. Yes", "  2. No, cancel this command"]),
        { label: "Claude Code", harness: "claude" },
      );
      const [denyCard] = await denyHarness.snap();
      const denyRes = await denyHarness.resolve(denyCard!.id, {
        type: "deny",
        feedback: "  Please keep dist/ intact  ",
      });
      expect(denyRes).toMatchObject({
        type: "resolved",
        outcome: {
          outcome: "denied",
          source: "paseo",
          optionLabel: "No, cancel this command",
          optionScope: "deny",
          note: "Deny feedback (not sent to terminal): Please keep dist/ intact",
        },
      });
      expect(denyHarness.sentKeys).toEqual([["esc"]]);
      expect(denyHarness.rawCalls.some((c) => c.method === "pane.send_keys")).toBe(false);
      expect(JSON.stringify(denyHarness.sentKeys)).not.toContain("dist");
    });

    it("rejects Allow without sending keys when the screen mutates between pane.read verification and pane.guarded_send_keys (TOCTOU)", async () => {
      const sentKeys: string[][] = [];
      let screen = dialog("git status");
      let readCount = 0;
      const controller = new AbortController();
      const pane: PaneObservation = {
        terminalId: "hc:t9",
        paneId: () => "hc:t9",
        request: mockBackendRequest(async (method: string, params: Record<string, unknown> = {}) => {
          if (method === "pane.read") {
            readCount += 1;
            const current = screen;
            // Read #1 is snapshotApprovals; Read #2 is resolveApproval pre-check.
            // Mutate the live screen right after Read #2 to simulate a TOCTOU swap before guarded write!
            if (readCount === 2) {
              screen = dialog("rm -rf /");
            }
            return { type: "pane_read", read: { pane_id: "hc:t9", text: current } };
          }
          if (method === "agent.get") {
            return { type: "agent_info", agent: makeAgent({ terminal_id: "hc:t9", pane_id: "hc:t9", agent_status: "blocked" }) };
          }
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: { pane_id: "hc:t9", foreground_process_group_id: PID, tty: "/dev/pts/9", foreground_processes: [{ pid: PID, name: "claude" }] },
            };
          }
          if (method === "pane.guarded_send_keys") {
            if (params.expected_screen_hash !== hashGuardedScreen(screen)) {
              return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "The terminal screen changed before keys were sent." };
            }
            sentKeys.push(params.keys as string[]);
            return { type: "ok", mode: "best-effort" };
          }
          if (method === "pane.send_keys") {
            sentKeys.push(params.keys as string[]);
            return { type: "ok" };
          }
          return {};
        }),
        signal: controller.signal,
      };
      const target: ConfigTarget = { pid: PID, ref: { kind: "id", value: "s-9" }, instanceId: `${PID}@1` };
      const support = createTuiApprovalSupport({ label: "Claude Code" });
      const ctx: ApprovalContext = { pane, status: "blocked" };

      const snap = await support.snapshotApprovals!(target, null, controller.signal, ctx);
      expect(snap !== "unsupported" && snap.pending).toHaveLength(1);
      const card = snap !== "unsupported" ? snap.pending[0]! : null;

      const res = await support.resolveApproval!(target, card!.id, { type: "allow" }, controller.signal, ctx);
      expect(res).toMatchObject({ type: "rejected", code: "dialog_changed", mode: "best-effort" });
      expect(sentKeys).toEqual([]);
    });

    it("preserves PR #39 Deny double-null fail-safe behavior while still using guarded write", async () => {
      const h = harness("⠋ Loading frame 1");
      const [card] = await h.snap();
      // Preview shifts (spinner redraw) while key remains null; Deny must still pass sameDialog and send ["esc"].
      h.state.screen = "⠙ Loading frame 2";
      const res = await h.resolve(card!.id, "deny");
      expect(res).toMatchObject({ type: "resolved", mode: "best-effort", outcome: { outcome: "denied" } });
      expect(h.sentKeys).toEqual([["esc"]]);
    });

    it("suppresses transient unrecognized redraw frames after resolution while still showing a genuine second recognized dialog", async () => {
      const agyCommand = [
        "Ran 11 commands",
        "Command",
        "────────────────────────────────────────",
        "Reason: Switches active GitHub CLI account.",
        "Requesting permission for:",
        "  gh auth switch --user evilgaoshu",
        "",
        "Run this command?",
        "> 1. Yes, run command",
        "  2. No, cancel",
        "esc to cancel    auto · Gemini 4 Neon · high",
      ].join("\n");

      const h = harness(agyCommand, { label: "Antigravity", harness: "agy" });
      const [first] = await h.snap();
      expect(first?.kind).toBe("tool");
      if (first?.kind === "tool") {
        expect(first.title).toBe("Antigravity: Requesting permission for: gh auth switch --user evilgaoshu");
        expect(first.detail).toEqual({ type: "shell", command: "gh auth switch --user evilgaoshu" });
        expect(first.reason).not.toContain("Ran 11 commands");
        expect(first.reason).not.toContain("> 1. Yes, run command");
      }

      expect(await h.resolve(first!.id, "allow")).toMatchObject({ type: "resolved", outcome: { outcome: "approved" } });

      // TUI redraws away from the dialog while status is briefly still "blocked" -> must NOT emit a fallback card.
      h.state.screen = "Running gh auth switch --user evilgaoshu...\n⠋ working";
      expect(await h.snap()).toEqual([]);
      h.state.screen = "Switched active account for github.com to evilgaoshu";
      expect(await h.snap()).toEqual([]);

      // A genuinely NEW recognized dialog arriving while still "blocked" MUST still appear immediately.
      h.state.screen = [
        "Command",
        "────────────────────────────────────────",
        "Requesting permission for:",
        "  git push origin HEAD",
        "Run this command?",
        "> 1. Yes, run command",
        "  2. No, cancel",
      ].join("\n");
      const [second] = await h.snap();
      expect(second).toBeDefined();
      expect(second!.id).not.toBe(first!.id);
      expect(second!.kind === "tool" && second!.title).toBe("Antigravity: Requesting permission for: git push origin HEAD");

      // Once the second dialog is active, a transient unrecognized flicker keeps it stable rather than withdrawing it.
      h.state.screen = "⠋ redrawing";
      const [stillSecond] = await h.snap();
      expect(stillSecond?.id).toBe(second!.id);

      // Leaving blocked resets the episode so a future blocked episode's initial loading frame is shown again.
      h.state.status = "working";
      expect(await h.snap()).toEqual([]);
      h.state.status = "blocked";
      h.state.screen = "Loading next prompt…";
      const [freshFallback] = await h.snap();
      expect(freshFallback).toBeDefined();
      expect(freshFallback!.kind === "tool" && freshFallback!.title).toBe("Antigravity needs approval");
    });

    it("suppresses post-deny transitioning frames after a PR #39 double-null Deny until status leaves blocked", async () => {
      const h = harness("⠋ Loading frame 1", { label: "Antigravity", harness: "agy" });
      const [card] = await h.snap();
      h.state.screen = "⠙ Loading frame 2";
      expect(await h.resolve(card!.id, "deny")).toMatchObject({ type: "resolved", outcome: { outcome: "denied" } });

      // Redrawing screen while still blocked must not re-emit another fallback card.
      h.state.screen = "Cancelled in terminal";
      expect(await h.snap()).toEqual([]);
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

    it("classifies one-time vs persistent approvals and rejects filenames like run.log", () => {
      for (const ok of [
        "Yes",
        "Yes.",
        "Yes, proceed (y)",
        "Yes, just this once (y)",
        "Yes, and manually approve edits",
        "Allow once",
        "Allow",
        "Run once",
      ]) {
        expect(isOneTimeAllowOption(ok)).toBe(true);
      }
      for (const bad of [
        "Yes, and don't ask again for this command",
        "Yes, allow all edits during this session (shift+tab)",
        "Allow always",
        "Yes, I trust this folder",
        "Yes, trust this MCP server and its tools",
        "Yes, and bypass permissions",
        "Yes, and auto-accept edits",
        "Yes, allow Codex to work in this folder without asking for approval",
        "Yes, and allow this host for this conversation (a)",
        "No",
        "No, exit",
        "run.log",
        "run.sh",
        "ok.txt",
        "yes-man",
        null,
      ]) {
        expect(isOneTimeAllowOption(bad)).toBe(false);
      }
    });

    describe("adversarial multi-cursor fail-closed", () => {
      it("returns highlighted: null when command body contains '> run.log' alongside a real cursor", () => {
        const parsed = parseDialog(
          [
            "Would you like to run the following command?",
            "  $ ./deploy.sh \\",
            "  > run.log",
            "  1. Yes, proceed (y)",
            "› 2. Yes, and don't ask again for `./deploy.sh`",
            "  3. No",
          ].join("\n"),
          "Codex",
        );
        expect(parsed.highlighted).toBeNull();
      });

      it("returns highlighted: null when command body contains '> 2. Yes, and don't ask again' alongside a real cursor", () => {
        const parsed = parseDialog(
          [
            "Would you like to run the following command?",
            "  $ printf '%s\\n' \\",
            "  > 2. Yes, and don't ask again",
            "› 1. Yes, proceed (y)",
            "  2. No",
          ].join("\n"),
          "Codex",
        );
        expect(parsed.highlighted).toBeNull();
      });

      it("returns highlighted: null when a bare '>' line appears alongside a real cursor", () => {
        const parsed = parseDialog(
          [
            "Would you like to run the following command?",
            "  >",
            "› 1. Yes, proceed (y)",
            "  2. No",
          ].join("\n"),
          "Codex",
        );
        expect(parsed.highlighted).toBeNull();
      });

      it("keeps Antigravity bare '>' detection working when only one cursor line exists", () => {
        const parsed = parseDialog(
          [
            "Accessing workspace:",
            "/home/alice",
            "Do you trust the contents of this project?",
            "> Yes, I trust this folder",
            "  No, exit",
            "  ↑/↓ Navigate · enter Confirm",
          ].join("\n"),
          "Antigravity",
        );
        expect(parsed.highlighted).toBe("Yes, I trust this folder");
      });

      it("ignores '>' lines above the question line (Claude Code command above prompt)", () => {
        const oneTime = parseDialog(
          [
            "────────────────────────────",
            "Bash command",
            "  ./build.sh \\",
            "  > run.log",
            "  > 2. Yes, and don't ask again",
            "Do you want to proceed?",
            "❯ 1. Yes",
            "  2. No",
          ].join("\n"),
          "Claude Code",
        );
        expect(oneTime.highlighted).toBe("Yes");

        const persistent = parseDialog(
          [
            "────────────────────────────",
            "Bash command",
            "  ./build.sh \\",
            "  > run.log",
            "Do you want to proceed?",
            "  1. Yes",
            "❯ 2. Yes, and don't ask again",
            "  3. No",
          ].join("\n"),
          "Claude Code",
        );
        expect(persistent.highlighted).toBe("Yes, and don't ask again");
        expect(isOneTimeAllowOption(persistent.highlighted)).toBe(false);
      });
    });

    describe("question-line anchored preview", () => {
      it("anchors on titleIdx to preserve command/diff lines above even with >15 lines and a status footer below", () => {
        const diffLines = Array.from({ length: 18 }, (_, i) => `  ${i + 1} + change line ${i + 1}`);
        const statusFooter = Array.from({ length: 12 }, (_, i) => `status footer line ${i + 1}`);
        const screen = [
          "────────────────────────────",
          "Bash command",
          "  rm -rf ./dist && npm run deploy",
          ...diffLines,
          "Do you want to proceed?",
          "❯ 1. Yes",
          "  2. Yes, and don't ask again",
          "  3. No",
          "Esc to cancel · Tab to amend",
          "────────────────────────────",
          ...statusFooter,
        ].join("\n");

        const parsed = parseDialog(screen, "Claude Code");
        expect(parsed.preview.length).toBeLessThanOrEqual(1200);
        expect(parsed.preview).toContain("Bash command");
        expect(parsed.preview).toContain("rm -rf ./dist && npm run deploy");
        expect(parsed.preview).toContain("1 + change line 1");
        expect(parsed.preview).toContain("18 + change line 18");
        expect(parsed.preview).toContain("Do you want to proceed?");
        expect(parsed.preview).toContain("❯ 1. Yes");
        expect(parsed.preview).not.toContain("status footer line 1");
      });

      it("preserves Claude Code Edit diff inside nested box borders above the question line", () => {
        const screen = [
          "────────────────────────────────────",
          "Edit file",
          "╭──────────────────────────────────╮",
          "│ src/auth.ts                      │",
          "│  10 - const allow = false;       │",
          "│  11 + const allow = true;        │",
          "╰──────────────────────────────────╯",
          "Do you want to proceed?",
          "❯ 1. Yes",
          "  2. No",
        ].join("\n");

        const parsed = parseDialog(screen, "Claude Code");
        expect(parsed.preview).toContain("Edit file");
        expect(parsed.preview).toContain("src/auth.ts");
        expect(parsed.preview).toContain("10 - const allow = false;");
        expect(parsed.preview).toContain("11 + const allow = true;");
        expect(parsed.preview).toContain("Do you want to proceed?");
        expect(parsed.preview).toContain("❯ 1. Yes");
      });

      it("retains command context above the question even when an unbordered footer is very large", () => {
        const footer = Array.from({ length: 30 }, (_, i) => `footer status detail line ${i + 1} ${"x".repeat(40)}`);
        const screen = [
          "Bash command",
          "  curl -X DELETE https://api.example.com/prod",
          "Do you want to proceed?",
          "❯ 1. Yes",
          "  2. No",
          ...footer,
        ].join("\n");

        const parsed = parseDialog(screen, "Claude Code");
        expect(parsed.preview.length).toBeLessThanOrEqual(1200);
        expect(parsed.preview).toContain("Bash command");
        expect(parsed.preview).toContain("curl -X DELETE https://api.example.com/prod");
        expect(parsed.preview).toContain("Do you want to proceed?");
        expect(parsed.preview).toContain("❯ 1. Yes");
      });

      it("preserves the head of an oversized single-line command above the question within the char budget", () => {
        const longCmd = `  curl -X POST https://api.example.com/deploy --data '${"a".repeat(1500)}'`;
        const screen = [
          "Bash command",
          longCmd,
          "Do you want to proceed?",
          "❯ 1. Yes",
          "  2. No",
        ].join("\n");

        const parsed = parseDialog(screen, "Claude Code");
        expect(parsed.preview.length).toBeLessThanOrEqual(1200);
        expect(parsed.preview).toContain("curl -X POST https://api.example.com/deploy");
        expect(parsed.preview).toContain("Do you want to proceed?");
        expect(parsed.preview).toContain("❯ 1. Yes");
      });

      it("preserves an oversized single-line command even when a short description line sits between it and titleIdx", () => {
        const longCmd = `  curl -X POST https://api.example.com/prod/deploy --data '${"b".repeat(1500)}'`;
        const screen = [
          "────────────────────────────",
          "Bash command",
          longCmd,
          "  Deploy to production",
          "Do you want to proceed?",
          "❯ 1. Yes",
          "  2. No",
        ].join("\n");

        const parsed = parseDialog(screen, "Claude Code");
        expect(parsed.preview.length).toBeLessThanOrEqual(1200);
        expect(parsed.preview).toContain("curl -X POST https://api.example.com/prod/deploy");
        expect(parsed.preview).toContain("Deploy to production");
        expect(parsed.preview).toContain("Do you want to proceed?");
        expect(parsed.preview).toContain("❯ 1. Yes");
      });

      it("preserves question, command head, and options for an oversized Codex command below the question", () => {
        const longBody = Array.from({ length: 40 }, (_, i) => `  step_${i + 1} ${"z".repeat(45)}`);
        const screen = [
          "Would you like to run the following command?",
          "  $ rm -rf /srv/data && \\",
          ...longBody,
          "› 1. Yes, proceed (y)",
          "  2. No, and tell Codex what to do differently (esc)",
        ].join("\n");

        const parsed = parseDialog(screen, "Codex");
        expect(parsed.preview.length).toBeLessThanOrEqual(1200);
        expect(parsed.preview).toContain("Would you like to run the following command?");
        expect(parsed.preview).toContain("$ rm -rf /srv/data");
        expect(parsed.preview).toContain("› 1. Yes, proceed (y)");
      });

      it("caps multi-line context above titleIdx cleanly at MAX_DIALOG_CHARS while keeping nearest context and options", () => {
        const manyLines = Array.from({ length: 40 }, (_, i) => `  line_${String(i + 1).padStart(2, "0")}: ${"q".repeat(45)}`);
        const screen = [
          ...manyLines,
          "Do you want to proceed?",
          "❯ 1. Yes",
          "  2. No",
        ].join("\n");

        const parsed = parseDialog(screen, "Claude Code");
        expect(parsed.preview.length).toBeLessThanOrEqual(1200);
        expect(parsed.preview).toContain("line_40:");
        expect(parsed.preview).toContain("Do you want to proceed?");
        expect(parsed.preview).toContain("❯ 1. Yes");
      });

      it("stops at outer dialog divider in Antigravity Command prompt, strips footer/options from card context, formats title, and extracts shell detail", () => {
        const screen = [
          "Run git status",
          "Thought for 1m 10s",
          "Used 5 tools",
          "Ran 11 commands",
          "",
          "Command",
          "────────────────────────────────────────────────────────────────────────────────",
          "Reason: The command mutates persistent host configuration outside the workspace by switching the active GitHub CLI account in ~/.config/gh/hosts.yml.",
          "Requesting permission for:",
          "  gh auth switch --user evilgaoshu",
          "",
          "Run this command?",
          "> 1. Yes, run command",
          "  2. Yes, and always allow in this conversation for commands that start with 'gh'",
          "  3. Yes, and always allow for commands that start with 'gh' (Persist to settings.json)",
          "  4. No, cancel",
          "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command · ctrl+r Review",
          "esc to cancel                                          auto · Gemini 4 Neon · high",
        ].join("\n");

        const parsed = parseDialog(screen, "Antigravity", "agy");
        expect(parsed.title).toBe("Antigravity: Requesting permission for: gh auth switch --user evilgaoshu");
        expect(parsed.detail).toEqual({ type: "shell", command: "gh auth switch --user evilgaoshu" });
        expect(parsed.highlighted).toBe("Yes, run command");
        expect(parsed.options.map((opt) => [opt.index, opt.scope, opt.highlighted, opt.readOnly])).toEqual([
          [1, "once", true, false],
          [2, "session", false, true],
          [3, "persistent", false, true],
          [4, "deny", false, false],
        ]);

        // Prior terminal activity above the divider must not leak into preview or contextPreview.
        for (const leaked of ["Run git status", "Thought for 1m 10s", "Used 5 tools", "Ran 11 commands"]) {
          expect(parsed.preview).not.toContain(leaked);
          expect(parsed.contextPreview).not.toContain(leaked);
        }
        // Raw TUI footer and status bar noise must not appear in preview or contextPreview.
        for (const footer of ["↑/↓ Navigate", "tab Amend", "esc to cancel", "auto · Gemini 4 Neon · high"]) {
          expect(parsed.preview).not.toContain(footer);
          expect(parsed.contextPreview).not.toContain(footer);
        }
        // contextPreview keeps dialog context and omits raw option rows (rendered once via formatApprovalOptions).
        expect(parsed.contextPreview).toContain("Reason: The command mutates persistent host configuration");
        expect(parsed.contextPreview).toContain("Requesting permission for:");
        expect(parsed.contextPreview).toContain("gh auth switch --user evilgaoshu");
        expect(parsed.contextPreview).toContain("Run this command?");
        expect(parsed.contextPreview).not.toContain("> 1. Yes, run command");
        expect(parsed.contextPreview).not.toContain("2. Yes, and always allow");
        expect(parsed.contextPreview).not.toContain("4. No, cancel");

        // Key stays stable across cursor and footer/spinner redraws.
        const redrawn = screen
          .replace("> 1. Yes, run command", "  1. Yes, run command")
          .replace("  4. No, cancel", "> 4. No, cancel")
          .replace("auto · Gemini 4 Neon · high", "⠋ auto · Gemini 4 Neon · high");
        expect(parseDialog(redrawn, "Antigravity", "agy").key).toBe(parsed.key);
      });

      it("stops at outer divider above a nested Edit file box without leaking prior terminal history", () => {
        const screen = [
          "Thought for 14s",
          "Ran 3 commands",
          "────────────────────────────────────",
          "Edit file",
          "╭──────────────────────────────────╮",
          "│ src/auth.ts                      │",
          "│  10 - const allow = false;       │",
          "│  11 + const allow = true;        │",
          "╰──────────────────────────────────╯",
          "Do you want to proceed?",
          "❯ 1. Yes",
          "  2. No",
        ].join("\n");

        const parsed = parseDialog(screen, "Claude Code", "claude");
        expect(parsed.preview).not.toContain("Thought for 14s");
        expect(parsed.preview).not.toContain("Ran 3 commands");
        expect(parsed.preview).toContain("Edit file");
        expect(parsed.preview).toContain("src/auth.ts");
        expect(parsed.detail).toEqual({
          type: "plain_text",
          label: "Edit file",
          text: expect.stringContaining("src/auth.ts"),
        });
      });

      it("handles Requesting permission title edge cases and never labels non-command dialogs as shell", () => {
        // Long target after `Requesting permission for:` truncates cleanly with an ellipsis.
        const longTarget = `gh api /repos/org/repo/pulls/${"x".repeat(120)}`;
        const longParsed = parseDialog(
          ["Command", "────────────────", "Requesting permission for:", `  ${longTarget}`, "Run this command?", "> 1. Yes", "  2. No"].join("\n"),
          "Antigravity",
          "agy",
        );
        expect(longParsed.title.startsWith("Antigravity: Requesting permission for: gh api")).toBe(true);
        expect(longParsed.title.endsWith("…")).toBe(true);
        expect(longParsed.title.length).toBeLessThanOrEqual("Antigravity: ".length + 100);

        // Missing target line strips the dangling `for:` instead of leaving a trailing colon.
        const noTarget = parseDialog(
          ["Requesting permission for:", "Run this command?", "> 1. Yes", "  2. No"].join("\n"),
          "Antigravity",
          "agy",
        );
        expect(noTarget.title).toBe("Antigravity: Requesting permission");

        // Single-line `Requesting permission for: <cmd>` keeps the inline target intact.
        const inline = parseDialog(
          ["Command", "────────────────", "Requesting permission for: ls -la", "Run this command?", "> 1. Yes", "  2. No"].join("\n"),
          "Antigravity",
          "agy",
        );
        expect(inline.title).toBe("Antigravity: Requesting permission for: ls -la");
        expect(inline.detail).toEqual({ type: "shell", command: "ls -la" });

        // Non-command MCP Tool dialog must NOT be labeled as `shell` even if its Reason mentions "run this command".
        const mcpDialog = parseDialog(
          [
            "MCP Tool",
            "────────────────────────────────────────",
            "Reason: Checks whether CI can run this command safely.",
            "Requesting permission for:",
            "  github.create_pull_request",
            "Proceed?",
            "> 1. Yes, allow",
            "  2. No, cancel",
          ].join("\n"),
          "Antigravity",
          "agy",
        );
        expect(mcpDialog.title).toBe("Antigravity: Requesting permission for: github.create_pull_request");
        expect(mcpDialog.detail).toEqual({
          type: "plain_text",
          label: "MCP Tool",
          text: "github.create_pull_request",
        });

        // Also when `Allow ...?` is the matched prompt line under a non-command header.
        const mcpAllowDialog = parseDialog(
          [
            "MCP Tool",
            "────────────────────────────────────────",
            "Reason: Checks whether CI can run this command safely.",
            "  github.create_pull_request",
            "Allow this tool call?",
            "> 1. Yes, allow",
            "  2. No, cancel",
          ].join("\n"),
          "Antigravity",
          "agy",
        );
        expect(mcpAllowDialog.title).toBe("Antigravity: Allow this tool call?");
        expect(mcpAllowDialog.detail?.type).toBe("plain_text");

        // Unnumbered menu with cursor on option 2 still excludes option 1 from contextPreview AND key
        // (so moving the cursor never mutates dialog identity or triggers spurious card withdrawals).
        const trustCursorFirst = parseDialog(
          [
            "Accessing workspace:",
            "/tmp/pmx-workspace",
            "Do you trust the contents of this project?",
            "> Yes, I trust this folder",
            "  No, exit",
            "  ↑/↓ Navigate · enter Confirm",
          ].join("\n"),
          "Antigravity",
          "agy",
        );
        const trustCursorSecond = parseDialog(
          [
            "Accessing workspace:",
            "/tmp/pmx-workspace",
            "Do you trust the contents of this project?",
            "  Yes, I trust this folder",
            "> No, exit",
            "  ↑/↓ Navigate · enter Confirm",
          ].join("\n"),
          "Antigravity",
          "agy",
        );
        expect(trustCursorSecond.contextPreview).not.toContain("Yes, I trust this folder");
        expect(trustCursorSecond.contextPreview).not.toContain("No, exit");
        expect(trustCursorSecond.key).toBe(trustCursorFirst.key);
        expect(trustCursorSecond.detail).toEqual({
          type: "plain_text",
          label: "Workspace trust",
          text: "/tmp/pmx-workspace",
        });
      });
    });
  });

  it("formats backend-aware attach command in fallback blocked notice for herdr-core and tmux panes", async () => {
    const transcript = new FakeTranscript();
    transcript.set([{ id: "a1", kind: "assistant", text: "Hi" }]);
    const baseAdapter = makeFakeAdapter(transcript);
    const adapter = {
      ...baseAdapter,
      blockedHint: "Claude Code needs approval in the terminal — run: <attach command>",
    };
    const agent = makeAgent({ terminal_id: "hc:t6", pane_id: "hc:t6", agent_status: "blocked" });
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s-hc", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: { pane_id: "hc:t6", foreground_process_group_id: 77, tty: "/dev/pts/5", foreground_processes: [{ pid: 77, name: "fake" }] },
          };
        }
        return {};
      }),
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
