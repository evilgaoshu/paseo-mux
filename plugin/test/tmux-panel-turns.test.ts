import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AgentStatus } from "../server/backend/protocol.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { TmuxStateTracker } from "../server/tmux/detect.js";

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
