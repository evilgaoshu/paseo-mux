import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AgentStatus } from "../server/backend/protocol.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { classifyTmuxScreenStatus, TmuxStateTracker } from "../server/tmux/detect.js";

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tui");
const read = async (name: string) => stripAnsi(await readFile(path.join(FIXTURES, `${name}.screen.txt`), "utf8"));

/** Feed one tracker the named real captures and return each sample's status. */
async function replay(kind: string, names: readonly string[]) {
  const tracker = new TmuxStateTracker();
  const statuses: AgentStatus[] = [];
  const completions: Array<number | null> = [];
  for (const name of names) {
    const { state } = tracker.observe("tmux:%1", kind, await read(name));
    statuses.push(state.status);
    completions.push(state.completionSeq);
  }
  return { statuses, completions };
}

describe("tmux slash panels and running turns (#534)", () => {
  it("keeps a Claude turn working under /config until the screen is quiet", async () => {
    const { statuses, completions } = await replay("claude", [
      "claude/working",
      "claude/slash-config-midturn-a-80x24",
      "claude/slash-config-midturn-b-80x24",
      "claude/slash-config-turn-ended-80x24",
      "claude/slash-config-turn-ended-80x24",
    ]);
    expect(statuses).toEqual(["working", "working", "working", "working", "idle"]);
    expect(completions.slice(0, 4)).toEqual([null, null, null, null]);
    expect(completions[4]).not.toBeNull();
  });

  it("keeps a Codex turn working under /status until the screen is quiet", async () => {
    const { statuses, completions } = await replay("codex", [
      "codex/working",
      "codex/slash-status-midturn-a-80x24",
      "codex/slash-status-midturn-b-80x24",
      "codex/slash-status-turn-ended-80x24",
      "codex/slash-status-turn-ended-80x24",
    ]);
    expect(statuses).toEqual(["working", "working", "working", "working", "idle"]);
    expect(completions.slice(0, 4)).toEqual([null, null, null, null]);
    expect(completions[4]).not.toBeNull();
  });

  it("does not claim idle from a panel whose outside changed after a first or quiet sample", async () => {
    // First sample after a plugin reload has no history; the second quiet sample is a pause in the reply.
    for (const [kind, before, after] of [
      ["claude", "claude/slash-config-midturn-a-80x24", "claude/slash-config-midturn-b-80x24"],
      ["codex", "codex/slash-status-midturn-a-80x24", "codex/slash-status-midturn-b-80x24"],
      ["codex", "codex/slash-diff-midturn-a", "codex/slash-diff-midturn-b"],
    ] as const) {
      expect((await replay(kind, [before, after])).statuses, before).toEqual(["idle", "working"]);
      expect((await replay(kind, [before, before, after])).statuses, before).toEqual(["idle", "idle", "working"]);
    }
  });

  it("keeps an idle pane idle while the change stays inside the panel", async () => {
    const claude = await replay("claude", [
      "claude/panel-composer-80x24",
      "claude/slash-config-idle-80x24",
      "claude/slash-config-idle-search-80x24",
    ]);
    expect(claude).toEqual({ statuses: ["idle", "idle", "idle"], completions: [null, null, null] });
    // Same columns left of the sidebar, another panel right of it.
    const codex = await replay("codex", ["codex/slash-diff-1.5s", "codex/slash-btw-1.5s"]);
    expect(codex).toEqual({ statuses: ["idle", "idle"], completions: [null, null] });
  });

  it("does not turn a working pane idle on a panel that is still changing", async () => {
    // Right after a prompt is sent nothing outside the panel has moved yet. `/model` pickers follow the same rule.
    for (const [kind, composer, panels] of [
      ["claude", "claude/panel-composer-80x24", ["claude/slash-config-idle-80x24", "claude/slash-config-idle-search-80x24"]],
      ["claude", "claude/idle", ["claude/slash-model"]],
      ["codex", "codex/idle", ["codex/slash-model"]],
    ] as const) {
      const tracker = new TmuxStateTracker();
      tracker.observe("tmux:%1", kind, await read(composer));
      tracker.markPromptSubmitted("tmux:%1");
      for (const panel of panels) {
        expect(tracker.observe("tmux:%1", kind, await read(panel)).state.status, panel).toBe("working");
      }
    }
  });

  it("sees a change after a live read toggled the panel", async () => {
    const tracker = new TmuxStateTracker();
    tracker.observe("tmux:%1", "codex", await read("codex/idle"));
    // Close panel's live `pane.read` sees a panel that opened after the last poll.
    tracker.observeVisiblePanel("tmux:%1", await read("codex/slash-status-turn-ended-80x24"));
    const { state } = tracker.observe("tmux:%1", "codex", await read("codex/slash-status-midturn-a-80x24"));
    expect(state.status).toBe("working");
  });
});

