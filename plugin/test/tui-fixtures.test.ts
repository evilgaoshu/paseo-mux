import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildScenarioSpecs,
  buildSequenceSpecs,
  DEFAULT_COLS,
  DEFAULT_ROWS,
  diffFixtureScreens,
  diffFixtureSequences,
  mapPluginKeyToTmux,
  normalizeScreenForDiff,
  parseArgs,
  redactScreenText,
  stripAnsiEscapes,
  trimCapturedScreen,
} from "../../scripts/capture-tui-fixtures.mjs";
import { buildPermissionRequest } from "../server/approvals-cards.js";
import type { AgentInfo, AgentStatus } from "../server/backend/protocol.js";
import { hashGuardedScreen, isGuardedScreenHashMode } from "../server/backend/guarded-write.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import type { ApprovalHarnessId } from "../server/harness/approval-options.js";
import { parseInputBox } from "../server/harness/prompt-guard-parsers.js";
import { verifyPastedInput } from "../server/harness/prompt-guard-verify.js";
import { computeAllowScope, parseDialog } from "../server/harness/tui-approval-dialog.js";
import { createTuiApprovalSupport } from "../server/harness/tui-approvals.js";
import type { ApprovalContext, ConfigTarget, PaneObservation } from "../server/harness/types.js";
import { classifyTmuxScreenStatus, detectTmuxScreenStatus } from "../server/tmux/detect.js";
import { mockBackendRequest } from "./fake-backend.js";
import {
  createDeterministicTuiReplayDriver,
  loadRecordedTuiSequence,
  sequenceToReplayScript,
  type LoadedRecordedSequence,
} from "./support/tui-replay.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tui");

interface FixtureMeta {
  schemaVersion: number;
  agent: ApprovalHarnessId;
  scenario: string;
  description: string;
  expectedStatus: AgentStatus;
  expectedDialog: boolean;
  captureMode: "safe" | "prompts";
  isolatedConfig: boolean;
  backend?: "tmux" | "herdr-core";
  auth?: string;
  captureOffsetMs?: number;
  cliVersion: string;
  tmuxVersion?: string;
  herdrCoreVersion?: string;
  geometry: { cols: number; rows: number };
  captureArgs: string[];
  argv: string[];
  capturedAt: string;
  platform: string;
  paneDead: boolean;
  redactions: string[];
  screenSha256: string;
}

interface FixtureManifest {
  schemaVersion: number;
  tmuxVersion: string;
  geometry: { cols: number; rows: number };
  includePrompts: boolean;
  capturedAt: string;
  fixtures: Array<{
    agent: ApprovalHarnessId;
    scenario: string;
    screenFile: string;
    metaFile: string;
    expectedStatus: AgentStatus;
    expectedDialog: boolean;
    cliVersion: string;
  }>;
  sequences?: Array<{
    agent: ApprovalHarnessId;
    scenario: string;
    metaFile: string;
    stepCount: number;
    cliVersion: string;
  }>;
}

interface LoadedFixture {
  meta: FixtureMeta;
  screen: string;
  screenFile: string;
}

const HARNESS_LABELS: Record<ApprovalHarnessId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  agy: "Antigravity",
};

function loadFixtures(): {
  manifest: FixtureManifest;
  items: LoadedFixture[];
  sequences: LoadedRecordedSequence[];
} {
  const manifestPath = path.join(FIXTURES_DIR, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as FixtureManifest;
  const items: LoadedFixture[] = manifest.fixtures.map((entry) => {
    const meta = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, entry.metaFile), "utf8")) as FixtureMeta;
    const screen = fs.readFileSync(path.join(FIXTURES_DIR, entry.screenFile), "utf8");
    return { meta, screen, screenFile: entry.screenFile };
  });
  const sequences: LoadedRecordedSequence[] = (manifest.sequences ?? []).map((entry) =>
    loadRecordedTuiSequence(entry.agent, entry.scenario),
  );
  return { manifest, items, sequences };
}

function makeApprovalHarness(
  initialScreen: string,
  agent: ApprovalHarnessId,
  opts: { onKeys?: (keys: readonly string[], currentScreen: string) => string } = {},
) {
  let screen = initialScreen;
  const pid = 5150;
  const sentKeys: string[][] = [];
  const controller = new AbortController();
  const agentInfo: AgentInfo = {
    terminal_id: "tmux:%1",
    pane_id: "tmux:%1",
    agent,
    name: `${agent}-fixture`,
    cwd: "/tmp/pmx-workspace",
    foreground_cwd: "/tmp/pmx-workspace",
    title: null,
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: agent,
    agent_status: "blocked",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: null,
    workspace_id: "tmux:ws:$0",
    tab_id: "tmux:tab:@0",
    focused: true,
    launch_pending: false,
    interactive_ready: false,
    state_change_seq: 1,
    completion_seq: null,
    revision: 1,
  };
  const pane: PaneObservation = {
    terminalId: "tmux:%1",
    paneId: () => "tmux:%1",
    request: mockBackendRequest(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: screen } };
      if (method === "agent.get") return { type: "agent_info", agent: agentInfo };
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: "tmux:%1",
            foreground_process_group_id: pid,
            tty: "/dev/ttys001",
            foreground_processes: [{ pid, name: agent }],
          },
        };
      }
      if (method === "pane.guarded_send_keys") {
        const hashMode = isGuardedScreenHashMode(params.screen_hash_mode) ? params.screen_hash_mode : "raw";
        if (params.expected_screen_hash !== hashGuardedScreen(screen, hashMode)) {
          return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "Screen changed" };
        }
        const keys = params.keys as string[];
        sentKeys.push(keys);
        if (opts.onKeys) screen = opts.onKeys(keys, screen);
        return { type: "ok", mode: "best-effort" };
      }
      return {};
    }),
    signal: controller.signal,
  };
  const target: ConfigTarget = { pid, ref: { kind: "id", value: "s-fixture" }, instanceId: `${pid}@1` };
  const ctx: ApprovalContext = { pane, status: "blocked" };
  const support = createTuiApprovalSupport({
    label: HARNESS_LABELS[agent],
    harness: agent,
    sleep: async () => {},
    readProcessInstanceId: async (livePid) => `${livePid}@1`,
  });
  return { support, target, ctx, signal: controller.signal, sentKeys };
}

