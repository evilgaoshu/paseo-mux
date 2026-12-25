import { beforeEach, describe, expect, it, vi } from "vitest";
import { openMuxTerminal, resetOpenedTerminals } from "../client/actions.js";

/** A Paseo whose workspace lists the terminals it created, like the daemon does until a terminal's process exits. */
function fakePaseo() {
  const terminals: Array<{ id: string; name: string }> = [];
  let seq = 0;
  const create = vi.fn(async (input: { name: string }) => {
    const id = `term-${++seq}`;
    terminals.push({ id, name: input.name });
    return { id };
  });
  const list = vi.fn(async () => ({ entries: terminals.map((t) => ({ ...t, workspaceId: "ws-1", cwd: "/repo" })), requestId: "r" }));
  const paseo = { workspaces: { open: async () => ({ id: "ws-1", terminals: { create, list } }) } } as never;
  return { paseo, create, list, terminals };
}

const target = { cwd: "/repo", attach: null, name: "herdr-core: claude", terminalId: "hc:t1" };
const tmuxTarget = { cwd: "/repo", attach: null, name: "tmux: claude", terminalId: "tmux:%1", workspaceId: "tmux:ws:$0" };

describe("openMuxTerminal reuse (#505 item 5)", () => {
  beforeEach(() => resetOpenedTerminals());

  it("never reuses a tmux terminal: A, B, A on one session attaches (and selects pane A) again", async () => {
    const { paseo, create } = fakePaseo();
    const a1 = await openMuxTerminal(paseo, tmuxTarget);
    await openMuxTerminal(paseo, { ...tmuxTarget, terminalId: "tmux:%2" });
    const a2 = await openMuxTerminal(paseo, tmuxTarget);
    // The session's current pane is shared by all its clients; A's first terminal now shows B.
    expect(create).toHaveBeenCalledTimes(3);
    expect(a2.terminalId).not.toBe(a1.terminalId);
    expect(create).toHaveBeenLastCalledWith({
      name: "tmux: claude",
      command: "tmux",
      args: ["-u", "attach-session", "-t", "$0", ";", "select-pane", "-t", "%1"],
    });
  });

  it("pressing Terminal twice on one herdr-core pane opens one Paseo terminal and returns the same id", async () => {
    const { paseo, create } = fakePaseo();
    const first = await openMuxTerminal(paseo, target);
    const second = await openMuxTerminal(paseo, target);
    expect(create).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(first.terminalId).toBe("term-1");
  });

  it("keeps panes apart even when their tab names match, and re-attaches after the terminal is gone", async () => {
    const { paseo, create, terminals } = fakePaseo();
    const a = await openMuxTerminal(paseo, target);
    const b = await openMuxTerminal(paseo, { ...target, terminalId: "hc:t2" });
    expect(b.terminalId).not.toBe(a.terminalId);
    expect(create).toHaveBeenCalledTimes(2);

    terminals.splice(0, terminals.length); // the attach process ended; Paseo no longer lists it
    const again = await openMuxTerminal(paseo, target);
    expect(again.terminalId).toBe("term-3");
    expect(create).toHaveBeenCalledTimes(3);
  });

  it("creates a fresh terminal when the pane's attach command changed or the listing fails", async () => {
    const { paseo, create, list } = fakePaseo();
    await openMuxTerminal(paseo, target);
    await openMuxTerminal(paseo, { ...target, attach: { command: "herdr-core", args: ["attach", "other"] } });
    expect(create).toHaveBeenCalledTimes(2);

    list.mockRejectedValueOnce(new Error("daemon busy"));
    await openMuxTerminal(paseo, { ...target, attach: { command: "herdr-core", args: ["attach", "other"] } });
    expect(create).toHaveBeenCalledTimes(3);
  });
});