describe("tmux mid-turn slash popups and Codex /status tab switches (#565)", () => {
  it("keeps a Claude turn working across mid-turn slash popup samples until popup closes or turn goes quiet", async () => {
    const untilClosed = await replay("claude", [
      "claude/working",
      "claude/slash-popup-midturn-waiting-80x24",
      "claude/slash-popup-midturn-a-80x24",
      "claude/slash-popup-midturn-b-80x24",
      "claude/slash-popup-closed-postturn-80x24",
    ]);
    expect(untilClosed.statuses).toEqual(["working", "working", "working", "working", "idle"]);
    expect(untilClosed.completions.slice(0, 4)).toEqual([null, null, null, null]);
    expect(untilClosed.completions[4]).not.toBeNull();

    // If the turn really ends while the popup stays open, a quiet sample still reaches idle cleanly.
    const untilQuiet = await replay("claude", [
      "claude/working",
      "claude/slash-popup-midturn-a-80x24",
      "claude/slash-popup-midturn-b-80x24",
      "claude/slash-popup-midturn-b-80x24",
    ]);
    expect(untilQuiet.statuses).toEqual(["working", "working", "working", "idle"]);
    expect(untilQuiet.completions.slice(0, 3)).toEqual([null, null, null]);
    expect(untilQuiet.completions[3]).not.toBeNull();

    // Opening /config mid-turn (typing `/` then opening the panel) must not falsely complete in between.
    const toConfig = await replay("claude", [
      "claude/working",
      "claude/slash-popup-midturn-waiting-80x24",
      "claude/slash-config-midturn-a-80x24",
      "claude/slash-config-midturn-b-80x24",
      "claude/slash-config-turn-ended-80x24",
      "claude/slash-config-turn-ended-80x24",
    ]);
    expect(toConfig.statuses).toEqual(["working", "working", "working", "working", "working", "idle"]);
    expect(toConfig.completions.slice(0, 5)).toEqual([null, null, null, null, null]);
    expect(toConfig.completions[5]).not.toBeNull();
  });

  it("keeps an idle Claude pane idle while opening and filtering a slash popup, and detects outside streaming", async () => {
    const idlePopup = await replay("claude", [
      "claude/input-placeholder",
      "claude/input-slash-popup",
      "claude/input-slash-filtered",
      "claude/input-cmd-hint",
      "claude/input-mention-popup",
    ]);
    expect(idlePopup).toEqual({
      statuses: ["idle", "idle", "idle", "idle", "idle"],
      completions: [null, null, null, null, null],
    });

    const codexIdlePopup = await replay("codex", [
      "codex/input-placeholder",
      "codex/input-slash-popup",
      "codex/input-slash-filtered",
    ]);
    expect(codexIdlePopup).toEqual({ statuses: ["idle", "idle", "idle"], completions: [null, null, null] });

    // First sample after a reload with streaming above the popup still switches to working.
    const reloadStreaming = await replay("claude", [
      "claude/slash-popup-midturn-a-80x24",
      "claude/slash-popup-midturn-b-80x24",
    ]);
    expect(reloadStreaming.statuses).toEqual(["idle", "working"]);

    // Standalone changed popup screen fails closed to working unless proven inside an idle pane.
    const midturnPopup = await read("claude/slash-popup-midturn-a-80x24");
    expect(classifyTmuxScreenStatus("claude", midturnPopup, { changedSinceLastSample: true })).toEqual({
      status: "working",
      rule: "screen_changed",
    });

    // After Esc closes a `/` popup leaving `❯ /foo` in the composer and restoring `◐ medium · /effort` above
    // the top rule, indented two-column transcript lines directly above the effort badge must not match as a popup.
    const closedPopupWithTwoColAbove = [
      "  default   Use the default model",
      "  sonnet    Use Sonnet",
      "                                                            ◐ medium · /effort",
      "─".repeat(80),
      "❯ /foo",
      "─".repeat(80),
      "  ⏸ manual mode on",
    ].join("\n");
    expect(classifyTmuxScreenStatus("claude", closedPopupWithTwoColAbove, { changedSinceLastSample: true })).toEqual({
      status: "idle",
      rule: "idle_prompt",
    });
  });

  it("keeps Codex and agy turns working when a slash popup pushes the spinner past bottom 12 lines", async () => {
    const codexStreaming = await replay("codex", [
      "codex/working",
      "codex/slash-popup-midturn-waiting-80x24",
      "codex/slash-popup-midturn-waiting-80x24",
      "codex/slash-popup-midturn-a-80x24",
      "codex/slash-popup-midturn-b-80x24",
      "codex/slash-popup-midturn-b-80x24",
    ]);
    expect(codexStreaming.statuses).toEqual(["working", "working", "working", "working", "working", "idle"]);
    expect(codexStreaming.completions.slice(0, 5)).toEqual([null, null, null, null, null]);
    expect(codexStreaming.completions[5]).not.toBeNull();

    // Real Codex waiting capture puts `• Working (2s • esc to interrupt)` at line -14 above the `/` popup.
    const codexWaitingWithPopup = await read("codex/slash-popup-midturn-waiting-80x24");
    expect(classifyTmuxScreenStatus("codex", codexWaitingWithPopup)).toEqual({
      status: "working",
      rule: "working_indicator",
    });

    // Real agy below-composer `/` popup triggers `isAgyComposerEscHint` and pushes `⡿ Generating...` past line -12.
    const agyPopup = await read("agy/slash-popup-ansi");
    const agyWorkingWithPopup = agyPopup.replace(
      "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
      "⡿   Generating...\n└ Tip: View and review artifacts with /artifact.\n────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
    );
    expect(classifyTmuxScreenStatus("agy", agyWorkingWithPopup)).toEqual({
      status: "working",
      rule: "braille_spinner",
    });
  });

  it("does not hold an idle Codex or agy pane as working for spinner text quoted above the bottom 12 lines", () => {
    const filler = Array.from({ length: 15 }, (_, i) => `  reply line ${i + 1}`);
    const codex = ["• Working (5s • esc to interrupt)", ...filler, "› "].join("\n");
    const agy = ["⡿ Generating...", ...filler, "> "].join("\n");
    expect(classifyTmuxScreenStatus("codex", codex).status).toBe("idle");
    expect(classifyTmuxScreenStatus("agy", agy).status).toBe("idle");
  });

  it("keeps an idle Codex /status pane idle across tab switches via positive recognition while failing closed otherwise", async () => {
    const idleTabs = await replay("codex", [
      "codex/panel-composer-80x24",
      "codex/slash-status-idle-overview-80x24",
      "codex/slash-status-idle-config-80x24",
      "codex/slash-status-idle-session-80x24",
      "codex/slash-status-idle-overview-80x24",
    ]);
    expect(idleTabs).toEqual({
      statuses: ["idle", "idle", "idle", "idle", "idle"],
      completions: [null, null, null, null, null],
    });

    // A stray horizontal rule in scrollback above Codex /status must not hide streaming below that rule.
    const tracker = new TmuxStateTracker();
    const midA = `────────────────────────\n${await read("codex/slash-status-midturn-a-80x24")}`;
    const midB = `────────────────────────\n${await read("codex/slash-status-midturn-b-80x24")}`;
    expect(tracker.observe("tmux:%1", "codex", midA).state.status).toBe("idle");
    expect(tracker.observe("tmux:%1", "codex", midB).state.status).toBe("working");

    // Without non-empty context above `>_ Session status`, panel change fails closed to working.
    const noContextTracker = new TmuxStateTracker();
    const overview = await read("codex/slash-status-idle-overview-80x24");
    const config = await read("codex/slash-status-idle-config-80x24");
    const stripAbove = (s: string) => s.slice(s.indexOf("  >_ Session status"));
    expect(noContextTracker.observe("tmux:%1", "codex", stripAbove(overview)).state.status).toBe("idle");
    expect(noContextTracker.observe("tmux:%1", "codex", stripAbove(config)).state.status).toBe("working");
  });
});

