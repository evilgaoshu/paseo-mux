import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { mockBackendRequest } from "./fake-backend.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tui", "claude");

const PICKER_FIXTURES = [
  "slash-resume-60x20",
  "slash-resume-120x40",
  "slash-resume-preview-80x24",
  "slash-resume-v2.1.332-78x24",
];

/** Capability sets as the backends declare them: tmux/Rex split-verify, herdr-core native delivery. */
const BACKENDS = [
  { name: "tmux/Rex", ansiScreenRead: true, requireRecognisedInputBox: false },
  { name: "herdr-core", ansiScreenRead: false, requireRecognisedInputBox: true },
] as const;

const fixture = async (name: string): Promise<string> =>
  stripAnsi(await readFile(path.join(FIXTURES_DIR, `${name}.screen.txt`), "utf8"));

/** `screen` with `inserted` rows placed before the first row matching `before`. */
function insertBefore(screen: string, before: RegExp, inserted: readonly string[]): string {
  const rows = screen.split("\n");
  const index = rows.findIndex((row) => before.test(row));
  expect(index).toBeGreaterThan(0);
  return [...rows.slice(0, index), ...inserted, ...rows.slice(index)].join("\n");
}

const isPanel = (screen: string): boolean => claudeAdapter.detectTerminalPanelMarker!(screen);

describe("Claude Code /resume picker", () => {
  for (const backend of BACKENDS) {
    it.each(PICKER_FIXTURES)(`${backend.name}: refuses a send over %s with zero writes`, async (name) => {
      const screen = await fixture(name);
      const writes: string[] = [];
      const ctx = {
        request: mockBackendRequest(async (method) => {
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: "p1", text: screen } };
          writes.push(method);
          throw new Error(`unexpected write method ${method}`);
        }),
        signal: new AbortController().signal,
        capabilities: () => ({
          closePane: true,
          processIdentity: { local: true, remote: false },
          terminalAttach: true,
          nativeInterrupt: false,
          liveSessionRef: false,
          guardedWrite: "best-effort" as const,
          ansiScreenRead: backend.ansiScreenRead,
          requireRecognisedInputBox: backend.requireRecognisedInputBox,
        }),
      };
      const target = { paneId: "p1", terminalId: "p1", pid: 4242, instanceId: "4242@1", ref: null };
      const refusal = { type: "rejected", reason: "terminal_panel_open" };

      expect(await claudeAdapter.checkPromptInput!(target, "please run the tests", ctx)).toMatchObject(refusal);
      expect(await claudeAdapter.submitPrompt(target, "please run the tests", ctx)).toMatchObject(refusal);
      expect(writes).toEqual([]);
    });
  }

  it("does not treat picker rows quoted above the composer or typed into it as an open panel", async () => {
    const idle = await fixture("idle");
    const composerTop = /^─{8,}/;
    const quoted = {
      "a finished reply": ["● The picker draws:", "", "  Resume session", "  ⌕ type to search"],
      "tool output": ["● Bash(cat notes.txt)", "  ⎿  Resume session (1 of 2)", "⌕ type to search"],
      "a submitted prompt": ["❯ why does it show", "  Resume session", "  ⌕ type to search"],
      "a search glyph starting a line": ["⌕ search results", "  ⌕ type to search"],
      "a quoted preview footer": ["  enter to resume · esc to go back"],
    };
    for (const [where, rows] of Object.entries(quoted)) {
      expect(isPanel(insertBefore(idle, composerTop, rows)), where).toBe(false);
    }

    const draft = idle.replace(/^❯.*$/m, "❯ explain these rows:\n  Resume session\n  ⌕ type to search");
    expect(draft).not.toBe(idle);
    expect(isPanel(draft), "composer draft").toBe(false);

    // A custom status line below the composer.
    expect(isPanel(`${idle}\n  ⌕ main`), "status line").toBe(false);
  });

  it("never reports an approval dialog that quotes the picker as a closable panel", async () => {
    const approval = await fixture("approval-bash");
    const screen = insertBefore(approval, /^ touch PASEO_TUI_FIXTURE\.txt/, [" Resume session", " ⌕ type to search"]);
    expect(isPanel(screen)).toBe(false);
  });
});
