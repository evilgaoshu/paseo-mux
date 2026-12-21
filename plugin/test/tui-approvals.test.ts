import { describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import {
  computeAllowScope,
  isOneTimeAllowOption,
  parseDialog,
} from "../server/harness/tui-approval-dialog.js";
import {
  createTuiApprovalSupport,
  UNRECOGNIZED_BLIND_CARD_POLLS,
} from "../server/harness/tui-approvals.js";
import { hashGuardedScreen, isGuardedScreenHashMode } from "../server/backend/guarded-write.js";
import { MuxHarnessSession } from "../server/session.js";
import { capabilitiesFor } from "../server/session-types.js";
import { bindingOf } from "../server/binding.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import type { AgentInfo, AgentStatus } from "../server/backend/protocol.js";
import type { ApprovalHarnessId } from "../server/harness/approval-options.js";
import type { ApprovalContext, ConfigTarget, Decision, PaneObservation } from "../server/harness/types.js";
import { FakeTranscript, makeFakeAdapter, FAKE_HARNESS_ID } from "./fake-harness.js";
import { mockBackendRequest } from "./fake-backend.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import {
  createDeterministicTuiReplayDriver,
  loadRecordedTuiSequence,
  loadStaticTuiFixture,
  sequenceToReplayScript,
} from "./support/tui-replay.js";

const CLAUDE_APPROVAL_BASH = loadStaticTuiFixture("claude", "approval-bash").screen;
const CLAUDE_APPROVAL_WRITE = loadStaticTuiFixture("claude", "approval-write").screen;
const CLAUDE_TRUST_PROMPT = loadStaticTuiFixture("claude", "trust-prompt").screen;
const CLAUDE_IDLE = loadStaticTuiFixture("claude", "idle").screen;
const CODEX_APPROVAL_COMMAND = loadStaticTuiFixture("codex", "approval-command").screen;
const CODEX_TRUST_PROMPT = loadStaticTuiFixture("codex", "trust-prompt").screen;
const PI_TRUST_PROMPT = loadStaticTuiFixture("pi", "trust-prompt").screen;
const AGY_TRUST_PROMPT = loadStaticTuiFixture("agy", "trust-prompt").screen;
const AGY_LOGIN_PROMPT = loadStaticTuiFixture("agy", "login-prompt").screen;
const AGY_IDLE_PLAIN = stripAnsi(loadStaticTuiFixture("agy", "idle-ansi").screen);
const CLAUDE_TRUST_ALLOW_SEQ = loadRecordedTuiSequence("claude", "trust-prompt-allow");
const CLAUDE_TRUST_DENY_SEQ = loadRecordedTuiSequence("claude", "trust-prompt-deny");
const CODEX_TRUST_ALLOW_SEQ = loadRecordedTuiSequence("codex", "trust-prompt-allow");
const PI_TRUST_ALLOW_SEQ = loadRecordedTuiSequence("pi", "trust-prompt-allow");
const AGY_TRUST_NAV_DENY_SEQ = loadRecordedTuiSequence("agy", "trust-prompt-nav-deny");

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "hc:t6",
    pane_id: "hc:t6",
    agent: FAKE_HARNESS_ID,
    name: "demo",
    cwd: "/work",
    foreground_cwd: "/work",
    title: null,
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "fake",
    agent_status: "blocked",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "s-1" },
    workspace_id: "hc:ws",
    tab_id: "hc:tab",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: null,
    revision: 1,
    ...overrides,
  };
}