describe("Codex /status over a full viewport (#603)", () => {
  const SEQ = "codex/slash-status-full-viewport-80x24";
  const COMPOSER = `${SEQ}.00-initial`;
  const SLASH_POPUP = `${SEQ}.01-after-type-slash`;
  const STATUS_POPUP = `${SEQ}.02-after-type-status`;
  const TABS = [`${SEQ}.03-after-enter`, `${SEQ}.04-after-right`, `${SEQ}.05-after-right-2`, `${SEQ}.06-after-left`];

  const RULE = "─".repeat(80);
  const composer = (...history: string[]) =>
    [...history, "", RULE, "› Ask Codex to do anything", RULE, "  gpt-fixture default · /tmp/x", "  ← for agents · ? for shortcuts"].join("\n");
  const popup = (...history: string[]) =>
    [...history, "› /status      show current session configuration and token usage", RULE, "› /status", RULE, "  gpt-fixture default"].join("\n");
  const status = (...history: string[]) =>
    [
      ...history,
      "",
      "",
      "  >_ Session status                                                   v0.180.0",
      "",
      "   Overview   Configuration   Session",
      "",
      "  Model:               gpt-fixture",
      "",
      "  ←/→ tabs · ↑/↓/j/k select · c copy all · esc close",
    ].join("\n");
  const observeAll = (screens: readonly string[]) => {
    const tracker = new TmuxStateTracker();
    const states = screens.map((screen) => tracker.observe("tmux:%1", "codex", screen).state);
    return { statuses: states.map((state) => state.status), completion: states.at(-1)!.completionSeq };
  };

  it("stays idle whichever steps of opening /status and switching its tabs a poll samples", async () => {
    for (const opening of [[], [SLASH_POPUP], [STATUS_POPUP], [SLASH_POPUP, STATUS_POPUP], [SLASH_POPUP, SLASH_POPUP, STATUS_POPUP]]) {
      const names = [COMPOSER, ...opening, ...TABS];
      const { statuses, completions } = await replay("codex", names);
      expect(statuses, names.join(" ")).toEqual(names.map(() => "idle"));
      expect(completions, names.join(" ")).toEqual(names.map(() => null));
    }
  });

  it("accepts a prompt that gets pinned as it scrolls off, also when the pin cuts a wrapped prompt", () => {
    const reply = ["", "• reply 1", "  reply 2", "  reply 3"];
    const before = composer("› first", "• old reply", "", "› second question", ...reply);
    expect(observeAll([before, status("› second question", ...reply.slice(2))])).toEqual({ statuses: ["idle", "idle"], completion: null });

    const wrapped = composer("› please word word", "  word end", ...reply);
    expect(observeAll([wrapped, status("› please word word wo…", ...reply.slice(2))]).statuses).toEqual(["idle", "idle"]);
    expect(observeAll([wrapped, status("› please word word xx…", ...reply.slice(2))]).statuses).toEqual(["idle", "working"]);
  });

  it("still reports working when a row above the panel is new or the pinned row is not the prompt of those rows", () => {
    const before = composer("› first", "• old reply", "", "› second", "", "• reply 1", "  reply 2", "  reply 3");
    for (const above of [
      ["› second", "  reply 2", "  reply 3", "  reply 4"],
      ["› second", "  reply 3", "  reply 2"],
      ["› first", "  reply 2", "  reply 3"],
      ["› third", "  reply 2", "  reply 3"],
      ["• reply 1", "  reply 3"],
      ["› second", "", "• Working (1s • esc to interrupt)"],
      // Only the pin is left, so nothing shows whether the reply below it moved.
      ["› secon…"],
    ]) {
      expect(observeAll([before, status(...above)]).statuses, above.join("|")).toEqual(["idle", "working"]);
    }
  });

  it("still reports working when a reply streams on under the pinned prompt", async () => {
    const { statuses } = await replay("codex", [TABS[0]!, "codex/slash-status-midturn-a-80x24", "codex/slash-status-midturn-b-80x24"]);
    expect(statuses).toEqual(["idle", "working", "working"]);

    // The prompt was sent from the composer: the panel over its first rows is a running turn.
    const tracker = new TmuxStateTracker();
    tracker.observe("tmux:%1", "codex", await read(COMPOSER));
    tracker.markPromptSubmitted("tmux:%1");
    const { state } = tracker.observe("tmux:%1", "codex", await read(TABS[0]!));
    expect(state).toMatchObject({ status: "working", completionSeq: null });
  });

  it("uses the screen behind a popup only for rows it really showed, and only while that popup stays open", () => {
    const shown = ["› ask", "  line 1", "  line 2", "  line 3"];
    const covered = popup(...shown.slice(0, 2));
    expect(observeAll([composer(...shown), covered, popup(...shown)]).statuses).toEqual(["idle", "idle", "idle"]);
    expect(observeAll([composer(...shown), covered, popup(...shown, "  line 4")]).statuses).toEqual(["idle", "idle", "working"]);
    expect(observeAll([composer(...shown), covered, status(...shown, "  line 4")]).statuses).toEqual(["idle", "idle", "working"]);
    // No sample before the popup: the uncovered rows may be new.
    expect(observeAll([covered, popup(...shown)]).statuses).toEqual(["idle", "working"]);
    // The popup closed in between, so the older screen says nothing about this one.
    expect(observeAll([composer(...shown), covered, composer("› ask", "  line 1"), status(...shown)]).statuses.at(-1)).toBe("working");
  });
});

