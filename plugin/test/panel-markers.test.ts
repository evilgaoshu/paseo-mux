import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { parseDialog } from "../server/harness/tui-approval-dialog.js";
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
    "model-picker-session",
    "model-picker-session-down",
    "slash-config-collapsed-80x24",
    "slash-config-expanded-120x70",
    "slash-config-idle-80x24",
    "slash-config-idle-search-80x24",
    "slash-config-midturn-a-80x24",
    "slash-config-midturn-b-80x24",
    "slash-config-turn-ended-80x24",
    "slash-config-no-results-80x24",
    "slash-config-search-80x24",
    "slash-config-short-80x12",
    "slash-cost-5.0s",
    "slash-diff-5.0s",
    "slash-export-5.0s",
    "slash-fast-5.0s",
    "slash-keybindings-5.0s",
    "slash-model",
    "slash-model-narrow80",
    "slash-resume-60x20",
    "slash-resume-120x40",
    "slash-resume-preview-80x24",
    "slash-resume-v2.1.332-78x24",
    "slash-status-80x24",
  ]),
  codex: new Set([
    "dialog-archive-80x24",
    "dialog-goal-replace-120x10",
    "dialog-goal-replace-120x40",
    "dialog-goal-replace-30x20",
    "dialog-goal-replace-bg-120x40",
    "dialog-goal-replace-bg-80x24",
    "dialog-goal-replace-emoji-120x30",
    "dialog-goal-resume-80x24",
    "dialog-misalignment-80x24",
    // A real question overlay under a quoted dialog: its highlighted row is indented too, and it takes `Enter`.
    "dialog-quoted-question-80x30",
    "slash-btw-1.5s",
    "slash-diff-1.5s",
    "slash-diff-midturn-a",
    "slash-diff-midturn-b",
    "slash-goal-model-picker-80x24",
    "slash-goal-model-picker-bg-80x24",
    "slash-model",
    "slash-model-effort",
    "slash-model-narrow80",
    "slash-new-1.5s",
    "slash-resume-80x24",
    "slash-status-1.5s",
    "slash-status-idle-config-80x24",
    "slash-status-idle-overview-80x24",
    "slash-status-idle-session-80x24",
    "slash-status-midturn-a-80x24",
    "slash-status-midturn-b-80x24",
    "slash-status-turn-ended-80x24",
  ]),
  agy: new Set([
    "artifact-review-panel",
    "artifact-review-panel-narrow",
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

/** Sequence steps where a panel (Codex `/new` worktree picker or `/status`, Claude Code `/config`) is open. */
const OPEN_PANEL_STEPS: ReadonlySet<string> = new Set([
  "claude/slash-config-full-viewport-80x24.03-after-enter.screen.txt",
  "codex/new-worktree-picker-keep.02-after-enter.screen.txt",
  "codex/new-worktree-picker-nav-back.02-after-enter.screen.txt",
  "codex/new-worktree-picker-nav-back.03-after-down.screen.txt",
  "codex/slash-status-full-viewport-80x24.03-after-enter.screen.txt",
  "codex/slash-status-full-viewport-80x24.04-after-right.screen.txt",
  "codex/slash-status-full-viewport-80x24.05-after-right-2.screen.txt",
  "codex/slash-status-full-viewport-80x24.06-after-left.screen.txt",
  "codex/slash-permissions-switch-120x40.03-after-open.screen.txt",
  "codex/slash-permissions-switch-120x40.04-after-up.screen.txt",
  "codex/slash-permissions-switch-120x40.08-after-reopen.screen.txt",
  "codex/slash-permissions-switch-120x40.09-after-down.screen.txt",
  "codex/slash-permissions-switch-120x40.10-after-down-2.screen.txt",
  "codex/slash-permissions-switch-80x24.03-after-open.screen.txt",
  "codex/slash-permissions-switch-80x24.04-after-up.screen.txt",
  "codex/slash-permissions-switch-80x24.08-after-reopen.screen.txt",
  "codex/slash-permissions-switch-80x24.09-after-down.screen.txt",
  "codex/slash-permissions-switch-80x24.10-after-down-2.screen.txt",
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

  it("exposes detectTerminalPanelMarker on every adapter", () => {
    for (const agent of ["claude", "codex", "agy", "pi"] as const) {
      expect(typeof ADAPTERS[agent].detectTerminalPanelMarker, `${agent} detectTerminalPanelMarker`).toBe("function");
    }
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
        // A dialog without key hints shows on a plain screen only as one to look at again, styled.
        const seen = adapter.detectTerminalPanelMarker!(plain) || adapter.panelNeedsStyledRead?.(plain) === true;
        expect(seen, `${entry.screenFile} (plain)`).toBe(true);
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
        const expected = OPEN_PANEL_STEPS.has(step.screenFile);
        expect(adapter.detectTerminalPanelMarker!(screen), `${step.screenFile} (raw)`).toBe(expected);
        expect(adapter.detectTerminalPanelMarker!(plain), `${step.screenFile} (plain)`).toBe(expected);
      }
    }

    const adversarialProse = [
      "The user can press esc to close the dialog in vim.",
      "The user can press esc to go back in settings.",
      "Press esc to clear the search filter.",
      "  esc to go back",
      "  esc to clear",
      "  esc again to clear",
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

  it("inspectTerminalOverlay returns open on all 60 slash panel and dialog fixtures and Codex open picker steps (both raw ANSI and plain text)", async () => {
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
    expect(checkedSlashPanels).toBe(60);

    for (const stepFile of OPEN_PANEL_STEPS) {
      const screen = await readFixtureScreen(stepFile);
      const adapter = stepFile.startsWith("claude/") ? claudeAdapter : codexAdapter;
      expect(await inspectOverlayOnScreen(adapter, screen), `${stepFile} (raw)`).toBe("open");
      expect(await inspectOverlayOnScreen(adapter, stripAnsi(screen)), `${stepFile} (plain)`).toBe("open");
    }
  });

  it("inspectTerminalOverlay returns closed on every working*, idle*, and draft* fixture", async () => {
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
      expect(await inspectOverlayOnScreen(adapter, screen), `${entry.screenFile} (raw)`).toBe("closed");
      expect(await inspectOverlayOnScreen(adapter, stripAnsi(screen)), `${entry.screenFile} (plain)`).toBe("closed");
    }
    expect(checked).toBeGreaterThanOrEqual(25);
  });

  it("ignores transcript lines (and composer drafts) quoting panel marker phrases above the composer while still detecting all real panels", async () => {
    const claudeIdle = stripAnsi(await readFixtureScreen("claude/idle.screen.txt"));
    const codexIdle = stripAnsi(await readFixtureScreen("codex/idle.screen.txt"));
    const agyIdle = stripAnsi(await readFixtureScreen("agy/idle-ansi.screen.txt"));
    const piIdle = stripAnsi(await readFixtureScreen("pi/idle.screen.txt"));

    const insertAboveFirstRule = (idleScreen: string, quotedLines: readonly string[]): string => {
      const rows = idleScreen.split(/\r?\n/);
      const ruleIdx = rows.findIndex((line) => /^\s*[─━═]{8,}\s*$/.test(line));
      expect(ruleIdx).toBeGreaterThan(0);
      return [...rows.slice(0, ruleIdx), ...quotedLines, ...rows.slice(ruleIdx)].join("\n");
    };

    // 1. Claude: verbatim panel markers in transcript immediately above the composer must NOT false-positive.
    const claudeQuoted = insertAboveFirstRule(claudeIdle, [
      "● Here are the footer strings from the docs:",
      "▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔",
      "  esc to close",
      "  ←/→ to switch · esc to close",
      "  ↑/↓ to navigate · enter to select · esc to cancel",
      "  ↑/↓ to navigate · enter to select · esc to go back",
      "  ↓ to navigate · ↑ to switch tabs · esc to go back",
      "  ↓ to navigate · ↑ to switch tabs · esc to clear",
      "  Select model",
      "  ↑/↓ to navigate · s to use this session only · enter to save · esc to cancel",
      "  esc to cancel",
      "  Settings  Status   Config   Usage   Stats",
    ]);
    expect(claudeAdapter.detectTerminalPanelMarker!(claudeQuoted)).toBe(false);
    expect(await inspectOverlayOnScreen(claudeAdapter, claudeQuoted)).toBe("closed");

    // Claude: multiline draft quoting `esc to close`, `esc to go back`, `esc to clear`, or Settings header inside composer must NOT trigger panel marker.
    const claudeDraftQuotingMarker = [
      "────────────────────────────────────────────────────────────────────────",
      "❯ Explain what these footers mean:",
      "  ▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔",
      "  Settings  Status   Config   Usage   Stats",
      "  esc to close",
      "  ↓ to navigate · ↑ to switch tabs · esc to go back",
      "  ↓ to navigate · ↑ to switch tabs · esc to clear",
      "────────────────────────────────────────────────────────────────────────",
      "  ? for shortcuts",
    ].join("\n");
    expect(claudeAdapter.detectTerminalPanelMarker!(claudeDraftQuotingMarker)).toBe(false);

    // Claude: composer draft after first Esc shows `esc again to clear` above the composer — must NOT trigger panel marker.
    const claudeDraftEscAgainToClear = [
      "                                                            esc again to clear",
      "────────────────────────────────────────────────────────────────────────────────",
      "❯ some draft text",
      "────────────────────────────────────────────────────────────────────────────────",
      "  ⏸ manual mode on",
    ].join("\n");
    expect(claudeAdapter.detectTerminalPanelMarker!(claudeDraftEscAgainToClear)).toBe(false);
    expect(await inspectOverlayOnScreen(claudeAdapter, claudeDraftEscAgainToClear)).toBe("closed");

    // Claude: /config submenu (`Theme`) and top-clipped /config panels (top `▔` border and header scrolled off) STILL detect via structured footers.
    const claudeConfigTopClipped = stripAnsi(
      await readFixtureScreen("claude/slash-config-collapsed-80x24.screen.txt"),
    )
      .split(/\r?\n/)
      .slice(5)
      .join("\n");
    expect(claudeAdapter.detectTerminalPanelMarker!(claudeConfigTopClipped)).toBe(true);
    const claudeConfigSearchTopClipped = stripAnsi(
      await readFixtureScreen("claude/slash-config-search-80x24.screen.txt"),
    )
      .split(/\r?\n/)
      .slice(5)
      .join("\n");
    expect(claudeAdapter.detectTerminalPanelMarker!(claudeConfigSearchTopClipped)).toBe(true);
    const claudeConfigThemeSubmenu = [
      "▔".repeat(80),
      "  Theme",
      "  Choose the text style that looks best with your terminal",
      "  ❯ ✔ Dark mode",
      "      Light mode",
      "  ↑/↓ to navigate · enter to select · esc to go back",
    ].join("\n");
    expect(claudeAdapter.detectTerminalPanelMarker!(claudeConfigThemeSubmenu)).toBe(true);

    // Claude: floating /diff panel with transcript above it STILL detects, and standalone floating box STILL detects.
    const claudeDiffWithTranscript = [
      "● Previous assistant reply mentioning esc to close",
      await readFixtureScreen("claude/slash-diff-5.0s.screen.txt"),
    ].join("\n");
    expect(claudeAdapter.detectTerminalPanelMarker!(claudeDiffWithTranscript)).toBe(true);
    const claudeStandaloneFloating = [
      "╭──────────────────────────────────────────────────────────────────✕─╮",
      "│ Uncommitted changes                                                │",
      "│ ↑/↓ to select · enter to view · esc to close                       │",
      "╰────────────────────────────────────────────────────────────────────╯",
    ].join("\n");
    expect(claudeAdapter.detectTerminalPanelMarker!(claudeStandaloneFloating)).toBe(true);

    // 2. Codex: verbatim panel markers in transcript above bordered OR unbordered composer (including below a markdown rule).
    const codexQuoted = insertAboveFirstRule(codexIdle, [
      "Here are the Codex key hints:",
      "  Select Model and Effort",
      "  Select Reasoning Level for GPT-6.3-Astra",
      "  esc close",
      "  enter select · esc back",
      "  enter resume   esc exit   ⌃c exit   tab focus   ←/→ option",
      "  enter default · s session · esc back",
      "  ←/→ tabs · ↑/↓/j/k select · esc close",
    ]);
    expect(codexAdapter.detectTerminalPanelMarker!(codexQuoted)).toBe(false);
    expect(await inspectOverlayOnScreen(codexAdapter, codexQuoted)).toBe("closed");

    const codexUnborderedWithTranscript = [
      "Codex reply:",
      "────────────────────────────────────────────────────────",
      "  enter select · esc back",
      "  enter resume   esc exit   ⌃c exit   tab focus   ←/→ option",
      "  ←/→ tabs · ↑/↓/j/k select · esc close",
      "  esc close",
      "› Ask Codex to do anything",
      "  ? for shortcuts · 95% context left",
    ].join("\n");
    expect(codexAdapter.detectTerminalPanelMarker!(codexUnborderedWithTranscript)).toBe(false);

    // 3. Antigravity (agy): verbatim panel markers in transcript above composer (plain rule or rounded box) or inside draft.
    const agyQuoted = insertAboveFirstRule(agyIdle, [
      "Panel controls documented here:",
      "  Keyboard: ←/→ Effort  enter Select  esc Go Back",
      "  ↑/↓ Scroll · pgup/pgdown Page · esc Close",
      "  ◂      ●━━━━━━━━━━●━━━━━━━━━━◉──────────○      ▸",
    ]);
    expect(agyAdapter.detectTerminalPanelMarker!(agyQuoted)).toBe(false);
    expect(await inspectOverlayOnScreen(agyAdapter, agyQuoted)).toBe("closed");

    const agyRoundedBoxWithTranscript = [
      "Keyboard: ←/→ Effort  enter Select  esc Go Back",
      "╭────────────────────────────────────────────────────────────────────────╮",
      "│ > explain esc Close                                                    │",
      "╰────────────────────────────────────────────────────────────────────────╯",
      "  ? for shortcuts",
    ].join("\n");
    expect(agyAdapter.detectTerminalPanelMarker!(agyRoundedBoxWithTranscript)).toBe(false);

    // 4. Pi: verbatim panel markers in transcript immediately above Pi's idle composer must NOT false-positive.
    const piQuoted = insertAboveFirstRule(piIdle, [
      "Pi selector footer strings:",
      "  Enter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel",
      "  Type to search · enter/space to change",
      "  tab scope · ctrl+s sort",
      "  escape/ctrl+c close",
    ]);
    expect(piAdapter.detectTerminalPanelMarker!(piQuoted)).toBe(false);

    // Pi: tall selector panel whose top horizontal rule scrolled off-screen STILL detects.
    const piTallSettingsPanelScrolledOffTop = [
      "  Auto-compact               on",
      "  Show thinking              on",
      "  Type to search · enter/space to change · escape/ctrl+c cancel",
      "────────────────────────────────────────────────────────────────────────",
      "/tmp/pmx-workspace (master)",
      "$0.000 (sub) 0.0%/1.0M (auto)",
    ].join("\n");
    expect(piAdapter.detectTerminalPanelMarker!(piTallSettingsPanelScrolledOffTop)).toBe(true);

    // 5. Transcript prose mentioning an approval question above an open panel MUST NOT suppress panel detection.
    const piModelPanel = await readFixtureScreen("pi/slash-model-1.5s.screen.txt");
    expect(piAdapter.detectTerminalPanelMarker!(`User: Do you want to allow this?\n${piModelPanel}`)).toBe(true);
    const claudeFastPanel = await readFixtureScreen("claude/slash-fast-5.0s.screen.txt");
    expect(claudeAdapter.detectTerminalPanelMarker!(`● Do you want to proceed?\n${claudeFastPanel}`)).toBe(true);
  });

  it("rejects unclear approval dialogs with extra trailing status lines as non-panels (derived from claude/approval-bash-nav-deny.01-after-down-1 and sibling captures)", async () => {
    const extraStatusRows = [
      "  Update available: run /upgrade",
      "  Background indexing in progress",
    ];

    // Claude: real approval-bash-nav-deny step 1 (cursor on option 2, standalone `esc to cancel`) + 2 unrecognised trailing status rows -> anchor verdict `unclear`.
    const claudeApprovalNav = stripAnsi(
      await readFixtureScreen("claude/approval-bash-nav-deny.01-after-down-1.screen.txt"),
    );
    const claudeUnclear = [claudeApprovalNav, ...extraStatusRows].join("\n");
    const claudeParsed = parseDialog(claudeUnclear, "Claude Code", "claude");
    expect(claudeParsed.key).toBeNull();
    expect(claudeParsed.anchorReason).toBe("unclear");
    expect(claudeAdapter.detectTerminalPanelMarker!(claudeUnclear)).toBe(false);

    // Codex sibling: real approval-command-nav-deny step 1 with panel-like `enter select · esc cancel` footer + 2 unrecognised trailing status rows -> `unclear`.
    const codexApprovalNav = stripAnsi(
      await readFixtureScreen("codex/approval-command-nav-deny.01-after-down.screen.txt"),
    );
    const codexUnclear = [
      codexApprovalNav.replace("Press enter to confirm or esc to cancel", "enter select · esc cancel"),
      ...extraStatusRows,
    ].join("\n");
    const codexParsed = parseDialog(codexUnclear, "Codex", "codex");
    expect(codexParsed.key).toBeNull();
    expect(codexParsed.anchorReason).toBe("unclear");
    expect(codexAdapter.detectTerminalPanelMarker!(codexUnclear)).toBe(false);

    // Antigravity sibling: real approval-command-nav-deny step 1 with panel-like `  esc Close` footer + 2 unrecognised trailing status rows -> `unclear`.
    const agyApprovalNav = stripAnsi(
      await readFixtureScreen("agy/approval-command-nav-deny.01-after-down.screen.txt"),
    );
    const agyUnclear = [
      agyApprovalNav.replace(/^esc to cancel.*$/m, "  esc Close"),
      ...extraStatusRows,
    ].join("\n");
    const agyParsed = parseDialog(agyUnclear, "Antigravity", "agy");
    expect(agyParsed.key).toBeNull();
    expect(agyParsed.anchorReason).toBe("unclear");
    expect(agyAdapter.detectTerminalPanelMarker!(agyUnclear)).toBe(false);

    // Pi sibling: real trust-prompt with approval wording outside `PI_*_EXCLUDE_RE` + 2 unrecognised trailing status rows -> `unclear`.
    const piTrust = stripAnsi(await readFixtureScreen("pi/trust-prompt.screen.txt"));
    const piUnclear = [
      piTrust.replace("Trust project folder?", "Would you like to run this command?"),
      ...extraStatusRows,
    ].join("\n");
    const piParsed = parseDialog(piUnclear, "Pi", "pi");
    expect(piParsed.key).toBeNull();
    expect(piParsed.anchorReason).toBe("unclear");
    expect(piAdapter.detectTerminalPanelMarker!(piUnclear)).toBe(false);

    // Superseded transcript question above a real panel must still allow panel detection.
    const claudeFastPanel = stripAnsi(await readFixtureScreen("claude/slash-fast-5.0s.screen.txt"));
    const claudeSuperseded = `● Do you want to proceed?\n${claudeFastPanel}`;
    expect(parseDialog(claudeSuperseded, "Claude Code", "claude").anchorReason).toBe("superseded");
    expect(claudeAdapter.detectTerminalPanelMarker!(claudeSuperseded)).toBe(true);
  });

  it("excludes top-clipped tall Pi approval and trust dialogs whose question sits above the 4-line footer window while keeping /model panels with transcript prose above (derived from pi/trust-prompt.screen.txt; no pi/approval capture exists)", async () => {
    // Note: no `pi/approval-*.screen.txt` capture exists in `test/fixtures/tui/pi/`; derive from
    // the closest real Pi capture (`pi/trust-prompt.screen.txt`) by slicing off its top horizontal rule.
    const piTrustLines = stripAnsi(await readFixtureScreen("pi/trust-prompt.screen.txt")).split(/\r?\n/);
    expect(piTrustLines[0]).toMatch(/^[─━═]{8,}$/);
    const topClippedLines = piTrustLines.slice(1);

    // Case A: top-clipped Pi approval dialog whose wrapped question puts `?` on the next line so
    // `parseDialog` returns `anchorReason: "none"` — isolating `options.exclude` (`PI_APPROVAL_EXCLUDE_RE`).
    const topClippedWrappedApproval = topClippedLines
      .join("\n")
      .replace(
        " Trust project folder?",
        " Do you want to allow this extension to run\n the requested shell command?",
      );
    const wrappedParsed = parseDialog(topClippedWrappedApproval, "Pi", "pi");
    expect(wrappedParsed.key).toBeNull();
    expect(wrappedParsed.anchorReason).toBe("none");
    expect(piAdapter.detectTerminalPanelMarker!(topClippedWrappedApproval)).toBe(false);

    // Case B: top-clipped `pi/trust-prompt.screen.txt` with trailing status + `ctrl+o more` key hint below
    // the bottom rule so `parseDialog` returns `anchorReason: "superseded"` — isolating `PI_TRUST_PROMPT_EXCLUDE_RE`.
    const topClippedTrustSuperseded = [
      ...topClippedLines,
      "/tmp/pmx-workspace (master)",
      "ctrl+o more",
    ].join("\n");
    const supersededParsed = parseDialog(topClippedTrustSuperseded, "Pi", "pi");
    expect(supersededParsed.key).toBeNull();
    expect(supersededParsed.anchorReason).toBe("superseded");
    expect(piAdapter.detectTerminalPanelMarker!(topClippedTrustSuperseded)).toBe(false);

    // Case C: borderless tall Pi approval dialog (both top and bottom rules scrolled off).
    const borderlessWrappedApproval = topClippedLines
      .slice(0, -1)
      .join("\n")
      .replace(
        " Trust project folder?",
        " Do you want to allow this extension to run\n the requested shell command?",
      );
    expect(parseDialog(borderlessWrappedApproval, "Pi", "pi").anchorReason).toBe("none");
    expect(piAdapter.detectTerminalPanelMarker!(borderlessWrappedApproval)).toBe(false);

    // Non-regression: transcript prose above a real Pi `/model` panel (with its intact top horizontal rule)
    // must still be detected as an open panel.
    const piModelPanel = await readFixtureScreen("pi/slash-model-1.5s.screen.txt");
    expect(piAdapter.detectTerminalPanelMarker!(`User: Do you want to allow this?\n${piModelPanel}`)).toBe(true);
    expect(piAdapter.detectTerminalPanelMarker!(`Do you want to allow this?\n${piModelPanel}`)).toBe(true);
    expect(piAdapter.detectTerminalPanelMarker!(`Trust project folder?\n${piModelPanel}`)).toBe(true);
  });

  it("refuses prompt sends with not_written (zero terminal writes) on tmux/Rex when Claude /config, /status, or Codex /resume is open (#499)", async () => {
    const cases: Array<{ adapter: HarnessAdapter; screenFile: string }> = [
      { adapter: claudeAdapter, screenFile: "claude/slash-config-collapsed-80x24.screen.txt" },
      { adapter: claudeAdapter, screenFile: "claude/slash-config-search-80x24.screen.txt" },
      { adapter: claudeAdapter, screenFile: "claude/slash-config-no-results-80x24.screen.txt" },
      { adapter: claudeAdapter, screenFile: "claude/slash-config-short-80x12.screen.txt" },
      { adapter: claudeAdapter, screenFile: "claude/slash-config-expanded-120x70.screen.txt" },
      { adapter: claudeAdapter, screenFile: "claude/slash-status-80x24.screen.txt" },
      { adapter: codexAdapter, screenFile: "codex/slash-resume-80x24.screen.txt" },
    ];

    for (const { adapter, screenFile } of cases) {
      const screen = await readFixtureScreen(screenFile);
      const writes: string[] = [];
      const ac = new AbortController();
      const ctx = {
        request: mockBackendRequest(async (method) => {
          if (method === "pane.read") {
            return { type: "pane_read", read: { pane_id: "tmux:%1", text: screen } };
          }
          writes.push(method);
          throw new Error(`unexpected write method ${method} for ${screenFile}`);
        }),
        signal: ac.signal,
        // tmux/Rex-like capabilities: requireRecognisedInputBox is false, so panel-marker detection
        // is the gate that prevents falling through to `agent.prompt` and typing into Search settings.
        capabilities: () => ({
          closePane: true,
          processIdentity: { local: true, remote: false },
          guardedWrite: "best-effort" as const,
          terminalAttach: true,
          ansiScreenRead: true,
          nativeInterrupt: false,
          liveSessionRef: false,
          requireRecognisedInputBox: false,
        }),
      };
      const target = { paneId: "tmux:%1", terminalId: "tmux:%1", pid: 4242, instanceId: "4242@1", ref: null };

      const preCheck = await adapter.checkPromptInput!(target, "should-be-blocked-by-panel", ctx);
      expect(preCheck, `${screenFile} checkPromptInput`).toMatchObject({
        type: "rejected",
        reason: "terminal_panel_open",
      });

      const delivered = await adapter.submitPrompt(target, "should-be-blocked-by-panel", ctx);
      expect(delivered, `${screenFile} submitPrompt`).toMatchObject({
        type: "rejected",
        reason: "terminal_panel_open",
      });
      expect(writes, `${screenFile} must issue zero write RPCs`).toEqual([]);
    }
  });
});
