import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { genericAdapter } from "../server/harness/generic/adapter.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import type { HarnessAdapter, TerminalOverlayState } from "../server/harness/types.js";
import { mockBackendRequest } from "./fake-backend.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tui");

type AgentId = "claude" | "codex" | "agy" | "pi";

const ADAPTERS: Record<AgentId, HarnessAdapter> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  agy: agyAdapter,
  pi: piAdapter,
};

interface ManifestFixture {
  agent: AgentId;
  scenario: string;
  screenFile: string;
  metaFile: string;
}

interface ManifestSequence {
  agent: AgentId;
  scenario: string;
  metaFile: string;
}

interface SequenceMeta {
  steps: Array<{ name: string; screenFile: string }>;
}

interface FixtureManifest {
  fixtures: ManifestFixture[];
  sequences?: ManifestSequence[];
}

/** Real slash-panel fixtures where an interactive panel/modal/sidebar/editor stays open (`observed.json` `overlay_left_open: true`). */
const SLASH_PANEL_FIXTURES: Record<AgentId, ReadonlySet<string>> = {
  claude: new Set([
    "slash-cost-5.0s",
    "slash-diff-5.0s",
    "slash-export-5.0s",
    "slash-fast-5.0s",
    "slash-keybindings-5.0s",
  ]),
  codex: new Set([
    "slash-btw-1.5s",
    "slash-diff-1.5s",
    "slash-new-1.5s",
    "slash-status-1.5s",
  ]),
  agy: new Set([
    "slash-effort-1.5s",
    "slash-keybindings-1.5s",
    "slash-model-1.5s",
    "slash-usage-1.5s",
  ]),
  pi: new Set([
    "slash-model-1.5s",
    "slash-thinking-1.5s",
  ]),
};

/** External full-screen editors (`vi`) that carry no agent panel chrome and are detected via `!boxRecognised`. */
const EXTERNAL_EDITOR_FIXTURES: ReadonlySet<string> = new Set([
  "claude/slash-keybindings-5.0s",
  "agy/slash-keybindings-1.5s",
]);

/** Sequence steps where Codex's `/new` worktree picker panel is open. */
const CODEX_OPEN_PICKER_STEPS: ReadonlySet<string> = new Set([
  "codex/new-worktree-picker-keep.02-after-enter.screen.txt",
  "codex/new-worktree-picker-nav-back.02-after-enter.screen.txt",
  "codex/new-worktree-picker-nav-back.03-after-down.screen.txt",
]);

async function loadManifest(): Promise<FixtureManifest> {
  const raw = await readFile(path.join(FIXTURES_DIR, "manifest.json"), "utf8");
  return JSON.parse(raw) as FixtureManifest;
}

async function readFixtureScreen(relPath: string): Promise<string> {
  return readFile(path.join(FIXTURES_DIR, relPath), "utf8");
}

async function inspectOverlayOnScreen(
  adapter: HarnessAdapter,
  screen: string,
): Promise<TerminalOverlayState> {
  const ac = new AbortController();
  return adapter.inspectTerminalOverlay!(
    { paneId: "pane-1", terminalId: "term-1" },
    {
      request: mockBackendRequest(async (method) => {
        expect(method).toBe("pane.read");
        return { type: "pane_read", read: { pane_id: "pane-1", text: screen } };
      }),
      signal: ac.signal,
    },
  );
}

