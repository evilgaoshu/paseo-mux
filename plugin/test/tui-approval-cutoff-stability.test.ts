import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderEventSchema, type ProviderEvent } from "@getpaseo/plugin/server/provider";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import {
  CUTOFF_REPLACE_MAX_DEFERRED_POLLS,
  CUTOFF_REPLACE_MAX_DEFER_MS,
  CUTOFF_REPLACE_STABLE_POLLS,
  isCutoffReplacementEligible,
  resetCutoffCandidateStability,
  stepCutoffReplacement,
} from "../server/harness/tui-approval-cutoff-stability.js";
import { parseDialog } from "../server/harness/tui-approval-dialog.js";
import type { TuiApprovalHookDetailSource } from "../server/harness/tui-approval-hook.js";
import { createTuiApprovalSupport } from "../server/harness/tui-approvals.js";
import type { ApprovalContext, ConfigTarget, PendingApproval } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { loadStaticTuiFixture } from "./support/tui-replay.js";

const CLAUDE_BASH_CUTOFF = loadStaticTuiFixture("claude", "approval-bash-cutoff").screen;
const CLAUDE_BASH_FULL = loadStaticTuiFixture("claude", "approval-bash").screen;
const CLAUDE_WRITE_FULL = loadStaticTuiFixture("claude", "approval-write").screen;
const CODEX_CMD_FULL = loadStaticTuiFixture("codex", "approval-command").screen;

function clipTop(screen: string, dropLines: number): string {
  return screen.replace(/\r\n?/g, "\n").split("\n").slice(dropLines).join("\n");
}

function makeDirectRig(options: {
  harness: "claude" | "codex";
  label: string;
  initialScreen: string;
  hookDetailSource?: TuiApprovalHookDetailSource;
  now?: () => number;
}) {
  let screen = options.initialScreen;
  let readError: Error | null = null;
  let readInterceptor: (() => Promise<string | null>) | null = null;
  let status: AgentInfo["agent_status"] = "blocked";
  const sentKeys: string[][] = [];
  const support = createTuiApprovalSupport({
    label: options.label,
    harness: options.harness,
    allowNonOnceOptionTargets: true,
    hookDetailSource: options.hookDetailSource,
    hookWaitDelaysMs: [],
    readProcessInstanceId: async (pid) => `proc:${pid}:1000`,
    ...(options.now ? { now: options.now } : {}),
  });
  const target: ConfigTarget = {
    pid: 4242,
    ref: { kind: "id", value: "session-cutoff-test" },
    instanceId: "proc:4242:1000",
  };
  const request = mockBackendRequest(async (method, params) => {
    if (method === "pane.read") {
      if (readInterceptor) {
        const intercepted = await readInterceptor();
        if (intercepted !== null) {
          return { type: "pane_read", read: { pane_id: "tmux:%1", text: intercepted } };
        }
      }
      if (readError) throw readError;
      return { type: "pane_read", read: { pane_id: "tmux:%1", text: screen } };
    }
    if (method === "pane.process_info") {
      return {
        type: "pane_process_info",
        process_info: {
          pane_id: "tmux:%1",
          foreground_process_group_id: target.pid,
          tty: "/dev/ttys001",
          foreground_processes: [{ pid: target.pid, name: options.harness }],
        },
      };
    }
    if (method === "agent.get") {
      return {
        type: "agent_info",
        agent: {
          terminal_id: "tmux:%1",
          pane_id: "tmux:%1",
          agent: options.harness,
          name: options.harness,
          agent_status: status,
          workspace_id: "w1",
          tab_id: "t1",
          focused: true,
          screen_detection_skipped: false,
          state_labels: {},
          tokens: {},
          launch_pending: false,
          interactive_ready: true,
          state_change_seq: 1,
          completion_seq: null,
          cwd: "/tmp/pmx-workspace",
          revision: 1,
        },
      };
    }
    if (method === "pane.guarded_send_keys") {
      sentKeys.push([...((params as { keys: string[] }).keys ?? [])]);
      return { type: "ok", mode: "best-effort" };
    }
    throw new Error(`unexpected method: ${method}`);
  });
  const ctx = (): ApprovalContext => ({
    pane: {
      terminalId: "tmux:%1",
      paneId: () => "tmux:%1",
      signal: new AbortController().signal,
      request,
    },
    status,
  });
  return {
    sentKeys,
    setScreen(next: string) { screen = next; readError = null; },
    setReadError(error: Error | null) { readError = error; },
    setReadInterceptor(fn: (() => Promise<string | null>) | null) { readInterceptor = fn; },
    setStatus(next: AgentInfo["agent_status"]) { status = next; },
    async snap(cursor: number | null = null) {
      const res = await support.snapshotApprovals!(target, cursor, undefined, ctx());
      if (res === "unsupported") throw new Error("unexpected unsupported");
      return res;
    },
    async resolve(id: string, type: "allow" | "deny") {
      return support.resolveApproval!(target, id, { type }, undefined, ctx());
    },
  };
}