describe("real captured TUI screen fixtures", () => {
  const { manifest, items, sequences } = loadFixtures();

  it("checks in genuine provenance-backed fixtures for claude, codex, pi, and agy with clean redaction", () => {
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.tmuxVersion).toMatch(/^tmux\s+/i);
    expect(manifest.geometry).toEqual({ cols: DEFAULT_COLS, rows: DEFAULT_ROWS });
    expect(items.length).toBeGreaterThanOrEqual(8);

    const agentsCovered = new Set(items.map((item) => item.meta.agent));
    expect([...agentsCovered].sort()).toEqual(["agy", "claude", "codex", "pi"]);

    for (const { meta, screen, screenFile } of items) {
      expect(meta.schemaVersion, screenFile).toBe(1);
      expect(meta.cliVersion.trim().length, screenFile).toBeGreaterThan(0);
      if (meta.backend === "herdr-core") {
        expect(meta.herdrCoreVersion, screenFile).toMatch(/^hc\s+/i);
      } else {
        expect(meta.tmuxVersion, screenFile).toMatch(/^tmux\s+/i);
      }
      if (meta.captureOffsetMs !== undefined) {
        expect(meta.captureOffsetMs, screenFile).toBeGreaterThanOrEqual(0);
      }
      expect(meta.paneDead, screenFile).toBe(false);
      expect(screen.trim().length, screenFile).toBeGreaterThan(0);

      // SHA-256 provenance matches the checked-in .screen.txt byte-for-byte.
      const actualSha = createHash("sha256").update(screen).digest("hex");
      expect(meta.screenSha256, screenFile).toBe(actualSha);

      // Privacy & hygiene checks on BOTH raw and ANSI-stripped screens (catches tokens split across escape codes).
      for (const variant of [screen, stripAnsi(screen)]) {
        expect(variant, `${screenFile} leaked /Users/`).not.toMatch(/\/Users\/[A-Za-z0-9._-]+/);
        expect(variant, `${screenFile} leaked /home/<user>`).not.toMatch(/\/home\/(?!fixture-user\b)[A-Za-z0-9._-]+/);
        expect(variant, `${screenFile} leaked /private/tmp/`).not.toMatch(/\/private\/tmp\//);
        expect(variant, `${screenFile} leaked unredacted temp path`).not.toMatch(
          /\/tmp\/pmx-(?!workspace\b|config\b)[A-Za-z0-9._-]+/,
        );
        expect(variant, `${screenFile} leaked real email`).not.toMatch(
          /\b[A-Za-z0-9._%+-]+@(?!example\.test\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
        );
        expect(variant, `${screenFile} leaked API key`).not.toMatch(
          /\b(?:sk-ant-[A-Za-z0-9._-]{8,}|sk-[A-Za-z0-9._-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{20,})\b/,
        );
        expect(variant, `${screenFile} leaked bearer token`).not.toMatch(
          /\bBearer\s+(?!<REDACTED_TOKEN>)[A-Za-z0-9._~+/-]{8,}/i,
        );
      }
      for (const arg of meta.argv) {
        expect(arg, `${screenFile} argv leaked home path`).not.toMatch(/\/(?:Users|home)\/(?!fixture-user\b)[A-Za-z0-9._-]+/);
        expect(arg, `${screenFile} argv leaked temp cwd`).not.toMatch(/\/tmp\/pmx-(?:cwd|cfg|tui)-/);
      }
    }
    // Also verify the empirical slash-effects catalog passes the same privacy & hygiene checks.
    const observedPath = path.resolve(FIXTURES_DIR, "..", "slash-effects", "observed.json");
    if (fs.existsSync(observedPath)) {
      const observedRaw = fs.readFileSync(observedPath, "utf8");
      expect(observedRaw, "slash-effects/observed.json leaked /Users/").not.toMatch(/\/Users\/[A-Za-z0-9._-]+/);
      expect(observedRaw, "slash-effects/observed.json leaked /home/<user>").not.toMatch(
        /\/home\/(?!fixture-user\b)[A-Za-z0-9._-]+/,
      );
      expect(observedRaw, "slash-effects/observed.json leaked /private/tmp/").not.toMatch(/\/private\/tmp\//);
      expect(observedRaw, "slash-effects/observed.json leaked real email").not.toMatch(
        /\b[A-Za-z0-9._%+-]+@(?!example\.test\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
      );
      expect(observedRaw, "slash-effects/observed.json leaked API key").not.toMatch(
        /\b(?:sk-ant-[A-Za-z0-9._-]{8,}|sk-[A-Za-z0-9._-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{20,})\b/,
      );
      expect(observedRaw, "slash-effects/observed.json leaked bearer token").not.toMatch(
        /\bBearer\s+(?!<REDACTED_TOKEN>)[A-Za-z0-9._~+/-]{8,}/i,
      );
    }
  });

  it("classifies every checked-in real fixture accurately with detectTmuxScreenStatus", () => {
    // The tmux snapshot reads `capture-pane -p`, so ANSI (`-e`) fixtures are classified on their visible text.
    // Observational slash-command panel captures (e.g. pickers with `esc to cancel`) stay excluded here.
    for (const { meta, screen, screenFile } of items) {
      if (meta.scenario.startsWith("slash-")) continue;
      if (meta.backend === "herdr-core" && !meta.scenario.startsWith("working")) continue;
      const visible = meta.captureArgs.includes("-e") ? stripAnsi(screen) : screen;
      expect(detectTmuxScreenStatus(meta.agent, visible), `${screenFile} (${meta.cliVersion})`).toBe(meta.expectedStatus);
      if (meta.scenario.startsWith("working")) {
        expect(
          detectTmuxScreenStatus(meta.agent, visible, { changedSinceLastSample: true }),
          `${screenFile} changed (${meta.cliVersion})`,
        ).toBe(meta.expectedStatus);
      }
    }
  });

  it("reads a scrolled Claude input box as idle only with no sign of a running turn (#583)", () => {
    const changed = (screen: string) => classifyTmuxScreenStatus("claude", screen, { changedSinceLastSample: true });
    const visibleOf = (scenario: string): string => {
      const fixture = items.find((item) => item.meta.agent === "claude" && item.meta.scenario === scenario);
      expect(fixture, `missing fixture claude/${scenario}`).toBeDefined();
      return fixture!.meta.captureArgs.includes("-e") ? stripAnsi(fixture!.screen) : fixture!.screen;
    };
    for (const scenario of ["composer-scrolled-statusline", "input-scrolled-inline", "input-scrolled-24k"]) {
      expect(changed(visibleOf(scenario)), scenario).toEqual({ status: "idle", rule: "idle_prompt" });
    }
    for (const scenario of ["composer-scrolled-working", "composer-scrolled-working-narrow"]) {
      const screen = visibleOf(scenario);
      expect(changed(screen).status, scenario).toBe("working");
      // Only the spinner tells these from an idle box: without its row they would be idle.
      const withoutSpinner = screen.replace(/^\S (?:\S+…).*$/m, "");
      expect(changed(withoutSpinner), `${scenario} without spinner`).toEqual({ status: "idle", rule: "idle_prompt" });
    }

    const idle = visibleOf("composer-scrolled-statusline");
    const banner = (row: string) => idle.replace(/^.*Claude Code.*$/m, row);
    const notIdle: Record<string, string> = {
      "no mode line": idle.replace(/^.*manual mode on.*$/m, ""),
      "cut mode line": idle.replace("manual mode on", "manual mode on · esc t…"),
      "row under the mode line": idle.replace("manual mode on", "manual mode on\n  notice"),
      "no top rule": idle.replace(/^.*↑ 8 more.*$/m, ""),
      "not the `↑ N more` rule": idle.replace("↑ 8 more ─", "↑ 8 more lines ─").replace(/─{7}$/m, "─"),
      "rules of different widths": idle.replace("↑ 8 more ───", "↑ 8 more "),
      "no bottom rule": idle.replace(/^─{80}$/m, ""),
      "interrupt hint": banner("  esc to interrupt"),
      spinner: banner("✶ Running the tests…"),
      "ASCII spinner frame": banner("* Ionizing…"),
      "reduced-motion spinner": banner("● Sock-hopping… (3s · ↓ 4 tokens)"),
      "wrapped spinner": banner("✶ Running the whole"),
      "wrapped elapsed time": banner("suite… (1m 3s · ↓ 4 tokens)"),
    };
    for (const [name, screen] of Object.entries(notIdle)) {
      expect(screen, name).not.toBe(idle);
      expect(changed(screen).status, name).toBe("working");
    }
    // The line a finished turn leaves, and a draft that is a bulleted list, are not a running turn.
    expect(changed(banner("✻ Cooked for 5s")).status).toBe("idle");
    expect(changed(idle.replace("  seg09", "* seg09…")).status).toBe("idle");
  });

  it("classifies Claude auto/plan/manual/bash/paste idle chrome as idle_prompt while keeping working, blocked, non-composer, and Pi pickers accurate (#409)", () => {
    const visibleOf = (agent: ApprovalHarnessId, scenario: string): string => {
      const fixture = items.find((item) => item.meta.agent === agent && item.meta.scenario === scenario);
      expect(fixture, `missing fixture ${agent}/${scenario}`).toBeDefined();
      return fixture!.meta.captureArgs.includes("-e") ? stripAnsi(fixture!.screen) : fixture!.screen;
    };

    // Claude idle composer chrome fixtures -> positive idle_prompt (even on changedSinceLastSample, preventing false screen_changed working)
    for (const scenario of [
      "idle",
      "input-placeholder",
      "input-draft",
      "input-bash-empty",
      "input-bash-draft",
      "input-paste-badge",
      "slash-plan-5.0s",
      "slash-mcp-5.0s",
      "slash-agents-5.0s",
      "slash-output-style-5.0s",
      "slash-diff-5.0s",
    ]) {
      const screen = visibleOf("claude", scenario);
      expect(classifyTmuxScreenStatus("claude", screen), `claude/${scenario}`).toEqual({
        status: "idle",
        rule: "idle_prompt",
      });
      expect(
        classifyTmuxScreenStatus("claude", screen, { changedSinceLastSample: true }),
        `claude/${scenario} changed`,
      ).toEqual({
        status: "idle",
        rule: "idle_prompt",
      });
    }

    // Non-composer Claude screens stay idle_default (must not claim positive idle_prompt)
    for (const scenario of ["slash-cost-5.0s", "slash-keybindings-5.0s"]) {
      expect(classifyTmuxScreenStatus("claude", visibleOf("claude", scenario)), `claude/${scenario}`).toEqual({
        status: "idle",
        rule: "idle_default",
      });
    }

    // Claude working fixtures (including working-draft / working-draft-hc where esc to interrupt is hidden) stay working
    for (const scenario of ["working", "working-hc", "working-draft", "working-draft-hc"]) {
      const screen = visibleOf("claude", scenario);
      expect(classifyTmuxScreenStatus("claude", screen).status, `claude/${scenario}`).toBe("working");
      expect(
        classifyTmuxScreenStatus("claude", screen, { changedSinceLastSample: true }).status,
        `claude/${scenario} changed`,
      ).toBe("working");
    }

    // Tall multiline draft pushing Claude spinner above bottom12 (into bottom20) still classifies as working
    const tallDraftWorking = [
      "✽ Composing…",
      "─".repeat(80),
      "❯ line 1",
      ...Array.from({ length: 12 }, (_, idx) => `  draft line ${idx + 2}`),
      "─".repeat(80),
      "  ⏵⏵ auto mode on (shift+tab to cycle)   ● high · /effort",
    ].join("\n");
    expect(classifyTmuxScreenStatus("claude", tallDraftWorking)).toEqual({
      status: "working",
      rule: "working_indicator",
    });

    // Multi-line custom statusLine / tmux warning pushing `esc to interrupt` above bottom2 still classifies as working
    const statusLineBelowInterrupt = [
      "─".repeat(80),
      "❯ ",
      "─".repeat(80),
      "  ⏵⏵ auto mode on · esc to interrupt · ← for agents",
      "  tmux focus-events off",
      "  custom status line 2",
    ].join("\n");
    expect(classifyTmuxScreenStatus("claude", statusLineBelowInterrupt)).toEqual({
      status: "working",
      rule: "esc_cancel_footer",
    });

    // Blocked fixtures remain blocked
    for (const scenario of ["trust-prompt", "approval-bash", "approval-write", "approval-bash-cutoff"]) {
      expect(classifyTmuxScreenStatus("claude", visibleOf("claude", scenario)).status, `claude/${scenario}`).toBe(
        "blocked",
      );
    }

    // Pi pickers have `Escape/Ctrl+C to cancel` on line -4 above the rule -> MUST stay idle (do not widen global bottom2)
    for (const scenario of ["slash-model-1.5s", "slash-thinking-1.5s"]) {
      expect(classifyTmuxScreenStatus("pi", visibleOf("pi", scenario)).status, `pi/${scenario}`).toBe("idle");
    }
  });

  it("parses real Claude Code 2.1.353 trust-prompt (unnumbered, default cursor on No, exit) and confirms via verified Down then Enter", async () => {
    const fixture = items.find((item) => item.meta.agent === "claude" && item.meta.scenario === "trust-prompt");
    expect(fixture).toBeDefined();
    expect(classifyTmuxScreenStatus("claude", fixture!.screen)).toEqual({
      status: "blocked",
      rule: "blocked_prompt",
    });
    const parsed = parseDialog(fixture!.screen, "Claude Code", "claude");
    expect(parsed.title).toBe("Claude Code: Trust this folder?");
    expect(parsed.detail).toEqual({ type: "plain_text", label: "Workspace trust", text: "/tmp/pmx-workspace" });
    expect(parsed.preview).not.toMatch(/enter to confirm/i);
    expect(parsed.key).toContain("trust this folder?");
    expect(parsed.truncated).toBe(false);
    expect(parsed.optionsNavigable).toBe(true);
    expect(computeAllowScope(parsed)).toBe("trust");
    expect(parsed.highlighted).toBe("No, exit");
    expect(parsed.options).toEqual([
      { index: 1, scope: "deny", label: "No, exit", keySequence: ["enter"], highlighted: true, readOnly: false },
      {
        index: 2,
        scope: "persistent",
        workspaceTrust: true,
        label: "Yes, I trust this folder",
        keySequence: ["down", "enter"],
        highlighted: false,
        readOnly: false,
      },
    ]);

    // Happy path: Allow navigates Down, verifies the cursor moved to "Yes, I trust this folder", and only then sends Enter.
    const moved = makeApprovalHarness(fixture!.screen, "claude", {
      onKeys: (keys, current) =>
        keys.length === 1 && keys[0] === "down"
          ? current.replace(" ❯ No, exit\n   Yes, I trust this folder", "   No, exit\n ❯ Yes, I trust this folder")
          : current,
    });
    const snap = await moved.support.snapshotApprovals!(moved.target, null, moved.signal, moved.ctx);
    expect(snap !== "unsupported" && snap.pending).toHaveLength(1);
    const pending = snap !== "unsupported" ? snap.pending[0]! : null;
    expect(pending?.kind).toBe("tool");
    if (pending?.kind === "tool") {
      // "Files here can run code without asking" in the dialog body must NOT trigger modeChange or card truncation,
      // and actions must stay strictly [Trust folder, Deny].
      const card = buildPermissionRequest(pending, { canAttachTerminal: true });
      expect(card.request.actions?.map((a) => ({ id: a.id, label: a.label, behavior: a.behavior }))).toEqual([
        { id: "allow", label: "Trust folder", behavior: "allow" },
        { id: "deny", label: "Deny", behavior: "deny" },
      ]);
      expect(card.actionMap.size).toBe(0);
      expect(card.request.description).not.toContain("Preview truncated");
      expect((card.request.description ?? "").length).toBeLessThanOrEqual(2048);
    }
    expect(await moved.support.resolveApproval!(moved.target, pending!.id, { type: "allow" }, moved.signal, moved.ctx)).toMatchObject({
      type: "resolved",
      outcome: { outcome: "approved", optionLabel: "Yes, I trust this folder", optionScope: "persistent" },
    });
    expect(moved.sentKeys).toEqual([["down"], ["enter"]]);

    // Fail-closed path: if the terminal drops Down and stays on "No, exit", Allow MUST NOT send Enter
    // and MUST report `uncertain` because Down was already written to the terminal.
    const stuck = makeApprovalHarness(fixture!.screen, "claude");
    const stuckSnap = await stuck.support.snapshotApprovals!(stuck.target, null, stuck.signal, stuck.ctx);
    const stuckPending = stuckSnap !== "unsupported" ? stuckSnap.pending[0]! : null;
    expect(await stuck.support.resolveApproval!(stuck.target, stuckPending!.id, { type: "allow" }, stuck.signal, stuck.ctx)).toMatchObject({
      type: "uncertain",
    });
    expect(stuck.sentKeys).toEqual([["down"]]);
  });

  it("preserves backward compatibility with real Claude Code 2.1.332 legacy trust-prompt fixture", () => {
    const legacy = items.find((item) => item.meta.agent === "claude" && item.meta.scenario === "trust-prompt-v2.1.332");
    expect(legacy).toBeDefined();
    expect(classifyTmuxScreenStatus("claude", legacy!.screen)).toEqual({
      status: "blocked",
      rule: "blocked_prompt",
    });
    const parsed = parseDialog(legacy!.screen, "Claude Code", "claude");
    expect(parsed.title).toBe("Claude Code: Is this a project you created or one you trust?");
    expect(parsed.detail).toEqual({ type: "plain_text", label: "Workspace trust", text: "/tmp/pmx-workspace" });
    expect(parsed.preview).not.toMatch(/enter to confirm/i);
    expect(parsed.key).toContain("is this a project you created or one you trust?");
    expect(parsed.truncated).toBe(false);
    expect(computeAllowScope(parsed)).toBe("trust");
    expect(parsed.highlighted).toBe("No, exit");
    expect(parsed.options).toEqual([
      { index: 1, scope: "deny", label: "No, exit", keySequence: ["enter"], highlighted: true, readOnly: false },
      {
        index: 2,
        scope: "persistent",
        workspaceTrust: true,
        label: "Yes, I trust this folder",
        keySequence: ["down", "enter"],
        highlighted: false,
        readOnly: false,
      },
    ]);
  });

  it("parses real Codex 0.174.0 trust-prompt (Trust and continue / Back to Agent Command Center)", async () => {
    const fixture = items.find((item) => item.meta.agent === "codex" && item.meta.scenario === "trust-prompt");
    expect(fixture).toBeDefined();
    const parsed = parseDialog(fixture!.screen, "Codex", "codex");
    expect(parsed.title).toBe("Codex: Trust this folder?");
    expect(parsed.detail).toEqual({ type: "plain_text", label: "Workspace trust", text: "/tmp/pmx-workspace" });
    expect(parsed.preview).not.toContain("enter continue");
    expect(parsed.key).toContain("trust this folder?");
    expect(parsed.highlighted).toBe("Trust and continue");
    expect(parsed.options).toEqual([
      {
        index: 1,
        scope: "persistent",
        workspaceTrust: true,
        label: "Trust and continue",
        keySequence: ["enter"],
        highlighted: true,
        readOnly: false,
      },
      {
        index: 2,
        scope: "deny",
        label: "Back to Agent Command Center",
        keySequence: ["esc"],
        highlighted: false,
        readOnly: false,
      },
    ]);

    const h = makeApprovalHarness(fixture!.screen, "codex");
    const snap = await h.support.snapshotApprovals!(h.target, null, h.signal, h.ctx);
    const pending = snap !== "unsupported" ? snap.pending[0]! : null;
    expect(await h.support.resolveApproval!(h.target, pending!.id, { type: "allow" }, h.signal, h.ctx)).toMatchObject({
      type: "resolved",
      outcome: { outcome: "approved", optionLabel: "Trust and continue", optionScope: "persistent" },
    });
    expect(h.sentKeys).toEqual([["enter"]]);
  });

  it("parses real Pi 1.8.0 project trust-prompt (→ cursor, parent folder stays read-only, session option stays session)", async () => {
    const fixture = items.find((item) => item.meta.agent === "pi" && item.meta.scenario === "trust-prompt");
    expect(fixture).toBeDefined();
    const parsed = parseDialog(fixture!.screen, "Pi", "pi");
    expect(parsed.title).toBe("Pi: Trust project folder?");
    expect(parsed.detail).toEqual({ type: "plain_text", label: "Workspace trust", text: "/tmp/pmx-workspace" });
    expect(parsed.preview).not.toContain("escape/ctrl+c cancel");
    expect(parsed.key).toContain("trust project folder?");
    expect(parsed.highlighted).toBe("Trust");
    expect(parsed.options.map((opt) => [opt.label, opt.scope, opt.workspaceTrust ?? false, opt.highlighted, opt.readOnly])).toEqual([
      ["Trust", "persistent", true, true, false],
      ["Trust parent folder (/tmp)", "persistent", false, false, true],
      ["Trust (this session only)", "session", false, false, true],
      ["Do not trust", "deny", false, false, false],
      ["Do not trust (this session only)", "deny", false, false, false],
    ]);

    const h = makeApprovalHarness(fixture!.screen, "pi");
    const snap = await h.support.snapshotApprovals!(h.target, null, h.signal, h.ctx);
    const pending = snap !== "unsupported" ? snap.pending[0]! : null;
    expect(await h.support.resolveApproval!(h.target, pending!.id, { type: "allow" }, h.signal, h.ctx)).toMatchObject({
      type: "resolved",
      outcome: { outcome: "approved", optionLabel: "Trust", optionScope: "persistent" },
    });
    expect(h.sentKeys).toEqual([["enter"]]);
  });

  it("parses real Antigravity 1.5.27 trust-prompt (> cursor) and confirms workspace trust", async () => {
    const fixture = items.find((item) => item.meta.agent === "agy" && item.meta.scenario === "trust-prompt");
    expect(fixture).toBeDefined();
    const parsed = parseDialog(fixture!.screen, "Antigravity", "agy");
    expect(parsed.title).toBe("Antigravity: Do you trust the contents of this project?");
    expect(parsed.detail).toEqual({ type: "plain_text", label: "Workspace trust", text: "/tmp/pmx-workspace" });
    expect(parsed.preview).not.toContain("↑/↓ Navigate");
    expect(parsed.highlighted).toBe("Yes, I trust this folder");
    expect(parsed.options).toEqual([
      {
        index: 1,
        scope: "persistent",
        workspaceTrust: true,
        label: "Yes, I trust this folder",
        keySequence: ["enter"],
        highlighted: true,
        readOnly: false,
      },
      {
        index: 2,
        scope: "deny",
        label: "No, exit",
        keySequence: ["esc"],
        highlighted: false,
        readOnly: false,
      },
    ]);

    const h = makeApprovalHarness(fixture!.screen, "agy");
    const snap = await h.support.snapshotApprovals!(h.target, null, h.signal, h.ctx);
    const pending = snap !== "unsupported" ? snap.pending[0]! : null;
    expect(await h.support.resolveApproval!(h.target, pending!.id, { type: "allow" }, h.signal, h.ctx)).toMatchObject({
      type: "resolved",
      outcome: { outcome: "approved", optionLabel: "Yes, I trust this folder", optionScope: "persistent" },
    });
    expect(h.sentKeys).toEqual([["enter"]]);
  });

  describe("real LLM-backed tool-approval dialogs (captured with --include-prompts)", () => {
    const find = (agent: ApprovalHarnessId, scenario: string): LoadedFixture => {
      const fixture = items.find((item) => item.meta.agent === agent && item.meta.scenario === scenario);
      expect(fixture, `${agent}/${scenario}`).toBeDefined();
      expect(fixture!.meta.captureMode).toBe("prompts");
      expect(fixture!.meta.expectedStatus).toBe("blocked");
      expect(fixture!.meta.expectedDialog).toBe(true);
      return fixture!;
    };

    it("refuses Allow (truncated_dialog, zero keys) on real captured cut-off 81-line Claude Bash approval while keeping Deny (Esc) working", async () => {
      const fixture = items.find((item) => item.meta.agent === "claude" && item.meta.scenario === "approval-bash-cutoff");
      expect(fixture).toBeDefined();
      expect(fixture!.meta.captureMode).toBe("safe");
      expect(fixture!.meta.expectedStatus).toBe("blocked");
      expect(fixture!.meta.expectedDialog).toBe(true);
      const { screen } = fixture!;

      expect(detectTmuxScreenStatus("claude", screen)).toBe("blocked");
      expect(parseInputBox("claude", screen).kind).toBe("unknown");

      const parsed = parseDialog(screen, "Claude Code", "claude");
      expect(parsed.title).toBe("Claude Code: Do you want to proceed?");
      expect(parsed.key).not.toBeNull();
      expect(parsed.highlighted).toBe("Yes");
      expect(parsed.truncated).toBe(true);
      expect(parsed.truncationReason).toBe("screen_cutoff");
      expect(computeAllowScope(parsed)).toBe("none");
      // Scroll indicator `↑ 55 more lines` must not pollute option 4's label.
      expect(parsed.options.map((opt) => [opt.index, opt.scope, opt.label])).toEqual([
        [1, "once", "Yes"],
        [
          2,
          "persistent",
          "Yes, and don't ask again for echo line-000, echo line-001, echo line-002, echo line-003, and echo line-004 commands in /tmp/pmx-workspace",
        ],
        [3, "persistent", "Yes, and switch to auto mode · auto mode handles these prompts for you"],
        [4, "deny", "No"],
      ]);

      // Snapshot emits immediately with allowScope: "none", truncated metadata, and `(incomplete)` detail label.
      const h = makeApprovalHarness(screen, "claude");
      const snap = await h.support.snapshotApprovals!(h.target, null, h.signal, h.ctx);
      expect(snap !== "unsupported" && snap.pending).toHaveLength(1);
      const pending = snap !== "unsupported" ? snap.pending[0]! : null;
      expect(pending).toMatchObject({
        kind: "tool",
        title: "Claude Code: Do you want to proceed?",
        allowScope: "none",
        truncated: true,
        truncationReason: "screen_cutoff",
        detail: { type: "plain_text", label: "Approval details (incomplete)" },
      });
      if (pending?.kind === "tool") {
        expect(pending.reason).toContain("rm -rf build-tail");
      }

      // Allow MUST refuse with zero keys sent.
      const allowRes = await h.support.resolveApproval!(h.target, pending!.id, { type: "allow" }, h.signal, h.ctx);
      expect(allowRes).toMatchObject({ type: "rejected", code: "truncated_dialog" });
      expect(h.sentKeys).toEqual([]);

      // Deny (Esc) MUST still work on the same card.
      const denyRes = await h.support.resolveApproval!(h.target, pending!.id, { type: "deny" }, h.signal, h.ctx);
      expect(denyRes).toMatchObject({
        type: "resolved",
        outcome: { outcome: "denied", optionLabel: "No", optionScope: "deny" },
      });
      expect(h.sentKeys).toEqual([["esc"]]);

      // Primary criterion check: stripping `↑ 55 more lines` MUST still detect the missing top boundary and refuse Allow!
      const withoutScrollHint = screen.replace(/^\s*↑\s*\d+\s+more lines\s*\n/m, "");
      expect(withoutScrollHint).not.toBe(screen);
      const parsedNoHint = parseDialog(withoutScrollHint, "Claude Code", "claude");
      expect(parsedNoHint.truncated).toBe(true);
      expect(parsedNoHint.truncationReason).toBe("screen_cutoff");
      const h2 = makeApprovalHarness(withoutScrollHint, "claude");
      const snap2 = await h2.support.snapshotApprovals!(h2.target, null, h2.signal, h2.ctx);
      const pending2 = snap2 !== "unsupported" ? snap2.pending[0]! : null;
      expect(await h2.support.resolveApproval!(h2.target, pending2!.id, { type: "allow" }, h2.signal, h2.ctx)).toMatchObject({
        type: "rejected",
        code: "truncated_dialog",
      });
      expect(h2.sentKeys).toEqual([]);

      // All normal checked-in approval/trust fixtures remain non-truncated so Allow still works.
      for (const [agent, scenario] of [
        ["claude", "trust-prompt"],
        ["claude", "approval-bash"],
        ["claude", "approval-bash-hook-wait"],
        ["claude", "approval-write"],
        ["codex", "trust-prompt"],
        ["codex", "approval-command"],
        ["pi", "trust-prompt"],
        ["agy", "trust-prompt"],
        ["agy", "approval-command"],
      ] as const) {
        const normal = items.find((item) => item.meta.agent === agent && item.meta.scenario === scenario);
        expect(normal, `${agent}/${scenario}`).toBeDefined();
        expect(parseDialog(normal!.screen, HARNESS_LABELS[agent], agent).truncated, `${agent}/${scenario}`).toBe(false);
      }
    });

    it("parses the real Claude Code Bash approval (4 options: once / always-allow / switch to auto mode / no)", async () => {
      const { screen, meta } = find("claude", "approval-bash");
      expect(meta.cliVersion).toMatch(/\(Claude Code\)$/);
      expect(detectTmuxScreenStatus("claude", screen)).toBe("blocked");

      const parsed = parseDialog(screen, "Claude Code", "claude");
      expect(parsed.title).toBe("Claude Code: Do you want to proceed?");
      // The decision identity carries the command shown above the question, so a different command is a new card.
      expect(parsed.key).toContain("touch paseo_tui_fixture.txt");
      expect(parsed.key).toContain("do you want to proceed?");
      expect(parsed.preview).toContain("touch PASEO_TUI_FIXTURE.txt");
      expect(parsed.preview).not.toContain("Claude Code v2.1.341");
      expect(parsed.preview).not.toContain("tab to amend");
      expect(parsed.contextPreview).not.toContain("❯ 1. Yes");
      expect(parsed.detail).toEqual({ type: "shell", command: "touch PASEO_TUI_FIXTURE.txt" });
      expect(parsed.highlighted).toBe("Yes");
      expect(parsed.options).toEqual([
        { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: true, readOnly: false },
        {
          index: 2,
          scope: "persistent",
          label: "Yes, and always allow access to /tmp/pmx-workspace from this project",
          keySequence: ["2"],
          highlighted: false,
          readOnly: true,
        },
        {
          // Switching the session to auto mode is never a one-time yes, and never a remembered rule either.
          index: 3,
          scope: "persistent",
          label: "Yes, and switch to auto mode · auto mode handles these prompts for you",
          keySequence: ["3"],
          highlighted: false,
          readOnly: true,
          modeChange: true,
        },
        { index: 4, scope: "deny", label: "No", keySequence: ["4"], highlighted: false, readOnly: false },
      ]);

      // A dialog is never mistaken for an idle input box a prompt could be typed into.
      expect(parseInputBox("claude", screen).kind).toBe("unknown");

      const h = makeApprovalHarness(screen, "claude");
      const snap = await h.support.snapshotApprovals!(h.target, null, h.signal, h.ctx);
      const pending = snap !== "unsupported" ? snap.pending : [];
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        kind: "tool",
        title: "Claude Code: Do you want to proceed?",
        options: parsed.options,
      });
      expect(await h.support.resolveApproval!(h.target, pending[0]!.id, { type: "allow" }, h.signal, h.ctx)).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes", optionScope: "once" },
      });
      expect(h.sentKeys).toEqual([["enter"]]);

      const d = makeApprovalHarness(screen, "claude");
      const denySnap = await d.support.snapshotApprovals!(d.target, null, d.signal, d.ctx);
      const denyPending = denySnap !== "unsupported" ? denySnap.pending[0]! : null;
      expect(await d.support.resolveApproval!(d.target, denyPending!.id, { type: "deny" }, d.signal, d.ctx)).toMatchObject({
        type: "resolved",
        outcome: { outcome: "denied", optionLabel: "No", optionScope: "deny" },
      });
      expect(d.sentKeys).toEqual([["esc"]]);
    });

    it("parses the real Claude Code Write (create file) approval (once / accept edits for this session / no)", async () => {
      const { screen } = find("claude", "approval-write");
      expect(detectTmuxScreenStatus("claude", screen)).toBe("blocked");

      const parsed = parseDialog(screen, "Claude Code", "claude");
      expect(parsed.title).toBe("Claude Code: Do you want to create fixture.txt?");
      expect(parsed.preview).not.toContain("Claude Code v2.1.341");
      expect(parsed.preview).not.toContain("tab to amend");
      expect(parsed.contextPreview).not.toContain("❯ 1. Yes");
      expect(parsed.detail).toEqual({ type: "plain_text", label: "Create file", text: "fixture.txt\n1 hi" });
      expect(parsed.key).toContain("do you want to create fixture.txt?");
      expect(parsed.highlighted).toBe("Yes");
      expect(parsed.options).toEqual([
        { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: true, readOnly: false },
        {
          index: 2,
          scope: "session",
          label:
            "Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)",
          keySequence: ["2"],
          highlighted: false,
          readOnly: true,
          // Accept-edits mode, not a remembered rule for this file: stays read-only on every card.
          modeChange: true,
        },
        { index: 3, scope: "deny", label: "No", keySequence: ["3"], highlighted: false, readOnly: false },
      ]);
      expect(parseInputBox("claude", screen).kind).toBe("unknown");

      const h = makeApprovalHarness(screen, "claude");
      const snap = await h.support.snapshotApprovals!(h.target, null, h.signal, h.ctx);
      const pending = snap !== "unsupported" ? snap.pending[0]! : null;
      expect(await h.support.resolveApproval!(h.target, pending!.id, { type: "allow" }, h.signal, h.ctx)).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes", optionScope: "once" },
      });
      expect(h.sentKeys).toEqual([["enter"]]);
    });

    it("parses the real Codex command approval (once / don't ask again for this prefix / no)", async () => {
      const { screen, meta } = find("codex", "approval-command");
      expect(meta.cliVersion).toMatch(/^codex-cli /);
      expect(detectTmuxScreenStatus("codex", screen)).toBe("blocked");

      const parsed = parseDialog(screen, "Codex", "codex");
      expect(parsed.title).toBe("Codex: Do you want to allow this touch command to run outside the read-only sandbox?");
      // The decision identity carries the question and the command, so a different command is a new card.
      expect(parsed.key).toContain("would you like to run the following command?");
      expect(parsed.key).toContain("$ touch paseo_tui_fixture.txt");
      expect(parsed.preview).toContain("$ touch PASEO_TUI_FIXTURE.txt");
      expect(parsed.preview).not.toContain("Press enter to confirm");
      expect(parsed.contextPreview).not.toContain("› 1. Yes, proceed (y)");
      expect(parsed.detail).toEqual({ type: "shell", command: "touch PASEO_TUI_FIXTURE.txt" });
      expect(parsed.highlighted).toBe("Yes, proceed (y)");
      expect(parsed.options).toEqual([
        { index: 1, scope: "once", label: "Yes, proceed (y)", keySequence: ["enter"], highlighted: true, readOnly: false },
        {
          // A standing grant for a command prefix is never pressable from the phone.
          index: 2,
          scope: "persistent",
          label: "Yes, and don't ask again for commands that start with `touch PASEO_TUI_FIXTURE.txt` (p)",
          keySequence: ["2"],
          highlighted: false,
          readOnly: true,
        },
        {
          index: 3,
          scope: "deny",
          label: "No, and tell Codex what to do differently (esc)",
          keySequence: ["esc"],
          highlighted: false,
          readOnly: false,
        },
      ]);
      expect(parseInputBox("codex", screen).kind).toBe("unknown");

      const h = makeApprovalHarness(screen, "codex");
      const snap = await h.support.snapshotApprovals!(h.target, null, h.signal, h.ctx);
      const pending = snap !== "unsupported" ? snap.pending : [];
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({ kind: "tool", options: parsed.options });
      expect(await h.support.resolveApproval!(h.target, pending[0]!.id, { type: "allow" }, h.signal, h.ctx)).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes, proceed (y)", optionScope: "once" },
      });
      expect(h.sentKeys).toEqual([["enter"]]);

      const d = makeApprovalHarness(screen, "codex");
      const denySnap = await d.support.snapshotApprovals!(d.target, null, d.signal, d.ctx);
      const denyPending = denySnap !== "unsupported" ? denySnap.pending[0]! : null;
      expect(await d.support.resolveApproval!(d.target, denyPending!.id, { type: "deny" }, d.signal, d.ctx)).toMatchObject({
        type: "resolved",
        outcome: { outcome: "denied", optionScope: "deny" },
      });
      expect(d.sentKeys).toEqual([["esc"]]);
    });

    it("parses the real Antigravity shell command approval (4 options: once / conversation session / persistent / cancel) (#440)", async () => {
      const { screen, meta } = find("agy", "approval-command");
      expect(meta.cliVersion).toMatch(/^\d+\.\d+/);
      expect(detectTmuxScreenStatus("agy", screen)).toBe("blocked");
      const parsed = parseDialog(screen, "Antigravity", "agy");
      expect(parsed.key).not.toBeNull();
      expect(parsed.truncated).toBe(false);
      expect(parsed.optionsNumbered).toBe(true);
      expect(parsed.optionsNavigable).toBe(true);
      expect(parsed.optionsBottomCutOff).toBe(false);
      expect(parsed.optionsKey).toBeTruthy();
      expect(parsed.detail).toEqual({ type: "shell", command: "touch PASEO_TUI_FIXTURE.txt" });
      expect(parsed.highlighted).toBe("Yes, run command");
      expect(computeAllowScope(parsed)).toBe("once");
      expect(parsed.options).toEqual([
        { index: 1, scope: "once", label: "Yes, run command", keySequence: ["enter"], highlighted: true, readOnly: false },
        {
          index: 2,
          scope: "session",
          label: "Yes, and always allow in this conversation for commands that start with 'touch'",
          keySequence: ["2"],
          highlighted: false,
          readOnly: true,
        },
        {
          index: 3,
          scope: "persistent",
          label: "Yes, and always allow for commands that start with 'touch' (Persist to settings.json)",
          keySequence: ["3"],
          highlighted: false,
          readOnly: true,
        },
        { index: 4, scope: "deny", label: "No, cancel", keySequence: ["esc"], highlighted: false, readOnly: false },
      ]);
      expect(parseInputBox("agy", screen).kind).toBe("unknown");

      const h = makeApprovalHarness(screen, "agy");
      const snap = await h.support.snapshotApprovals!(h.target, null, h.signal, h.ctx);
      const pending = snap !== "unsupported" ? snap.pending : [];
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({ kind: "tool", options: parsed.options });
      expect(await h.support.resolveApproval!(h.target, pending[0]!.id, { type: "allow" }, h.signal, h.ctx)).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes, run command", optionScope: "once" },
      });
      expect(h.sentKeys).toEqual([["enter"]]);

      const d = makeApprovalHarness(screen, "agy");
      const denySnap = await d.support.snapshotApprovals!(d.target, null, d.signal, d.ctx);
      const denyPending = denySnap !== "unsupported" ? denySnap.pending[0]! : null;
      expect(await d.support.resolveApproval!(d.target, denyPending!.id, { type: "deny" }, d.signal, d.ctx)).toMatchObject({
        type: "resolved",
        outcome: { outcome: "denied", optionLabel: "No, cancel", optionScope: "deny" },
      });
      expect(d.sentKeys).toEqual([["esc"]]);
    });

    it("parses real Claude Code main-thread Bash approval captured while a synchronous PermissionRequest hook waits (#440)", async () => {
      const fixture = items.find((item) => item.meta.agent === "claude" && item.meta.scenario === "approval-bash-hook-wait");
      expect(fixture).toBeDefined();
      expect(fixture!.meta.captureMode).toBe("safe");
      expect(fixture!.meta.expectedStatus).toBe("blocked");
      expect(fixture!.meta.expectedDialog).toBe(true);
      const { screen } = fixture!;

      expect(detectTmuxScreenStatus("claude", screen)).toBe("blocked");
      expect(parseInputBox("claude", screen).kind).toBe("unknown");

      const parsed = parseDialog(screen, "Claude Code", "claude");
      expect(parsed.title).toBe("Claude Code: Do you want to proceed?");
      expect(parsed.key).toContain("touch paseo_tui_fixture.txt");
      expect(parsed.truncated).toBe(false);
      expect(parsed.optionsNumbered).toBe(true);
      expect(parsed.optionsNavigable).toBe(true);
      expect(parsed.optionsBottomCutOff).toBe(false);
      expect(parsed.optionsKey).toBeTruthy();
      expect(parsed.detail).toEqual({ type: "shell", command: "touch PASEO_TUI_FIXTURE.txt" });
      expect(parsed.highlighted).toBe("Yes");
      expect(computeAllowScope(parsed)).toBe("once");
      expect(parsed.options.map((opt) => [opt.index, opt.scope, opt.highlighted, opt.readOnly, opt.label])).toEqual([
        [1, "once", true, false, "Yes"],
        [2, "persistent", false, true, "Yes, and always allow access to /tmp/pmx-workspace from this project"],
        [3, "persistent", false, true, "Yes, and switch to auto mode · auto mode handles these prompts for you"],
        [4, "deny", false, false, "No"],
      ]);

      // Must remain actionable via TUI fallback if the synchronous hook exits empty.
      const h = makeApprovalHarness(screen, "claude");
      const snap = await h.support.snapshotApprovals!(h.target, null, h.signal, h.ctx);
      const pending = snap !== "unsupported" ? snap.pending[0]! : null;
      expect(await h.support.resolveApproval!(h.target, pending!.id, { type: "allow" }, h.signal, h.ctx)).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes", optionScope: "once" },
      });
      expect(h.sentKeys).toEqual([["enter"]]);
    });

    it("approves real Claude Bash and Codex command fixtures even when command previews contain ---, ===, unified diffs, and live spinner ticks (#154)", async () => {
      const claudeBase = find("claude", "approval-bash").screen;
      const claudeWithDiff = claudeBase.replace(
        " touch PASEO_TUI_FIXTURE.txt",
        [
          " git apply <<'EOF'",
          " ---",
          " ===",
          " --- a/file.txt",
          " +++ b/file.txt",
          " @@ -1,2 +1,3 @@",
          " -old",
          " +new",
          " EOF",
        ].join("\n"),
      );
      const parsedClaude = parseDialog(claudeWithDiff, "Claude Code", "claude");
      expect(parsedClaude.options).toHaveLength(4);
      expect(parsedClaude.highlightedOption).toMatchObject({ index: 1, scope: "once", label: "Yes" });

      let claudeFrame = 0;
      const claudeSpinner = ["⠋", "⠙", "⠹", "⠸"] as const;
      const claudeDriver = createDeterministicTuiReplayDriver(
        {
          agent: "claude",
          label: "Claude Code",
          steps: [{ label: "claude-diff-spin", screen: `${claudeSpinner[0]} working\n${claudeWithDiff}`, status: "blocked" }],
        },
        {
          onBeforeGuardedSend: (_n, _params, api) => {
            claudeFrame += 1;
            api.setScreen(`${claudeSpinner[claudeFrame % claudeSpinner.length]} working\n${claudeWithDiff}`);
          },
        },
      );
      const claudeSnap = await claudeDriver.snap();
      expect(await claudeDriver.resolve(claudeSnap.pending[0]!.id, "allow")).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes", optionScope: "once" },
      });
      expect(claudeDriver.sentKeys).toEqual([["enter"]]);

      const codexBase = find("codex", "approval-command").screen;
      const codexWithDiff = codexBase.replace(
        "  $ touch PASEO_TUI_FIXTURE.txt",
        [
          "  $ git apply <<'EOF'",
          "  ---",
          "  ===",
          "  --- a/file.txt",
          "  +++ b/file.txt",
          "  @@ -1,2 +1,3 @@",
          "  -old",
          "  +new",
          "  EOF",
        ].join("\n"),
      );
      const parsedCodex = parseDialog(codexWithDiff, "Codex", "codex");
      expect(parsedCodex.options).toHaveLength(3);
      expect(parsedCodex.highlightedOption).toMatchObject({ index: 1, scope: "once", label: "Yes, proceed (y)" });

      let codexFrame = 0;
      const codexDriver = createDeterministicTuiReplayDriver(
        {
          agent: "codex",
          label: "Codex",
          steps: [{ label: "codex-diff-spin", screen: codexWithDiff.replace("• Running", "⠋ Running"), status: "blocked" }],
        },
        {
          onBeforeGuardedSend: (_n, _params, api) => {
            codexFrame += 1;
            api.setScreen(codexWithDiff.replace("• Running", `${claudeSpinner[codexFrame % claudeSpinner.length]} Running`));
          },
        },
      );
      const codexSnap = await codexDriver.snap();
      expect(await codexDriver.resolve(codexSnap.pending[0]!.id, "allow")).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes, proceed (y)", optionScope: "once" },
      });
      expect(codexDriver.sentKeys).toEqual([["enter"]]);

      // Cutting off the real Codex fixture right before the options block must still refuse Allow cleanly.
      const codexCutOff = codexWithDiff.slice(0, codexWithDiff.indexOf("› 1. Yes, proceed (y)"));
      const parsedCutOff = parseDialog(codexCutOff, "Codex", "codex");
      expect(parsedCutOff.options).toEqual([]);
      expect(parsedCutOff.highlightedOption).toBeNull();
      const cutDriver = createDeterministicTuiReplayDriver({
        agent: "codex",
        label: "Codex",
        steps: [{ label: "codex-cutoff", screen: codexCutOff, status: "blocked" }],
      });
      const cutSnap = await cutDriver.snap();
      expect(await cutDriver.resolve(cutSnap.pending[0]!.id, "allow")).toMatchObject({
        type: "rejected",
        code: "unsafe_selection",
      });
      expect(cutDriver.sentKeys).toEqual([]);
    });
  });

  describe("real captured Antigravity (agy) ANSI prompt-guard fixtures (capture-pane -e)", () => {
    const findAgyAnsi = (scenario: string): LoadedFixture => {
      const fixture = items.find((item) => item.meta.agent === "agy" && item.meta.scenario === scenario);
      expect(fixture, `agy/${scenario}`).toBeDefined();
      expect(fixture!.meta.captureArgs, `agy/${scenario}`).toContain("-e");
      expect(fixture!.meta.captureMode, `agy/${scenario}`).toBe("safe");
      expect(fixture!.meta.expectedStatus, `agy/${scenario}`).toBe("idle");
      expect(fixture!.meta.expectedDialog, `agy/${scenario}`).toBe(false);
      expect(fixture!.screen, `agy/${scenario} should contain ANSI SGR codes`).toMatch(/\x1b\[[0-9;]*m/);
      return fixture!;
    };

    it("classifies real agy idle Auto-mode SGR 90 placeholder as empty both with and without ANSI", () => {
      const { screen } = findAgyAnsi("idle-ansi");
      expect(screen).toContain("\x1b[90mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[39m");
      expect(parseInputBox("agy", screen)).toEqual({ kind: "empty" });
      expect(parseInputBox("agy", stripAnsi(screen))).toEqual({ kind: "empty" });
    });

    it("classifies real agy empty idle composer as empty both with and without ANSI", () => {
      const { screen } = findAgyAnsi("idle-empty-ansi");
      expect(parseInputBox("agy", screen)).toEqual({ kind: "empty" });
      expect(parseInputBox("agy", stripAnsi(screen))).toEqual({ kind: "empty" });
    });

    it("extracts and verifies a real agy single-line draft in default foreground styling", () => {
      const { screen } = findAgyAnsi("draft-ansi");
      expect(parseInputBox("agy", screen)).toEqual({
        kind: "draft",
        text: "explain how reconnect backoff works",
      });
      expect(verifyPastedInput("agy", screen, "explain how reconnect backoff works")).toEqual({ ok: true });
      expect(verifyPastedInput("agy", screen, "unrelated prompt")).toEqual({ ok: false, reason: "mismatch" });
    });

    it("detects real agy @ mention completion popup and blocks submission", () => {
      const { screen } = findAgyAnsi("mention-popup-ansi");
      expect(parseInputBox("agy", screen)).toEqual({
        kind: "completion_menu",
        menuKind: "mention",
        text: "inspect @",
      });
      expect(verifyPastedInput("agy", screen, "inspect @")).toEqual({ ok: false, reason: "completion_menu" });
    });

    it("detects real agy partial slash popup (/co -> /config) and refuses ambiguous Enter", () => {
      const { screen } = findAgyAnsi("slash-popup-ansi");
      expect(parseInputBox("agy", screen)).toEqual({
        kind: "completion_menu",
        menuKind: "slash",
        text: "/co",
        highlightedSlashCommands: ["/config"],
      });
      expect(verifyPastedInput("agy", screen, "/co")).toEqual({ ok: false, reason: "completion_menu" });
    });

    it("allows exact highlighted bare slash command (/compact) while popup is open", () => {
      const { screen } = findAgyAnsi("slash-bare-ansi");
      expect(parseInputBox("agy", screen)).toEqual({
        kind: "completion_menu",
        menuKind: "slash",
        text: "/compact",
        highlightedSlashCommands: ["/compact"],
      });
      expect(verifyPastedInput("agy", screen, "/compact")).toEqual({ ok: true });
    });

    it("dismisses popup and hint row for free-form /cmd args (/compact keep summary) so submission passes", () => {
      const { screen } = findAgyAnsi("slash-cmd-args-ansi");
      expect(stripAnsi(screen)).not.toContain("↑/↓ Navigate");
      expect(parseInputBox("agy", screen)).toEqual({
        kind: "draft",
        text: "/compact keep summary",
      });
      expect(verifyPastedInput("agy", screen, "/compact keep summary")).toEqual({ ok: true });
    });

    it("keeps argument-completion /cmd args (/model gemini) in completion_menu so Enter is withheld", () => {
      const { screen } = findAgyAnsi("slash-cmd-args-popup-ansi");
      expect(stripAnsi(screen)).toContain("↑/↓ Navigate");
      expect(parseInputBox("agy", screen)).toEqual({
        kind: "completion_menu",
        menuKind: "slash",
        text: "/model gemini",
        highlightedArgTokens: ["gemini-4-neon-high"],
      });
      expect(verifyPastedInput("agy", screen, "/model gemini")).toEqual({ ok: false, reason: "completion_menu" });
    });

    it("allows exact highlighted argument match (/model gemini-4-neon-high) while popup is open", () => {
      const { screen } = findAgyAnsi("slash-cmd-args-exact-ansi");
      const plain = stripAnsi(screen);
      expect(plain).toContain("↑/↓ Navigate");
      expect(parseInputBox("agy", screen)).toEqual({
        kind: "completion_menu",
        menuKind: "slash",
        text: "/model gemini-4-neon-high",
        highlightedArgTokens: ["gemini-4-neon-high"],
      });
      expect(verifyPastedInput("agy", screen, "/model gemini-4-neon-high")).toEqual({ ok: true });
      expect(verifyPastedInput("agy", plain, "/model gemini-4-neon-high")).toEqual({ ok: true });
      expect(verifyPastedInput("agy", plain, "/model gemini-4-neon")).toEqual({ ok: false, reason: "completion_menu" });
    });

    it("refuses ambiguous highlighted argument prefix (/model gemini-4-carbon -> gemini-4-carbon-medium)", () => {
      const { screen } = findAgyAnsi("slash-cmd-args-ambiguous-ansi");
      const plain = stripAnsi(screen);
      expect(plain).toContain("↑/↓ Navigate");
      expect(parseInputBox("agy", screen)).toEqual({
        kind: "completion_menu",
        menuKind: "slash",
        text: "/model gemini-4-carbon",
        highlightedArgTokens: ["gemini-4-carbon-medium"],
      });
      expect(verifyPastedInput("agy", screen, "/model gemini-4-carbon")).toEqual({
        ok: false,
        reason: "completion_menu",
      });
      expect(verifyPastedInput("agy", plain, "/model gemini-4-carbon")).toEqual({
        ok: false,
        reason: "completion_menu",
      });
    });

    it("treats empty `No matches` slash popup (/zzqnotacommand) with zero candidates as draft so exact submission passes", () => {
      const { screen } = findAgyAnsi("slash-no-matches-ansi");
      const plain = stripAnsi(screen);
      expect(plain).toContain("No matches");
      expect(plain).toContain("↑/↓ Navigate");
      expect(parseInputBox("agy", screen)).toEqual({
        kind: "draft",
        text: "/zzqnotacommand",
      });
      expect(verifyPastedInput("agy", screen, "/zzqnotacommand")).toEqual({ ok: true });
      expect(verifyPastedInput("agy", plain, "/zzqnotacommand")).toEqual({ ok: true });
      expect(verifyPastedInput("agy", plain, "/other")).toEqual({ ok: false, reason: "mismatch" });
    });

    it("treats empty `No matches` argument popup (/model zzqnotamodel) with zero candidates as draft so exact submission passes", () => {
      const { screen } = findAgyAnsi("slash-cmd-args-no-matches-ansi");
      const plain = stripAnsi(screen);
      expect(plain).toContain("No matches");
      expect(plain).toContain("↑/↓ Navigate");
      expect(parseInputBox("agy", screen)).toEqual({
        kind: "draft",
        text: "/model zzqnotamodel",
      });
      expect(verifyPastedInput("agy", screen, "/model zzqnotamodel")).toEqual({ ok: true });
      expect(verifyPastedInput("agy", plain, "/model zzqnotamodel")).toEqual({ ok: true });
      expect(verifyPastedInput("agy", plain, "/model other")).toEqual({ ok: false, reason: "mismatch" });
    });

    it("detects real agy bash mode (! git status) and blocks submission", () => {
      const { screen } = findAgyAnsi("bash-mode-ansi");
      expect(parseInputBox("agy", screen)).toEqual({
        kind: "bash_mode",
        text: "git status",
      });
      expect(verifyPastedInput("agy", screen, "git status")).toEqual({ ok: false, reason: "bash_mode" });
    });
  });

  it("does not misclassify Codex Braille-art startup banners as working spinners while keeping single-glyph spinners working", () => {
    const codexBrailleBannerIdle = [
      "  >_ OpenAI Codex (v0.174.0)",
      "     /tmp/pmx-workspace",
      "                                                       ⢀⣀⣀⣀⣀",
      "                                                ⠈⠻⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣛⠋  ⣀⣠⣾⣿⣿⡟⠉",
      "                                                   ⠉⠙⠛⠛⠛⠛⠿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠿⠋",
      "                                                           ⠉⠛⠛⠛⠛⠛⠋⠁",
      "────────────────────────────────────────────────────────────────────────",
      "› Ask Codex to do anything",
      "────────────────────────────────────────────────────────────────────────",
      "  GPT-6.2-Sol default · /tmp/pmx-workspace",
      "  ← for agents · ? for shortcuts",
    ].join("\n");
    expect(detectTmuxScreenStatus("codex", codexBrailleBannerIdle)).toBe("idle");
    expect(detectTmuxScreenStatus("codex", "⠋ Thinking about your request...\n› ")).toBe("working");
  });

  it("does not treat generic picker footers as blocked dialogs", () => {
    // pi-tui SelectList (/model, /resume, /settings, /tree) shares its footer with the trust prompt.
    const piModelPicker = [
      "────────────────────────────────────────",
      " Select model",
      " → claude-sonnet-5-5",
      "   claude-opus-5-5",
      "   gpt-6.2",
      "",
      " ↑↓ navigate  enter select  escape/ctrl+c cancel",
      "────────────────────────────────────────",
    ].join("\n");
    expect(detectTmuxScreenStatus("pi", piModelPicker)).not.toBe("blocked");
    // Claude's unnumbered pickers use the same footer as its trust prompt.
    const claudePicker = [
      " Select model",
      " ❯ Default (recommended)",
      "   Opus",
      "   Haiku",
      "",
      " Enter to confirm · Esc to cancel",
    ].join("\n");
    expect(detectTmuxScreenStatus("claude", claudePicker)).not.toBe("blocked");
  });

  describe("real captured interactive frame sequences", () => {
    it("checks in genuine provenance-backed interactive sequences for claude, codex, pi, and agy with clean redaction", () => {
      expect(sequences.length).toBeGreaterThanOrEqual(7);
      const agentsCovered = new Set(sequences.map((seq) => seq.meta.agent));
      expect([...agentsCovered].sort()).toEqual(["agy", "claude", "codex", "pi"]);

      for (const { meta, steps } of sequences) {
        const seqId = `${meta.agent}/${meta.scenario}`;
        expect(meta.schemaVersion, seqId).toBe(1);
        expect(meta.kind, seqId).toBe("sequence");
        expect(["safe", "prompts"], seqId).toContain(meta.captureMode);
        expect(meta.cliVersion.trim().length, seqId).toBeGreaterThan(0);
        expect(meta.tmuxVersion, seqId).toMatch(/^tmux\s+/i);
        expect(steps.length, seqId).toBeGreaterThanOrEqual(2);

        const expectedSequenceSha = createHash("sha256")
          .update(
            JSON.stringify(steps.map((s) => ({ label: s.label, keys: s.keys, screenSha256: s.screenSha256 }))),
          )
          .digest("hex");
        expect(meta.sequenceSha256, seqId).toBe(expectedSequenceSha);

        for (const arg of meta.argv) {
          expect(arg, `${seqId} argv leaked home path`).not.toMatch(
            /\/(?:Users|home)\/(?!fixture-user\b)[A-Za-z0-9._-]+/,
          );
          expect(arg, `${seqId} argv leaked temp cwd`).not.toMatch(/\/tmp\/pmx-(?:cwd|cfg|tui)-/);
        }

        for (const [idx, step] of steps.entries()) {
          const stepId = `${seqId}[${idx}:${step.label}]`;
          expect(step.index, stepId).toBe(idx);
          if (idx === 0) {
            expect(step.keys, stepId).toBeNull();
            expect(step.tmuxKeys, stepId).toBeNull();
            expect(step.paneDead, stepId).toBe(false);
          } else {
            // A step either sends keys or a bracketed paste.
            expect(Array.isArray(step.keys) && (step.keys.length > 0 || typeof step.paste === "string"), stepId).toBe(true);
            expect(step.tmuxKeys, stepId).toEqual(step.keys!.map(mapPluginKeyToTmux));
          }

          const actualSha = createHash("sha256").update(step.screen).digest("hex");
          expect(step.screenSha256, stepId).toBe(actualSha);

          // Privacy & hygiene checks on BOTH raw and ANSI-stripped frames.
          for (const variant of [step.screen, stripAnsi(step.screen)]) {
            expect(variant, `${stepId} leaked /Users/`).not.toMatch(/\/Users\/[A-Za-z0-9._-]+/);
            expect(variant, `${stepId} leaked /home/<user>`).not.toMatch(
              /\/home\/(?!fixture-user\b)[A-Za-z0-9._-]+/,
            );
            expect(variant, `${stepId} leaked /private/tmp/`).not.toMatch(/\/private\/tmp\//);
            expect(variant, `${stepId} leaked unredacted temp path`).not.toMatch(
              /\/tmp\/pmx-(?!workspace\b|config\b)[A-Za-z0-9._-]+/,
            );
            expect(variant, `${stepId} leaked real email`).not.toMatch(
              /\b[A-Za-z0-9._%+-]+@(?!example\.test\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
            );
            expect(variant, `${stepId} leaked API key`).not.toMatch(
              /\b(?:sk-ant-[A-Za-z0-9._-]{8,}|sk-[A-Za-z0-9._-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{20,})\b/,
            );
            expect(variant, `${stepId} leaked bearer token`).not.toMatch(
              /\bBearer\s+(?!<REDACTED_TOKEN>)[A-Za-z0-9._~+/-]{8,}/i,
            );
          }

          if (!step.paneDead) {
            const visible = meta.captureArgs.includes("-e") ? stripAnsi(step.screen) : step.screen;
            expect(detectTmuxScreenStatus(meta.agent, visible), `${stepId} (${meta.cliVersion})`).toBe(
              step.expectedStatus,
            );
          }
        }
      }
    });

    it("replays recorded trust-prompt Allow and Deny sequences for claude, codex, pi, and agy", async () => {
      // Claude two-step Allow: initial (No, exit) -> Down (Yes, I trust this folder) -> Enter (idle)
      const claudeAllow = createDeterministicTuiReplayDriver(
        sequenceToReplayScript(loadRecordedTuiSequence("claude", "trust-prompt-allow")),
      );
      const claudeSnap = await claudeAllow.snap();
      expect(claudeSnap.pending).toHaveLength(1);
      expect(await claudeAllow.resolve(claudeSnap.pending[0]!.id, "allow")).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes, I trust this folder", optionScope: "persistent" },
      });
      expect(claudeAllow.sentKeys).toEqual([["down"], ["enter"]]);
      expect(claudeAllow.stepIndex).toBe(2);
      expect(claudeAllow.currentStatus).toBe("idle");

      // Codex & Pi single-step Allow: initial -> Enter (idle)
      for (const [agent, expectedLabel] of [
        ["codex", "Trust and continue"],
        ["pi", "Trust"],
      ] as const) {
        const driver = createDeterministicTuiReplayDriver(
          sequenceToReplayScript(loadRecordedTuiSequence(agent, "trust-prompt-allow")),
        );
        const snap = await driver.snap();
        expect(snap.pending, agent).toHaveLength(1);
        expect(await driver.resolve(snap.pending[0]!.id, "allow"), agent).toMatchObject({
          type: "resolved",
          outcome: { outcome: "approved", optionLabel: expectedLabel, optionScope: "persistent" },
        });
        expect(driver.sentKeys, agent).toEqual([["enter"]]);
        expect(driver.stepIndex, agent).toBe(1);
        expect(driver.currentStatus, agent).toBe("idle");
      }

      // Deny sequences for claude, codex, pi
      for (const agent of ["claude", "codex", "pi"] as const) {
        const driver = createDeterministicTuiReplayDriver(
          sequenceToReplayScript(loadRecordedTuiSequence(agent, "trust-prompt-deny")),
        );
        const snap = await driver.snap();
        expect(snap.pending, agent).toHaveLength(1);
        expect(await driver.resolve(snap.pending[0]!.id, "deny"), agent).toMatchObject({
          type: "resolved",
          outcome: { outcome: "denied", optionScope: "deny" },
        });
        expect(driver.sentKeys, agent).toEqual([["esc"]]);
        expect(driver.stepIndex, agent).toBe(1);
      }

      // Antigravity nav-deny: initial (> Yes) -> Down (> No) -> Up (> Yes) keeps dialog key stable
      const agyNavSeq = loadRecordedTuiSequence("agy", "trust-prompt-nav-deny");
      const parsedInitial = parseDialog(agyNavSeq.steps[0]!.screen, "Antigravity", "agy");
      const parsedAfterDown = parseDialog(agyNavSeq.steps[1]!.screen, "Antigravity", "agy");
      const parsedAfterUp = parseDialog(agyNavSeq.steps[2]!.screen, "Antigravity", "agy");
      expect(parsedInitial.highlighted).toBe("Yes, I trust this folder");
      expect(parsedAfterDown.highlighted).toBe("No, exit");
      expect(parsedAfterUp.highlighted).toBe("Yes, I trust this folder");
      expect(parsedAfterDown.key).toBe(parsedInitial.key);
      expect(parsedAfterUp.key).toBe(parsedInitial.key);
    });

    it("keeps optionsKey, dialog key, navigability, and scopes consistent across recorded tool-approval arrow-navigation sequences (#440)", () => {
      const cases = [
        {
          agent: "agy" as const,
          scenario: "approval-command-nav-deny",
          expectedScopes: ["once", "session", "persistent", "deny"] as const,
          expectedHighlights: [
            "Yes, run command",
            "Yes, and always allow in this conversation for commands that start with 'touch'",
            "Yes, run command",
          ],
          expectedKeys: [null, ["down"], ["up"], ["esc"]],
        },
        {
          agent: "codex" as const,
          scenario: "approval-command-nav-deny",
          expectedScopes: ["once", "persistent", "deny"] as const,
          expectedHighlights: [
            "Yes, proceed (y)",
            "Yes, and don't ask again for commands that start with `touch PASEO_TUI_FIXTURE.txt` (p)",
            "Yes, proceed (y)",
          ],
          expectedKeys: [null, ["down"], ["up"], ["esc"]],
        },
        {
          agent: "claude" as const,
          scenario: "approval-bash-nav-deny",
          expectedScopes: ["once", "persistent", "persistent", "deny"] as const,
          expectedHighlights: [
            "Yes",
            "Yes, and always allow access to /tmp/pmx-workspace from this project",
            "Yes, and switch to auto mode · auto mode handles these prompts for you",
            "Yes, and always allow access to /tmp/pmx-workspace from this project",
          ],
          expectedKeys: [null, ["down"], ["down"], ["up"], ["esc"]],
        },
        {
          agent: "claude" as const,
          scenario: "approval-write-nav-deny",
          expectedScopes: ["once", "session", "deny"] as const,
          expectedHighlights: [
            "Yes",
            "Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)",
            "No",
            "Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)",
          ],
          expectedKeys: [null, ["down"], ["down"], ["up"], ["esc"]],
        },
      ];

      for (const tc of cases) {
        const seq = loadRecordedTuiSequence(tc.agent, tc.scenario);
        const seqId = `${tc.agent}/${tc.scenario}`;
        expect(seq.steps.map((s) => s.keys), seqId).toEqual(tc.expectedKeys);

        const navCount = tc.expectedHighlights.length;
        let baselineKey: string | null = null;
        let baselineOptionsKey: string | null = null;

        for (let i = 0; i < navCount; i++) {
          const step = seq.steps[i]!;
          const stepId = `${seqId}[${i}:${step.label}]`;
          expect(detectTmuxScreenStatus(tc.agent, step.screen), stepId).toBe("blocked");

          const parsed = parseDialog(step.screen, HARNESS_LABELS[tc.agent], tc.agent);
          expect(parsed.key, stepId).not.toBeNull();
          expect(parsed.optionsKey, stepId).toBeTruthy();
          expect(parsed.truncated, stepId).toBe(false);
          expect(parsed.optionsNumbered, stepId).toBe(true);
          expect(parsed.optionsNavigable, stepId).toBe(true);
          expect(parsed.optionsBottomCutOff, stepId).toBe(false);
          expect(parsed.ambiguousCursor, stepId).toBe(false);
          expect(parsed.options.map((o) => o.scope), stepId).toEqual([...tc.expectedScopes]);
          expect(parsed.highlighted, stepId).toBe(tc.expectedHighlights[i]);
          expect(parsed.highlightedOption?.label, stepId).toBe(tc.expectedHighlights[i]);
          expect(parsed.options.filter((o) => o.highlighted), stepId).toHaveLength(1);
          expect(computeAllowScope(parsed), stepId).toBe("once");
          expect(parseInputBox(tc.agent, step.screen).kind, stepId).toBe("unknown");

          if (baselineKey === null) {
            baselineKey = parsed.key;
            baselineOptionsKey = parsed.optionsKey ?? null;
          } else {
            expect(parsed.key, `${stepId} dialog key stability`).toBe(baselineKey);
            expect(parsed.optionsKey, `${stepId} optionsKey stability`).toBe(baselineOptionsKey);
          }
        }

        // Final Esc step dismisses the dialog cleanly without running the tool.
        const escStep = seq.steps[navCount]!;
        const escId = `${seqId}[${navCount}:${escStep.label}]`;
        expect(escStep.expectedDialog, escId).toBe(false);
        expect(detectTmuxScreenStatus(tc.agent, escStep.screen), escId).toBe("idle");
        expect(parseDialog(escStep.screen, HARNESS_LABELS[tc.agent], tc.agent).key, escId).toBeNull();
      }
    });
  });
});