describe("per-agent panel markers (real #417 fixtures)", () => {
  it("kit/panel-markers.ts stays 100% agent-neutral with zero harness names anywhere in source", async () => {
    const kitPath = fileURLToPath(new URL("../server/harness/kit/panel-markers.ts", import.meta.url));
    const source = await readFile(kitPath, "utf8");
    const forbidden = /(?:^|[^a-z0-9])(?:pi|agy)(?:$|[^a-z0-9])|claude|codex|antigravity/i;
    expect(source).not.toMatch(forbidden);
  });

  it("exposes detectTerminalPanelMarker on all 4 dedicated adapters and leaves generic without markers", () => {
    for (const agent of ["claude", "codex", "agy", "pi"] as const) {
      expect(typeof ADAPTERS[agent].detectTerminalPanelMarker, `${agent} detectTerminalPanelMarker`).toBe("function");
    }
    expect(genericAdapter.detectTerminalPanelMarker).toBeUndefined();
  });

  it("detectTerminalPanelMarker has zero false positives on all non-panel fixtures, approvals, trust prompts, popups, and adversarial prose", async () => {
    const manifest = await loadManifest();

    for (const entry of manifest.fixtures) {
      const adapter = ADAPTERS[entry.agent];
      const screen = await readFixtureScreen(entry.screenFile);
      const plain = stripAnsi(screen);
      const isSlashPanel = SLASH_PANEL_FIXTURES[entry.agent].has(entry.scenario);
      const isExternalEditor = EXTERNAL_EDITOR_FIXTURES.has(`${entry.agent}/${entry.scenario}`);

      if (isSlashPanel && !isExternalEditor) {
        expect(adapter.detectTerminalPanelMarker!(screen), `${entry.screenFile} (raw)`).toBe(true);
        expect(adapter.detectTerminalPanelMarker!(plain), `${entry.screenFile} (plain)`).toBe(true);
      } else {
        // Covers every working*, idle*, draft*, approval*, trust-prompt*, login-prompt,
        // slash-popup*, slash-filtered*, slash-bare*, slash-cmd-args*, mention-popup*,
        // bash-mode*, input-*, non-panel slash-*, and external vi editor fixture.
        expect(adapter.detectTerminalPanelMarker!(screen), `${entry.screenFile} (raw)`).toBe(false);
        expect(adapter.detectTerminalPanelMarker!(plain), `${entry.screenFile} (plain)`).toBe(false);
      }
    }

    for (const seq of manifest.sequences ?? []) {
      const adapter = ADAPTERS[seq.agent];
      const meta = JSON.parse(await readFile(path.join(FIXTURES_DIR, seq.metaFile), "utf8")) as SequenceMeta;
      for (const step of meta.steps) {
        const screen = await readFixtureScreen(step.screenFile);
        const plain = stripAnsi(screen);
        const expected = CODEX_OPEN_PICKER_STEPS.has(step.screenFile);
        expect(adapter.detectTerminalPanelMarker!(screen), `${step.screenFile} (raw)`).toBe(expected);
        expect(adapter.detectTerminalPanelMarker!(plain), `${step.screenFile} (plain)`).toBe(expected);
      }
    }

    const adversarialProse = [
      "The user can press esc to close the dialog in vim.",
      "Use enter select · esc back in your TUI docs.",
      "Note: esc to cancel stops the current request.",
      "Run Keyboard: foo bar in docs.",
      "Press escape/ctrl+c to cancel when running scripts.",
      "Trust project folder?\n↑↓ navigate  enter select  escape/ctrl+c cancel",
      "Do you want to allow this command?\nEnter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel",
    ];
    for (const agent of ["claude", "codex", "agy", "pi"] as const) {
      for (const prose of adversarialProse) {
        expect(ADAPTERS[agent].detectTerminalPanelMarker!(prose), `${agent} prose: ${prose}`).toBe(false);
      }
    }
  });

  it("inspectTerminalOverlay returns open on all 15 slash panel fixtures and Codex open picker steps (both raw ANSI and plain text)", async () => {
    const manifest = await loadManifest();
    let checkedSlashPanels = 0;

    for (const entry of manifest.fixtures) {
      if (!SLASH_PANEL_FIXTURES[entry.agent].has(entry.scenario)) continue;
      checkedSlashPanels++;
      const adapter = ADAPTERS[entry.agent];
      const screen = await readFixtureScreen(entry.screenFile);
      expect(await inspectOverlayOnScreen(adapter, screen), `${entry.screenFile} (raw)`).toBe("open");
      expect(await inspectOverlayOnScreen(adapter, stripAnsi(screen)), `${entry.screenFile} (plain)`).toBe("open");
    }
    expect(checkedSlashPanels).toBe(15);

    for (const stepFile of CODEX_OPEN_PICKER_STEPS) {
      const screen = await readFixtureScreen(stepFile);
      expect(await inspectOverlayOnScreen(codexAdapter, screen), `${stepFile} (raw)`).toBe("open");
      expect(await inspectOverlayOnScreen(codexAdapter, stripAnsi(screen)), `${stepFile} (plain)`).toBe("open");
    }
  });

  it("inspectTerminalOverlay returns closed (or unknown for Pi working) on every working*, idle*, and draft* fixture", async () => {
    const manifest = await loadManifest();
    let checked = 0;

    for (const entry of manifest.fixtures) {
      const isWorking = entry.scenario.startsWith("working");
      const isIdle = entry.scenario.startsWith("idle") || entry.scenario.startsWith("input-placeholder");
      const isDraft =
        entry.scenario === "draft-ansi" ||
        entry.scenario.startsWith("input-draft") ||
        entry.scenario === "input-paste-badge";
      if (!isWorking && !isIdle && !isDraft) continue;

      checked++;
      const adapter = ADAPTERS[entry.agent];
      const screen = await readFixtureScreen(entry.screenFile);
      const expected: TerminalOverlayState = entry.agent === "pi" && isWorking ? "unknown" : "closed";
      expect(await inspectOverlayOnScreen(adapter, screen), `${entry.screenFile} (raw)`).toBe(expected);
      expect(await inspectOverlayOnScreen(adapter, stripAnsi(screen)), `${entry.screenFile} (plain)`).toBe(expected);
    }
    expect(checked).toBeGreaterThanOrEqual(25);
  });
});