describe("tmux status while capture-pane fails", () => {
  it("keeps the last status, so an unreadable screen never ends a turn", async () => {
    for (const name of ["claude/working", "claude/approval-bash"]) {
      const tracker = new TmuxStateTracker();
      const before = tracker.observe("tmux:%1", "claude", await read(name)).state;
      expect(["working", "blocked"], name).toContain(before.status);
      const after = tracker.observe("tmux:%1", "claude", null).state;
      expect(after, name).toMatchObject({
        status: before.status,
        stateChangeSeq: before.stateChangeSeq,
        completionSeq: before.completionSeq,
      });
    }
  });

  it("keeps a just-submitted prompt working until the screen can be read again", async () => {
    const tracker = new TmuxStateTracker();
    const idle = tracker.observe("tmux:%1", "claude", "\u276f \n? for shortcuts\n").state;
    expect(idle.status).toBe("idle");
    tracker.markPromptSubmitted("tmux:%1");
    const after = tracker.observe("tmux:%1", "claude", null).state;
    expect(after).toMatchObject({ status: "working", completionSeq: null });
  });
});

describe("Claude /config over a full viewport (#603)", () => {
  const SEQ = "claude/slash-config-full-viewport-80x24";
  const COMPOSER = `${SEQ}.00-initial`;
  const SLASH_POPUP = `${SEQ}.01-after-type-slash`;
  const CONFIG_POPUP = `${SEQ}.02-after-type-config`;
  const PANEL = `${SEQ}.03-after-enter`;

  const statusesOf = (screens: readonly string[], before?: (tracker: TmuxStateTracker, index: number) => void) => {
    const tracker = new TmuxStateTracker();
    return screens.map((screen, index) => {
      before?.(tracker, index);
      return tracker.observe("tmux:%1", "claude", screen).state.status;
    });
  };
  /** The captured screens, and the captured panel under other rows than the ones it really had above it. */
  const screens = async () => {
    const [composer, slash, config, panel] = await Promise.all([COMPOSER, SLASH_POPUP, CONFIG_POPUP, PANEL].map(read));
    const rows = panel!.split("\n");
    const rule = rows.findIndex((row) => row.startsWith("▔"));
    const panelUnder = (...above: string[]) => [...above, ...rows.slice(rule)].join("\n");
    return { composer: composer!, slash: slash!, config: config!, panel: panel!, above: rows.slice(0, rule), panelUnder };
  };

  it("stays idle whichever steps of opening /config through the slash popup a poll samples", async () => {
    for (const opening of [[], [SLASH_POPUP], [CONFIG_POPUP], [SLASH_POPUP, CONFIG_POPUP], [SLASH_POPUP, SLASH_POPUP, CONFIG_POPUP]]) {
      const names = [COMPOSER, ...opening, PANEL, PANEL];
      const { statuses, completions } = await replay("claude", names);
      expect(statuses, names.join(" ")).toEqual(names.map(() => "idle"));
      expect(completions, names.join(" ")).toEqual(names.map(() => null));
    }
  });

  it("stays idle when the popup shrinks and shows rows it covered", async () => {
    const { statuses, completions } = await replay("claude", [COMPOSER, CONFIG_POPUP, SLASH_POPUP]);
    expect(statuses).toEqual(["idle", "idle", "idle"]);
    expect(completions).toEqual([null, null, null]);
  });

  it("reports working for rows that no earlier idle screen showed, in that order", async () => {
    const { composer, slash, above, panelUnder } = await screens();
    expect(statusesOf([composer, slash, panelUnder(...above)])).toEqual(["idle", "idle", "idle"]);
    for (const rows of [
      ["  a new reply line", ...above],
      [...above, "  a new reply line"],
      ["  Line 30 of the reply.", "", "  Line 29 of the reply.", ...above],
      // Nothing above the panel to compare: that is no proof of anything.
      ["", ""],
    ]) {
      expect(statusesOf([composer, slash, panelUnder(...rows)]), rows.join("|")).toEqual(["idle", "idle", "working"]);
    }
  });

  it("reports working for output that arrives behind the open popup", async () => {
    const { composer, slash } = await screens();
    const streamed = slash.replace("  Line 29 of the reply.", "  a new reply line");
    expect(statusesOf([composer, slash, streamed])).toEqual(["idle", "idle", "working"]);
  });

  it("needs an idle screen from before the popup, and never turns a working pane idle", async () => {
    const { composer, slash, panel } = await screens();
    expect(statusesOf([slash, panel])).toEqual(["idle", "working"]);
    const submitted = statusesOf([composer, slash, panel], (tracker, index) => {
      if (index === 1) tracker.markPromptSubmitted("tmux:%1");
    });
    expect(submitted).toEqual(["idle", "working", "working"]);
  });
});