describe("cut-off approval stability helper", () => {
  it("only deems screen-only screen_cutoff Deny-only same-shape replacements eligible", () => {
    const baseActive = {
      key: "line-1\ndo you want to proceed?",
      titleLine: "Do you want to proceed?",
      title: "Claude Code: Do you want to proceed?",
      optionsKey: "0cf5871d9c2b8fbb",
      truncated: true,
      truncationReason: "screen_cutoff" as const,
      allowScope: "none" as const,
      hasHookDetail: false,
    };
    const baseDialog = {
      key: "line-2\ndo you want to proceed?",
      titleLine: "Do you want to proceed?",
      title: "Claude Code: Do you want to proceed?",
      optionsKey: "0cf5871d9c2b8fbb",
      truncated: true,
      screenCutOff: true,
      truncationReason: "screen_cutoff" as const,
      allowScope: "none" as const,
    };
    expect(isCutoffReplacementEligible(baseActive, baseDialog)).toBe(true);
    expect(isCutoffReplacementEligible({ ...baseActive, hasHookDetail: true }, baseDialog)).toBe(false);
    expect(isCutoffReplacementEligible(baseActive, { ...baseDialog, truncated: false, screenCutOff: false, truncationReason: undefined, allowScope: "once" })).toBe(false);
    expect(isCutoffReplacementEligible(baseActive, { ...baseDialog, truncationReason: "card_truncated", screenCutOff: false })).toBe(false);
    expect(isCutoffReplacementEligible(baseActive, { ...baseDialog, optionsKey: "other-options-key" })).toBe(false);
    expect(isCutoffReplacementEligible({ ...baseActive, optionsKey: null }, { ...baseDialog, optionsKey: null })).toBe(false);
    expect(isCutoffReplacementEligible(baseActive, { ...baseDialog, titleLine: "Do you want to create foo.txt?", title: "Claude Code: Do you want to create foo.txt?" })).toBe(false);
  });

  it("promotes on stable poll count, max deferred poll count, or max wall-clock bound", () => {
    // 1. Stabilizing on the same key promotes on poll CUTOFF_REPLACE_STABLE_POLLS.
    let state = null;
    for (let i = 1; i < CUTOFF_REPLACE_STABLE_POLLS; i++) {
      const step = stepCutoffReplacement(state, "k-stable", i * 1000);
      expect(step.action).toBe("defer");
      if (step.action === "defer") state = step.next;
    }
    expect(stepCutoffReplacement(state, "k-stable", CUTOFF_REPLACE_STABLE_POLLS * 1000).action).toBe("promote");

    // 2. Continuously changing keys promote at CUTOFF_REPLACE_MAX_DEFERRED_POLLS.
    state = null;
    for (let i = 1; i < CUTOFF_REPLACE_MAX_DEFERRED_POLLS; i++) {
      const step = stepCutoffReplacement(state, `k-${i}`, i * 500);
      expect(step.action).toBe("defer");
      if (step.action === "defer") state = step.next;
    }
    expect(stepCutoffReplacement(state, "k-final", CUTOFF_REPLACE_MAX_DEFERRED_POLLS * 500).action).toBe("promote");

    // 3. Slow polling hits CUTOFF_REPLACE_MAX_DEFER_MS even before poll upper bound.
    const first = stepCutoffReplacement(null, "k-slow-1", 10_000);
    expect(first.action).toBe("defer");
    expect(
      stepCutoffReplacement(first.action === "defer" ? first.next : null, "k-slow-2", 10_000 + CUTOFF_REPLACE_MAX_DEFER_MS).action,
    ).toBe("promote");

    // 4. Resetting stability clears only stablePolls while preserving deferredPolls and firstDeferredAtMs.
    expect(resetCutoffCandidateStability(null)).toBeNull();
    const reset = resetCutoffCandidateStability({
      key: "k-stable",
      stablePolls: 2,
      deferredPolls: 5,
      firstDeferredAtMs: 12_000,
    });
    expect(reset).toEqual({
      key: "k-stable",
      stablePolls: 0,
      deferredPolls: 5,
      firstDeferredAtMs: 12_000,
    });
  });
});

