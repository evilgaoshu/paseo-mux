import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { detectPiScreenDraft } from "../server/harness/pi/screen-draft.js";
import { classifyTmuxScreenStatus, detectTmuxScreenStatus } from "../server/tmux/detect.js";

const PI_FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "tui", "pi");

function readPiFixture(name: string): string {
  return readFileSync(resolve(PI_FIXTURES_DIR, name), "utf8");
}

function lastLines(text: string, count: number): string {
  return text.split(/\r?\n/).slice(-count).join("\n");
}

describe("Pi working-screen detection (real Pi 1.8.0–1.10.0 fixtures)", () => {
  it("detects empty editor and working status on real Pi working captures (tmux ANSI and herdr-core plain)", () => {
    for (const file of ["working.screen.txt", "working-hc.screen.txt"] as const) {
      const raw = readPiFixture(file);
      const plain = stripAnsi(raw);

      expect(detectPiScreenDraft(raw), `${file} raw`).toBe("empty");
      expect(detectPiScreenDraft(plain), `${file} plain`).toBe("empty");
      expect(detectPiScreenDraft(lastLines(plain, 25)), `${file} last-25`).toBe("empty");

      expect(detectTmuxScreenStatus("pi", raw), `${file} tmux raw`).toBe("working");
      expect(classifyTmuxScreenStatus("pi", plain), `${file} tmux plain`).toEqual({
        status: "working",
        rule: "braille_spinner",
      });
    }
  });

  it("detects unsent draft and working status on real Pi working-draft captures (tmux ANSI and herdr-core plain)", () => {
    for (const file of ["working-draft.screen.txt", "working-draft-hc.screen.txt"] as const) {
      const raw = readPiFixture(file);
      const plain = stripAnsi(raw);

      expect(detectPiScreenDraft(raw), `${file} raw`).toBe("draft");
      expect(detectPiScreenDraft(plain), `${file} plain`).toBe("draft");
      expect(detectPiScreenDraft(lastLines(plain, 25)), `${file} last-25`).toBe("draft");

      expect(detectTmuxScreenStatus("pi", raw), `${file} tmux raw`).toBe("working");
      expect(classifyTmuxScreenStatus("pi", plain), `${file} tmux plain`).toEqual({
        status: "working",
        rule: "braille_spinner",
      });
    }
  });

  it("handles real Pi slash-* working, idle, draft, and selector-panel fixtures accurately", () => {
    // Unknown/argument slash commands that turned into live LLM turns render the working top border with an empty editor.
    for (const file of [
      "slash-clear-1.5s.screen.txt",
      "slash-help-1.5s.screen.txt",
      "slash-resume-arg-1.5s.screen.txt",
    ] as const) {
      const raw = readPiFixture(file);
      const plain = stripAnsi(raw);
      expect(detectPiScreenDraft(raw), `${file} draft raw`).toBe("empty");
      expect(detectPiScreenDraft(plain), `${file} draft plain`).toBe("empty");
      expect(detectTmuxScreenStatus("pi", plain), `${file} status`).toBe("working");
    }

    // Inline local output (/session) settles to idle with an empty editor.
    const sessionScreen = readPiFixture("slash-session-1.5s.screen.txt");
    expect(detectPiScreenDraft(sessionScreen)).toBe("empty");
    expect(detectPiScreenDraft(stripAnsi(sessionScreen))).toBe("empty");
    expect(detectTmuxScreenStatus("pi", stripAnsi(sessionScreen))).toBe("idle");

    // /model <arg> after 1 Enter leaves the command in the editor as an unsent draft while idle.
    const modelArgScreen = readPiFixture("slash-model-arg-1.5s.screen.txt");
    expect(detectPiScreenDraft(modelArgScreen)).toBe("draft");
    expect(detectPiScreenDraft(stripAnsi(modelArgScreen))).toBe("draft");
    expect(detectTmuxScreenStatus("pi", stripAnsi(modelArgScreen))).toBe("idle");

    // Open interactive selector panels (/model, /thinking) MUST NOT be mistaken for an editor draft or working state.
    for (const file of ["slash-model-1.5s.screen.txt", "slash-thinking-1.5s.screen.txt"] as const) {
      const raw = readPiFixture(file);
      const plain = stripAnsi(raw);
      expect(detectPiScreenDraft(raw), `${file} panel raw`).toBe("unknown");
      expect(detectPiScreenDraft(plain), `${file} panel plain`).toBe("unknown");
      expect(detectTmuxScreenStatus("pi", plain), `${file} status`).toBe("idle");
    }
  });

  it("preserves idle and trust-prompt classifications across static and interactive sequence fixtures", () => {
    for (const file of [
      "idle.screen.txt",
      "trust-prompt-allow.01-after-enter.screen.txt",
      "trust-prompt-deny.01-after-esc.screen.txt",
    ] as const) {
      const screen = readPiFixture(file);
      expect(detectPiScreenDraft(screen), `${file} draft`).toBe("empty");
      expect(detectTmuxScreenStatus("pi", screen), `${file} status`).toBe("idle");
    }

    for (const file of [
      "trust-prompt.screen.txt",
      "trust-prompt-allow.00-initial.screen.txt",
      "trust-prompt-deny.00-initial.screen.txt",
    ] as const) {
      const screen = readPiFixture(file);
      expect(detectPiScreenDraft(screen), `${file} dialog draft`).toBe("unknown");
      expect(detectTmuxScreenStatus("pi", screen), `${file} status`).toBe("blocked");
    }
  });

  it("supports Pi CustomEditor working-border variants (overflow, compact spinner, retry/compaction, autocomplete)", () => {
    const workingOverflowDraft = [
      "── ⠼ Working ──── ↑ 2 more ──────────────────────────────────────────────",
      "line 3 of queued steer",
      "──── ↓ 1 more ───────────────────────────────────────────────────────────",
      "/tmp/pmx-workspace (master)",
    ].join("\n");
    expect(detectPiScreenDraft(workingOverflowDraft)).toBe("draft");
    expect(detectTmuxScreenStatus("pi", workingOverflowDraft)).toBe("working");

    const workingSpinnerOverflow = [
      "── ⠹ ──── ↑ 3 more ────────────────────",
      "still typing",
      "───────────────────────────────────────",
      "/tmp/pmx-workspace",
    ].join("\n");
    expect(detectPiScreenDraft(workingSpinnerOverflow)).toBe("draft");
    expect(detectTmuxScreenStatus("pi", workingSpinnerOverflow)).toBe("working");

    const narrowWorkingEmpty = [
      "───⠋────────",
      "",
      "────────────",
      "/tmp/pmx",
    ].join("\n");
    expect(detectPiScreenDraft(narrowWorkingEmpty)).toBe("empty");
    expect(detectTmuxScreenStatus("pi", narrowWorkingEmpty)).toBe("working");

    const retryingBorder = [
      "── ⠇ Retrying (1/3) in 2s... (escape to cancel) ─────────────────────────",
      " ",
      "─────────────────────────────────────────────────────────────────────────",
      "/tmp/pmx-workspace",
    ].join("\n");
    expect(detectPiScreenDraft(retryingBorder)).toBe("empty");
    expect(detectTmuxScreenStatus("pi", retryingBorder)).toBe("working");

    const workingWithAutocomplete = [
      "── ⠴ Working ────────────────────────────────────────────────────────────",
      "/mo",
      "─────────────────────────────────────────────────────────────────────────",
      "  /model      Select model",
      "  /mode       Toggle mode",
      "  /more-a     a",
      "  /more-b     b",
      "  /more-c     c",
      "  /more-d     d",
      "  /more-e     e",
      "  /more-f     f",
      "  /more-g     g",
      "  /more-h     h",
      "/tmp/pmx-workspace",
      "$0.000 (sub) 0.1%/1.0M (auto)",
    ].join("\n");
    expect(detectPiScreenDraft(workingWithAutocomplete)).toBe("draft");
    expect(detectTmuxScreenStatus("pi", workingWithAutocomplete)).toBe("working");
  });

  it("stays fail-closed on unrecognisable, truncated, blank, shell, and scrollback-quoted screens", () => {
    expect(detectPiScreenDraft("")).toBe("unknown");
    expect(detectPiScreenDraft("   \n\n  ")).toBe("unknown");
    expect(detectPiScreenDraft("user@host:~/repo$ ls -la\nREADME.md\nuser@host:~/repo$ ")).toBe("unknown");
    expect(detectPiScreenDraft("> markdown blockquote")).toBe("unknown");

    // Truncated working screen missing its bottom border must NOT match an earlier scrollback rule.
    const truncatedWorking = [
      "─────────────────────────────────────────────────────────────────────────",
      "some assistant output above",
      "── ⠼ Working ────────────────────────────────────────────────────────────",
      "maybe partial line",
    ].join("\n");
    expect(detectPiScreenDraft(truncatedWorking)).toBe("unknown");

    // Inverted scroll markers are not a valid editor box.
    const invertedRules = [
      "──── ↓ 2 more ──────────────────────────",
      "text",
      "──── ↑ 2 more ──────────────────────────",
    ].join("\n");
    expect(detectPiScreenDraft(invertedRules)).toBe("unknown");

    // A quoted working border in scrollback above a complete idle Pi editor must stay idle & empty.
    const quotedWorkingInScrollback = [
      " Here is the fixture line you asked about:",
      "── ⠼ Working ────────────────────────────────────────────────────────────",
      "",
      "─────────────────────────────────────────────────────────────────────────",
      "",
      "─────────────────────────────────────────────────────────────────────────",
      "/tmp/pmx-workspace (master)",
      "$0.000 (sub) 0.1%/1.0M (auto)",
    ].join("\n");
    expect(detectPiScreenDraft(quotedWorkingInScrollback)).toBe("empty");
    expect(detectTmuxScreenStatus("pi", quotedWorkingInScrollback)).toBe("idle");

    // Pi's border-embedded spinner rule must not falsely mark other agents' screens as working.
    const nonPiBorderLine = [
      "── ⠼ Working ────────────────────────────────────────────────────────────",
      "─────────────────────────────────────────────────────────────────────────",
      "Done.",
    ].join("\n");
    expect(detectTmuxScreenStatus("claude", nonPiBorderLine)).toBe("idle");
    expect(detectTmuxScreenStatus("codex", nonPiBorderLine)).toBe("idle");
    expect(detectTmuxScreenStatus("agy", nonPiBorderLine)).toBe("idle");
  });
});
