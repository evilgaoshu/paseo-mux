import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { hashGuardedScreen } from "../server/backend/guarded-write.js";
import { checkReviewScreen, endsInIdleAgyComposer, isOnlyReviewBlocked } from "../server/backend/review-screen.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { mockBackendRequest } from "./fake-backend.js";
import { REAL_HERDR_CORE_CAPS } from "./support/backend-caps.js";
import { loadStaticTuiFixture } from "./support/tui-replay.js";

const manifest = JSON.parse(readFileSync(new URL("./fixtures/tui/manifest.json", import.meta.url), "utf8")) as {
  fixtures: { agent: string; scenario: string }[];
};
const agyScreen = (scenario: string): string => stripAnsi(loadStaticTuiFixture("agy", scenario).screen);
const REVIEW = { app: "antigravity", state: "blocked", kind: "permission", msg: "Approve plan" };

describe("artifact-review blocked report (#761)", () => {
  it("accepts only the review report, and only when nothing else is blocked", () => {
    expect(isOnlyReviewBlocked([REVIEW])).toBe(true);
    expect(isOnlyReviewBlocked([REVIEW, null, { app: "antigravity", state: "working" }])).toBe(true);
    for (const reports of [
      [],
      [null],
      [{ ...REVIEW, state: "working" }],
      [{ ...REVIEW, msg: "Approve Bash: touch P761.txt" }],
      [{ ...REVIEW, msg: null }],
      [{ ...REVIEW, kind: "question" }],
      [{ ...REVIEW, app: "claude" }],
      [REVIEW, { ...REVIEW, msg: "Approve Bash: ls" }],
    ]) {
      expect(isOnlyReviewBlocked(reports), JSON.stringify(reports)).toBe(false);
    }
  });

  it("proves the input box idle on real agy screens only where nothing else takes the keys", () => {
    // Every other captured agy screen: running turns, popups, shell mode, panels, approvals, questions, trust, login.
    const idle = new Set([
      "artifact-review-draft",
      "artifact-review-idle",
      "artifact-review-narrow",
      "draft-ansi",
      "idle-ansi",
      "idle-empty-ansi",
      "paste-badge-ansi",
      "scrolled-inline-ansi",
      "slash-cmd-args-ansi",
      "slash-model-gemini-4-neon-high-1.5s",
      "slash-status-1.5s",
      "slash-swarm-board-1.5s",
    ]);
    const scenarios = manifest.fixtures.filter((f) => f.agent === "agy").map((f) => f.scenario);
    for (const scenario of scenarios) {
      if (scenario.startsWith("mode-")) continue; // idle footers of every mode, checked below
      expect(endsInIdleAgyComposer(agyScreen(scenario)), scenario).toBe(idle.has(scenario));
    }
    const modes = scenarios.filter((s) => s.startsWith("mode-idle"));
    expect(modes.length).toBeGreaterThan(0);
    for (const scenario of modes) expect(endsInIdleAgyComposer(agyScreen(scenario)), scenario).toBe(true);
  });

  it("fails closed when the box or the row below it is not exactly the idle one", () => {
    const screen = agyScreen("artifact-review-idle").trimEnd();
    expect(endsInIdleAgyComposer(screen)).toBe(true);
    const rows = screen.split("\n");
    expect(rows.at(-3)).toMatch(/^>\s*$/);
    const withBox = (...box: string[]) => [...rows.slice(0, -4), ...box, ...rows.slice(-2)].join("\n");
    expect(endsInIdleAgyComposer(withBox(rows.at(-4)!, "> a draft", "  of two rows"))).toBe(true);
    const withFooter = (footer: string) => [...rows.slice(0, -1), footer].join("\n");
    expect(endsInIdleAgyComposer(withFooter("? for shortcuts"))).toBe(true);
    for (const broken of [
      "",
      `${screen}\nAllow this? [y/n]`,
      withFooter(""),
      withFooter("esc to cancel      accept-edits · Gemini Helium · low"),
      withFooter("  ↑/↓ navigate · enter select"),
      withFooter("  Approve · Reject"),
      // Only the shorter rule between two turns above the prompt: no input box of its own.
      withBox("─".repeat(60), ">"),
      // A dialog inside the rules.
      withBox(rows.at(-4)!, "> Yes", "No"),
    ]) {
      expect(endsInIdleAgyComposer(broken), JSON.stringify(broken.slice(-160))).toBe(false);
    }
  });

  it("looks twice, so a report that beats the repaint is not taken for a dialog", async () => {
    const reads = (...screens: (string | null)[]) => async () => screens.shift() ?? null;
    const idle = agyScreen("artifact-review-idle");
    const working = agyScreen("working");
    expect(await checkReviewScreen(reads(working, idle))).toBe("idle");
    expect(await checkReviewScreen(reads(null, idle))).toBe("idle");
    expect(await checkReviewScreen(reads(working, working))).toBe("unproven");
    expect(await checkReviewScreen(reads(working, null))).toBeNull();
  });
});

