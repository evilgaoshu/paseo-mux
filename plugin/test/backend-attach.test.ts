import { describe, expect, it } from "vitest";
import { ATTACH_PLACEHOLDER, attachHint, fillAttachPlaceholder, readHint } from "../server/backend/attach.js";

const REX_BLOCK = "block:123e4567-e89b-12d3-a456-426614174000";

describe("attachHint", () => {
  it("builds one shell-safe command per backend", () => {
    expect(attachHint("hc:t6")).toBe("herdr-core attach t6");
    expect(attachHint("tmux:%3")).toBe("tmux attach-session -t '%3' \\; select-pane -t '%3'");
    expect(attachHint(`rex:${REX_BLOCK}`)).toBe(`rex --autostart=false block focus ${REX_BLOCK}`);
  });

  it("escapes tmux's command separator, so a pasted hint never runs select-pane as its own shell command", () => {
    const hint = attachHint("tmux:%3")!;
    expect(hint).not.toMatch(/(^|[^\\]);/);
  });

  it("offers nothing for an id no current backend owns, or a malformed one", () => {
    expect(attachHint("t-p1")).toBeNull();
    expect(attachHint("p1")).toBeNull();
    expect(attachHint("tmux:$(rm -rf ~)")).toBeNull();
    expect(attachHint("hc:../x")).toBeNull();
  });
});

describe("readHint", () => {
  it("prints the pane's screen with each backend's own CLI", () => {
    expect(readHint("hc:t6")).toBe("herdr-core read 't6'");
    expect(readHint("tmux:%3")).toBe("tmux capture-pane -p -t '%3'");
    expect(readHint(`rex:${REX_BLOCK}`)).toBe(`rex --autostart=false capture -b '${REX_BLOCK}'`);
    expect(readHint("p1")).toBeNull();
  });
});

describe("fillAttachPlaceholder", () => {
  const hint = `Claude Code needs approval in the terminal — run: ${ATTACH_PLACEHOLDER}`;
  it("fills in the pane's attach command", () => {
    expect(fillAttachPlaceholder(hint, "hc:t6")).toBe("Claude Code needs approval in the terminal — run: herdr-core attach t6");
  });
  it("drops the lead-in when there is no command", () => {
    expect(fillAttachPlaceholder(hint, "t-p1")).toBe("Claude Code needs approval in the terminal");
  });
  it("leaves a hint without the placeholder alone", () => {
    expect(fillAttachPlaceholder("Look at the terminal", "hc:t6")).toBe("Look at the terminal");
  });
});