describe("cut-off TUI approval replacement stability (real fixtures)", () => {
  const sessions: MuxHarnessSession[] = [];
  afterEach(() => {
    for (const session of sessions.splice(0)) session.close();
    vi.useRealTimers();
  });

  it("absorbs a resize/scroll burst on real Claude approval-bash-cutoff capture and settles cleanly on the final frame", async () => {
    const rig = makeDirectRig({
      harness: "claude",
      label: "Claude Code",
      initialScreen: CLAUDE_BASH_CUTOFF,
    });

    // Initial cut-off card emits immediately (Needs you is never hidden).
    const [initial] = (await rig.snap()).pending as PendingApproval[];
    expect(initial).toMatchObject({ kind: "tool", allowScope: "none", truncated: true, truncationReason: "screen_cutoff" });

    // Simulate 5 resize/scroll shifts on the real capture -> zero mid-burst card replacement.
    for (let drop = 1; drop <= 5; drop++) {
      rig.setScreen(clipTop(CLAUDE_BASH_CUTOFF, drop));
      const [card] = (await rig.snap()).pending as PendingApproval[];
      expect(card.id).toBe(initial.id);
      expect(card.allowScope).toBe("none");
      expect(card.reason).toBe(initial.reason);
    }

    // Final frame (drop=5) already seen once; one more poll stays deferred, 3rd consecutive poll promotes.
    const [stillDeferred] = (await rig.snap()).pending as PendingApproval[];
    expect(stillDeferred.id).toBe(initial.id);

    const [settled] = (await rig.snap()).pending as PendingApproval[];
    expect(settled.id).not.toBe(initial.id);
    expect(settled).toMatchObject({ kind: "tool", allowScope: "none", truncated: true, truncationReason: "screen_cutoff" });
    expect(settled.supersedes).toBeUndefined();
    expect(settled.reason).not.toContain("echo line-050");
    expect(settled.reason).toContain("echo line-055");
  });

  it("cancels pending replacement with zero churn when the screen returns to the active cut-off key", async () => {
    const rig = makeDirectRig({
      harness: "claude",
      label: "Claude Code",
      initialScreen: CLAUDE_BASH_CUTOFF,
    });
    const [initial] = (await rig.snap()).pending as PendingApproval[];

    rig.setScreen(clipTop(CLAUDE_BASH_CUTOFF, 2));
    expect((await rig.snap()).pending[0]?.id).toBe(initial.id);
    rig.setScreen(clipTop(CLAUDE_BASH_CUTOFF, 4));
    expect((await rig.snap()).pending[0]?.id).toBe(initial.id);

    // User scrolls back to the original view -> clears candidate, zero card replacement.
    rig.setScreen(CLAUDE_BASH_CUTOFF);
    expect((await rig.snap()).pending[0]?.id).toBe(initial.id);

    // Subsequent shift starts a fresh stability count (not immediately promoted).
    rig.setScreen(clipTop(CLAUDE_BASH_CUTOFF, 2));
    expect((await rig.snap()).pending[0]?.id).toBe(initial.id);
  });

  it("bounds deferral under continuous churn by both poll cap and wall-clock cap", async () => {
    let clock = 1_000;
    const rig = makeDirectRig({
      harness: "claude",
      label: "Claude Code",
      initialScreen: CLAUDE_BASH_CUTOFF,
      now: () => clock,
    });
    const [initial] = (await rig.snap()).pending as PendingApproval[];
    const seenIds = new Set<string>([initial.id]);

    // Continuous 1-line shift every poll: stays on initial for MAX_DEFERRED_POLLS - 1 polls, then refreshes.
    for (let drop = 1; drop < CUTOFF_REPLACE_MAX_DEFERRED_POLLS; drop++) {
      clock += 500;
      rig.setScreen(clipTop(CLAUDE_BASH_CUTOFF, drop));
      const [card] = (await rig.snap()).pending as PendingApproval[];
      expect(card.id).toBe(initial.id);
    }
    clock += 500;
    rig.setScreen(clipTop(CLAUDE_BASH_CUTOFF, CUTOFF_REPLACE_MAX_DEFERRED_POLLS));
    const [pollBoundCard] = (await rig.snap()).pending as PendingApproval[];
    expect(pollBoundCard.id).not.toBe(initial.id);
    seenIds.add(pollBoundCard.id);

    // Slow-polling wall-clock upper bound promotes once CUTOFF_REPLACE_MAX_DEFER_MS elapses.
    rig.setScreen(clipTop(CLAUDE_BASH_CUTOFF, CUTOFF_REPLACE_MAX_DEFERRED_POLLS + 1));
    expect((await rig.snap()).pending[0]?.id).toBe(pollBoundCard.id);
    clock += CUTOFF_REPLACE_MAX_DEFER_MS;
    rig.setScreen(clipTop(CLAUDE_BASH_CUTOFF, CUTOFF_REPLACE_MAX_DEFERRED_POLLS + 2));
    const [timeBoundCard] = (await rig.snap()).pending as PendingApproval[];
    expect(seenIds.has(timeBoundCard.id)).toBe(false);
  });

  it("bypasses stability wait immediately when a full dialog or verified hook detail arrives", async () => {
    // 1. Cut-off real Bash fixture -> full unclipped Bash fixture emits allowScope: "once" immediately.
    const fullRig = makeDirectRig({
      harness: "claude",
      label: "Claude Code",
      initialScreen: clipTop(CLAUDE_BASH_FULL, 27),
    });
    const [cutCard] = (await fullRig.snap()).pending as PendingApproval[];
    expect(cutCard).toMatchObject({ allowScope: "none", truncated: true, truncationReason: "screen_cutoff" });

    fullRig.setScreen(CLAUDE_BASH_FULL);
    const [fullCard] = (await fullRig.snap()).pending as PendingApproval[];
    expect(fullCard.id).not.toBe(cutCard.id);
    expect(fullCard).toMatchObject({ allowScope: "once", supersedes: cutCard.id });

    // 2. Verified hook detail on a shifted cut-off screen emits immediately without deferring.
    let hookCommand: string | null = null;
    const hookRig = makeDirectRig({
      harness: "claude",
      label: "Claude Code",
      initialScreen: CLAUDE_BASH_CUTOFF,
      hookDetailSource: {
        readPendingCommand: async () =>
          hookCommand
            ? { status: "matched", detail: { recordId: "hook-rec-1", toolName: "Bash", command: hookCommand } }
            : { status: "none", hooksInstalled: false },
      },
    });
    const [screenOnly] = (await hookRig.snap()).pending as PendingApproval[];
    expect(screenOnly).toMatchObject({ allowScope: "none", truncationReason: "screen_cutoff" });

    const shifted = clipTop(CLAUDE_BASH_CUTOFF, 2);
    const parsedShifted = parseDialog(shifted, "Claude Code", "claude");
    hookCommand = `echo line-000 >> out.txt\n${parsedShifted.commandCandidate!.visibleLines.join("\n")}`;
    hookRig.setScreen(shifted);
    const [hookEnriched] = (await hookRig.snap()).pending as PendingApproval[];
    expect(hookEnriched.id).not.toBe(screenOnly.id);
    expect(hookEnriched).toMatchObject({ allowScope: "none", truncated: true, truncationReason: "screen_cutoff" });
    expect(hookEnriched.reason).toContain("echo line-000 >> out.txt");
  });

  it("replaces immediately when title or optionsKey changes (different request)", async () => {
    const rig = makeDirectRig({
      harness: "claude",
      label: "Claude Code",
      initialScreen: CLAUDE_BASH_CUTOFF,
    });
    const [bashCut] = (await rig.snap()).pending as PendingApproval[];

    // Different titleLine + optionsKey (top-clipped Write capture) -> immediate replacement on poll 1.
    rig.setScreen(clipTop(CLAUDE_WRITE_FULL, 28));
    const [writeCut] = (await rig.snap()).pending as PendingApproval[];
    expect(writeCut.id).not.toBe(bashCut.id);
    expect(writeCut).toMatchObject({ allowScope: "none", truncationReason: "screen_cutoff" });

    // Same generic title (`Do you want to proceed?`) but different optionsKey (clipped Bash vs Bash-cutoff) -> immediate!
    rig.setScreen(clipTop(CLAUDE_BASH_FULL, 27));
    const [otherBashCut] = (await rig.snap()).pending as PendingApproval[];
    expect(otherBashCut.id).not.toBe(writeCut.id);
    rig.setScreen(CLAUDE_BASH_CUTOFF);
    const [differentOptionsCut] = (await rig.snap()).pending as PendingApproval[];
    expect(differentOptionsCut.id).not.toBe(otherBashCut.id);
  });

  it("never rebinds a stale card id during deferral: clicking Deny or Allow sends zero keys and refuses", async () => {
    const rig = makeDirectRig({
      harness: "claude",
      label: "Claude Code",
      initialScreen: CLAUDE_BASH_CUTOFF,
    });
    const [initial] = (await rig.snap()).pending as PendingApproval[];

    // Shift clipped body -> deferred, initial card stays active with its original key.
    const shifted = clipTop(CLAUDE_BASH_CUTOFF, 4);
    rig.setScreen(shifted);
    const [stillInitial] = (await rig.snap()).pending as PendingApproval[];
    expect(stillInitial.id).toBe(initial.id);

    // Clicking Allow on stale card -> zero keys, refused with dialog_changed.
    expect(await rig.resolve(initial.id, "allow")).toMatchObject({ type: "rejected", code: "dialog_changed" });
    expect(rig.sentKeys).toEqual([]);

    // Re-establish deferred state and test Deny on stale card -> zero keys, refused with dialog_changed!
    rig.setScreen(CLAUDE_BASH_CUTOFF);
    const [fresh] = (await rig.snap()).pending as PendingApproval[];
    rig.setScreen(shifted);
    expect((await rig.snap()).pending[0]?.id).toBe(fresh.id);

    expect(await rig.resolve(fresh.id, "deny")).toMatchObject({ type: "rejected", code: "dialog_changed" });
    expect(rig.sentKeys).toEqual([]);

    // Next poll immediately emits a fresh card for the live shifted screen, which CAN be denied cleanly.
    const [liveCard] = (await rig.snap()).pending as PendingApproval[];
    expect(liveCard.id).not.toBe(fresh.id);
    expect(await rig.resolve(liveCard.id, "deny")).toMatchObject({
      type: "resolved",
      outcome: { outcome: "denied" },
    });
    expect(rig.sentKeys).toEqual([["esc"]]);
  });

  it("resets stability count on transient unrecognized flicker, clears candidate on leaving blocked, and promotes a genuinely new static cut-off request", async () => {
    const rig = makeDirectRig({
      harness: "claude",
      label: "Claude Code",
      initialScreen: CLAUDE_BASH_CUTOFF,
    });
    const [initial] = (await rig.snap()).pending as PendingApproval[];

    // Start deferring on a shifted frame, then flicker to an unrecognized screen -> resets stability count.
    const nextRequest = CLAUDE_BASH_CUTOFF.replace("rm -rf build-tail", "rm -rf other-dir");
    rig.setScreen(nextRequest);
    expect((await rig.snap()).pending[0]?.id).toBe(initial.id);
    expect((await rig.snap()).pending[0]?.id).toBe(initial.id);
    rig.setScreen("Working...");
    expect((await rig.snap()).pending[0]?.id).toBe(initial.id);

    // Genuinely new static cut-off request now needs a fresh CUTOFF_REPLACE_STABLE_POLLS count, then promotes cleanly.
    rig.setScreen(nextRequest);
    for (let i = 1; i < CUTOFF_REPLACE_STABLE_POLLS; i++) {
      expect((await rig.snap()).pending[0]?.id).toBe(initial.id);
    }
    const [promoted] = (await rig.snap()).pending as PendingApproval[];
    expect(promoted.id).not.toBe(initial.id);
    expect(promoted.reason).toContain("rm -rf other-dir");

    // Leaving blocked clears active and pending candidate; re-entering blocked emits immediately.
    rig.setScreen(clipTop(CLAUDE_BASH_CUTOFF, 2));
    expect((await rig.snap()).pending[0]?.id).toBe(promoted.id);
    rig.setStatus("working");
    expect((await rig.snap()).pending).toEqual([]);
    rig.setStatus("blocked");
    const [reentered] = (await rig.snap()).pending as PendingApproval[];
    expect(reentered.id).not.toBe(promoted.id);
  });

  it("stabilizes clipped replacements on sibling Codex adapter as well", async () => {
    const rig = makeDirectRig({
      harness: "codex",
      label: "Codex",
      initialScreen: clipTop(CODEX_CMD_FULL, 27),
    });
    const [initial] = (await rig.snap()).pending as PendingApproval[];
    expect(initial).toMatchObject({ allowScope: "none", truncated: true, truncationReason: "screen_cutoff" });

    // Clipped shift keeping identical Reason titleLine & optionsKey defers during burst, then promotes on 3rd steady poll.
    rig.setScreen(clipTop(CODEX_CMD_FULL, 30));
    expect((await rig.snap()).pending[0]?.id).toBe(initial.id);
    expect((await rig.snap()).pending[0]?.id).toBe(initial.id);
    const [settled] = (await rig.snap()).pending as PendingApproval[];
    expect(settled.id).not.toBe(initial.id);
    expect(settled).toMatchObject({ allowScope: "none", truncated: true, truncationReason: "screen_cutoff" });
  });

  it("prevents a stream of Deny-only cards in ApprovalController under 9 clipped-body changes 1.3 s apart (#546)", async () => {
    vi.useFakeTimers();
    let currentScreen = CLAUDE_BASH_CUTOFF;
    const sentKeys: string[][] = [];
    const tuiApprovals = createTuiApprovalSupport({
      label: "Claude Code",
      harness: "claude",
      allowNonOnceOptionTargets: true,
      hookWaitDelaysMs: [],
      readProcessInstanceId: async () => "fake-instance",
    });
    const store = new FakeTranscript();
    store.set([{ id: "u1", kind: "user", text: "run script" }]);
    const adapter = {
      ...makeFakeAdapter(store),
      ...tuiApprovals,
    };
    const agent: AgentInfo = {
      terminal_id: "tmux:%1",
      pane_id: "tmux:%1",
      agent: "fake",
      name: "demo",
      agent_status: "blocked",
      agent_session: { source: "tmux:fake", agent: "fake", kind: "id", value: "s-cutoff" },
      workspace_id: "w1",
      tab_id: "t1",
      focused: true,
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      launch_pending: false,
      interactive_ready: true,
      state_change_seq: 1,
      completion_seq: null,
      cwd: "/tmp/pmx-workspace",
      revision: 1,
    };
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("cutoff-churn", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      readProcessInstanceId: async () => "fake-instance",
      request: mockBackendRequest(async (method, params) => {
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: currentScreen } };
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "tmux:%1",
              foreground_process_group_id: 100,
              tty: "/dev/ttys001",
              foreground_processes: [{ pid: 100, name: "fake" }],
            },
          };
        }
        if (method === "agent.get") return { type: "agent_info", agent };
        if (method === "pane.guarded_send_keys") {
          sentKeys.push([...((params as { keys: string[] }).keys ?? [])]);
          return { type: "ok", mode: "best-effort" };
        }
        return { type: "agent_prompted", agent };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => { events.push(ProviderEventSchema.parse(event)); },
    });
    sessions.push(session);

    await session.open({ cwd: "/tmp/pmx-workspace", env: { PASEO_AGENT_ID: "agent-1" }, mcpServers: {}, settings: {}, persist: true }, "skip");

    // 9 clipped-body changes 1.3 s apart (exact #546 item 6 cadence), then settle for 3 s on frame 9.
    for (let i = 1; i <= 9; i++) {
      await vi.advanceTimersByTimeAsync(1_300);
      currentScreen = clipTop(CLAUDE_BASH_CUTOFF, i);
      // Needs you stays visible throughout the burst (never drops to null).
      expect(session.approvals.currentPendingDecision()).not.toBeNull();
    }
    await vi.advanceTimersByTimeAsync(3_500);

    const emittedCards = events.flatMap((event) => (event.type === "session.permission" ? [event.request] : []));
    // Without the fix, 9 changes emit 10 Deny-only cards; with bounded stability wait, at most 3 cards emit.
    expect(emittedCards.length).toBeGreaterThanOrEqual(2);
    expect(emittedCards.length).toBeLessThanOrEqual(3);
    for (const card of emittedCards) {
      expect(card.metadata).toMatchObject({
        mux: { kind: "tool", allowScope: "none", truncated: true, truncationReason: "screen_cutoff" },
      });
      expect(card.actions?.map((a) => a.id)).toEqual(["deny"]);
    }

    // Clicking Deny on the settled card while the live screen shifts sends zero keys and emits a changed notice.
    const latestCard = emittedCards.at(-1)!;
    currentScreen = clipTop(CLAUDE_BASH_CUTOFF, 12);
    await session.approvals.respond(latestCard.id, { behavior: "deny", selectedActionId: "deny" });
    expect(sentKeys).toEqual([]);
    expect(
      events.some((event) => event.type === "session.notice" && event.notice.id === "approval-dialog-changed"),
    ).toBe(true);
  });

  it("enforces wait bounds when a new cut-off request alternates with unrecognised frames or failed reads (#565)", async () => {
    const nextRequest = CLAUDE_BASH_CUTOFF.replace("rm -rf build-tail", "rm -rf other-dir");

    // 1. Alternating unrecognised frames (`dialog.key === null`) must not defeat the poll bound.
    let clock = 1_000;
    const unrecRig = makeDirectRig({
      harness: "claude",
      label: "Claude Code",
      initialScreen: CLAUDE_BASH_CUTOFF,
      now: () => clock,
    });
    const [initialUnrec] = (await unrecRig.snap()).pending as PendingApproval[];
    let promotedUnrec: PendingApproval | null = null;
    for (let poll = 1; poll <= 40; poll++) {
      clock += 100;
      unrecRig.setScreen(poll % 2 === 1 ? nextRequest : "Working...");
      const [card] = (await unrecRig.snap()).pending as PendingApproval[];
      if (card && card.id !== initialUnrec.id) {
        promotedUnrec = card;
        break;
      }
    }
    expect(promotedUnrec).not.toBeNull();
    expect(promotedUnrec?.reason).toContain("rm -rf other-dir");

    // 2. Alternating failed `pane.read` calls must not defeat the wall-clock or poll bound.
    let readClock = 10_000;
    const errRig = makeDirectRig({
      harness: "claude",
      label: "Claude Code",
      initialScreen: CLAUDE_BASH_CUTOFF,
      now: () => readClock,
    });
    const [initialErr] = (await errRig.snap()).pending as PendingApproval[];
    let promotedErr: PendingApproval | null = null;
    for (let poll = 1; poll <= 40; poll++) {
      readClock += 1_000;
      if (poll % 2 === 1) {
        errRig.setScreen(nextRequest);
      } else {
        errRig.setReadError(new Error("transient read failure"));
      }
      const [card] = (await errRig.snap()).pending as PendingApproval[];
      if (card && card.id !== initialErr.id) {
        promotedErr = card;
        break;
      }
    }
    expect(promotedErr).not.toBeNull();
    expect(promotedErr?.reason).toContain("rm -rf other-dir");
  });

  it("returns current snapshot without creating a ghost card or clearing lastResolvedKey if Deny resolves during a deferred hook lookup (#565)", async () => {
    const screenB = clipTop(CLAUDE_BASH_CUTOFF, 4);
    const parsedB = parseDialog(screenB, "Claude Code", "claude");
    const matchingHookCommandB = `echo line-000 >> out.txt\n${parsedB.commandCandidate!.visibleLines.join("\n")}`;

    for (const lookupResult of [
      { status: "none" as const, hooksInstalled: false },
      {
        status: "matched" as const,
        detail: { recordId: "deferred-hook-1", toolName: "Bash", command: matchingHookCommandB },
      },
    ]) {
      let releaseHook: (() => void) | null = null;
      let blockNextHook = false;
      const rig = makeDirectRig({
        harness: "claude",
        label: "Claude Code",
        initialScreen: CLAUDE_BASH_CUTOFF,
        hookDetailSource: {
          readPendingCommand: async () => {
            if (!blockNextHook) return { status: "none", hooksInstalled: false };
            blockNextHook = false;
            return new Promise((resolve) => {
              releaseHook = () => resolve(lookupResult);
            });
          },
        },
      });

      const [cardA] = (await rig.snap()).pending as PendingApproval[];

      // Start a deferred cut-off poll for screen B that suspends on the hook lookup.
      rig.setScreen(screenB);
      blockNextHook = true;
      const inflightPoll = rig.snap();
      await vi.waitFor(() => {
        expect(releaseHook).not.toBeNull();
      });

      // While the poll awaits the hook lookup, screen A is denied and resolved.
      rig.setScreen(CLAUDE_BASH_CUTOFF);
      expect(await rig.resolve(cardA.id, "deny")).toMatchObject({
        type: "resolved",
        outcome: { outcome: "denied" },
      });

      // Finish the suspended poll: it must return the current snapshot (empty pending), NOT emit B or clear lastResolvedKey.
      releaseHook!();
      const racedSnap = await inflightPoll;
      expect(racedSnap.pending).toEqual([]);
      expect(racedSnap.outcomes.some((o) => o.id === cardA.id && o.outcome === "denied")).toBe(true);

      // lastResolvedKey for A must still be intact so polling A again does not resurrect A.
      rig.setScreen(CLAUDE_BASH_CUTOFF);
      expect((await rig.snap()).pending).toEqual([]);
    }
  });

  it("does not resurrect a denied card or emit a ghost upgrade if Deny resolves during the late-hook lookup (#565)", async () => {
    const parsedA = parseDialog(CLAUDE_BASH_CUTOFF, "Claude Code", "claude");
    const matchingHookCommand = `echo line-000 >> out.txt\n${parsedA.commandCandidate!.visibleLines.join("\n")}`;

    for (const lookupResult of [
      { status: "none" as const, hooksInstalled: false },
      {
        status: "matched" as const,
        detail: { recordId: "late-hook-1", toolName: "Bash", command: matchingHookCommand },
      },
    ]) {
      let releaseHook: (() => void) | null = null;
      let blockNextHook = false;
      const rig = makeDirectRig({
        harness: "claude",
        label: "Claude Code",
        initialScreen: CLAUDE_BASH_CUTOFF,
        hookDetailSource: {
          readPendingCommand: async () => {
            if (!blockNextHook) return { status: "none", hooksInstalled: false };
            blockNextHook = false;
            return new Promise((resolve) => {
              releaseHook = () => resolve(lookupResult);
            });
          },
        },
      });

      const [cardA] = (await rig.snap()).pending as PendingApproval[];

      // Same cut-off dialog triggers the late-hook upgrade check and suspends on readPendingCommand.
      blockNextHook = true;
      const inflightPoll = rig.snap();
      await vi.waitFor(() => {
        expect(releaseHook).not.toBeNull();
      });

      // Deny resolves card A while the late-hook lookup is still awaiting.
      expect(await rig.resolve(cardA.id, "deny")).toMatchObject({
        type: "resolved",
        outcome: { outcome: "denied" },
      });

      releaseHook!();
      const racedSnap = await inflightPoll;
      expect(racedSnap.pending).toEqual([]);
      expect(racedSnap.outcomes.some((o) => o.id === cardA.id && o.outcome === "denied")).toBe(true);

      // lastResolvedKey for A must still suppress ghost re-emission on the next poll.
      expect((await rig.snap()).pending).toEqual([]);
    }
  });

  it("returns current snapshot if Deny resolves during initial screen read or non-cutoff hook lookup (#565)", async () => {
    // 1. Race across initial readVisibleScreen: poll captures shifted frame B while Deny resolves A.
    let releaseRead: ((text: string) => void) | null = null;
    const screenB = clipTop(CLAUDE_BASH_CUTOFF, 4);
    const readRig = makeDirectRig({
      harness: "claude",
      label: "Claude Code",
      initialScreen: CLAUDE_BASH_CUTOFF,
    });
    const [cardA1] = (await readRig.snap()).pending as PendingApproval[];

    let interceptOnce = true;
    readRig.setReadInterceptor(() => {
      if (!interceptOnce) return Promise.resolve(null);
      interceptOnce = false;
      return new Promise<string>((resolve) => {
        releaseRead = resolve;
      });
    });
    const racedReadPoll = readRig.snap();
    await vi.waitFor(() => {
      expect(releaseRead).not.toBeNull();
    });
    expect(await readRig.resolve(cardA1.id, "deny")).toMatchObject({
      type: "resolved",
      outcome: { outcome: "denied" },
    });
    releaseRead!(screenB);
    const readSnap = await racedReadPoll;
    expect(readSnap.pending).toEqual([]);
    expect(readSnap.outcomes.some((o) => o.id === cardA1.id && o.outcome === "denied")).toBe(true);
    // lastResolvedKey for A1 must remain intact.
    expect((await readRig.snap()).pending).toEqual([]);

    // 2. Race across non-cutoff replacement hook lookup (cut-off A -> full Bash dialog).
    let releaseHook: (() => void) | null = null;
    let blockNextHook = false;
    const hookRig = makeDirectRig({
      harness: "claude",
      label: "Claude Code",
      initialScreen: CLAUDE_BASH_CUTOFF,
      hookDetailSource: {
        readPendingCommand: async () => {
          if (!blockNextHook) return { status: "none", hooksInstalled: false };
          blockNextHook = false;
          return new Promise((resolve) => {
            releaseHook = () => resolve({ status: "none", hooksInstalled: false });
          });
        },
      },
    });
    const [cardA2] = (await hookRig.snap()).pending as PendingApproval[];
    hookRig.setScreen(CLAUDE_BASH_FULL);
    blockNextHook = true;
    const racedHookPoll = hookRig.snap();
    await vi.waitFor(() => {
      expect(releaseHook).not.toBeNull();
    });
    hookRig.setScreen(CLAUDE_BASH_CUTOFF);
    expect(await hookRig.resolve(cardA2.id, "deny")).toMatchObject({
      type: "resolved",
      outcome: { outcome: "denied" },
    });
    releaseHook!();
    const hookSnap = await racedHookPoll;
    expect(hookSnap.pending).toEqual([]);
    expect(hookSnap.outcomes.some((o) => o.id === cardA2.id && o.outcome === "denied")).toBe(true);
    expect((await hookRig.snap()).pending).toEqual([]);
  });
});