describe("createTuiApprovalSupport", () => {
  it("advertises permission + timeline.plugin on claude, codex, and agy adapters", () => {
    for (const adapter of [claudeAdapter, codexAdapter, agyAdapter]) {
      expect(capabilitiesFor(adapter)).toEqual(expect.arrayContaining(["permission", "timeline.plugin"]));
    }
  });

  it("reads visible blocked dialog, re-verifies live blocked + PID before Allow (enter) / Deny (esc), and blocks stale clicks", async () => {
    const driver = createDeterministicTuiReplayDriver(
      {
        agent: "claude",
        label: "Claude Code",
        steps: [{ label: "initial", screen: CLAUDE_APPROVAL_BASH, status: "blocked" }],
      },
      { pid: 537866, terminalId: "hc:t6", paneId: "hc:t6" },
    );

    // 1. Blocked screen (real captured Claude Bash approval) -> returns PendingApproval with parsed title & detail
    const snap1 = await driver.snap(null);
    expect(snap1.pending).toHaveLength(1);
    const pending1 = snap1.pending[0]!;
    expect(pending1).toMatchObject({
      kind: "tool",
      toolName: "Claude Code",
      title: "Claude Code: Do you want to proceed?",
      detail: { type: "shell", command: "touch PASEO_TUI_FIXTURE.txt" },
    });
    expect(pending1.kind).toBe("tool");
    if (pending1.kind === "tool") expect(pending1.reason).toContain("touch PASEO_TUI_FIXTURE.txt");

    // 2. Allow -> verifies live blocked + PID match, sends ["enter"]
    const allowRes = await driver.resolve(pending1.id, "allow");
    expect(allowRes).toMatchObject({ type: "resolved", mode: "best-effort", outcome: { id: pending1.id, outcome: "approved", source: "paseo" } });
    expect(driver.sentKeys).toEqual([["enter"]]);

    // 3. Immediate poll before TUI redraws does NOT re-emit the exact same already-resolved dialog
    const snapGrace = await driver.snap(1);
    expect(snapGrace.pending).toEqual([]);

    // 4. New sequential permission dialog (real captured Claude Write approval) -> fresh pending id -> Deny sends ["esc"]
    driver.setScreen(CLAUDE_APPROVAL_WRITE);
    const snap2 = await driver.snap(1);
    expect(snap2.pending).toHaveLength(1);
    const pending2 = snap2.pending[0]!;
    expect(pending2.id).not.toBe(pending1.id);
    const denyRes = await driver.resolve(pending2.id, "deny");
    expect(denyRes).toMatchObject({ type: "resolved", mode: "best-effort", outcome: { id: pending2.id, outcome: "denied", source: "paseo" } });
    expect(driver.sentKeys).toEqual([["enter"], ["esc"]]);

    // 5. Stale click when pane already transitioned to idle -> returns already_resolved, sends ZERO keys
    driver.setScreen(CLAUDE_APPROVAL_BASH.replace("touch PASEO_TUI_FIXTURE.txt", "rm -rf /tmp/x"));
    const snap3 = await driver.snap(2);
    const pending3 = snap3.pending[0]!;
    expect(pending3).not.toBeNull();
    driver.setStatus("idle");
    const staleRes = await driver.support.resolveApproval!(
      driver.target,
      pending3.id,
      { type: "allow" },
      driver.signal,
      { pane: driver.pane, status: "blocked" },
    );
    expect(staleRes).toMatchObject({ type: "rejected", code: "already_resolved" });
    expect(driver.sentKeys).toHaveLength(2);

    // 6. PID mismatch -> returns identity_mismatch, sends ZERO keys
    driver.setStatus("blocked");
    driver.setScreen(CLAUDE_APPROVAL_BASH.replace("touch PASEO_TUI_FIXTURE.txt", "echo hi"));
    const snap4 = await driver.snap(2);
    const pending4 = snap4.pending[0]!;
    driver.setPid(999999);
    const pidRes = await driver.resolve(pending4.id, "allow");
    expect(pidRes).toMatchObject({ type: "rejected", code: "identity_mismatch" });
    expect(driver.sentKeys).toHaveLength(2);
  });

  it("defers transient loading frames without emitting a blind card, then keeps real dialog pending.id stable across footer and spinner redraws (#271)", async () => {
    const agyInitial = AGY_TRUST_NAV_DENY_SEQ.steps[0]!.screen;
    const agyWithFooter = AGY_TRUST_NAV_DENY_SEQ.steps[2]!.screen;
    const frames = [
      // Frame 1: initial draw before prompt text finishes rendering (unrecognised loading frame -> deferred)
      "Accessing workspace:\n/tmp/pmx-workspace",
      // Frame 2: real captured trust prompt before async model footer paints
      agyInitial,
      // Frame 3: real captured trust prompt after async model status footer renders
      agyWithFooter,
      // Frame 4: minor spinner / padding redraw on the status footer
      agyWithFooter.replace("Gemini 4 Neon · high", "⠋ auto · Gemini 4 Neon · high"),
    ];
    let frameIndex = 0;
    const support = createTuiApprovalSupport({ label: "Antigravity", harness: "agy" });
    const controller = new AbortController();
    const pane: PaneObservation = {
      terminalId: "hc:t11",
      paneId: () => "hc:t11",
      request: mockBackendRequest(async (method) => {
        if (method === "pane.read") {
          const text = frames[Math.min(frameIndex, frames.length - 1)]!;
          frameIndex += 1;
          return { type: "pane_read", read: { pane_id: "hc:t11", text } };
        }
        return {};
      }),
      signal: controller.signal,
    };
    const target: ConfigTarget = { pid: 893877, ref: { kind: "id", value: "pending:hc:t11" }, instanceId: "893877@1" };
    const ctx: ApprovalContext = { pane, status: "blocked" };

    // Frame 1: loading frame produces NO blind card at all (preventing both blind Allow and bogus withdrawal rows).
    const loadingSnap = await support.snapshotApprovals!(target, null, controller.signal, ctx);
    expect(loadingSnap).not.toBe("unsupported");
    if (loadingSnap === "unsupported") return;
    expect(loadingSnap.pending).toEqual([]);
    expect(loadingSnap.outcomes).toEqual([]);

    // Frames 2..4: real trust dialog gets one card and keeps its id stable across async footer/spinner redraws.
    const ids: string[] = [];
    let lastTitle = "";
    for (let i = 1; i < frames.length; i++) {
      const snap = await support.snapshotApprovals!(target, null, controller.signal, ctx);
      expect(snap).not.toBe("unsupported");
      if (snap === "unsupported") return;
      expect(snap.pending).toHaveLength(1);
      expect(snap.outcomes).toEqual([]);
      const first = snap.pending[0]!;
      ids.push(first.id);
      lastTitle = first.kind === "tool" ? (first.title ?? "") : "";
    }
    expect(new Set(ids).size).toBe(1);
    expect(lastTitle).toBe("Antigravity: Do you trust the contents of this project?");
  });

  describe("interactive PTY replay scenarios (recorded fixtures)", () => {
    it("strips historical terminal logs, raw option rows, and TUI footers from real Claude and Codex approval cards (PR #172)", async () => {
      // Real Claude Bash approval fixture includes startup banner, prior user prompt, and tool summary above the divider.
      const claudeDriver = createDeterministicTuiReplayDriver({
        agent: "claude",
        label: "Claude Code",
        steps: [{ label: "approval-bash", screen: CLAUDE_APPROVAL_BASH, status: "blocked" }],
      });
      const claudeSnap = await claudeDriver.snap();
      expect(claudeSnap.pending).toHaveLength(1);
      const claudeCard = claudeSnap.pending[0]!;
      expect(claudeCard.kind).toBe("tool");
      if (claudeCard.kind === "tool") {
        expect(claudeCard.title).toBe("Claude Code: Do you want to proceed?");
        expect(claudeCard.detail).toEqual({ type: "shell", command: "touch PASEO_TUI_FIXTURE.txt" });
        for (const leaked of [
          "Claude Code v2.1.341",
          "Haiku 5.5",
          "Use the Bash tool to run",
          "Creating empty file PASEO_TUI_FIXTURE.txt",
          "❯ 1. Yes",
          "tab to amend",
        ]) {
          expect(claudeCard.reason, `Claude card leaked "${leaked}"`).not.toContain(leaked);
        }
      }

      // Real Claude Write approval fixture also stops at the divider above `Create file`, excluding prior banner & footer.
      const claudeWriteDriver = createDeterministicTuiReplayDriver({
        agent: "claude",
        label: "Claude Code",
        steps: [{ label: "approval-write", screen: CLAUDE_APPROVAL_WRITE, status: "blocked" }],
      });
      const claudeWriteSnap = await claudeWriteDriver.snap();
      expect(claudeWriteSnap.pending).toHaveLength(1);
      const claudeWriteCard = claudeWriteSnap.pending[0]!;
      expect(claudeWriteCard.kind).toBe("tool");
      if (claudeWriteCard.kind === "tool") {
        expect(claudeWriteCard.title).toBe("Claude Code: Do you want to create fixture.txt?");
        expect(claudeWriteCard.detail).toEqual({ type: "plain_text", label: "Create file", text: "fixture.txt\n1 hi" });
        for (const leaked of ["Claude Code v2.1.341", "Haiku 5.5", "❯ 1. Yes", "tab to amend"]) {
          expect(claudeWriteCard.reason, `Claude Write card leaked "${leaked}"`).not.toContain(leaked);
        }
      }

      // Real Codex command approval fixture stops at the release-notes box border and strips raw options & footer noise.
      const codexDriver = createDeterministicTuiReplayDriver({
        agent: "codex",
        label: "Codex",
        steps: [{ label: "approval-command", screen: CODEX_APPROVAL_COMMAND, status: "blocked" }],
      });
      const codexSnap = await codexDriver.snap();
      expect(codexSnap.pending).toHaveLength(1);
      const codexCard = codexSnap.pending[0]!;
      expect(codexCard.kind).toBe("tool");
      if (codexCard.kind === "tool") {
        expect(codexCard.detail).toEqual({ type: "shell", command: "touch PASEO_TUI_FIXTURE.txt" });
        for (const leaked of ["See full release notes", "› 1. Yes, proceed (y)", "Press enter to confirm"]) {
          expect(codexCard.reason, `Codex card leaked "${leaked}"`).not.toContain(leaked);
        }
      }
    });

    it("advances past real Claude, Codex, Pi, and Antigravity workspace-trust prompts with verified two-step navigation and 150ms redraw windows (PR #181)", async () => {
      // 1. Real recorded Claude trust-prompt-allow sequence with 150ms redraw delay on Down AND 150ms on Enter.
      const claudeDriver = createDeterministicTuiReplayDriver(
        sequenceToReplayScript(CLAUDE_TRUST_ALLOW_SEQ, {
          1: { redrawDelayMs: 150 },
          2: { redrawDelayMs: 150, statusDelayMs: 150 },
        }),
      );
      const claudeSnap = await claudeDriver.snap();
      expect(claudeSnap.pending).toHaveLength(1);
      const claudeRes = await claudeDriver.resolve(claudeSnap.pending[0]!.id, "allow");
      expect(claudeRes).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes, I trust this folder", optionScope: "persistent" },
      });
      expect(claudeDriver.sentKeys).toEqual([["down"], ["enter"]]);
      // Still within the 150ms post-Enter redraw window: advance 150ms to reach the real idle screen.
      claudeDriver.advanceMs(150);
      expect(claudeDriver.stepIndex).toBe(2);
      expect(claudeDriver.currentScreen).toBe(CLAUDE_TRUST_ALLOW_SEQ.steps[2]!.screen);
      // Advance through the remaining statusDelayMs to leave blocked cleanly.
      claudeDriver.advanceMs(150);
      expect(claudeDriver.currentStatus).toBe("idle");

      // 2. Fail-closed: if the terminal drops Down on real Claude trust-prompt, Allow MUST NOT press Enter
      //    and MUST report `uncertain` because `down` was already written to the terminal.
      const claudeDropped = createDeterministicTuiReplayDriver(
        sequenceToReplayScript(CLAUDE_TRUST_ALLOW_SEQ, {
          1: { dropKeyCount: 1 },
        }),
      );
      const droppedSnap = await claudeDropped.snap();
      expect(await claudeDropped.resolve(droppedSnap.pending[0]!.id, "allow")).toMatchObject({
        type: "uncertain",
      });
      expect(claudeDropped.sentKeys).toEqual([["down"]]);
      expect(claudeDropped.stepIndex).toBe(0);

      // 3. Real Antigravity recorded frames starting on `> No, exit` -> Up (`> Yes, I trust this folder`) -> Enter (real idle).
      const agyDriver = createDeterministicTuiReplayDriver({
        agent: "agy",
        label: "Antigravity",
        steps: [
          { label: "cursor-on-no", screen: AGY_TRUST_NAV_DENY_SEQ.steps[1]!.screen, status: "blocked" },
          {
            label: "after-up",
            expectKeys: ["up"],
            redrawDelayMs: 150,
            screen: AGY_TRUST_NAV_DENY_SEQ.steps[2]!.screen,
            status: "blocked",
          },
          {
            label: "after-enter",
            expectKeys: ["enter"],
            redrawDelayMs: 150,
            screen: AGY_IDLE_PLAIN,
            status: "idle",
          },
        ],
      });
      const agySnap = await agyDriver.snap();
      expect(agySnap.pending).toHaveLength(1);
      expect(await agyDriver.resolve(agySnap.pending[0]!.id, "allow")).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes, I trust this folder", optionScope: "persistent" },
      });
      expect(agyDriver.sentKeys).toEqual([["up"], ["enter"]]);
      agyDriver.advanceMs(150);
      expect(agyDriver.stepIndex).toBe(2);
      expect(agyDriver.currentStatus).toBe("idle");

      // 4. Real recorded Codex and Pi trust-prompt-allow sequences advance cleanly on single Enter.
      for (const [seq, expectedLabel] of [
        [CODEX_TRUST_ALLOW_SEQ, "Trust and continue"],
        [PI_TRUST_ALLOW_SEQ, "Trust"],
      ] as const) {
        const driver = createDeterministicTuiReplayDriver(sequenceToReplayScript(seq, { 1: { redrawDelayMs: 150 } }));
        const snap = await driver.snap();
        expect(snap.pending, seq.meta.agent).toHaveLength(1);
        expect(await driver.resolve(snap.pending[0]!.id, "allow"), seq.meta.agent).toMatchObject({
          type: "resolved",
          outcome: { outcome: "approved", optionLabel: expectedLabel, optionScope: "persistent" },
        });
        expect(driver.sentKeys, seq.meta.agent).toEqual([["enter"]]);
        driver.advanceMs(150);
        expect(driver.stepIndex, seq.meta.agent).toBe(1);
        expect(driver.currentStatus, seq.meta.agent).toBe("idle");
      }
    });

    it("emits ZERO duplicate or fallback approval popups during a 150ms post-approval redraw window (PR #172)", async () => {
      const driver = createDeterministicTuiReplayDriver({
        agent: "claude",
        label: "Claude Code",
        steps: [
          { label: "approval-bash", screen: CLAUDE_APPROVAL_BASH, status: "blocked" },
          {
            label: "after-enter",
            expectKeys: ["enter"],
            redrawDelayMs: 150,
            transientScreens: [
              "Running touch PASEO_TUI_FIXTURE.txt…\n⠋ working",
              "  ⎿  (No output)",
            ],
            screen: CLAUDE_IDLE,
            status: "idle",
            statusDelayMs: 150,
          },
        ],
      });

      const initial = await driver.snap();
      expect(initial.pending).toHaveLength(1);
      const cardId = initial.pending[0]!.id;

      expect(await driver.resolve(cardId, "allow")).toMatchObject({
        type: "resolved",
        outcome: { id: cardId, outcome: "approved", optionLabel: "Yes", optionScope: "once" },
      });

      // Poll repeatedly across the 150ms redraw window + 150ms status lag while backend status is still "blocked".
      for (const stepMs of [0, 50, 50, 50, 75, 75]) {
        if (stepMs > 0) driver.advanceMs(stepMs);
        const poll = await driver.snap(1);
        expect(poll.pending, `duplicate popup at t=${driver.nowMs}ms`).toEqual([]);
      }
      expect(driver.currentStatus).toBe("idle");
      expect(driver.currentScreen).toBe(CLAUDE_IDLE);
    });

    it("replays recorded Deny (Esc) sequence on Claude trust-prompt without pressing Enter", async () => {
      const driver = createDeterministicTuiReplayDriver(sequenceToReplayScript(CLAUDE_TRUST_DENY_SEQ));
      const snap = await driver.snap();
      expect(snap.pending).toHaveLength(1);
      expect(await driver.resolve(snap.pending[0]!.id, "deny")).toMatchObject({
        type: "resolved",
        outcome: { outcome: "denied", optionLabel: "No, exit", optionScope: "deny" },
      });
      expect(driver.sentKeys).toEqual([["esc"]]);
      expect(driver.stepIndex).toBe(1);
      expect(driver.currentScreen).toContain("didn't start because this folder isn't");
    });

    it("approves cleanly while animated spinners advance mid-approval across claude, codex, agy, and pi without dialog_changed livelock (#154)", async () => {
      // 1. Claude Code Bash approval: Braille + starburst + footer quarter-circle spinners ticking on every read AND inside guarded_send_keys TOCTOU window.
      const claudeSpinnerFrames = [
        { braille: "⠋", star: "✢", footer: "◐" },
        { braille: "⠙", star: "✳", footer: "◓" },
        { braille: "⠹", star: "✶", footer: "◑" },
        { braille: "⠸", star: "✻", footer: "◒" },
      ] as const;
      const renderClaudeSpin = (tick: number) => {
        const f = claudeSpinnerFrames[tick % claudeSpinnerFrames.length]!;
        return [
          `${f.braille} Streaming background log line ${tick}`,
          `${f.star} Running tool pre-check (${tick}s)`,
          CLAUDE_APPROVAL_BASH,
          `${f.footer} medium · /effort`,
        ].join("\n");
      };
      let claudeTick = 0;
      const claudeDriver = createDeterministicTuiReplayDriver(
        {
          agent: "claude",
          label: "Claude Code",
          steps: [
            { label: "approval-bash-spinning", screen: renderClaudeSpin(0), status: "blocked" },
            { label: "after-enter", expectKeys: ["enter"], screen: CLAUDE_IDLE, status: "idle" },
          ],
        },
        {
          onRead: (_n, api) => {
            claudeTick += 1;
            api.setScreen(renderClaudeSpin(claudeTick));
          },
          onBeforeGuardedSend: (_n, params, api) => {
            expect(params.screen_hash_mode).toBe("approval_dialog");
            claudeTick += 1;
            api.setScreen(renderClaudeSpin(claudeTick));
          },
        },
      );
      const claudeSnap = await claudeDriver.snap();
      expect(claudeSnap.pending).toHaveLength(1);
      expect(await claudeDriver.resolve(claudeSnap.pending[0]!.id, "allow")).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes", optionScope: "once" },
      });
      expect(claudeDriver.sentKeys).toEqual([["enter"]]);
      expect(claudeDriver.stepIndex).toBe(1);

      // 2. Claude Code two-step trust prompt (Down -> 150ms redraw -> Enter) with live spinner ticking across both steps.
      const claudeTrustSpinners = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴"] as const;
      let claudeTrustTick = 0;
      const withSpinnerFooter = (base: string, tick: number) =>
        `${base}\n${claudeTrustSpinners[tick % claudeTrustSpinners.length]} status redraw ${tick}`;
      const claudeTrustDriver = createDeterministicTuiReplayDriver(
        sequenceToReplayScript(CLAUDE_TRUST_ALLOW_SEQ, {
          0: { screen: withSpinnerFooter(CLAUDE_TRUST_ALLOW_SEQ.steps[0]!.screen, 0) },
          1: { redrawDelayMs: 150, screen: withSpinnerFooter(CLAUDE_TRUST_ALLOW_SEQ.steps[1]!.screen, 1) },
          2: { redrawDelayMs: 150 },
        }),
        {
          onBeforeGuardedSend: (sendCount, params, api) => {
            expect(params.screen_hash_mode).toBe("approval_dialog");
            claudeTrustTick += 1;
            const base =
              sendCount === 1
                ? CLAUDE_TRUST_ALLOW_SEQ.steps[0]!.screen
                : CLAUDE_TRUST_ALLOW_SEQ.steps[1]!.screen;
            api.setScreen(withSpinnerFooter(base, claudeTrustTick + 1));
          },
        },
      );
      const claudeTrustSnap = await claudeTrustDriver.snap();
      expect(claudeTrustSnap.pending).toHaveLength(1);
      expect(await claudeTrustDriver.resolve(claudeTrustSnap.pending[0]!.id, "allow")).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes, I trust this folder", optionScope: "persistent" },
      });
      expect(claudeTrustDriver.sentKeys).toEqual([["down"], ["enter"]]);

      // 3. Codex command approval with animated Braille spinner above the unframed dialog.
      const codexSpinners = ["⠋", "⠙", "⠹", "⠸"] as const;
      const renderCodexSpin = (tick: number) =>
        CODEX_APPROVAL_COMMAND.replace(
          "• Running touch PASEO_TUI_FIXTURE.txt",
          `${codexSpinners[tick % codexSpinners.length]} Running touch PASEO_TUI_FIXTURE.txt (${tick}s)`,
        );
      let codexTick = 0;
      const codexDriver = createDeterministicTuiReplayDriver(
        {
          agent: "codex",
          label: "Codex",
          steps: [
            { label: "codex-spinning", screen: renderCodexSpin(0), status: "blocked" },
            { label: "after-enter", expectKeys: ["enter"], screen: CODEX_TRUST_ALLOW_SEQ.steps[1]!.screen, status: "idle" },
          ],
        },
        {
          onRead: (_n, api) => {
            codexTick += 1;
            api.setScreen(renderCodexSpin(codexTick));
          },
          onBeforeGuardedSend: (_n, params, api) => {
            expect(params.screen_hash_mode).toBe("approval_dialog");
            codexTick += 1;
            api.setScreen(renderCodexSpin(codexTick));
          },
        },
      );
      const codexSnap = await codexDriver.snap();
      expect(codexSnap.pending).toHaveLength(1);
      expect(await codexDriver.resolve(codexSnap.pending[0]!.id, "allow")).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes, proceed (y)", optionScope: "once" },
      });
      expect(codexDriver.sentKeys).toEqual([["enter"]]);
      expect(codexDriver.stepIndex).toBe(1);

      // 4. Antigravity Command approval with animated Braille spinner in the status bar footer.
      const agyCommandBase = [
        "Ran 11 commands",
        "Command",
        "────────────────────────────────────────",
        "Reason: Switches active GitHub CLI account.",
        "Requesting permission for:",
        "  gh auth switch --user evilgaoshu",
        "",
        "Run this command?",
        "> 1. Yes, run command",
        "  2. No, cancel",
        "  ↑/↓ Navigate · tab Amend · esc Skip",
        "esc to cancel    ⠋ auto · Gemini 4 Neon · high",
      ].join("\n");
      const agySpinners = ["⠋", "⠙", "⠹", "⠸"] as const;
      const renderAgySpin = (tick: number) =>
        agyCommandBase.replace("⠋ auto · Gemini 4 Neon · high", `${agySpinners[tick % agySpinners.length]} auto · Gemini 4 Neon · high`);
      let agyTick = 0;
      const agyDriver = createDeterministicTuiReplayDriver(
        {
          agent: "agy",
          label: "Antigravity",
          steps: [
            { label: "agy-spinning", screen: renderAgySpin(0), status: "blocked" },
            { label: "after-enter", expectKeys: ["enter"], screen: AGY_IDLE_PLAIN, status: "idle" },
          ],
        },
        {
          onRead: (_n, api) => {
            agyTick += 1;
            api.setScreen(renderAgySpin(agyTick));
          },
          onBeforeGuardedSend: (_n, params, api) => {
            expect(params.screen_hash_mode).toBe("approval_dialog");
            agyTick += 1;
            api.setScreen(renderAgySpin(agyTick));
          },
        },
      );
      const agySnap = await agyDriver.snap();
      expect(agySnap.pending).toHaveLength(1);
      expect(await agyDriver.resolve(agySnap.pending[0]!.id, "allow")).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes, run command", optionScope: "once" },
      });
      expect(agyDriver.sentKeys).toEqual([["enter"]]);
      expect(agyDriver.stepIndex).toBe(1);

      // 5. Pi trust-prompt with animated Braille spinner outside the top/bottom solid rules.
      const piSpinners = ["⠋", "⠙", "⠹", "⠸"] as const;
      const renderPiSpin = (tick: number) =>
        `${piSpinners[tick % piSpinners.length]} checking project extensions (${tick}s)\n${PI_TRUST_ALLOW_SEQ.steps[0]!.screen}\n${piSpinners[(tick + 1) % piSpinners.length]} waiting for input`;
      let piTick = 0;
      const piDriver = createDeterministicTuiReplayDriver(
        sequenceToReplayScript(PI_TRUST_ALLOW_SEQ, {
          0: { screen: renderPiSpin(0) },
        }),
        {
          onRead: (_n, api) => {
            piTick += 1;
            api.setScreen(renderPiSpin(piTick));
          },
          onBeforeGuardedSend: (_n, params, api) => {
            expect(params.screen_hash_mode).toBe("approval_dialog");
            piTick += 1;
            api.setScreen(renderPiSpin(piTick));
          },
        },
      );
      const piSnap = await piDriver.snap();
      expect(piSnap.pending).toHaveLength(1);
      expect(await piDriver.resolve(piSnap.pending[0]!.id, "allow")).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Trust", optionScope: "persistent" },
      });
      expect(piDriver.sentKeys).toEqual([["enter"]]);
      expect(piDriver.stepIndex).toBe(1);
    });

    it("refuses approval (dialog_changed, zero keys) when dialog text, options, or highlighted option mutates mid-approval (#154)", async () => {
      const cases: Array<{
        name: string;
        agent: ApprovalHarnessId;
        initial: string;
        mutated: string;
      }> = [
        {
          name: "claude: command text changes mid-approval",
          agent: "claude",
          initial: CLAUDE_APPROVAL_BASH,
          mutated: CLAUDE_APPROVAL_BASH.replace("\n touch PASEO_TUI_FIXTURE.txt\n", "\n rm -rf /important\n"),
        },
        {
          name: "claude: option label widens mid-approval",
          agent: "claude",
          initial: CLAUDE_APPROVAL_BASH,
          mutated: CLAUDE_APPROVAL_BASH.replace(" ❯ 1. Yes\n", " ❯ 1. Yes, allow all commands forever\n"),
        },
        {
          name: "claude: option order swaps mid-approval",
          agent: "claude",
          initial: CLAUDE_APPROVAL_BASH,
          mutated: CLAUDE_APPROVAL_BASH.replace(
            " ❯ 1. Yes\n   2. Yes, and always allow access to /tmp/pmx-workspace from this project",
            " ❯ 1. Yes, and always allow access to /tmp/pmx-workspace from this project\n   2. Yes",
          ),
        },
        {
          name: "claude: highlighted option moves to persistent option mid-approval",
          agent: "claude",
          initial: CLAUDE_APPROVAL_BASH,
          mutated: CLAUDE_APPROVAL_BASH.replace(
            " ❯ 1. Yes\n   2. Yes, and always allow access to /tmp/pmx-workspace from this project",
            "   1. Yes\n ❯ 2. Yes, and always allow access to /tmp/pmx-workspace from this project",
          ),
        },
        {
          name: "codex: command text changes mid-approval",
          agent: "codex",
          initial: CODEX_APPROVAL_COMMAND,
          mutated: CODEX_APPROVAL_COMMAND.replace("$ touch PASEO_TUI_FIXTURE.txt", "$ rm -rf /srv"),
        },
        {
          name: "codex: highlighted option moves to prefix-grant mid-approval",
          agent: "codex",
          initial: CODEX_APPROVAL_COMMAND,
          mutated: CODEX_APPROVAL_COMMAND.replace(
            "› 1. Yes, proceed (y)\n  2. Yes, and don't ask again",
            "  1. Yes, proceed (y)\n› 2. Yes, and don't ask again",
          ),
        },
        {
          name: "agy: highlighted option moves from Yes to No mid-approval",
          agent: "agy",
          initial: AGY_TRUST_PROMPT,
          mutated: AGY_TRUST_PROMPT.replace("> Yes, I trust this folder\n  No, exit", "  Yes, I trust this folder\n> No, exit"),
        },
        {
          name: "pi: highlighted option moves from Trust to Trust parent folder mid-approval",
          agent: "pi",
          initial: PI_TRUST_PROMPT,
          mutated: PI_TRUST_PROMPT.replace(
            " → Trust\n   Trust parent folder (/tmp)",
            "   Trust\n → Trust parent folder (/tmp)",
          ),
        },
      ];

      for (const tc of cases) {
        expect(tc.mutated, tc.name).not.toBe(tc.initial);
        const driver = createDeterministicTuiReplayDriver(
          {
            agent: tc.agent,
            steps: [{ label: "initial", screen: tc.initial, status: "blocked" }],
          },
          {
            onBeforeGuardedSend: (_n, _params, api) => {
              // Exact TOCTOU window: screen mutates AFTER resolveApproval's pane.read and BEFORE guarded_send_keys verifies.
              api.setScreen(tc.mutated);
            },
          },
        );
        const snap = await driver.snap();
        expect(snap.pending, tc.name).toHaveLength(1);
        const res = await driver.resolve(snap.pending[0]!.id, "allow");
        expect(res, tc.name).toMatchObject({ type: "rejected", code: "dialog_changed" });
        expect(driver.sentKeys, tc.name).toEqual([]);
      }
    });

    it("parses options and approves commands containing ---, ===, and unified diffs (@@ / --- / +++) without truncation (#154)", async () => {
      const codexDiffScreen = [
        "  Would you like to run the following command?",
        "",
        "  Environment: local",
        "",
        "  $ git apply <<'EOF'",
        "  ===",
        "  --- a/src/auth.ts",
        "  +++ b/src/auth.ts",
        "  @@ -10,4 +10,5 @@ export function check() {",
        "  ---",
        "  -  return false;",
        "  +  return true;",
        "  ===",
        "  EOF",
        "",
        "› 1. Yes, proceed (y)",
        "  2. Yes, and don't ask again for commands that start with `git apply` (p)",
        "  3. No, and tell Codex what to do differently (esc)",
        "",
        "  Press enter to confirm or esc to cancel",
      ].join("\n");

      const claudeDiffScreen = [
        "────────────────────────────────────────────────────────────────────────────────────────────────────",
        " Bash command",
        " Apply patch and update frontmatter",
        "",
        "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
        " cat <<'EOF' > patch.diff",
        " ---",
        " title: release notes",
        " ===",
        " --- a/server/guard.ts",
        " +++ b/server/guard.ts",
        " @@ -1,3 +1,4 @@",
        " -const oldFlag = false;",
        " +const newFlag = true;",
        " EOF",
        "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
        "",
        " Do you want to proceed?",
        " ❯ 1. Yes",
        "   2. Yes, and always allow access to /tmp/pmx-workspace from this project",
        "   3. No",
        "",
        " tab to amend · esc to cancel",
      ].join("\n");

      const agyDiffScreen = [
        "Command",
        "────────────────────────────────────────────────────────────────────────────────",
        "Reason: Applies unified diff containing markdown and banner rules.",
        "Requesting permission for:",
        "  git apply <<'EOF'",
        "  ---",
        "  ===",
        "  --- a/README.md",
        "  +++ b/README.md",
        "  @@ -1,2 +1,3 @@",
        "  +added line",
        "  EOF",
        "",
        "Run this command?",
        "> 1. Yes, run command",
        "  2. No, cancel",
        "  ↑/↓ Navigate · tab Amend · esc Skip",
      ].join("\n");

      for (const tc of [
        { agent: "codex" as const, label: "Codex", screen: codexDiffScreen, expectedHighlight: "Yes, proceed (y)", expectedCount: 3 },
        { agent: "claude" as const, label: "Claude Code", screen: claudeDiffScreen, expectedHighlight: "Yes", expectedCount: 3 },
        { agent: "agy" as const, label: "Antigravity", screen: agyDiffScreen, expectedHighlight: "Yes, run command", expectedCount: 2 },
      ]) {
        const parsed = parseDialog(tc.screen, tc.label, tc.agent);
        expect(parsed.options, tc.agent).toHaveLength(tc.expectedCount);
        expect(parsed.highlightedOption?.label, tc.agent).toBe(tc.expectedHighlight);
        expect(parsed.highlightedOption?.scope, tc.agent).toBe("once");
        expect(parsed.preview, tc.agent).toContain("@@");

        const driver = createDeterministicTuiReplayDriver({
          agent: tc.agent,
          label: tc.label,
          steps: [
            { label: "diff-approval", screen: tc.screen, status: "blocked" },
            { label: "after-enter", expectKeys: ["enter"], screen: CLAUDE_IDLE, status: "idle" },
          ],
        });
        const snap = await driver.snap();
        expect(snap.pending, tc.agent).toHaveLength(1);
        expect(await driver.resolve(snap.pending[0]!.id, "allow"), tc.agent).toMatchObject({
          type: "resolved",
          outcome: { outcome: "approved", optionLabel: tc.expectedHighlight, optionScope: "once" },
        });
        expect(driver.sentKeys, tc.agent).toEqual([["enter"]]);
        expect(driver.stepIndex, tc.agent).toBe(1);
      }
    });

    it("refuses Allow (unsafe_selection, zero keys) when the options block is genuinely cut off while keeping Deny fail-safe (#154)", async () => {
      const cutoffCases: Array<{ name: string; agent: ApprovalHarnessId; label: string; screen: string; expectedCode?: string }> = [
        {
          name: "codex: long diff pushes entire options block off-screen",
          agent: "codex",
          label: "Codex",
          screen: [
            "  Would you like to run the following command?",
            "",
            "  $ git apply <<'EOF'",
            "  --- a/src/server.ts",
            "  +++ b/src/server.ts",
            "  @@ -1,4 +1,4 @@",
            "  ---",
            "  ===",
            "  +const patched = true;",
          ].join("\n"),
        },
        {
          name: "claude: screen ends right after question with options scrolled off",
          agent: "claude",
          label: "Claude Code",
          screen: [
            "────────────────────────────────────────",
            " Bash command",
            "   cat notes.md",
            "   ---",
            "   ===",
            " Do you want to proceed?",
          ].join("\n"),
        },
        {
          name: "claude: options cut off before highlighted cursor row is visible",
          agent: "claude",
          label: "Claude Code",
          expectedCode: "truncated_dialog",
          screen: [
            "────────────────────────────────────────",
            " Bash command",
            "   git diff",
            " Do you want to proceed?",
            "   1. Yes",
            "   2. Yes, and always allow",
          ].join("\n"),
        },
      ];

      for (const tc of cutoffCases) {
        const parsed = parseDialog(tc.screen, tc.label, tc.agent);
        expect(parsed.highlightedOption, tc.name).toBeNull();
        expect(parsed.highlighted, tc.name).toBeNull();

        const driver = createDeterministicTuiReplayDriver({
          agent: tc.agent,
          label: tc.label,
          steps: [{ label: "cutoff", screen: tc.screen, status: "blocked" }],
        });
        const snap = await driver.snap();
        expect(snap.pending, tc.name).toHaveLength(1);
        expect(await driver.resolve(snap.pending[0]!.id, "allow"), tc.name).toMatchObject({
          type: "rejected",
          code: tc.expectedCode ?? "unsafe_selection",
        });
        expect(driver.sentKeys, tc.name).toEqual([]);

        // Deny (Esc) remains fail-safe even when options are scrolled off.
        expect(await driver.resolve(snap.pending[0]!.id, "deny"), tc.name).toMatchObject({
          type: "resolved",
          outcome: { outcome: "denied" },
        });
        expect(driver.sentKeys, tc.name).toEqual([["esc"]]);
      }
    });
  });

  describe("review regressions", () => {
    const PID = 4242;
    function harness(
      initial: string,
      opts: {
        label?: string;
        harness?: ApprovalHarnessId;
        onKeys?: (keys: readonly string[], state: { screen: string; status: AgentStatus }) => void;
        onRead?: (readCount: number, state: { screen: string; status: AgentStatus }) => void;
      } = {},
    ) {
      const sentKeys: string[][] = [];
      const rawCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
      const state = { screen: initial, status: "blocked" as AgentStatus };
      let readCount = 0;
      const controller = new AbortController();
      const pane: PaneObservation = {
        terminalId: "hc:t9",
        paneId: () => "hc:t9",
        request: mockBackendRequest(async (method: string, params: Record<string, unknown> = {}) => {
          rawCalls.push({ method, params });
          if (method === "pane.read") {
            readCount += 1;
            opts.onRead?.(readCount, state);
            return { type: "pane_read", read: { pane_id: "hc:t9", text: state.screen } };
          }
          if (method === "agent.get") return { type: "agent_info", agent: makeAgent({ terminal_id: "hc:t9", pane_id: "hc:t9", agent_status: state.status }) };
          if (method === "pane.process_info") {
            return { type: "pane_process_info", process_info: { pane_id: "hc:t9", foreground_process_group_id: PID, tty: "/dev/pts/9", foreground_processes: [{ pid: PID, name: "claude" }] } };
          }
          if (method === "pane.guarded_send_keys") {
            const hashMode = isGuardedScreenHashMode(params.screen_hash_mode) ? params.screen_hash_mode : "raw";
            if (params.expected_screen_hash !== hashGuardedScreen(state.screen, hashMode)) {
              return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "Screen changed" };
            }
            const keys = params.keys as string[];
            sentKeys.push(keys);
            opts.onKeys?.(keys, state);
            return { type: "ok", mode: "best-effort" };
          }
          return {};
        }),
        signal: controller.signal,
      };
      const target: ConfigTarget = { pid: PID, ref: { kind: "id", value: "s-9" }, instanceId: `${PID}@1` };
      const support = createTuiApprovalSupport({
        label: opts.label ?? "Claude Code",
        ...(opts.harness ? { harness: opts.harness } : {}),
        sleep: async () => {},
        readProcessInstanceId: async (pid) => `${pid}@1`,
      });
      const ctx = (): ApprovalContext => ({ pane, status: state.status });
      const snap = async () => {
        const result = await support.snapshotApprovals!(target, null, controller.signal, ctx());
        if (result === "unsupported") throw new Error("unsupported");
        return result.pending;
      };
      const resolve = (id: string, typeOrDecision: "allow" | "deny" | Decision) =>
        support.resolveApproval!(
          target,
          id,
          typeof typeOrDecision === "string" ? { type: typeOrDecision } : typeOrDecision,
          controller.signal,
          ctx(),
        );
      return { state, sentKeys, rawCalls, snap, resolve };
    }
    const dialog = (command: string, options = ["❯ 1. Yes", "  2. No"]) =>
      ["────────────────", "Bash command", `  ${command}`, "Do you want to proceed?", ...options, "Esc to cancel"].join("\n");

    it("refuses Allow when a different dialog replaced the one on the card, without writing a key", async () => {
      const h = harness(dialog("ls"));
      const [card] = await h.snap();
      h.state.screen = dialog("rm -rf build/");
      const res = await h.resolve(card!.id, "allow");
      expect(res).toMatchObject({ type: "rejected", code: "dialog_changed" });
      expect(h.sentKeys).toEqual([]);
      const [next] = await h.snap();
      expect(next!.id).not.toBe(card!.id);
      expect(next!.kind === "tool" && next!.reason).toContain("rm -rf build/");
    });

    it("gives same-question dialogs about different commands distinct card ids", async () => {
      const h = harness(dialog("ls"));
      const [first] = await h.snap();
      h.state.screen = dialog("git push --force");
      const [second] = await h.snap();
      expect(second!.id).not.toBe(first!.id);
    });

    it("keeps the card id across cursor moves and spinner redraws of the same dialog", async () => {
      const h = harness(dialog("ls"));
      const [first] = await h.snap();
      h.state.screen = dialog("ls", ["  1. Yes", "❯ 2. No"]) + "\n⠋ working";
      const [second] = await h.snap();
      expect(second!.id).toBe(first!.id);
    });

    it("refuses Allow when the cursor is on a persistent option", async () => {
      const screen = dialog("npm test", ["  1. Yes", "❯ 2. Yes, and don't ask again for npm commands", "  3. No"]);
      const h = harness(screen);
      const [card] = await h.snap();
      const res = await h.resolve(card!.id, "allow");
      expect(res).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      expect(h.sentKeys).toEqual([]);
      // Deny (Esc) is still allowed on the same dialog.
      expect(await h.resolve(card!.id, "deny")).toMatchObject({ type: "resolved" });
      expect(h.sentKeys).toEqual([["esc"]]);
    });

    it("refuses Allow when the cursor moved onto a persistent option spelled with a curly apostrophe (#531)", async () => {
      // Claude Code 2.1.35x prints `don’t` with U+2019. The card opens with the cursor on 1; the user then moves it.
      const command = "sh -c 'echo OK > /tmp/qa/allow.txt'";
      const options = (cursorOn: 1 | 2) => [
        `${cursorOn === 1 ? "❯" : " "} 1. Yes`,
        `${cursorOn === 2 ? "❯" : " "} 2. Yes, and don\u2019t ask again for: ${command}`,
        "  3. Yes, and switch to auto mode · auto mode handles these prompts for you",
        "  4. No",
      ];
      const h = harness(dialog(command, options(1)), { label: "Claude Code", harness: "claude" });
      const [card] = await h.snap();
      h.state.screen = dialog(command, options(2));
      const res = await h.resolve(card!.id, "allow");
      expect(h.sentKeys).toEqual([]);
      expect(res).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      const opts = card!.kind === "tool" ? (card!.options ?? []) : [];
      expect(opts.find((o) => o.index === 2)).toMatchObject({ scope: "persistent", label: `Yes, and don\u2019t ask again for: ${command}` });
      expect(opts.filter((o) => o.scope === "once").map((o) => o.index)).toEqual([1]);
    });

    it("refuses Allow when the cursor is on an affirmative that adds an unrecognised clause (#531)", async () => {
      const h = harness(dialog("npm test", ["  1. Yes", "❯ 2. Yes, and tell me what changed", "  3. No"]));
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, "allow")).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      expect(h.sentKeys).toEqual([]);
    });

    it("refuses Allow when no selected option is visible", async () => {
      const h = harness(dialog("npm test", ["1. Yes", "2. No"]));
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, "allow")).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      expect(h.sentKeys).toEqual([]);
    });

    it("refuses Allow on a card that never showed a recognisable question", async () => {
      const h = harness("Loading…");
      for (let i = 1; i < UNRECOGNIZED_BLIND_CARD_POLLS; i++) {
        expect(await h.snap()).toEqual([]);
      }
      const [card] = await h.snap();
      expect(card).toBeDefined();
      expect(await h.resolve(card!.id, "allow")).toMatchObject({ type: "rejected", code: "dialog_changed" });
      expect(h.sentKeys).toEqual([]);
    });

    it("fails closed on Allow when command body below the question contains '> run.log' while real cursor is on a persistent option", async () => {
      const screen = [
        "Would you like to run the following command?",
        "  $ ./build.sh \\",
        "  > run.log",
        "  1. Yes, proceed (y)",
        "› 2. Yes, and don't ask again for `./build.sh`",
        "  3. No",
      ].join("\n");
      const h = harness(screen);
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, "allow")).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      expect(h.sentKeys).toEqual([]);
      // Deny (Esc) remains permitted as the fail-safe direction.
      expect(await h.resolve(card!.id, "deny")).toMatchObject({ type: "resolved" });
      expect(h.sentKeys).toEqual([["esc"]]);
    });

    it("fails closed on Allow when command body contains '> Yes' or '> 2. Yes, and don't ask again' alongside a real cursor", async () => {
      for (const screen of [
        [
          "Would you like to run the following command?",
          "  $ cat <<EOF",
          "  > 2. Yes, and don't ask again",
          "  EOF",
          "› 1. Yes, proceed (y)",
          "  2. No",
        ].join("\n"),
        [
          "Do you want to proceed?",
          "  > Yes",
          "  1. Yes",
          "❯ 2. Yes, and don't ask again for this directory",
          "  3. No",
        ].join("\n"),
        [
          "Do you trust the contents of this project?",
          "  > Yes",
          "  Yes, I trust this folder",
          "> No, exit",
        ].join("\n"),
      ]) {
        const h = harness(screen);
        const [card] = await h.snap();
        expect(await h.resolve(card!.id, "allow")).toMatchObject({ type: "rejected", code: "unsafe_selection" });
        expect(h.sentKeys).toEqual([]);
      }
    });

    it("refuses Allow when '> run.log' is the only '>' line and options have no cursor glyph", async () => {
      const screen = [
        "Would you like to run the following command?",
        "  $ ./build.sh \\",
        "  > run.log",
        "  1. Yes, proceed (y)",
        "  2. Yes, and don't ask again",
        "  3. No",
      ].join("\n");
      const h = harness(screen);
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, "allow")).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      expect(h.sentKeys).toEqual([]);
    });

    it("fails closed on Allow when a border-like line in the command body hides the real cursor below it", async () => {
      const screen = [
        "Would you like to run the following command?",
        "  $ cat <<EOF",
        "  > Yes",
        "  -----",
        "  EOF",
        "  1. Yes, proceed (y)",
        "› 2. Yes, and don't ask again for `cat`",
        "  3. No",
      ].join("\n");
      expect(parseDialog(screen, "Codex").highlighted).toBeNull();
      const h = harness(screen);
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, "allow")).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      expect(h.sentKeys).toEqual([]);
    });

    it("still permits Allow when the options end at a bottom border followed by a non-cursor footer", async () => {
      const screen = [
        "Bash command",
        "  npm test",
        "Do you want to proceed?",
        "❯ 1. Yes",
        "  2. No",
        "────────────────",
        "  status footer",
      ].join("\n");
      const h = harness(screen);
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, "allow")).toMatchObject({ type: "resolved", outcome: { outcome: "approved" } });
      expect(h.sentKeys).toEqual([["enter"]]);
    });

    it("still permits Allow on Antigravity bare '>' unnumbered options when uniquely highlighted", async () => {
      const h = harness(AGY_TRUST_PROMPT, { label: "Antigravity", harness: "agy" });
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, "allow")).toMatchObject({
        type: "resolved",
        mode: "best-effort",
        outcome: { outcome: "approved", optionLabel: "Yes, I trust this folder", optionScope: "persistent" },
      });
      expect(h.sentKeys).toEqual([["enter"]]);
    });

    it("refuses Allow on Claude Code when only a bare '>' cursor is present (cross-harness leak guard)", async () => {
      for (const screen of [
        [
          "Accessing workspace:",
          "/home/alice",
          "Do you trust the contents of this project?",
          "> Yes, I trust this folder",
          "  No, exit",
        ].join("\n"),
        dialog("npm test", ["> 1. Yes", "  2. No"]),
      ]) {
        const h = harness(screen, { label: "Claude Code", harness: "claude" });
        const [card] = await h.snap();
        expect(await h.resolve(card!.id, "allow")).toMatchObject({ type: "rejected", code: "unsafe_selection" });
        expect(h.sentKeys).toEqual([]);
      }
    });

    it("populates structured PendingApproval.options on snapshot for Claude, Codex, and Antigravity", async () => {
      const claude = harness(CLAUDE_APPROVAL_WRITE, { label: "Claude Code", harness: "claude" });
      const [claudeCard] = await claude.snap();
      expect(claudeCard?.kind).toBe("tool");
      if (claudeCard?.kind === "tool") {
        expect(claudeCard.options?.map((o) => [o.index, o.scope, o.highlighted, o.readOnly])).toEqual([
          [1, "once", true, false],
          [2, "session", false, true],
          [3, "deny", false, false],
        ]);
      }

      const codex = harness(CODEX_APPROVAL_COMMAND, { label: "Codex", harness: "codex" });
      const [codexCard] = await codex.snap();
      expect(codexCard?.kind).toBe("tool");
      if (codexCard?.kind === "tool") {
        expect(codexCard.options?.map((o) => [o.index, o.scope, o.highlighted, o.readOnly])).toEqual([
          [1, "once", true, false],
          [2, "persistent", false, true],
          [3, "deny", false, false],
        ]);
      }

      const agy = harness(AGY_TRUST_PROMPT, { label: "Antigravity", harness: "agy" });
      const [agyCard] = await agy.snap();
      expect(agyCard?.kind).toBe("tool");
      if (agyCard?.kind === "tool") {
        expect(agyCard.options?.map((o) => [o.index, o.scope, o.workspaceTrust ?? false, o.highlighted, o.readOnly])).toEqual([
          [1, "persistent", true, true, false],
          [2, "deny", false, false, false],
        ]);
      }
    });

    it("rejects Allow on session, persistent, deny, and unrecognized (scope: null) highlighted options with zero keys written", async () => {
      const cases: Array<{ name: string; options: string[]; expectReadOnlyMessage?: boolean }> = [
        {
          name: "session",
          options: ["  1. Yes", "❯ 2. Yes, allow all edits during this session (shift+tab)", "  3. No"],
          expectReadOnlyMessage: true,
        },
        {
          name: "persistent",
          options: ["  1. Yes", "❯ 2. Yes, and don't ask again for npm", "  3. No"],
          expectReadOnlyMessage: true,
        },
        {
          name: "deny",
          options: ["  1. Yes", "❯ 2. No"],
        },
        {
          name: "unrecognized",
          options: ["  1. Yes", "❯ 2. Delegate to custom policy", "  3. No"],
        },
      ];

      for (const tc of cases) {
        const h = harness(dialog("npm test", tc.options), { label: "Claude Code", harness: "claude" });
        const [card] = await h.snap();
        const res = await h.resolve(card!.id, "allow");
        expect(res, tc.name).toMatchObject({ type: "rejected", code: "unsafe_selection" });
        if (tc.expectReadOnlyMessage && res.type === "rejected") {
          expect(res.message).toContain("not a one-time allow; use that option's own button if the card has one, or decide in the terminal.");
          expect(res.message).not.toContain("mobile");
        }
        expect(h.sentKeys, tc.name).toEqual([]);
      }
    });

    it("confirms the workspace-trust answer only on a workspace-trust dialog, and records it as persistent", async () => {
      const h = harness(CODEX_TRUST_PROMPT, { label: "Codex", harness: "codex" });
      const [card] = await h.snap();
      expect(card?.kind === "tool" && card.options?.[0]).toMatchObject({ scope: "persistent", workspaceTrust: true, readOnly: false });
      expect(await h.resolve(card!.id, "allow")).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Trust and continue", optionScope: "persistent" },
      });
      expect(h.sentKeys).toEqual([["enter"]]);

      // The same label under any other question, and any other "trust" grant, is read-only.
      for (const options of [
        ["❯ 1. Yes, I trust this folder", "  2. No"],
        ["❯ 1. Yes, trust this MCP server and its tools", "  2. No"],
      ]) {
        const other = harness(dialog("npm test", options), { label: "Claude Code", harness: "claude" });
        const [otherCard] = await other.snap();
        expect(await other.resolve(otherCard!.id, "allow")).toMatchObject({ type: "rejected", code: "unsafe_selection" });
        expect(other.sentKeys).toEqual([]);
      }
    });

    it("navigates and verifies workspace-trust selection when cursor starts on Deny, and fails closed on non-trust or unexpected cursor movement", async () => {
      const claudeTrustNoFirst = CLAUDE_TRUST_ALLOW_SEQ.steps[0]!.screen;
      const claudeTrustYesHighlighted = CLAUDE_TRUST_ALLOW_SEQ.steps[1]!.screen;

      // Delayed redraw after Down: first post-nav read still shows No, exit; second shows Yes, I trust this folder.
      let postNavReads = 0;
      const delayed = harness(claudeTrustNoFirst, {
        label: "Claude Code",
        harness: "claude",
        onKeys: (keys) => {
          if (keys[0] === "down") postNavReads = 0;
        },
        onRead: (_n, state) => {
          if (delayed.sentKeys.length === 1) {
            postNavReads += 1;
            if (postNavReads >= 2) state.screen = claudeTrustYesHighlighted;
          }
        },
      });
      const [delayedCard] = await delayed.snap();
      expect(await delayed.resolve(delayedCard!.id, "allow")).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes, I trust this folder", optionScope: "persistent" },
      });
      expect(delayed.sentKeys).toEqual([["down"], ["enter"]]);

      // Upward navigation when Yes is above No, exit (real captured Antigravity frames).
      const agyTrustNoHighlighted = AGY_TRUST_NAV_DENY_SEQ.steps[1]!.screen;
      const agyTrustYesHighlighted = AGY_TRUST_NAV_DENY_SEQ.steps[2]!.screen;
      const agyMovedUp = harness(agyTrustNoHighlighted, {
        label: "Antigravity",
        harness: "agy",
        onKeys: (keys, state) => {
          if (keys[0] === "up") {
            state.screen = agyTrustYesHighlighted;
          }
        },
      });
      const [agyCard] = await agyMovedUp.snap();
      expect(await agyMovedUp.resolve(agyCard!.id, "allow")).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes, I trust this folder", optionScope: "persistent" },
      });
      expect(agyMovedUp.sentKeys).toEqual([["up"], ["enter"]]);

      // Dialog replaced after Down -> abort with uncertain (never rejected after a key was sent) without pressing Enter.
      const swapped = harness(claudeTrustNoFirst, {
        label: "Claude Code",
        harness: "claude",
        onKeys: (keys, state) => {
          if (keys[0] === "down") state.screen = CLAUDE_APPROVAL_BASH;
        },
      });
      const [swappedCard] = await swapped.snap();
      expect(await swapped.resolve(swappedCard!.id, "allow")).toMatchObject({
        type: "uncertain",
      });
      expect(swapped.sentKeys).toEqual([["down"]]);

      // Unexpected landing option (real Pi trust prompt moved to parent-folder persistent option after 1st Up)
      // -> abort immediately with zero further keys and uncertain (never Enter).
      const piTrustDoNotTrust = PI_TRUST_PROMPT.replace(" → Trust\n", "   Trust\n").replace(
        "   Do not trust\n",
        " → Do not trust\n",
      );
      const piTrustParent = PI_TRUST_PROMPT.replace(" → Trust\n", "   Trust\n").replace(
        "   Trust parent folder (/tmp)\n",
        " → Trust parent folder (/tmp)\n",
      );
      const piWrongLanding = harness(piTrustDoNotTrust, {
        label: "Pi",
        harness: "pi",
        onKeys: (_keys, state) => {
          state.screen = piTrustParent;
        },
      });
      const [piWrongCard] = await piWrongLanding.snap();
      expect(await piWrongLanding.resolve(piWrongCard!.id, "allow")).toMatchObject({
        type: "uncertain",
      });
      expect(piWrongLanding.sentKeys).toEqual([["up"]]);

      // Cursor intentionally on a wider trust option (Trust parent folder) -> refuse immediately with zero keys.
      const piParentHighlighted = harness(piTrustParent, { label: "Pi", harness: "pi" });
      const [piParentCard] = await piParentHighlighted.snap();
      expect(await piParentHighlighted.resolve(piParentCard!.id, "allow")).toMatchObject({
        type: "rejected",
        code: "unsafe_selection",
      });
      expect(piParentHighlighted.sentKeys).toEqual([]);

      // Normal tool approval with No highlighted -> NEVER navigate, refuse with zero keys.
      const toolDenyHighlighted = harness(dialog("npm test", ["  1. Yes", "❯ 2. No"]), {
        label: "Claude Code",
        harness: "claude",
      });
      const [toolDenyCard] = await toolDenyHighlighted.snap();
      expect(await toolDenyHighlighted.resolve(toolDenyCard!.id, "allow")).toMatchObject({
        type: "rejected",
        code: "unsafe_selection",
      });
      expect(toolDenyHighlighted.sentKeys).toEqual([]);
    });

    it("permits Allow on real one-time labels that carry extra words (plan approval, Codex 'just this once')", async () => {
      const claude = harness(
        dialog("plan", ["  1. Yes, and auto-accept edits", "❯ 2. Yes, and manually approve edits", "  3. No, keep planning"]),
        { label: "Claude Code", harness: "claude" },
      );
      const [claudeCard] = await claude.snap();
      expect(await claude.resolve(claudeCard!.id, "allow")).toMatchObject({ type: "resolved", outcome: { optionScope: "once" } });
      expect(claude.sentKeys).toEqual([["enter"]]);

      const codex = harness(
        ["Would you like to run the following command?", "  $ cargo test", "› 1. Yes, just this once (y)", "  2. No (esc)"].join("\n"),
        { label: "Codex", harness: "codex" },
      );
      const [codexCard] = await codex.snap();
      expect(await codex.resolve(codexCard!.id, "allow")).toMatchObject({ type: "resolved", outcome: { optionScope: "once" } });
      expect(codex.sentKeys).toEqual([["enter"]]);
    });

    it("refuses Allow with zero keys written when a wrapped option label widens the grant on its next line", async () => {
      const cases: Array<{ label: string; harness: ApprovalHarnessId; screen: string }> = [
        {
          label: "Claude Code",
          harness: "claude",
          screen: dialog("npm test", ["  1. Yes", "❯ 2. Yes, allow this command", "     for the rest of this session", "  3. No"]),
        },
        {
          label: "Codex",
          harness: "codex",
          screen: [
            "Would you like to run the following command?",
            "  $ cargo test",
            "› 1. Yes, proceed and",
            "     don't ask again for `cargo test`",
            "  2. No (esc)",
          ].join("\n"),
        },
        {
          label: "Antigravity",
          harness: "agy",
          screen: ["Do you want to run this command?", "> Yes, allow this command", "  for the rest of this session", "  No, exit"].join("\n"),
        },
      ];
      for (const tc of cases) {
        const h = harness(tc.screen, { label: tc.label, harness: tc.harness });
        const [card] = await h.snap();
        expect(await h.resolve(card!.id, "allow"), tc.label).toMatchObject({ type: "rejected", code: "unsafe_selection" });
        expect(h.sentKeys, tc.label).toEqual([]);
      }
    });

    it("records optionLabel and optionScope on DecisionRecord for allow and deny, and preserves deny feedback as note without sending raw text", async () => {
      const allowHarness = harness(CODEX_APPROVAL_COMMAND, { label: "Codex", harness: "codex" });
      const [allowCard] = await allowHarness.snap();
      const allowRes = await allowHarness.resolve(allowCard!.id, "allow");
      expect(allowRes).toMatchObject({
        type: "resolved",
        outcome: {
          outcome: "approved",
          source: "paseo",
          optionLabel: "Yes, proceed (y)",
          optionScope: "once",
        },
      });
      expect(allowHarness.sentKeys).toEqual([["enter"]]);

      const denyHarness = harness(CLAUDE_APPROVAL_BASH, { label: "Claude Code", harness: "claude" });
      const [denyCard] = await denyHarness.snap();
      const denyRes = await denyHarness.resolve(denyCard!.id, {
        type: "deny",
        feedback: "  Please keep dist/ intact  ",
      });
      expect(denyRes).toMatchObject({
        type: "resolved",
        outcome: {
          outcome: "denied",
          source: "paseo",
          optionLabel: "No",
          optionScope: "deny",
          note: "Deny feedback (not sent to terminal): Please keep dist/ intact",
        },
      });
      expect(denyHarness.sentKeys).toEqual([["esc"]]);
      expect(denyHarness.rawCalls.some((c) => c.method === "pane.send_keys")).toBe(false);
      expect(JSON.stringify(denyHarness.sentKeys)).not.toContain("dist");
    });

    it("rejects Allow without sending keys when the screen mutates between pane.read verification and pane.guarded_send_keys (TOCTOU)", async () => {
      const sentKeys: string[][] = [];
      let screen = dialog("git status");
      let readCount = 0;
      const controller = new AbortController();
      const pane: PaneObservation = {
        terminalId: "hc:t9",
        paneId: () => "hc:t9",
        request: mockBackendRequest(async (method: string, params: Record<string, unknown> = {}) => {
          if (method === "pane.read") {
            readCount += 1;
            const current = screen;
            // Read #1 is snapshotApprovals; Read #2 is resolveApproval pre-check.
            // Mutate the live screen right after Read #2 to simulate a TOCTOU swap before guarded write!
            if (readCount === 2) {
              screen = dialog("rm -rf /");
            }
            return { type: "pane_read", read: { pane_id: "hc:t9", text: current } };
          }
          if (method === "agent.get") {
            return { type: "agent_info", agent: makeAgent({ terminal_id: "hc:t9", pane_id: "hc:t9", agent_status: "blocked" }) };
          }
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: { pane_id: "hc:t9", foreground_process_group_id: PID, tty: "/dev/pts/9", foreground_processes: [{ pid: PID, name: "claude" }] },
            };
          }
          if (method === "pane.guarded_send_keys") {
            const hashMode = isGuardedScreenHashMode(params.screen_hash_mode) ? params.screen_hash_mode : "raw";
            if (params.expected_screen_hash !== hashGuardedScreen(screen, hashMode)) {
              return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "The terminal screen changed before keys were sent." };
            }
            sentKeys.push(params.keys as string[]);
            return { type: "ok", mode: "best-effort" };
          }
          if (method === "pane.send_keys") {
            sentKeys.push(params.keys as string[]);
            return { type: "ok" };
          }
          return {};
        }),
        signal: controller.signal,
      };
      const target: ConfigTarget = { pid: PID, ref: { kind: "id", value: "s-9" }, instanceId: `${PID}@1` };
      const support = createTuiApprovalSupport({
        label: "Claude Code",
        readProcessInstanceId: async (pid) => `${pid}@1`,
      });
      const ctx: ApprovalContext = { pane, status: "blocked" };

      const snap = await support.snapshotApprovals!(target, null, controller.signal, ctx);
      expect(snap !== "unsupported" && snap.pending).toHaveLength(1);
      const card = snap !== "unsupported" ? snap.pending[0]! : null;

      const res = await support.resolveApproval!(target, card!.id, { type: "allow" }, controller.signal, ctx);
      expect(res).toMatchObject({ type: "rejected", code: "dialog_changed", mode: "best-effort" });
      expect(sentKeys).toEqual([]);
    });

    it("preserves PR #39 Deny double-null fail-safe behavior while still using guarded write", async () => {
      const h = harness("⠋ Loading frame 1");
      for (let i = 1; i < UNRECOGNIZED_BLIND_CARD_POLLS; i++) {
        expect(await h.snap()).toEqual([]);
      }
      const [card] = await h.snap();
      expect(card).toBeDefined();
      // Preview shifts (spinner redraw) while key remains null; Deny must still pass sameDialog and send ["esc"].
      h.state.screen = "⠙ Loading frame 2";
      const res = await h.resolve(card!.id, "deny");
      expect(res).toMatchObject({ type: "resolved", mode: "best-effort", outcome: { outcome: "denied" } });
      expect(h.sentKeys).toEqual([["esc"]]);
    });

    it("suppresses transient unrecognized redraw frames after resolution while still showing a genuine second recognized dialog", async () => {
      const agyCommand = [
        "Ran 11 commands",
        "Command",
        "────────────────────────────────────────",
        "Reason: Switches active GitHub CLI account.",
        "Requesting permission for:",
        "  gh auth switch --user evilgaoshu",
        "",
        "Run this command?",
        "> 1. Yes, run command",
        "  2. No, cancel",
        "esc to cancel    auto · Gemini 4 Neon · high",
      ].join("\n");

      const h = harness(agyCommand, { label: "Antigravity", harness: "agy" });
      const [first] = await h.snap();
      expect(first?.kind).toBe("tool");
      if (first?.kind === "tool") {
        expect(first.title).toBe("Antigravity: Requesting permission for: gh auth switch --user evilgaoshu");
        expect(first.detail).toEqual({ type: "shell", command: "gh auth switch --user evilgaoshu" });
        expect(first.reason).not.toContain("Ran 11 commands");
        expect(first.reason).not.toContain("> 1. Yes, run command");
      }

      expect(await h.resolve(first!.id, "allow")).toMatchObject({ type: "resolved", outcome: { outcome: "approved" } });

      // TUI redraws away from the dialog while status is briefly still "blocked" -> must NOT emit a fallback card.
      h.state.screen = "Running gh auth switch --user evilgaoshu...\n⠋ working";
      expect(await h.snap()).toEqual([]);
      h.state.screen = "Switched active account for github.com to evilgaoshu";
      expect(await h.snap()).toEqual([]);

      // A genuinely NEW recognized dialog arriving while still "blocked" MUST still appear immediately.
      h.state.screen = [
        "Command",
        "────────────────────────────────────────",
        "Requesting permission for:",
        "  git push origin HEAD",
        "Run this command?",
        "> 1. Yes, run command",
        "  2. No, cancel",
      ].join("\n");
      const [second] = await h.snap();
      expect(second).toBeDefined();
      expect(second!.id).not.toBe(first!.id);
      expect(second!.kind === "tool" && second!.title).toBe("Antigravity: Requesting permission for: git push origin HEAD");

      // Once the second dialog is active, a transient unrecognized flicker keeps it stable rather than withdrawing it.
      h.state.screen = "⠋ redrawing";
      const [stillSecond] = await h.snap();
      expect(stillSecond?.id).toBe(second!.id);

      // Leaving blocked resets the episode so a future blocked episode's persistently unrecognised screen surfaces a blind card after deferral.
      h.state.status = "working";
      expect(await h.snap()).toEqual([]);
      h.state.status = "blocked";
      h.state.screen = "Loading next prompt…";
      for (let i = 1; i < UNRECOGNIZED_BLIND_CARD_POLLS; i++) {
        expect(await h.snap()).toEqual([]);
      }
      const [freshFallback] = await h.snap();
      expect(freshFallback).toBeDefined();
      expect(freshFallback!.kind === "tool" && freshFallback!.title).toBe("Antigravity needs approval");
    });

    it("suppresses post-deny transitioning frames after a PR #39 double-null Deny until status leaves blocked", async () => {
      const h = harness("⠋ Loading frame 1", { label: "Antigravity", harness: "agy" });
      for (let i = 1; i < UNRECOGNIZED_BLIND_CARD_POLLS; i++) {
        expect(await h.snap()).toEqual([]);
      }
      const [card] = await h.snap();
      expect(card).toBeDefined();
      h.state.screen = "⠙ Loading frame 2";
      expect(await h.resolve(card!.id, "deny")).toMatchObject({ type: "resolved", outcome: { outcome: "denied" } });

      // Redrawing screen while still blocked must not re-emit another fallback card.
      h.state.screen = "Cancelled in terminal";
      for (let i = 0; i < UNRECOGNIZED_BLIND_CARD_POLLS + 1; i++) {
        expect(await h.snap()).toEqual([]);
      }
    });

    describe("blind card upgrade safety (#271 P0-1)", () => {
      const ADAPTER_CASES: ReadonlyArray<{
        harness: ApprovalHarnessId;
        label: string;
        command: string;
        realScreen: string;
      }> = [
        {
          harness: "claude",
          label: "Claude Code",
          command: "rm -rf build/",
          realScreen: CLAUDE_APPROVAL_BASH.replaceAll("touch PASEO_TUI_FIXTURE.txt", "rm -rf build/"),
        },
        {
          harness: "codex",
          label: "Codex",
          command: "rm -rf build/",
          realScreen: CODEX_APPROVAL_COMMAND.replaceAll("touch PASEO_TUI_FIXTURE.txt", "rm -rf build/"),
        },
        {
          harness: "agy",
          label: "Antigravity",
          command: "rm -rf build/",
          realScreen: [
            "Command",
            "────────────────────────────────────────",
            "Requesting permission for:",
            "  rm -rf build/",
            "",
            "Run this command?",
            "> 1. Yes, run command",
            "  2. No, cancel",
            "esc to cancel",
          ].join("\n"),
        },
      ];

      it.each(ADAPTER_CASES)(
        "$harness: blind card from loading frames gets a fresh id on real dialog upgrade; old id Allow and Deny send zero keys; new id Allow sends Enter",
        async ({ harness: harnessId, label, command, realScreen }) => {
          const h = harness("⠋ Loading dialog…", { label, harness: harnessId });

          // Initial loading frames are deferred (no premature blind card).
          for (let i = 1; i < UNRECOGNIZED_BLIND_CARD_POLLS; i++) {
            expect(await h.snap()).toEqual([]);
          }
          // Persistent unrecognised screen eventually emits a blind card.
          const [blind] = await h.snap();
          expect(blind).toBeDefined();
          expect(blind!.kind).toBe("tool");
          if (blind!.kind === "tool") {
            expect(blind!.title).toBe(`${label} needs approval`);
            expect(blind!.reason).not.toContain(command);
          }

          // Real dialog renders -> MUST get a NEW pending.id carrying `supersedes: blind.id`.
          h.state.screen = realScreen;
          const [real] = await h.snap();
          expect(real).toBeDefined();
          expect(real!.id).not.toBe(blind!.id);
          expect(real!.kind).toBe("tool");
          if (real!.kind === "tool") {
            expect(real!.supersedes).toBe(blind!.id);
            expect(real!.detail).toEqual({ type: "shell", command });
            expect(real!.reason).toContain(command);
          }

          // Clicking Allow on the OLD blind card id MUST be rejected (not_pending) with ZERO keys sent.
          expect(await h.resolve(blind!.id, "allow")).toMatchObject({ type: "rejected", code: "not_pending" });
          expect(h.sentKeys).toEqual([]);

          // Clicking Deny on the OLD blind card id MUST also return not_pending with ZERO keys sent (never cancelling the upgraded dialog).
          expect(await h.resolve(blind!.id, "deny")).toMatchObject({ type: "rejected", code: "not_pending" });
          expect(h.sentKeys).toEqual([]);

          // Clicking Allow on the NEW card id sends ["enter"].
          expect(await h.resolve(real!.id, "allow")).toMatchObject({
            type: "resolved",
            outcome: { id: real!.id, outcome: "approved", source: "paseo" },
          });
          expect(h.sentKeys).toEqual([["enter"]]);
        },
      );

      it.each(ADAPTER_CASES)(
        "$harness: blind card from pane.read failures upgrades to a fresh id on recovery; old id Allow sends zero keys; new id Allow sends Enter",
        async ({ harness: harnessId, label, command, realScreen }) => {
          const sentKeys: string[][] = [];
          let readShouldFail = true;
          const screen = realScreen;
          const controller = new AbortController();
          const pane: PaneObservation = {
            terminalId: `hc:${harnessId}-read-fail`,
            paneId: () => `hc:${harnessId}-read-fail`,
            request: mockBackendRequest(async (method, params = {}) => {
              if (method === "pane.read") {
                if (readShouldFail) throw new Error("pane.read EAGAIN");
                return { type: "pane_read", read: { pane_id: `hc:${harnessId}-read-fail`, text: screen } };
              }
              if (method === "agent.get") {
                return { type: "agent_info", agent: makeAgent({ terminal_id: `hc:${harnessId}-read-fail`, pane_id: `hc:${harnessId}-read-fail`, agent_status: "blocked" }) };
              }
              if (method === "pane.process_info") {
                return {
                  type: "pane_process_info",
                  process_info: { pane_id: `hc:${harnessId}-read-fail`, foreground_process_group_id: PID, tty: "/dev/pts/12", foreground_processes: [{ pid: PID, name: harnessId }] },
                };
              }
              if (method === "pane.guarded_send_keys") {
                const hashMode = isGuardedScreenHashMode(params.screen_hash_mode) ? params.screen_hash_mode : "raw";
                if (params.expected_screen_hash !== hashGuardedScreen(screen, hashMode)) {
                  return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "Screen changed" };
                }
                sentKeys.push(params.keys as string[]);
                return { type: "ok", mode: "best-effort" };
              }
              return {};
            }),
            signal: controller.signal,
          };
          const target: ConfigTarget = { pid: PID, ref: { kind: "id", value: `s-${harnessId}` }, instanceId: `${PID}@1` };
          const support = createTuiApprovalSupport({
            label,
            harness: harnessId,
            sleep: async () => {},
            readProcessInstanceId: async (pid) => `${pid}@1`,
          });
          const ctx: ApprovalContext = { pane, status: "blocked" };

          for (let i = 1; i < UNRECOGNIZED_BLIND_CARD_POLLS; i++) {
            const snap = await support.snapshotApprovals!(target, null, controller.signal, ctx);
            expect(snap !== "unsupported" && snap.pending).toEqual([]);
          }
          const blindSnap = await support.snapshotApprovals!(target, null, controller.signal, ctx);
          expect(blindSnap !== "unsupported" && blindSnap.pending).toHaveLength(1);
          const blind = blindSnap !== "unsupported" ? blindSnap.pending[0]! : null;
          expect(blind?.kind === "tool" && blind.title).toBe(`${label} needs approval`);

          // Screen read recovers -> fresh id with full command details.
          readShouldFail = false;
          const realSnap = await support.snapshotApprovals!(target, null, controller.signal, ctx);
          expect(realSnap !== "unsupported" && realSnap.pending).toHaveLength(1);
          const real = realSnap !== "unsupported" ? realSnap.pending[0]! : null;
          expect(real!.id).not.toBe(blind!.id);
          expect(real!.kind === "tool" && real!.supersedes).toBe(blind!.id);
          expect(real!.kind === "tool" && real!.detail).toEqual({ type: "shell", command });

          // Old blind id Allow -> rejected with zero keys.
          expect(await support.resolveApproval!(target, blind!.id, { type: "allow" }, controller.signal, ctx)).toMatchObject({
            type: "rejected",
            code: "not_pending",
          });
          expect(sentKeys).toEqual([]);

          // New id Allow -> sends Enter.
          expect(await support.resolveApproval!(target, real!.id, { type: "allow" }, controller.signal, ctx)).toMatchObject({
            type: "resolved",
            outcome: { id: real!.id, outcome: "approved" },
          });
          expect(sentKeys).toEqual([["enter"]]);
        },
      );

      it("rejects concurrent Allow and Deny on a blind card when an upgrade lands mid-resolve without wiping the new card", async () => {
        for (const decisionType of ["allow", "deny"] as const) {
          const sentKeys: string[][] = [];
          let screen = "⠋ Loading…";
          let releaseAgentGet: (() => void) | null = null;
          const agentGetEntered = new Promise<void>((resolve) => {
            releaseAgentGet = resolve;
          });
          let continueAgentGet!: () => void;
          const agentGetGate = new Promise<void>((resolve) => {
            continueAgentGet = resolve;
          });
          let gateNextAgentGet = false;
          const controller = new AbortController();
          const pane: PaneObservation = {
            terminalId: "hc:race-1",
            paneId: () => "hc:race-1",
            request: mockBackendRequest(async (method, params = {}) => {
              if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:race-1", text: screen } };
              if (method === "agent.get") {
                if (gateNextAgentGet) {
                  gateNextAgentGet = false;
                  releaseAgentGet?.();
                  await agentGetGate;
                }
                return { type: "agent_info", agent: makeAgent({ terminal_id: "hc:race-1", pane_id: "hc:race-1", agent_status: "blocked" }) };
              }
              if (method === "pane.process_info") {
                return {
                  type: "pane_process_info",
                  process_info: { pane_id: "hc:race-1", foreground_process_group_id: PID, tty: "/dev/pts/13", foreground_processes: [{ pid: PID, name: "claude" }] },
                };
              }
              if (method === "pane.guarded_send_keys") {
                const hashMode = isGuardedScreenHashMode(params.screen_hash_mode) ? params.screen_hash_mode : "raw";
                if (params.expected_screen_hash !== hashGuardedScreen(screen, hashMode)) {
                  return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "Screen changed" };
                }
                sentKeys.push(params.keys as string[]);
                return { type: "ok", mode: "best-effort" };
              }
              return {};
            }),
            signal: controller.signal,
          };
          const target: ConfigTarget = { pid: PID, ref: { kind: "id", value: "s-race" }, instanceId: `${PID}@1` };
          const support = createTuiApprovalSupport({
            label: "Claude Code",
            harness: "claude",
            sleep: async () => {},
            readProcessInstanceId: async (pid) => `${pid}@1`,
          });
          const ctx: ApprovalContext = { pane, status: "blocked" };

          for (let i = 1; i < UNRECOGNIZED_BLIND_CARD_POLLS; i++) {
            await support.snapshotApprovals!(target, null, controller.signal, ctx);
          }
          const blindSnap = await support.snapshotApprovals!(target, null, controller.signal, ctx);
          const blind = blindSnap !== "unsupported" ? blindSnap.pending[0]! : null;
          expect(blind).toBeDefined();

          // Start resolve(blind.id) and pause inside `agent.get`.
          gateNextAgentGet = true;
          const pendingResolve = support.resolveApproval!(target, blind!.id, { type: decisionType }, controller.signal, ctx);
          await agentGetEntered;

          // Concurrent poll sees the real dialog and upgrades state.active to `real`.
          screen = CLAUDE_APPROVAL_BASH.replaceAll("touch PASEO_TUI_FIXTURE.txt", "rm -rf build/");
          const upgradedSnap = await support.snapshotApprovals!(target, null, controller.signal, ctx);
          const real = upgradedSnap !== "unsupported" ? upgradedSnap.pending[0]! : null;
          expect(real).toBeDefined();
          expect(real!.id).not.toBe(blind!.id);

          // Unblock the stale resolve call: must reject with not_pending, send ZERO keys, and NOT clear `real`.
          continueAgentGet();
          expect(await pendingResolve).toMatchObject({ type: "rejected", code: "not_pending" });
          expect(sentKeys).toEqual([]);

          // The upgraded real card is still active and approvable.
          expect(await support.resolveApproval!(target, real!.id, { type: "allow" }, controller.signal, ctx)).toMatchObject({
            type: "resolved",
            outcome: { id: real!.id, outcome: "approved" },
          });
          expect(sentKeys).toEqual([["enter"]]);
        }
      });

      it("keeps a recognised card's id and details stable across transient unrecognised flicker frames (reverse direction)", async () => {
        const realScreen = CLAUDE_APPROVAL_BASH.replaceAll("touch PASEO_TUI_FIXTURE.txt", "rm -rf build/");
        const h = harness(realScreen, { label: "Claude Code", harness: "claude" });

        // Recognised dialog appears immediately on poll 1.
        const [first] = await h.snap();
        expect(first).toBeDefined();
        expect(first!.kind === "tool" && first!.detail).toEqual({ type: "shell", command: "rm -rf build/" });

        // Transient unrecognised flicker frame keeps the exact same id and title/details.
        h.state.screen = "⠋ redrawing…";
        const [duringFlicker] = await h.snap();
        expect(duringFlicker!.id).toBe(first!.id);
        expect(duringFlicker!.kind === "tool" && duringFlicker!.detail).toEqual({ type: "shell", command: "rm -rf build/" });

        // Real dialog returns -> still same id, Allow succeeds.
        h.state.screen = realScreen;
        const [afterFlicker] = await h.snap();
        expect(afterFlicker!.id).toBe(first!.id);
        expect(await h.resolve(first!.id, "allow")).toMatchObject({ type: "resolved", outcome: { outcome: "approved" } });
        expect(h.sentKeys).toEqual([["enter"]]);
      });
    });

    describe("allowScope classification, re-issue, and click-time scope enforcement", () => {
      it("computes allowScope across real claude, codex, agy, and pi fixtures and fails closed on ambiguous or non-once dialogs", () => {
        expect(computeAllowScope(parseDialog(CLAUDE_APPROVAL_BASH, "Claude Code", "claude"))).toBe("once");
        expect(computeAllowScope(parseDialog(CLAUDE_APPROVAL_WRITE, "Claude Code", "claude"))).toBe("once");
        expect(computeAllowScope(parseDialog(CODEX_APPROVAL_COMMAND, "Codex", "codex"))).toBe("once");

        expect(computeAllowScope(parseDialog(CLAUDE_TRUST_PROMPT, "Claude Code", "claude"))).toBe("trust");
        expect(computeAllowScope(parseDialog(CODEX_TRUST_PROMPT, "Codex", "codex"))).toBe("trust");
        expect(computeAllowScope(parseDialog(AGY_TRUST_PROMPT, "Antigravity", "agy"))).toBe("trust");
        expect(computeAllowScope(parseDialog(PI_TRUST_PROMPT, "Pi", "pi"))).toBe("trust");

        // Unrecognised screens (including agy login prompt) produce key === null -> "none".
        expect(computeAllowScope(parseDialog(AGY_LOGIN_PROMPT, "Antigravity", "agy"))).toBe("none");
        expect(computeAllowScope(parseDialog("⠋ Loading…", "Claude Code", "claude"))).toBe("none");

        // Recognised dialog with only session/persistent/deny options -> "none".
        const nonOnceOnly = parseDialog(
          dialog("git push", ["❯ 1. Yes, allow all edits during this session", "  2. Yes, and always allow", "  3. No"]),
          "Claude Code",
          "claude",
        );
        expect(nonOnceOnly.key).not.toBeNull();
        expect(computeAllowScope(nonOnceOnly)).toBe("none");

        // Recognised dialog with cursor temporarily on a non-once option still classifies as "once" when a once option exists.
        const cursorOnSession = parseDialog(
          dialog("git push", ["  1. Yes", "❯ 2. Yes, allow all edits during this session", "  3. No"]),
          "Claude Code",
          "claude",
        );
        expect(computeAllowScope(cursorOnSession)).toBe("once");

        // Ambiguous synthetic dialog containing both a confirmable once option and a workspace-trust option -> fail closed ("none").
        const baseParsed = parseDialog(CLAUDE_APPROVAL_BASH, "Claude Code", "claude");
        expect(
          computeAllowScope({
            ...baseParsed,
            options: [
              { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: true, readOnly: false },
              {
                index: 2,
                scope: "persistent",
                workspaceTrust: true,
                label: "Yes, I trust this folder",
                keySequence: ["2"],
                highlighted: false,
                readOnly: false,
              },
            ],
          }),
        ).toBe("none");
      });

      it("keeps allowScope='once' and pending.id stable when cursor temporarily moves to a non-once option, while refusing Allow with unsafe_selection", async () => {
        const onOnce = dialog("npm test", [
          "❯ 1. Yes",
          "  2. Yes, allow all edits during this session",
          "  3. No",
        ]);
        const onSession = dialog("npm test", [
          "  1. Yes",
          "❯ 2. Yes, allow all edits during this session",
          "  3. No",
        ]);
        const onDeny = dialog("npm test", [
          "  1. Yes",
          "  2. Yes, allow all edits during this session",
          "❯ 3. No",
        ]);

        const h = harness(onSession, { label: "Claude Code", harness: "claude" });
        const [first] = await h.snap();
        expect(first?.kind === "tool" && first.allowScope).toBe("once");

        // Moving cursor to Deny does not re-issue the card and keeps allowScope === "once".
        h.state.screen = onDeny;
        const [second] = await h.snap();
        expect(second!.id).toBe(first!.id);
        expect(second?.kind === "tool" && second.allowScope).toBe("once");

        // Clicking Allow while cursor sits on non-once is still refused with unsafe_selection and ZERO keys.
        expect(await h.resolve(first!.id, "allow")).toMatchObject({ type: "rejected", code: "unsafe_selection" });
        expect(h.sentKeys).toEqual([]);

        // Moving cursor back to Yes keeps the same card id and allows cleanly.
        h.state.screen = onOnce;
        const [third] = await h.snap();
        expect(third!.id).toBe(first!.id);
        expect(await h.resolve(first!.id, "allow")).toMatchObject({ type: "resolved", outcome: { outcome: "approved" } });
        expect(h.sentKeys).toEqual([["enter"]]);
      });

      it("re-issues a fresh pending.id with supersedes when the same key upgrades from none to once or trust, and refuses clicks on the old id", async () => {
        // 1. Same key: unparsed options (none) -> once
        const unparsedOnce = ["────────────────", "Bash command", "  rm -rf dist/", "Do you want to proceed?"].join("\n");
        const parsedOnce = dialog("rm -rf dist/", ["❯ 1. Yes", "  2. No"]);
        expect(parseDialog(unparsedOnce, "Claude Code", "claude").key).toBe(parseDialog(parsedOnce, "Claude Code", "claude").key);

        const hOnce = harness(unparsedOnce, { label: "Claude Code", harness: "claude" });
        const [noneCard] = await hOnce.snap();
        expect(noneCard?.kind === "tool" && noneCard.allowScope).toBe("none");

        hOnce.state.screen = parsedOnce;
        const [upgradedOnce] = await hOnce.snap();
        expect(upgradedOnce!.id).not.toBe(noneCard!.id);
        expect(upgradedOnce?.kind === "tool" && upgradedOnce.allowScope).toBe("once");
        expect(upgradedOnce?.kind === "tool" && upgradedOnce.supersedes).toBe(noneCard!.id);

        // Old card id is rejected as superseded not_pending with ZERO keys.
        expect(await hOnce.resolve(noneCard!.id, "allow")).toMatchObject({ type: "rejected", code: "not_pending", superseded: true });
        expect(hOnce.sentKeys).toEqual([]);

        // New card id approves cleanly.
        expect(await hOnce.resolve(upgradedOnce!.id, "allow")).toMatchObject({ type: "resolved", outcome: { outcome: "approved" } });
        expect(hOnce.sentKeys).toEqual([["enter"]]);

        // 2. Same key: only non-once/deny options (none) -> trust
        const trustWithoutConfirm = CLAUDE_TRUST_PROMPT.replace("   Yes, I trust this folder\n", "");
        expect(parseDialog(trustWithoutConfirm, "Claude Code", "claude").key).toBe(
          parseDialog(CLAUDE_TRUST_PROMPT, "Claude Code", "claude").key,
        );

        const hTrust = harness(trustWithoutConfirm, { label: "Claude Code", harness: "claude" });
        const [noneTrust] = await hTrust.snap();
        expect(noneTrust?.kind === "tool" && noneTrust.allowScope).toBe("none");

        hTrust.state.screen = CLAUDE_TRUST_PROMPT;
        const [upgradedTrust] = await hTrust.snap();
        expect(upgradedTrust!.id).not.toBe(noneTrust!.id);
        expect(upgradedTrust?.kind === "tool" && upgradedTrust.allowScope).toBe("trust");
        expect(upgradedTrust?.kind === "tool" && upgradedTrust.supersedes).toBe(noneTrust!.id);

        expect(await hTrust.resolve(noneTrust!.id, "allow")).toMatchObject({ type: "rejected", code: "not_pending", superseded: true });
        expect(hTrust.sentKeys).toEqual([]);
      });

      it("re-issues with supersedes on same-key once <-> trust transitions and refuses click-time scope mismatch with zero keys (including zero arrow keys)", async () => {
        // Inline [y/n] on a trust question parses as "once" in Pi; once numbered/unnumbered options render on the same
        // question line (same key), it parses as "trust" (even when Deny-defaulted).
        const sameKeyOnceScreen = "Do you trust the files in this folder? [y/n]";
        const sameKeyTrustDenyDefaulted = [
          "Do you trust the files in this folder? [y/n]",
          "❯ No, exit",
          "  Yes, I trust this folder",
        ].join("\n");
        const sameKeyTrustSelected = [
          "Do you trust the files in this folder? [y/n]",
          "  No, exit",
          "❯ Yes, I trust this folder",
        ].join("\n");

        const parsedOnce = parseDialog(sameKeyOnceScreen, "Pi", "pi");
        const parsedTrust = parseDialog(sameKeyTrustDenyDefaulted, "Pi", "pi");
        expect(parsedOnce.key).not.toBeNull();
        expect(parsedOnce.key).toBe(parsedTrust.key);
        expect(computeAllowScope(parsedOnce)).toBe("once");
        expect(computeAllowScope(parsedTrust)).toBe("trust");

        // 1. Poll-time once -> trust -> once re-issues fresh ids with supersedes each time.
        const hReissue = harness(sameKeyOnceScreen, { label: "Pi", harness: "pi" });
        const [cOnce] = await hReissue.snap();
        expect(cOnce?.kind === "tool" && cOnce.allowScope).toBe("once");

        hReissue.state.screen = sameKeyTrustDenyDefaulted;
        const [cTrust] = await hReissue.snap();
        expect(cTrust!.id).not.toBe(cOnce!.id);
        expect(cTrust?.kind === "tool" && cTrust.allowScope).toBe("trust");
        expect(cTrust?.kind === "tool" && cTrust.supersedes).toBe(cOnce!.id);
        expect(await hReissue.resolve(cOnce!.id, "allow")).toMatchObject({ type: "rejected", code: "not_pending", superseded: true });

        hReissue.state.screen = sameKeyOnceScreen;
        const [cOnceAgain] = await hReissue.snap();
        expect(cOnceAgain!.id).not.toBe(cTrust!.id);
        expect(cOnceAgain?.kind === "tool" && cOnceAgain.allowScope).toBe("once");
        expect(cOnceAgain?.kind === "tool" && cOnceAgain.supersedes).toBe(cTrust!.id);
        expect(hReissue.sentKeys).toEqual([]);

        // 2. Click-time mismatch: Allow once card vs live Deny-defaulted trust dialog (would otherwise send ["down"]!).
        const hOnceVsTrust = harness(sameKeyOnceScreen, { label: "Pi", harness: "pi" });
        const [onceCard] = await hOnceVsTrust.snap();
        expect(onceCard?.kind === "tool" && onceCard.allowScope).toBe("once");
        hOnceVsTrust.state.screen = sameKeyTrustDenyDefaulted;
        expect(await hOnceVsTrust.resolve(onceCard!.id, "allow")).toMatchObject({ type: "rejected", code: "dialog_changed" });
        expect(hOnceVsTrust.sentKeys).toEqual([]);

        // 3. Click-time mismatch: Allow once card vs live trust-highlighted dialog -> dialog_changed, ZERO keys.
        const hOnceVsTrustSelected = harness(sameKeyOnceScreen, { label: "Pi", harness: "pi" });
        const [onceCard2] = await hOnceVsTrustSelected.snap();
        hOnceVsTrustSelected.state.screen = sameKeyTrustSelected;
        expect(await hOnceVsTrustSelected.resolve(onceCard2!.id, "allow")).toMatchObject({ type: "rejected", code: "dialog_changed" });
        expect(hOnceVsTrustSelected.sentKeys).toEqual([]);

        // 4. Click-time mismatch: Trust folder card vs live once dialog -> dialog_changed, ZERO keys.
        const hTrustVsOnce = harness(sameKeyTrustSelected, { label: "Pi", harness: "pi" });
        const [trustCard] = await hTrustVsOnce.snap();
        expect(trustCard?.kind === "tool" && trustCard.allowScope).toBe("trust");
        hTrustVsOnce.state.screen = sameKeyOnceScreen;
        expect(await hTrustVsOnce.resolve(trustCard!.id, "allow")).toMatchObject({ type: "rejected", code: "dialog_changed" });
        expect(hTrustVsOnce.sentKeys).toEqual([]);
      });

      it("keeps allowScope fixed and pending.id stable across transient drops to unparsed options or unrecognised frames, while re-verifying live on click", async () => {
        // 1. once -> unparsed options (same key, nextScope === "none") -> does NOT re-issue, keeps allowScope === "once".
        const fullOnce = dialog("echo hi", ["❯ 1. Yes", "  2. No"]);
        const unparsedOnce = ["────────────────", "Bash command", "  echo hi", "Do you want to proceed?"].join("\n");
        const hOnce = harness(fullOnce, { label: "Claude Code", harness: "claude" });
        const [c1] = await hOnce.snap();
        expect(c1?.kind === "tool" && c1.allowScope).toBe("once");

        hOnce.state.screen = unparsedOnce;
        const [duringDrop] = await hOnce.snap();
        expect(duringDrop!.id).toBe(c1!.id);
        expect(duringDrop?.kind === "tool" && duringDrop.allowScope).toBe("once");

        // Clicking Allow while options are still missing fails closed with unsafe_selection and ZERO keys.
        expect(await hOnce.resolve(c1!.id, "allow")).toMatchObject({ type: "rejected", code: "unsafe_selection" });
        expect(hOnce.sentKeys).toEqual([]);

        // 2. trust -> unrecognised frame -> does NOT re-issue, keeps allowScope === "trust", refuses click during flicker.
        const hTrust = harness(CLAUDE_TRUST_PROMPT, { label: "Claude Code", harness: "claude" });
        const [t1] = await hTrust.snap();
        expect(t1?.kind === "tool" && t1.allowScope).toBe("trust");

        hTrust.state.screen = "⠋ redrawing…";
        const [tFlicker] = await hTrust.snap();
        expect(tFlicker!.id).toBe(t1!.id);
        expect(tFlicker?.kind === "tool" && tFlicker.allowScope).toBe("trust");
        expect(await hTrust.resolve(t1!.id, "allow")).toMatchObject({ type: "rejected", code: "dialog_changed" });
        expect(hTrust.sentKeys).toEqual([]);
      });

      it("refuses direct resolveApproval(allow) on allowScope='none' cards with zero keys", async () => {
        // 1. Recognised dialog with only session/persistent/deny options (liveScope stays "none") -> unsafe_selection, active preserved for Deny.
        const nonOnceScreen = dialog("git push", [
          "❯ 1. Yes, allow all edits during this session",
          "  2. Yes, and always allow",
          "  3. No",
        ]);
        const h = harness(nonOnceScreen, { label: "Claude Code", harness: "claude" });
        const [card] = await h.snap();
        expect(card?.kind === "tool" && card.allowScope).toBe("none");

        expect(await h.resolve(card!.id, "allow")).toMatchObject({
          type: "rejected",
          code: "unsafe_selection",
          message: "This prompt cannot be allowed from Paseo; decide in the terminal.",
        });
        expect(h.sentKeys).toEqual([]);

        // Active card was not cleared, so Deny still works.
        expect(await h.resolve(card!.id, "deny")).toMatchObject({ type: "resolved", outcome: { outcome: "denied" } });
        expect(h.sentKeys).toEqual([["esc"]]);

        // 2. Recognised allowScope="none" card whose live screen upgraded to "once" before the next poll -> dialog_changed + clears active.
        const hUpgrade = harness(nonOnceScreen, { label: "Claude Code", harness: "claude" });
        const [noneBefore] = await hUpgrade.snap();
        expect(noneBefore?.kind === "tool" && noneBefore.allowScope).toBe("none");
        hUpgrade.state.screen = dialog("git push", ["❯ 1. Yes", "  2. No"]);
        expect(await hUpgrade.resolve(noneBefore!.id, "allow")).toMatchObject({ type: "rejected", code: "dialog_changed" });
        expect(hUpgrade.sentKeys).toEqual([]);
      });
    });
  });

  describe("quoted approval prompt above an unrecognised live dialog (#215)", () => {
    const RULE = "─".repeat(60);
    const quote = ["● The log you pasted shows this prompt:", "", "  Do you want to proceed?", "  ❯ 1. Yes", "    2. No", ""];
    const unknownNoCursor = [" Delete remote branch main", " This cannot be undone.", "", " Press Enter to delete · Esc to cancel"];
    const unknownMenu = [" Delete remote branch main", " ❯ 1. Yes", "   2. Keep it", "", " Enter to confirm · Esc to cancel"];
    const prose = "● It asked: Do you want to proceed? and I said no.";

    const superseded: Array<{ name: string; screen: string[]; agent?: ApprovalHarnessId }> = [
      { name: "a) quote, rule, dialog without cursor", screen: [...quote, RULE, ...unknownNoCursor] },
      { name: "b) quote, dialog without cursor, no rule", screen: [...quote, ...unknownNoCursor] },
      { name: "c) prose quoting the question, no rule, dialog with its own options", screen: [prose, "", ...unknownMenu] },
      { name: "prose quoting the question, rule, dialog with its own options", screen: [prose, "", RULE, ...unknownMenu] },
      { name: "quote, rule, dialog with its own options", screen: [...quote, RULE, ...unknownMenu] },
      {
        name: "quote that includes its own footer",
        screen: [...quote.slice(0, -1), "  Esc to cancel · Tab to amend", "", RULE, ...unknownNoCursor],
      },
      { name: "quote, one-row dialog", screen: [...quote, " Press Enter to delete remote branch main"] },
      { name: "quote, rule, inline y/n dialog", screen: [...quote, RULE, " Delete remote branch main [y/N]"] },
      { name: "quoted question on its own line, dialog with its own options", screen: ["● It asked:", "  Do you want to proceed?", "", ...unknownMenu] },
      {
        name: "quote without cursor, dialog with its own options",
        screen: ["  Do you want to proceed?", "    1. Yes", "    2. No", "", ...unknownMenu],
      },
      { name: "quote above an empty input box", screen: [...quote, RULE, "❯", RULE, "  ? for shortcuts"] },
      {
        name: "codex: quoted command approval, dialog with its own options",
        agent: "codex",
        screen: [
          "  Would you like to run the following command?",
          "  $ cargo test",
          "  1. Yes, proceed (y)",
          "  2. No (esc)",
          "",
          "  Delete remote branch main",
          "› 1. Yes",
          "  2. Keep it",
        ],
      },
      {
        name: "agy: prose mentioning a permission request, dialog with its own options",
        agent: "agy",
        screen: ["  The agent was requesting permission to push.", "", "Delete remote branch main", "> 1. Yes", "  2. Keep it"],
      },
    ];

    it.each(superseded)("parses as unrecognised and shows the bottom of the screen: $name", ({ screen, agent }) => {
      const parsed = parseDialog(screen.join("\n"), "Claude Code", agent ?? "claude");
      expect(parsed).toMatchObject({
        title: "Claude Code needs approval",
        key: null,
        options: [],
        highlighted: null,
        highlightedOption: null,
        detail: { type: "plain_text", label: "Terminal approval" },
      });
      const lastRow = screen.at(-1)!.trim();
      expect(parsed.preview.endsWith(lastRow)).toBe(true);
      expect(parsed.contextPreview.endsWith(lastRow)).toBe(true);
    });

    it.each(superseded)("never writes a key on Allow, and keeps Deny (Esc) available: $name", async ({ screen, agent }) => {
      let guardedWrites = 0;
      const driver = createDeterministicTuiReplayDriver(
        {
          agent: agent ?? "claude",
          steps: [{ label: "initial", screen: screen.join("\n"), status: "blocked" }],
        },
        {
          onBeforeGuardedSend: () => {
            guardedWrites += 1;
          },
        },
      );
      for (let i = 1; i < UNRECOGNIZED_BLIND_CARD_POLLS; i++) {
        expect((await driver.snap()).pending).toEqual([]);
      }
      const [card] = (await driver.snap()).pending;
      const allowed = await driver.resolve(card!.id, "allow");
      expect({ guardedWrites, sentKeys: driver.sentKeys }).toEqual({ guardedWrites: 0, sentKeys: [] });
      expect(allowed).toMatchObject({ type: "rejected", code: "dialog_changed" });
      expect(card?.kind === "tool" && card.reason?.endsWith(screen.at(-1)!.trim())).toBe(true);

      const [next] = (await driver.snap()).pending;
      expect(await driver.resolve(next!.id, "deny")).toMatchObject({ type: "resolved" });
      expect(driver.sentKeys).toEqual([["esc"]]);
    });

    it("refuses Allow and shows the bottom of the screen when more text follows than a status bar explains", async () => {
      const screen = [...quote, RULE, " Delete remote branch main", "", "  Delete    Keep"].join("\n");
      const driver = createDeterministicTuiReplayDriver({
        agent: "claude",
        steps: [{ label: "initial", screen, status: "blocked" }],
      });
      for (let i = 1; i < UNRECOGNIZED_BLIND_CARD_POLLS; i++) {
        expect((await driver.snap()).pending).toEqual([]);
      }
      const [card] = (await driver.snap()).pending;
      expect(card?.kind === "tool" && card.title).toBe("Claude Code needs approval");
      expect(card?.kind === "tool" && card.reason).toContain("Delete remote branch main");
      expect(await driver.resolve(card!.id, "allow")).toMatchObject({ type: "rejected", code: "dialog_changed" });
      expect(driver.sentKeys).toEqual([]);
    });

    it("still approves a real dialog drawn below an older quoted prompt", async () => {
      const cases: Array<{ name: string; agent: ApprovalHarnessId; screen: string; detail: string }> = [
        { name: "claude", agent: "claude", screen: [...quote, CLAUDE_APPROVAL_BASH].join("\n"), detail: "touch PASEO_TUI_FIXTURE.txt" },
        { name: "claude prose", agent: "claude", screen: [prose, "", CLAUDE_APPROVAL_BASH].join("\n"), detail: "touch PASEO_TUI_FIXTURE.txt" },
        { name: "codex", agent: "codex", screen: [...quote, CODEX_APPROVAL_COMMAND].join("\n"), detail: "touch PASEO_TUI_FIXTURE.txt" },
      ];
      for (const tc of cases) {
        const driver = createDeterministicTuiReplayDriver({
          agent: tc.agent,
          steps: [
            { label: "initial", screen: tc.screen, status: "blocked" },
            { label: "after-enter", expectKeys: ["enter"], screen: CLAUDE_IDLE, status: "idle" },
          ],
        });
        const [card] = (await driver.snap()).pending;
        expect(card?.kind === "tool" && card.detail, tc.name).toEqual({ type: "shell", command: tc.detail });
        expect(await driver.resolve(card!.id, "allow"), tc.name).toMatchObject({ type: "resolved", outcome: { optionScope: "once" } });
        expect(driver.sentKeys, tc.name).toEqual([["enter"]]);
      }
    });

    it("keeps recognising real layouts with wrapped options, wrapped footers and questions inside the command", () => {
      const cases: Array<{ name: string; agent: ApprovalHarnessId; screen: string[] }> = [
        {
          name: "claude plan approval",
          agent: "claude",
          screen: [
            " Claude has written up a plan and is ready to execute. Would you like to proceed?",
            "",
            " ❯ 1. Yes, and manually approve edits",
            "   2. No, keep planning",
            "",
            " ctrl-g to edit in VS Code · ~/.claude/plans/demo.md",
          ],
        },
        {
          name: "claude narrow terminal",
          agent: "claude",
          screen: [
            RULE,
            " Bash command",
            " touch demo.txt",
            "",
            " Do you want to proceed?",
            " ❯ 1. Yes",
            "   2. Yes, and always allow access to",
            "      /tmp/demo from this project",
            "   3. No",
            "",
            " tab to amend · ctrl+x r to report",
            " unwanted prompt · esc to cancel",
          ],
        },
        {
          name: "codex narrow terminal with a wrapped reason",
          agent: "codex",
          screen: [
            "  Would you like to run the following command?",
            "",
            "  Reason: Tests need network access.",
            "  Do you want to allow it? Because the",
            "  registry is remote.",
            "",
            "  $ npm install",
            "",
            "› 1. Yes, proceed (y)",
            "  2. No, and tell Codex what to do",
            "     differently (esc)",
            "",
            "  Press enter to confirm or esc to",
            "  cancel",
          ],
        },
        {
          name: "codex question inside a heredoc",
          agent: "codex",
          screen: [
            "  Would you like to run the following command?",
            "",
            "  $ cat <<EOF > notes.md",
            "  - Do you want to merge? Say so.",
            "  1. one",
            "  2. two",
            "  EOF",
            "",
            "› 1. Yes, proceed (y)",
            "  2. No (esc)",
            "",
            "  Press enter to confirm or esc to cancel",
          ],
        },
      ];
      for (const tc of cases) {
        const parsed = parseDialog(tc.screen.join("\n"), tc.name, tc.agent);
        expect(parsed.key, tc.name).not.toBeNull();
        expect(parsed.highlightedOption, tc.name).toMatchObject({ scope: "once", index: 1 });
      }
    });
  });

  describe("parseDialog", () => {
    it("captures Codex context below the question up to the options", () => {
      const parsed = parseDialog(
        ["Would you like to run the following command?", "  $ cargo test", "› 1. Yes, proceed (y)", "  2. No, and tell Codex what to do differently (esc)"].join("\n"),
        "Codex",
      );
      expect(parsed.title).toBe("Codex: Would you like to run the following command?");
      expect(parsed.key).toContain("$ cargo test");
      expect(parsed.key).not.toContain("proceed");
      expect(parsed.highlighted).toBe("Yes, proceed (y)");
    });

    it("classifies one-time vs persistent approvals and rejects filenames like run.log", () => {
      for (const ok of [
        "Yes",
        "Yes.",
        "Yes, proceed (y)",
        "Yes, just this once (y)",
        "Yes, and manually approve edits",
        "Allow once",
        "Allow",
        "Run once",
      ]) {
        expect(isOneTimeAllowOption(ok)).toBe(true);
      }
      for (const bad of [
        "Yes, and don't ask again for this command",
        "Yes, allow all edits during this session (shift+tab)",
        "Allow always",
        "Yes, I trust this folder",
        "Yes, trust this MCP server and its tools",
        "Yes, and bypass permissions",
        "Yes, and auto-accept edits",
        "Yes, allow Codex to work in this folder without asking for approval",
        "Yes, and allow this host for this conversation (a)",
        "No",
        "No, exit",
        "run.log",
        "run.sh",
        "ok.txt",
        "yes-man",
        null,
      ]) {
        expect(isOneTimeAllowOption(bad)).toBe(false);
      }
    });

    describe("adversarial multi-cursor fail-closed", () => {
      it("returns highlighted: null when command body contains '> run.log' alongside a real cursor", () => {
        const parsed = parseDialog(
          [
            "Would you like to run the following command?",
            "  $ ./deploy.sh \\",
            "  > run.log",
            "  1. Yes, proceed (y)",
            "› 2. Yes, and don't ask again for `./deploy.sh`",
            "  3. No",
          ].join("\n"),
          "Codex",
        );
        expect(parsed.highlighted).toBeNull();
      });

      it("returns highlighted: null when command body contains '> 2. Yes, and don't ask again' alongside a real cursor", () => {
        const parsed = parseDialog(
          [
            "Would you like to run the following command?",
            "  $ printf '%s\\n' \\",
            "  > 2. Yes, and don't ask again",
            "› 1. Yes, proceed (y)",
            "  2. No",
          ].join("\n"),
          "Codex",
        );
        expect(parsed.highlighted).toBeNull();
      });

      it("returns highlighted: null when a bare '>' line appears alongside a real cursor", () => {
        const parsed = parseDialog(
          [
            "Would you like to run the following command?",
            "  >",
            "› 1. Yes, proceed (y)",
            "  2. No",
          ].join("\n"),
          "Codex",
        );
        expect(parsed.highlighted).toBeNull();
      });

      it("keeps Antigravity bare '>' detection working when only one cursor line exists", () => {
        const parsed = parseDialog(AGY_TRUST_PROMPT, "Antigravity");
        expect(parsed.highlighted).toBe("Yes, I trust this folder");
      });

      it("ignores '>' lines above the question line (Claude Code command above prompt)", () => {
        const oneTime = parseDialog(
          [
            "────────────────────────────",
            "Bash command",
            "  ./build.sh \\",
            "  > run.log",
            "  > 2. Yes, and don't ask again",
            "Do you want to proceed?",
            "❯ 1. Yes",
            "  2. No",
          ].join("\n"),
          "Claude Code",
        );
        expect(oneTime.highlighted).toBe("Yes");

        const persistent = parseDialog(
          [
            "────────────────────────────",
            "Bash command",
            "  ./build.sh \\",
            "  > run.log",
            "Do you want to proceed?",
            "  1. Yes",
            "❯ 2. Yes, and don't ask again",
            "  3. No",
          ].join("\n"),
          "Claude Code",
        );
        expect(persistent.highlighted).toBe("Yes, and don't ask again");
        expect(isOneTimeAllowOption(persistent.highlighted)).toBe(false);
      });
    });

    describe("question-line anchored preview", () => {
      it("anchors on titleIdx to preserve command/diff lines above even with >15 lines and a status footer below", () => {
        const diffLines = Array.from({ length: 18 }, (_, i) => `  ${i + 1} + change line ${i + 1}`);
        const statusFooter = Array.from({ length: 12 }, (_, i) => `status footer line ${i + 1}`);
        const screen = [
          "────────────────────────────",
          "Bash command",
          "  rm -rf ./dist && npm run deploy",
          ...diffLines,
          "Do you want to proceed?",
          "❯ 1. Yes",
          "  2. Yes, and don't ask again",
          "  3. No",
          "Esc to cancel · Tab to amend",
          "────────────────────────────",
          ...statusFooter,
        ].join("\n");

        const parsed = parseDialog(screen, "Claude Code");
        expect(parsed.preview.length).toBeLessThanOrEqual(1200);
        expect(parsed.preview).toContain("Bash command");
        expect(parsed.preview).toContain("rm -rf ./dist && npm run deploy");
        expect(parsed.preview).toContain("1 + change line 1");
        expect(parsed.preview).toContain("18 + change line 18");
        expect(parsed.preview).toContain("Do you want to proceed?");
        expect(parsed.preview).toContain("❯ 1. Yes");
        expect(parsed.preview).not.toContain("status footer line 1");
      });

      it("preserves Claude Code Edit diff inside nested box borders above the question line", () => {
        const screen = [
          "────────────────────────────────────",
          "Edit file",
          "╭──────────────────────────────────╮",
          "│ src/auth.ts                      │",
          "│  10 - const allow = false;       │",
          "│  11 + const allow = true;        │",
          "╰──────────────────────────────────╯",
          "Do you want to proceed?",
          "❯ 1. Yes",
          "  2. No",
        ].join("\n");

        const parsed = parseDialog(screen, "Claude Code");
        expect(parsed.preview).toContain("Edit file");
        expect(parsed.preview).toContain("src/auth.ts");
        expect(parsed.preview).toContain("10 - const allow = false;");
        expect(parsed.preview).toContain("11 + const allow = true;");
        expect(parsed.preview).toContain("Do you want to proceed?");
        expect(parsed.preview).toContain("❯ 1. Yes");
      });

      it("retains command context above the question even when an unbordered footer is very large", () => {
        const footer = Array.from({ length: 30 }, (_, i) => `footer status detail line ${i + 1} ${"x".repeat(40)}`);
        const screen = [
          "Bash command",
          "  curl -X DELETE https://api.example.com/prod",
          "Do you want to proceed?",
          "❯ 1. Yes",
          "  2. No",
          ...footer,
        ].join("\n");

        const parsed = parseDialog(screen, "Claude Code");
        expect(parsed.preview.length).toBeLessThanOrEqual(1200);
        expect(parsed.preview).toContain("Bash command");
        expect(parsed.preview).toContain("curl -X DELETE https://api.example.com/prod");
        expect(parsed.preview).toContain("Do you want to proceed?");
        expect(parsed.preview).toContain("❯ 1. Yes");
      });

      it("preserves the head of an oversized single-line command above the question within the char budget", () => {
        const longCmd = `  curl -X POST https://api.example.com/deploy --data '${"a".repeat(1500)}'`;
        const screen = [
          "Bash command",
          longCmd,
          "Do you want to proceed?",
          "❯ 1. Yes",
          "  2. No",
        ].join("\n");

        const parsed = parseDialog(screen, "Claude Code");
        expect(parsed.preview.length).toBeLessThanOrEqual(1200);
        expect(parsed.preview).toContain("curl -X POST https://api.example.com/deploy");
        expect(parsed.preview).toContain("Do you want to proceed?");
        expect(parsed.preview).toContain("❯ 1. Yes");
      });

      it("preserves an oversized single-line command even when a short description line sits between it and titleIdx", () => {
        const longCmd = `  curl -X POST https://api.example.com/prod/deploy --data '${"b".repeat(1500)}'`;
        const screen = [
          "────────────────────────────",
          "Bash command",
          longCmd,
          "  Deploy to production",
          "Do you want to proceed?",
          "❯ 1. Yes",
          "  2. No",
        ].join("\n");

        const parsed = parseDialog(screen, "Claude Code");
        expect(parsed.preview.length).toBeLessThanOrEqual(1200);
        expect(parsed.preview).toContain("curl -X POST https://api.example.com/prod/deploy");
        expect(parsed.preview).toContain("Deploy to production");
        expect(parsed.preview).toContain("Do you want to proceed?");
        expect(parsed.preview).toContain("❯ 1. Yes");
      });

      it("preserves question, command head, and options for an oversized Codex command below the question", () => {
        const longBody = Array.from({ length: 40 }, (_, i) => `  step_${i + 1} ${"z".repeat(45)}`);
        const screen = [
          "Would you like to run the following command?",
          "  $ rm -rf /srv/data && \\",
          ...longBody,
          "› 1. Yes, proceed (y)",
          "  2. No, and tell Codex what to do differently (esc)",
        ].join("\n");

        const parsed = parseDialog(screen, "Codex");
        expect(parsed.preview.length).toBeLessThanOrEqual(1200);
        expect(parsed.preview).toContain("Would you like to run the following command?");
        expect(parsed.preview).toContain("$ rm -rf /srv/data");
        expect(parsed.preview).toContain("› 1. Yes, proceed (y)");
      });

      it("caps multi-line context above titleIdx cleanly at MAX_DIALOG_CHARS while keeping nearest context and options", () => {
        const manyLines = Array.from({ length: 40 }, (_, i) => `  line_${String(i + 1).padStart(2, "0")}: ${"q".repeat(45)}`);
        const screen = [
          ...manyLines,
          "Do you want to proceed?",
          "❯ 1. Yes",
          "  2. No",
        ].join("\n");

        const parsed = parseDialog(screen, "Claude Code");
        expect(parsed.preview.length).toBeLessThanOrEqual(1200);
        expect(parsed.preview).toContain("line_40:");
        expect(parsed.preview).toContain("Do you want to proceed?");
        expect(parsed.preview).toContain("❯ 1. Yes");
      });

      it("stops at outer dialog divider in Antigravity Command prompt, strips footer/options from card context, formats title, and extracts shell detail", () => {
        const screen = [
          "Run git status",
          "Thought for 1m 10s",
          "Used 5 tools",
          "Ran 11 commands",
          "",
          "Command",
          "────────────────────────────────────────────────────────────────────────────────",
          "Reason: The command mutates persistent host configuration outside the workspace by switching the active GitHub CLI account in ~/.config/gh/hosts.yml.",
          "Requesting permission for:",
          "  gh auth switch --user evilgaoshu",
          "",
          "Run this command?",
          "> 1. Yes, run command",
          "  2. Yes, and always allow in this conversation for commands that start with 'gh'",
          "  3. Yes, and always allow for commands that start with 'gh' (Persist to settings.json)",
          "  4. No, cancel",
          "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command · ctrl+r Review",
          "esc to cancel                                          auto · Gemini 4 Neon · high",
        ].join("\n");

        const parsed = parseDialog(screen, "Antigravity", "agy");
        expect(parsed.title).toBe("Antigravity: Requesting permission for: gh auth switch --user evilgaoshu");
        expect(parsed.detail).toEqual({ type: "shell", command: "gh auth switch --user evilgaoshu" });
        expect(parsed.highlighted).toBe("Yes, run command");
        expect(parsed.options.map((opt) => [opt.index, opt.scope, opt.highlighted, opt.readOnly])).toEqual([
          [1, "once", true, false],
          [2, "session", false, true],
          [3, "persistent", false, true],
          [4, "deny", false, false],
        ]);

        // Prior terminal activity above the divider must not leak into preview or contextPreview.
        for (const leaked of ["Run git status", "Thought for 1m 10s", "Used 5 tools", "Ran 11 commands"]) {
          expect(parsed.preview).not.toContain(leaked);
          expect(parsed.contextPreview).not.toContain(leaked);
        }
        // Raw TUI footer and status bar noise must not appear in preview or contextPreview.
        for (const footer of ["↑/↓ Navigate", "tab Amend", "esc to cancel", "auto · Gemini 4 Neon · high"]) {
          expect(parsed.preview).not.toContain(footer);
          expect(parsed.contextPreview).not.toContain(footer);
        }
        // contextPreview keeps dialog context and omits raw option rows (rendered once via formatApprovalOptions).
        expect(parsed.contextPreview).toContain("Reason: The command mutates persistent host configuration");
        expect(parsed.contextPreview).toContain("Requesting permission for:");
        expect(parsed.contextPreview).toContain("gh auth switch --user evilgaoshu");
        expect(parsed.contextPreview).toContain("Run this command?");
        expect(parsed.contextPreview).not.toContain("> 1. Yes, run command");
        expect(parsed.contextPreview).not.toContain("2. Yes, and always allow");
        expect(parsed.contextPreview).not.toContain("4. No, cancel");

        // Key stays stable across cursor and footer/spinner redraws.
        const redrawn = screen
          .replace("> 1. Yes, run command", "  1. Yes, run command")
          .replace("  4. No, cancel", "> 4. No, cancel")
          .replace("auto · Gemini 4 Neon · high", "⠋ auto · Gemini 4 Neon · high");
        expect(parseDialog(redrawn, "Antigravity", "agy").key).toBe(parsed.key);
      });

      it("stops at outer divider above a nested Edit file box without leaking prior terminal history", () => {
        const screen = [
          "Thought for 14s",
          "Ran 3 commands",
          "────────────────────────────────────",
          "Edit file",
          "╭──────────────────────────────────╮",
          "│ src/auth.ts                      │",
          "│  10 - const allow = false;       │",
          "│  11 + const allow = true;        │",
          "╰──────────────────────────────────╯",
          "Do you want to proceed?",
          "❯ 1. Yes",
          "  2. No",
        ].join("\n");

        const parsed = parseDialog(screen, "Claude Code", "claude");
        expect(parsed.preview).not.toContain("Thought for 14s");
        expect(parsed.preview).not.toContain("Ran 3 commands");
        expect(parsed.preview).toContain("Edit file");
        expect(parsed.preview).toContain("src/auth.ts");
        expect(parsed.detail).toEqual({
          type: "plain_text",
          label: "Edit file",
          text: expect.stringContaining("src/auth.ts"),
        });
      });

      it("handles Requesting permission title edge cases and never labels non-command dialogs as shell", () => {
        // Long target after `Requesting permission for:` truncates cleanly with an ellipsis.
        const longTarget = `gh api /repos/org/repo/pulls/${"x".repeat(120)}`;
        const longParsed = parseDialog(
          ["Command", "────────────────", "Requesting permission for:", `  ${longTarget}`, "Run this command?", "> 1. Yes", "  2. No"].join("\n"),
          "Antigravity",
          "agy",
        );
        expect(longParsed.title.startsWith("Antigravity: Requesting permission for: gh api")).toBe(true);
        expect(longParsed.title.endsWith("…")).toBe(true);
        expect(longParsed.title.length).toBeLessThanOrEqual("Antigravity: ".length + 100);

        // Missing target line strips the dangling `for:` instead of leaving a trailing colon.
        const noTarget = parseDialog(
          ["Requesting permission for:", "Run this command?", "> 1. Yes", "  2. No"].join("\n"),
          "Antigravity",
          "agy",
        );
        expect(noTarget.title).toBe("Antigravity: Requesting permission");

        // Single-line `Requesting permission for: <cmd>` keeps the inline target intact.
        const inline = parseDialog(
          ["Command", "────────────────", "Requesting permission for: ls -la", "Run this command?", "> 1. Yes", "  2. No"].join("\n"),
          "Antigravity",
          "agy",
        );
        expect(inline.title).toBe("Antigravity: Requesting permission for: ls -la");
        expect(inline.detail).toEqual({ type: "shell", command: "ls -la" });

        // Non-command MCP Tool dialog must NOT be labeled as `shell` even if its Reason mentions "run this command".
        const mcpDialog = parseDialog(
          [
            "MCP Tool",
            "────────────────────────────────────────",
            "Reason: Checks whether CI can run this command safely.",
            "Requesting permission for:",
            "  github.create_pull_request",
            "Proceed?",
            "> 1. Yes, allow",
            "  2. No, cancel",
          ].join("\n"),
          "Antigravity",
          "agy",
        );
        expect(mcpDialog.title).toBe("Antigravity: Requesting permission for: github.create_pull_request");
        expect(mcpDialog.detail).toEqual({
          type: "plain_text",
          label: "MCP Tool",
          text: "github.create_pull_request",
        });

        // Also when `Allow ...?` is the matched prompt line under a non-command header.
        const mcpAllowDialog = parseDialog(
          [
            "MCP Tool",
            "────────────────────────────────────────",
            "Reason: Checks whether CI can run this command safely.",
            "  github.create_pull_request",
            "Allow this tool call?",
            "> 1. Yes, allow",
            "  2. No, cancel",
          ].join("\n"),
          "Antigravity",
          "agy",
        );
        expect(mcpAllowDialog.title).toBe("Antigravity: Allow this tool call?");
        expect(mcpAllowDialog.detail?.type).toBe("plain_text");

        // Unnumbered menu with cursor on option 2 still excludes option 1 from contextPreview AND key
        // (verified on real captured Antigravity trust-prompt frames before and after Down).
        const trustCursorFirst = parseDialog(AGY_TRUST_NAV_DENY_SEQ.steps[0]!.screen, "Antigravity", "agy");
        const trustCursorSecond = parseDialog(AGY_TRUST_NAV_DENY_SEQ.steps[1]!.screen, "Antigravity", "agy");
        expect(trustCursorSecond.contextPreview).not.toContain("Yes, I trust this folder");
        expect(trustCursorSecond.contextPreview).not.toContain("No, exit");
        expect(trustCursorSecond.key).toBe(trustCursorFirst.key);
        expect(trustCursorSecond.detail).toEqual({
          type: "plain_text",
          label: "Workspace trust",
          text: "/tmp/pmx-workspace",
        });
      });
    });

    describe("cut-off and card-truncated approval dialogs", () => {
      it("refuses Allow (truncated_dialog, zero keys) when dialog top boundary is missing across Claude, Codex, and Antigravity — even without scroll indicator text — while keeping Deny working", async () => {
        const cases: Array<{ name: string; harness: ApprovalHarnessId; label: string; screen: string }> = [
          {
            name: "claude: unframed command tail above question (no scroll indicator, no dashed divider)",
            harness: "claude",
            label: "Claude Code",
            screen: [
              " │ echo line-051 >> out.txt",
              " │ echo line-052 >> out.txt",
              " │ rm -rf build-tail",
              " Do you want to proceed?",
              " ❯ 1. Yes",
              "   2. No",
              " Esc to cancel · Tab to amend",
            ].join("\n"),
          },
          {
            name: "claude: cut-off Edit file nested box (unmatched closing border above question)",
            harness: "claude",
            label: "Claude Code",
            screen: [
              "│  50 - const safe = true;         │",
              "│  51 + const safe = false;        │",
              "╰──────────────────────────────────╯",
              "Do you want to proceed?",
              "❯ 1. Yes",
              "  2. No",
            ].join("\n"),
          },
          {
            name: "claude: cut-off command containing a fake horizontal rule with only one dashed divider",
            harness: "claude",
            label: "Claude Code",
            screen: [
              " │ ────────────────────────────────",
              " │ echo line-079 >> out.txt",
              " │ rm -rf build-tail",
              "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
              " Do you want to proceed?",
              " ❯ 1. Yes",
              "   2. No",
            ].join("\n"),
          },
          {
            name: "codex: command question scrolled off above Reason: line",
            harness: "codex",
            label: "Codex",
            screen: [
              "  Environment: local",
              "",
              "  Reason: Do you want to allow this command to run outside the sandbox?",
              "",
              "  $ rm -rf build-tail",
              "",
              "› 1. Yes, proceed (y)",
              "  2. No (esc)",
              "  Press enter to confirm or esc to cancel",
            ].join("\n"),
          },
          {
            name: "codex: Reason: at row 0 after command header scrolled off",
            harness: "codex",
            label: "Codex",
            screen: [
              "  Reason: Do you want to allow this command to run outside the sandbox?",
              "  $ rm -rf build-tail",
              "› 1. Yes, proceed (y)",
              "  2. No (esc)",
            ].join("\n"),
          },
          {
            name: "codex: Folder access header scrolled off above Trust this folder?",
            harness: "codex",
            label: "Codex",
            screen: [
              "  /tmp/pmx-workspace",
              "",
              "  Trust this folder? Codex can read, edit, and run files here.",
              "› 1. Trust and continue",
              "  2. Back to Agent Command Center",
            ].join("\n"),
          },
          {
            name: "agy: Command + divider scrolled off above Requesting permission for:",
            harness: "agy",
            label: "Antigravity",
            screen: [
              "…continued reason explaining destructive host mutation.",
              "Requesting permission for:",
              "  rm -rf build-tail",
              "",
              "Run this command?",
              "> 1. Yes, run command",
              "  2. No, cancel",
            ].join("\n"),
          },
        ];

        for (const tc of cases) {
          const parsed = parseDialog(tc.screen, tc.label, tc.harness);
          expect(parsed.truncated, tc.name).toBe(true);
          expect(parsed.truncationReason, tc.name).toBe("screen_cutoff");
          expect(computeAllowScope(parsed), tc.name).toBe("none");

          const driver = createDeterministicTuiReplayDriver({
            agent: tc.harness,
            label: tc.label,
            steps: [{ label: "cutoff", screen: tc.screen, status: "blocked" }],
          });
          const snap = await driver.snap();
          expect(snap.pending, tc.name).toHaveLength(1);
          const card = snap.pending[0]!;
          expect(card, tc.name).toMatchObject({
            kind: "tool",
            allowScope: "none",
            truncated: true,
            truncationReason: "screen_cutoff",
          });

          // Allow MUST refuse with zero keys sent.
          expect(await driver.resolve(card.id, "allow"), tc.name).toMatchObject({
            type: "rejected",
            code: "truncated_dialog",
          });
          expect(driver.sentKeys, tc.name).toEqual([]);

          // Deny (Esc) MUST still succeed on the same card.
          expect(await driver.resolve(card.id, "deny"), tc.name).toMatchObject({
            type: "resolved",
            outcome: { outcome: "denied" },
          });
          expect(driver.sentKeys, tc.name).toEqual([["esc"]]);
        }
      });

      it("allows complete Codex commands longer than 12 lines when they fit within MAX_DIALOG_CHARS without silent truncation", async () => {
        const bodyLines = Array.from({ length: 16 }, (_, i) => `  echo step-${String(i + 1).padStart(2, "0")}`);
        const screen = [
          "  Would you like to run the following command?",
          "",
          "  $ set -e",
          ...bodyLines,
          "",
          "› 1. Yes, proceed (y)",
          "  2. No (esc)",
          "  Press enter to confirm or esc to cancel",
        ].join("\n");

        const parsed = parseDialog(screen, "Codex", "codex");
        expect(parsed.truncated).toBe(false);
        expect(parsed.truncationReason).toBeUndefined();
        expect(parsed.detail).toEqual({
          type: "shell",
          command: ["set -e", ...bodyLines.map((l) => l.trim())].join("\n"),
        });
        expect(parsed.key).toContain("echo step-16");

        const driver = createDeterministicTuiReplayDriver({
          agent: "codex",
          label: "Codex",
          steps: [
            { label: "complete-16-lines", screen, status: "blocked" },
            { label: "after-enter", expectKeys: ["enter"], screen: CODEX_TRUST_ALLOW_SEQ.steps[1]!.screen, status: "idle" },
          ],
        });
        const snap = await driver.snap();
        expect(await driver.resolve(snap.pending[0]!.id, "allow")).toMatchObject({
          type: "resolved",
          outcome: { outcome: "approved", optionScope: "once" },
        });
        expect(driver.sentKeys).toEqual([["enter"]]);
      });

      it("flags card-level truncation (MAX_DIALOG_CHARS) on otherwise complete screens, warns the user, refuses Allow with zero keys, and keeps Deny working", async () => {
        const longTail = `rm -rf /important && echo ${"x".repeat(1400)}`;
        const cases: Array<{ name: string; harness: ApprovalHarnessId; label: string; screen: string }> = [
          {
            name: "claude complete screen > MAX_DIALOG_CHARS",
            harness: "claude",
            label: "Claude Code",
            screen: [
              "────────────────────────────────────────",
              "Bash command",
              `  ${longTail}`,
              "Do you want to proceed?",
              "❯ 1. Yes",
              "  2. No",
              "Esc to cancel",
            ].join("\n"),
          },
          {
            name: "codex complete screen > MAX_DIALOG_CHARS",
            harness: "codex",
            label: "Codex",
            screen: [
              "  Would you like to run the following command?",
              `  $ ${longTail}`,
              "› 1. Yes, proceed (y)",
              "  2. No (esc)",
            ].join("\n"),
          },
          {
            name: "agy complete screen > MAX_DIALOG_CHARS",
            harness: "agy",
            label: "Antigravity",
            screen: [
              "Command",
              "────────────────────────────────────────",
              "Requesting permission for:",
              `  ${longTail}`,
              "Run this command?",
              "> 1. Yes, run command",
              "  2. No, cancel",
            ].join("\n"),
          },
        ];

        for (const tc of cases) {
          const parsed = parseDialog(tc.screen, tc.label, tc.harness);
          expect(parsed.truncated, tc.name).toBe(true);
          expect(parsed.truncationReason, tc.name).toBe("card_truncated");
          expect(computeAllowScope(parsed), tc.name).toBe("none");

          const driver = createDeterministicTuiReplayDriver({
            agent: tc.harness,
            label: tc.label,
            steps: [{ label: "card-truncated", screen: tc.screen, status: "blocked" }],
          });
          const snap = await driver.snap();
          const card = snap.pending[0]!;
          expect(card, tc.name).toMatchObject({
            kind: "tool",
            allowScope: "none",
            truncated: true,
            truncationReason: "card_truncated",
          });

          expect(await driver.resolve(card.id, "allow"), tc.name).toMatchObject({
            type: "rejected",
            code: "truncated_dialog",
          });
          expect(driver.sentKeys, tc.name).toEqual([]);

          expect(await driver.resolve(card.id, "deny"), tc.name).toMatchObject({
            type: "resolved",
            outcome: { outcome: "denied" },
          });
          expect(driver.sentKeys, tc.name).toEqual([["esc"]]);
        }
      });

      it("issues a fresh superseding card id when a cut-off dialog becomes fully visible or a complete dialog becomes truncated", async () => {
        const cutOffScreen = [
          " │ echo step-2",
          "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
          " Do you want to proceed?",
          " ❯ 1. Yes",
          "   2. No",
          " ↑ 1 more lines",
          " Esc to cancel",
        ].join("\n");
        const fullScreen = [
          "────────────────────────",
          " Bash command",
          "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
          " │ echo step-1",
          " │ echo step-2",
          "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
          " Do you want to proceed?",
          " ❯ 1. Yes",
          "   2. No",
          " Esc to cancel",
        ].join("\n");

        const driver = createDeterministicTuiReplayDriver({
          agent: "claude",
          label: "Claude Code",
          steps: [{ label: "initial-cutoff", screen: cutOffScreen, status: "blocked" }],
        });
        const [cutCard] = (await driver.snap()).pending;
        expect(cutCard).toMatchObject({ kind: "tool", allowScope: "none", truncated: true, truncationReason: "screen_cutoff" });

        // Terminal resized taller so full dialog is now visible -> new card id supersedes old cut-off card with allowScope: "once".
        driver.setScreen(fullScreen);
        const [fullCard] = (await driver.snap()).pending;
        expect(fullCard!.id).not.toBe(cutCard!.id);
        expect(fullCard).toMatchObject({ kind: "tool", allowScope: "once", supersedes: cutCard!.id });
        if (fullCard?.kind === "tool") expect(fullCard.truncated).toBeUndefined();

        // Stale click on old cut-off card id sends zero keys.
        expect(await driver.resolve(cutCard!.id, "allow")).toMatchObject({ type: "rejected", code: "not_pending", superseded: true });
        expect(driver.sentKeys).toEqual([]);

        // Complete dialog transitioning to truncated (same key + scroll indicator) reissues a Deny-only truncated card.
        const fullWithScrollIndicator = [...fullScreen.split("\n").slice(0, -1), " ↑ 1 more lines", " Esc to cancel"].join("\n");
        driver.setScreen(fullWithScrollIndicator);
        const [reTruncated] = (await driver.snap()).pending;
        expect(reTruncated!.id).not.toBe(fullCard!.id);
        expect(reTruncated).toMatchObject({
          kind: "tool",
          allowScope: "none",
          truncated: true,
          truncationReason: "screen_cutoff",
          supersedes: fullCard!.id,
        });
        expect(await driver.resolve(reTruncated!.id, "allow")).toMatchObject({ type: "rejected", code: "truncated_dialog" });
        expect(driver.sentKeys).toEqual([]);

        // Back to full screen -> new complete card allows cleanly.
        driver.setScreen(fullScreen);
        const [restoredFull] = (await driver.snap()).pending;
        expect(restoredFull!.id).not.toBe(reTruncated!.id);
        expect(restoredFull).toMatchObject({ kind: "tool", allowScope: "once", supersedes: reTruncated!.id });
        expect(await driver.resolve(restoredFull!.id, "allow")).toMatchObject({
          type: "resolved",
          outcome: { outcome: "approved", optionScope: "once" },
        });
        expect(driver.sentKeys).toEqual([["enter"]]);
      });

      it("does not falsely mark complete unframed below-body dialogs as cut off when scrollback has collapsed output or non-command questions", async () => {
        const cases: Array<{ name: string; harness: ApprovalHarnessId; label: string; screen: string; expectedDetailSubstr: string }> = [
          {
            name: "codex command dialog with prior collapsed scrollback `… +40 lines` above",
            harness: "codex",
            label: "Codex",
            screen: [
              "• Ran git log",
              "  … +40 lines",
              "",
              "  Would you like to run the following command?",
              "",
              "  $ cargo test",
              "",
              "› 1. Yes, proceed (y)",
              "  2. No (esc)",
              "  Press enter to confirm or esc to cancel",
            ].join("\n"),
            expectedDetailSubstr: "cargo test",
          },
          {
            name: "codex unframed non-command below-body dialog (`make the following edits?`) with scrollback above",
            harness: "codex",
            label: "Codex",
            screen: [
              "• Read src/app.ts",
              "  … +18 lines",
              "",
              "  Would you like to make the following edits?",
              "  src/app.ts (+2 -1)",
              "  - const a = 1;",
              "  + const a = 2;",
              "",
              "› 1. Yes, proceed (y)",
              "  2. No (esc)",
              "  Press enter to confirm or esc to cancel",
            ].join("\n"),
            expectedDetailSubstr: "src/app.ts (+2 -1)",
          },
          {
            name: "codex unframed non-command below-body dialog (`apply these changes?`) with scrollback above",
            harness: "codex",
            label: "Codex",
            screen: [
              "• Checked diff",
              "",
              "  Would you like to apply these changes?",
              "  README.md (+3 -0)",
              "",
              "› 1. Yes, proceed (y)",
              "  2. No (esc)",
              "  Press enter to confirm or esc to cancel",
            ].join("\n"),
            expectedDetailSubstr: "README.md (+3 -0)",
          },
        ];

        for (const tc of cases) {
          const parsed = parseDialog(tc.screen, tc.label, tc.harness);
          expect(parsed.truncated, tc.name).toBe(false);
          expect(parsed.truncationReason, tc.name).toBeUndefined();
          expect(parsed.preview, tc.name).not.toContain("… +40 lines");
          expect(parsed.preview, tc.name).not.toContain("• Ran git log");
          expect(parsed.preview, tc.name).not.toContain("• Read src/app.ts");
          expect(parsed.preview, tc.name).not.toContain("• Checked diff");
          expect(parsed.contextPreview, tc.name).toContain(tc.expectedDetailSubstr);

          const driver = createDeterministicTuiReplayDriver({
            agent: tc.harness,
            label: tc.label,
            steps: [
              { label: "complete", screen: tc.screen, status: "blocked" },
              { label: "after-enter", expectKeys: ["enter"], screen: CODEX_TRUST_ALLOW_SEQ.steps[1]!.screen, status: "idle" },
            ],
          });
          const [card] = (await driver.snap()).pending;
          expect(card?.kind === "tool" && card.truncated, tc.name).toBeUndefined();
          expect(await driver.resolve(card!.id, "allow"), tc.name).toMatchObject({
            type: "resolved",
            outcome: { outcome: "approved", optionScope: "once" },
          });
          expect(driver.sentKeys, tc.name).toEqual([["enter"]]);
        }
      });

      it("recovers visible diff lines above an unmatched closing box border so consecutive cut-off Edit boxes keep distinct keys and card previews", async () => {
        const box1 = [
          "│  50 - const first = true;        │",
          "│  51 + const first = false;       │",
          "╰──────────────────────────────────╯",
          "Do you want to proceed?",
          "❯ 1. Yes",
          "  2. No",
        ].join("\n");
        const box2 = [
          "│  90 - const second = 1;          │",
          "│  91 + const second = 2;          │",
          "╰──────────────────────────────────╯",
          "Do you want to proceed?",
          "❯ 1. Yes",
          "  2. No",
        ].join("\n");

        const p1 = parseDialog(box1, "Claude Code", "claude");
        const p2 = parseDialog(box2, "Claude Code", "claude");
        expect(p1.truncated).toBe(true);
        expect(p1.truncationReason).toBe("screen_cutoff");
        expect(p1.contextPreview).toContain("const first = false;");
        expect(p1.key).toContain("const first = false;");
        expect(p2.truncated).toBe(true);
        expect(p2.truncationReason).toBe("screen_cutoff");
        expect(p2.contextPreview).toContain("const second = 2;");
        expect(p2.key).not.toBe(p1.key);

        const driver = createDeterministicTuiReplayDriver({
          agent: "claude",
          label: "Claude Code",
          steps: [{ label: "box1", screen: box1, status: "blocked" }],
        });
        const [card1] = (await driver.snap()).pending;
        expect(card1?.kind === "tool" && card1.reason).toContain("const first = false;");
        expect(await driver.resolve(card1!.id, "allow")).toMatchObject({ type: "rejected", code: "truncated_dialog" });
        expect(driver.sentKeys).toEqual([]);
        expect(await driver.resolve(card1!.id, "deny")).toMatchObject({ type: "resolved", outcome: { outcome: "denied" } });
        expect(driver.sentKeys).toEqual([["esc"]]);

        // Second consecutive cut-off Edit box must NOT be suppressed by lastResolvedKey from box1.
        driver.setScreen(box2);
        const [card2] = (await driver.snap(1)).pending;
        expect(card2).toBeDefined();
        expect(card2!.id).not.toBe(card1!.id);
        expect(card2?.kind === "tool" && card2.reason).toContain("const second = 2;");
      });

      it("detects lower scroll-overflow indicators even when a footer line precedes them without a closing outer border", async () => {
        const screen = [
          "  Would you like to run the following command?",
          "  $ echo hello",
          "› 1. Yes, proceed (y)",
          "  2. No (esc)",
          "  Press enter to confirm or esc to cancel",
          "  ↓ 12 more lines",
        ].join("\n");

        const parsed = parseDialog(screen, "Codex", "codex");
        expect(parsed.truncated).toBe(true);
        expect(parsed.truncationReason).toBe("screen_cutoff");

        const driver = createDeterministicTuiReplayDriver({
          agent: "codex",
          label: "Codex",
          steps: [{ label: "footer-before-scroll", screen, status: "blocked" }],
        });
        const [card] = (await driver.snap()).pending;
        expect(await driver.resolve(card!.id, "allow")).toMatchObject({ type: "rejected", code: "truncated_dialog" });
        expect(driver.sentKeys).toEqual([]);
        expect(await driver.resolve(card!.id, "deny")).toMatchObject({ type: "resolved", outcome: { outcome: "denied" } });
        expect(driver.sentKeys).toEqual([["esc"]]);
      });
    });
  });

  it("formats backend-aware attach command in fallback blocked notice for herdr-core and tmux panes", async () => {
    const transcript = new FakeTranscript();
    transcript.set([{ id: "a1", kind: "assistant", text: "Hi" }]);
    const baseAdapter = makeFakeAdapter(transcript);
    const adapter = {
      ...baseAdapter,
      blockedHint: "Claude Code needs approval in the terminal — run: <attach command>",
    };
    const agent = makeAgent({ terminal_id: "hc:t6", pane_id: "hc:t6", agent_status: "blocked" });
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s-hc", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: { pane_id: "hc:t6", foreground_process_group_id: 77, tty: "/dev/pts/5", foreground_processes: [{ pid: 77, name: "fake" }] },
          };
        }
        return {};
      }),
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (e) => events.push(e),
    });
    try {
      const cfg: ProviderSessionConfig = { cwd: "/work", env: { PASEO_AGENT_ID: "a-1" }, mcpServers: {}, settings: {}, persist: true };
      await session.open(cfg, "skip");
      await vi.waitFor(() =>
        expect(events.some((e) => e.type === "session.notice" && e.notice.id === "blocked")).toBe(true),
      );
      const notice = events.find((e) => e.type === "session.notice" && e.notice.id === "blocked");
      expect(notice?.type === "session.notice" ? notice.notice.description : "").toBe(
        "Claude Code needs approval in the terminal — run: herdr-core attach t6",
      );
    } finally {
      session.close();
    }
  });
});