describe("sending to an Antigravity agent with an artifact to review on herdr-core (#761)", () => {
  const PANE = "hc:t7";

  async function send(options: { reviewPending: boolean; after?: string; text?: string }) {
    const calls: string[] = [];
    const before = agyScreen("artifact-review-idle");
    const typed = options.after ?? agyScreen("artifact-review-draft");
    let pasted = false;
    let submitted = false;
    const agent = {
      terminal_id: PANE,
      pane_id: PANE,
      agent: "agy",
      agent_status: "idle",
      workspace_id: "w",
      tab_id: "t",
      focused: false,
      interactive_ready: true,
      revision: 1,
      ...(options.reviewPending ? { review_pending: true } : {}),
    };
    const result = await agyAdapter.submitPrompt(
      { pid: 5252, ref: null, instanceId: "5252:start", paneId: PANE, terminalId: PANE, agentKind: "agy" },
      options.text ?? "explain the plan",
      {
        signal: new AbortController().signal,
        capabilities: () => REAL_HERDR_CORE_CAPS,
        promptSettleMs: 0,
        request: mockBackendRequest(async (method, params) => {
          calls.push(method);
          if (method === "agent.get") return { type: "agent_info", agent };
          if (method === "pane.process_info") {
            const process = { pid: 5252, name: "agy" };
            return {
              type: "pane_process_info",
              process_info: { pane_id: PANE, foreground_process_group_id: 5252, tty: null, foreground_processes: [process] },
            };
          }
          if (method === "pane.read") {
            return { type: "pane_read", read: { pane_id: PANE, text: pasted && !submitted ? typed : before } };
          }
          if (method === "pane.send_text") {
            expect(params).toMatchObject({ expected_pid: 5252 });
            pasted = true;
            return { type: "ok" };
          }
          if (method === "pane.guarded_send_keys") {
            expect(params).toMatchObject({ keys: ["enter"], expected_pid: 5252, expected_screen_hash: hashGuardedScreen(typed) });
            submitted = true;
            return { type: "ok", mode: "best-effort" };
          }
          if (method === "agent.prompt") return { type: "agent_prompted", agent };
          throw new Error(`unexpected call: ${method}`);
        }),
      },
    );
    return { result, calls };
  }

  it("types, verifies and presses a guarded Enter instead of agent.prompt, which herdr-core refuses", async () => {
    const { result, calls } = await send({ reviewPending: true });
    expect(result).toEqual({ type: "accepted" });
    expect(calls).not.toContain("agent.prompt");
    expect(calls.filter((m) => m === "pane.send_text" || m === "pane.guarded_send_keys")).toEqual([
      "pane.send_text",
      "pane.guarded_send_keys",
    ]);
  });

  it("presses no Enter when the /artifact panel opened meanwhile", async () => {
    const { result, calls } = await send({ reviewPending: true, after: agyScreen("artifact-review-panel") });
    expect(result).toMatchObject({ type: "written_not_submitted", reason: "terminal_panel_open" });
    expect(calls).not.toContain("pane.guarded_send_keys");
  });

  it("keeps agent.prompt for every other Antigravity message", async () => {
    const { result, calls } = await send({ reviewPending: false });
    expect(result).toEqual({ type: "accepted" });
    expect(calls).toContain("agent.prompt");
    expect(calls).not.toContain("pane.send_text");
  });
});