describe("capture-tui-fixtures script helpers", () => {
  it("parses CLI flags and rejects invalid agents or geometry", () => {
    expect(parseArgs([])).toMatchObject({
      agents: ["claude", "codex", "pi", "agy"],
      diff: false,
      ansi: false,
      includePrompts: false,
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      help: false,
    });
    expect(
      parseArgs(["--agents", "claude,pi,claude", "--diff", "--ansi", "--include-prompts", "--cols", "100", "--rows", "32", "--out", "/tmp/out"]),
    ).toMatchObject({
      agents: ["claude", "pi"],
      diff: true,
      ansi: true,
      includePrompts: true,
      cols: 100,
      rows: 32,
      outDir: path.resolve("/tmp/out"),
    });
    expect(parseArgs([]).scenarios).toBeNull();
    expect(parseArgs(["--scenarios", "approval-bash, approval-write,approval-bash"]).scenarios).toEqual([
      "approval-bash",
      "approval-write",
    ]);
    expect(() => parseArgs(["--scenarios", " , "])).toThrow(/--scenarios/);
    expect(() => parseArgs(["--agents", "unknown"])).toThrow(/Unsupported agent/);
    expect(() => parseArgs(["--cols", "10"])).toThrow(/--cols/);
    expect(() => parseArgs(["--bogus"])).toThrow(/Unknown argument/);
  });

  it("keeps LLM-backed scenarios opt-in behind --include-prompts", () => {
    const safeSpecs = buildScenarioSpecs(["claude", "codex", "pi", "agy"], false);
    expect(safeSpecs.every((spec) => spec.captureMode === "safe")).toBe(true);
    expect(safeSpecs.length).toBeGreaterThanOrEqual(8);
    const agyAnsiScenarios = safeSpecs.filter((spec) => spec.agent === "agy" && spec.captureAnsi === true);
    expect(agyAnsiScenarios.map((spec) => spec.scenario)).toEqual(
      expect.arrayContaining([
        "idle-ansi",
        "idle-empty-ansi",
        "draft-ansi",
        "mention-popup-ansi",
        "slash-popup-ansi",
        "slash-bare-ansi",
        "slash-cmd-args-ansi",
        "slash-cmd-args-popup-ansi",
        "slash-cmd-args-exact-ansi",
        "slash-cmd-args-ambiguous-ansi",
        "slash-no-matches-ansi",
        "slash-cmd-args-no-matches-ansi",
        "bash-mode-ansi",
      ]),
    );

    const withPrompts = buildScenarioSpecs(["claude", "codex", "pi", "agy"], true);
    expect(withPrompts.some((spec) => spec.captureMode === "prompts")).toBe(true);
    expect(withPrompts.length).toBeGreaterThan(safeSpecs.length);

    // Safe-mode zero-token cut-off & hook-wait approval captures use a local loopback fake API (never real LLM calls).
    expect(safeSpecs.find((spec) => spec.agent === "claude" && spec.scenario === "approval-bash-cutoff")).toMatchObject({
      captureMode: "safe",
      isolatedConfig: true,
      expectedStatus: "blocked",
      expectedDialog: true,
    });
    expect(safeSpecs.find((spec) => spec.agent === "claude" && spec.scenario === "approval-bash-hook-wait")).toMatchObject({
      captureMode: "safe",
      isolatedConfig: true,
      expectedStatus: "blocked",
      expectedDialog: true,
    });

    // Opt-in LLM approval captures run in isolated config dirs (host auth is passed in, never the host config) and expect a dialog.
    const promptApprovals = withPrompts.filter((spec) => spec.captureMode === "prompts" && spec.scenario.startsWith("approval-"));
    expect(promptApprovals.map((spec) => `${spec.agent}/${spec.scenario}`)).toEqual(
      expect.arrayContaining(["claude/approval-bash", "claude/approval-write", "codex/approval-command"]),
    );
    for (const spec of promptApprovals.filter((s) => s.agent === "claude" || s.agent === "codex")) {
      expect(spec, spec.scenario).toMatchObject({ captureMode: "prompts", isolatedConfig: true, expectedStatus: "blocked", expectedDialog: true });
      expect(typeof spec.interact).toBe("function");
    }
  });

  it("does not redact a hostname that is just an agent/product name (would rewrite the TUI's own branding)", () => {
    const { text, redactions } = redactScreenText("Claude Code v2.1.341\n codex-host Codex\n", { hostname: "claude", username: "root" });
    expect(text).toBe("Claude Code v2.1.341\n codex-host Codex\n");
    expect(redactions).toEqual([]);
    expect(redactScreenText("on build-box-7 now\n", { hostname: "build-box-7" }).text).toBe("on fixture-host now\n");
  });

  it("redacts temp dirs, home paths, usernames, hostnames, emails, and secrets cleanly", () => {
    const raw = [
      "Workspace: /private/tmp/pmx-cwd-abc123",
      "Parent: /private/tmp",
      "Home: /Users/alice/projects/demo",
      "Host: alice-mbp.local (alice)",
      "Email: alice@corp.example.com",
      "Key: sk-ant-api03-secretvalue1234567890",
      "Auth: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
      "",
      "",
    ].join("\n");

    const { text, redactions } = redactScreenText(raw, {
      cwd: "/private/tmp/pmx-cwd-abc123",
      cwdParent: "/private/tmp",
      home: "/Users/alice",
      username: "alice",
      hostname: "alice-mbp.local",
    });

    expect(text).toContain("Workspace: /tmp/pmx-workspace");
    expect(text).toContain("Parent: /tmp");
    expect(text).toContain("Home: /home/fixture-user/projects/demo");
    expect(text).toContain("Host: fixture-host (fixture-user)");
    expect(text).toContain("Email: user@example.test");
    expect(text).toContain("Key: <REDACTED_KEY>");
    expect(text).toContain("Auth: Bearer <REDACTED_TOKEN>");
    expect(text).not.toContain("alice");
    expect(text).not.toContain("secretvalue");
    expect(redactions).toEqual(
      expect.arrayContaining(["api_key", "bearer_token", "email", "home_dir", "hostname", "temp_cwd", "username"]),
    );
  });

  it("redacts emails, usernames, home paths, and secrets adjacent to or split across ANSI escape codes", () => {
    const raw = [
      "\x1b[90malice@corp.example.com\x1b[39m",
      "User: \x1b[90malice\x1b[39m on \x1b[90malice-mbp.local\x1b[39m",
      "Path: \x1b[90m/home/\x1b[1malice\x1b[39m/repo",
      "Key: \x1b[32msk-ant-\x1b[1mapi03-secretvalue1234567890\x1b[0m",
    ].join("\n");

    const { text, redactions } = redactScreenText(raw, {
      home: "/home/alice",
      username: "alice",
      hostname: "alice-mbp.local",
    });

    // SGR prefix before the email stays intact (does not corrupt `\x1b[90m` into `\x1b[`).
    expect(text).toContain("\x1b[90muser@example.test\x1b[39m");
    expect(text).toContain("User: \x1b[90mfixture-user\x1b[39m on \x1b[90mfixture-host\x1b[39m");
    const plain = stripAnsiEscapes(text);
    expect(plain).toContain("Path: /home/fixture-user/repo");
    expect(plain).toContain("Key: <REDACTED_KEY>");
    expect(plain).not.toContain("alice");
    expect(plain).not.toContain("secretvalue");
    expect(text).not.toContain("alice");
    expect(text).not.toContain("secretvalue");
    expect(redactions).toEqual(expect.arrayContaining(["api_key", "email", "home_dir", "hostname", "username"]));
  });

  it("normalizes volatile paths, timestamps, UUIDs, and versions for stable --diff comparisons", () => {
    const a = trimCapturedScreen(
      "Claude Code v2.1.332\nSession 123e4567-e89b-12d3-a456-426614174000\n/private/tmp/pmx-cwd-aaa\n2026-12-09T01:30:00Z\n❯ \n",
    );
    const b = trimCapturedScreen(
      "Claude Code v2.2.0\nSession 999e4567-e89b-12d3-a456-426614174999\n/tmp/pmx-cwd-zzz\n2026-12-10T11:45:12Z\n❯ \n",
    );
    expect(normalizeScreenForDiff(a)).toBe(normalizeScreenForDiff(b));

    const sameDiff = diffFixtureScreens(a, b, { label: "claude/idle.screen.txt" });
    expect(sameDiff.identical).toBe(false);
    expect(sameDiff.normalizedIdentical).toBe(true);
    expect(sameDiff.changedLines).toBe(0);
    expect(sameDiff.diffText).toBe("");

    const drifted = diffFixtureScreens(
      "Do you trust this folder?\n> Yes, I trust this folder\n  No, exit\n",
      "Trust workspace?\n> Allow always\n  Cancel\n",
      { label: "agy/trust-prompt.screen.txt" },
    );
    expect(drifted.normalizedIdentical).toBe(false);
    expect(drifted.changedLines).toBeGreaterThan(0);
    expect(drifted.diffText).toContain("--- expected/agy/trust-prompt.screen.txt");
    expect(drifted.diffText).toContain("+++ actual/agy/trust-prompt.screen.txt");
    expect(drifted.diffText).toContain("-Do you trust this folder?");
    expect(drifted.diffText).toContain("+Trust workspace?");
  });

  it("builds safe interactive sequence specs, maps plugin keys to tmux keys, and diffs sequence drift", () => {
    const seqSpecs = buildSequenceSpecs(["claude", "codex", "pi", "agy"], false);
    expect(seqSpecs.every((spec) => spec.captureMode === "safe")).toBe(true);
    expect(seqSpecs.map((spec) => `${spec.agent}/${spec.scenario}`)).toEqual(
      expect.arrayContaining([
        "claude/trust-prompt-allow",
        "claude/trust-prompt-deny",
        "claude/approval-bash-nav-deny",
        "claude/approval-write-nav-deny",
        "codex/trust-prompt-allow",
        "codex/trust-prompt-deny",
        "pi/trust-prompt-allow",
        "pi/trust-prompt-deny",
        "agy/trust-prompt-nav-deny",
      ]),
    );

    const promptSeqSpecs = buildSequenceSpecs(["claude", "codex", "pi", "agy"], true);
    expect(promptSeqSpecs.filter((spec) => spec.captureMode === "prompts").map((spec) => `${spec.agent}/${spec.scenario}`)).toEqual(
      expect.arrayContaining(["codex/approval-command-nav-deny", "agy/approval-command-nav-deny"]),
    );

    expect(mapPluginKeyToTmux("down")).toBe("Down");
    expect(mapPluginKeyToTmux("up")).toBe("Up");
    expect(mapPluginKeyToTmux("enter")).toBe("Enter");
    expect(mapPluginKeyToTmux("esc")).toBe("Escape");
    expect(mapPluginKeyToTmux("shift+tab")).toBe("BTab");

    const seqA = [
      { label: "initial", keys: null, screen: "Claude Code v2.1.332\n❯ No, exit\n  Yes, I trust this folder\n" },
      { label: "after-down", keys: ["down"], screen: "Claude Code v2.1.332\n  No, exit\n❯ Yes, I trust this folder\n" },
    ];
    const seqSameNorm = [
      { label: "initial", keys: null, screen: "Claude Code v2.2.0\n❯ No, exit\n  Yes, I trust this folder\n" },
      { label: "after-down", keys: ["down"], screen: "Claude Code v2.2.0\n  No, exit\n❯ Yes, I trust this folder\n" },
    ];
    expect(diffFixtureSequences(seqA, seqSameNorm, { label: "claude/trust-prompt-allow" })).toEqual({
      normalizedIdentical: true,
      changedSteps: 0,
      diffText: "",
    });

    const seqScreenDrifted = [
      seqA[0]!,
      { label: "after-down", keys: ["down"], screen: "Claude Code v2.1.332\n  No, exit\n❯ Yes, allow workspace\n" },
    ];
    const screenDrift = diffFixtureSequences(seqA, seqScreenDrifted, { label: "claude/trust-prompt-allow" });
    expect(screenDrift.normalizedIdentical).toBe(false);
    expect(screenDrift.changedSteps).toBe(1);
    expect(screenDrift.diffText).toContain("-❯ Yes, I trust this folder");
    expect(screenDrift.diffText).toContain("+❯ Yes, allow workspace");

    const seqKeyDrifted = [seqA[0]!, { ...seqA[1]!, keys: ["up"] }];
    const keyDrift = diffFixtureSequences(seqA, seqKeyDrifted, { label: "claude/trust-prompt-allow" });
    expect(keyDrift.normalizedIdentical).toBe(false);
    expect(keyDrift.changedSteps).toBe(1);
    expect(keyDrift.diffText).toContain('-["down"]');
    expect(keyDrift.diffText).toContain('+["up"]');
  });

  it("normalizes Codex's volatile `Worked for Ns • HH:MM` clock/duration without touching unrelated times", () => {
    const checkedIn = fs.readFileSync(path.join(FIXTURES_DIR, "codex", "slash-status-turn-ended-80x24.screen.txt"), "utf8");
    const laterRun = checkedIn.replace("Worked for 6s • 15:47", "Worked for 7s • 11:39");
    const sameClockDiff = diffFixtureScreens(checkedIn, laterRun, { label: "codex/slash-status-turn-ended-80x24.screen.txt" });
    expect(sameClockDiff.normalizedIdentical).toBe(true);
    expect(sameClockDiff.changedLines).toBe(0);

    // Non-volatile wording changes on the same line and unrelated HH:MM clocks elsewhere must still trigger drift.
    expect(normalizeScreenForDiff("  Worked for 6s • 15:47\n")).toBe("  Worked for <DURATION> • <TIME>\n");
    expect(normalizeScreenForDiff("• Working (2s • esc to interrupt)\n")).toBe("• Working (<DURATION> • esc to interrupt)\n");
    expect(normalizeScreenForDiff("  5h limit: 100% left (resets 15:14)\n")).toBe("  5h limit: 100% left (resets 15:14)\n");
    const wordingDrifted = diffFixtureScreens(
      "  Worked for 6s • 15:47\n",
      "  Finished in 6s • 15:47\n",
      { label: "codex/slash-status-turn-ended-80x24.screen.txt" },
    );
    expect(wordingDrifted.normalizedIdentical).toBe(false);
  });

  it("returns null (untested) from mid-turn and turn-ended panel captures when the panel text is not visible", async () => {
    const specs = buildScenarioSpecs(["claude", "codex"], false);
    const makeCtx = (opts: { captureScreen: string; promptFound?: boolean; doneScreen?: string }) => ({
      cwd: "/tmp/pmx-workspace",
      configDir: "/tmp/pmx-config",
      sendKeys: async () => undefined,
      resizeWindow: async () => undefined,
      sendText: async () => undefined,
      pasteText: async () => undefined,
      sleep: async () => undefined,
      waitStable: async () => opts.captureScreen,
      waitFor: async (pattern: RegExp) => {
        if (pattern.source.includes("for shortcuts")) return "? for shortcuts\n";
        if (pattern.source.includes("streamed line")) return opts.promptFound === false ? null : "streamed line 4\n";
        return opts.doneScreen ?? opts.captureScreen;
      },
      capture: async () => opts.captureScreen,
    });

    const midTurnCases = [
      {
        agent: "claude",
        scenario: "slash-config-midturn-a-80x24",
        validScreen: "  streamed line 10\n▔▔▔▔▔▔▔▔▔▔▔▔\n  Settings  Status\n  ⌕ Search settings…\n",
      },
      {
        agent: "claude",
        scenario: "slash-config-midturn-b-80x24",
        validScreen: "  streamed line 17\n▔▔▔▔▔▔▔▔▔▔▔▔\n  Settings  Status\n  ⌕ Search settings…\n",
      },
      {
        agent: "codex",
        scenario: "slash-status-midturn-a-80x24",
        validScreen: "  streamed line 10\n  >_ Session status   v0.179.0\n  ←/→ tabs · esc close\n",
      },
      {
        agent: "codex",
        scenario: "slash-status-midturn-b-80x24",
        validScreen: "  streamed line 17\n  >_ Session status   v0.179.0\n  ←/→ tabs · esc close\n",
      },
      {
        agent: "codex",
        scenario: "slash-diff-midturn-a",
        validScreen: "  streamed line 10  │ Diff       ×\n  esc close · ↑/↓ read\n",
      },
      {
        agent: "codex",
        scenario: "slash-diff-midturn-b",
        validScreen: "  streamed line 17  │ Diff       ×\n  esc close · ↑/↓ read\n",
      },
      {
        agent: "claude",
        scenario: "slash-popup-midturn-a-80x24",
        validScreen: "  streamed line 6\n  ❯ /add-dir   Add a working directory\n❯ /\n  ⏸ manual mode on\n",
      },
      {
        agent: "claude",
        scenario: "slash-popup-midturn-b-80x24",
        validScreen: "  streamed line 12\n  ❯ /add-dir   Add a working directory\n❯ /\n  ⏸ manual mode on\n",
      },
      {
        agent: "codex",
        scenario: "slash-popup-midturn-a-80x24",
        validScreen: "  streamed line 4\n› /model   choose model\n› /\n",
      },
      {
        agent: "codex",
        scenario: "slash-popup-midturn-b-80x24",
        validScreen: "  streamed line 10\n› /model   choose model\n› /\n",
      },
    ] as const;

    const streamingWithoutPanel = "  streamed line 10 of the answer\n  • Working (3s • esc to interrupt)\n";
    for (const tc of midTurnCases) {
      const spec = specs.find((s) => s.agent === tc.agent && s.scenario === tc.scenario);
      expect(spec?.interact, `${tc.agent}/${tc.scenario}`).toBeTypeOf("function");
      // Panel failed to render in time -> must return null so capture records capture_failed / untested.
      expect(await spec!.interact!(makeCtx({ captureScreen: streamingWithoutPanel })), `${tc.agent}/${tc.scenario} missing panel`).toBeNull();
      // Stream never started -> must return null.
      expect(await spec!.interact!(makeCtx({ captureScreen: tc.validScreen, promptFound: false })), `${tc.agent}/${tc.scenario} no stream`).toBeNull();
      // Panel visible -> returns the captured screen.
      expect(await spec!.interact!(makeCtx({ captureScreen: tc.validScreen })), `${tc.agent}/${tc.scenario} rendered`).toBe(tc.validScreen);
    }

    const turnEndedCases = [
      {
        agent: "claude",
        scenario: "slash-config-turn-ended-80x24",
        doneNoPanel: "✻ Worked for 6s · done 3:45 PM\n❯ \n? for shortcuts\n",
        doneWithPanel: "✻ Worked for 6s · done 3:45 PM\n▔▔▔▔▔▔▔▔▔▔▔▔\n  ⌕ Search settings…\n",
      },
      {
        agent: "codex",
        scenario: "slash-status-turn-ended-80x24",
        doneNoPanel: "  Worked for 6s • 15:47\n› \n? for shortcuts\n",
        doneWithPanel: "  Worked for 6s • 15:47\n  >_ Session status   v0.179.0\n  ←/→ tabs · esc close\n",
      },
    ] as const;

    for (const tc of turnEndedCases) {
      const spec = specs.find((s) => s.agent === tc.agent && s.scenario === tc.scenario);
      expect(spec?.interact, `${tc.agent}/${tc.scenario}`).toBeTypeOf("function");
      expect(await spec!.interact!(makeCtx({ captureScreen: tc.doneNoPanel, doneScreen: tc.doneNoPanel })), `${tc.agent}/${tc.scenario} missing panel`).toBeNull();
      expect(await spec!.interact!(makeCtx({ captureScreen: tc.doneWithPanel, doneScreen: tc.doneWithPanel })), `${tc.agent}/${tc.scenario} rendered`).toBe(tc.doneWithPanel);
    }
  });
});
