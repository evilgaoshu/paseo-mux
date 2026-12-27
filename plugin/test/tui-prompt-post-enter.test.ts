import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { hasAgyPanelMarker } from "../server/harness/agy/panel-markers.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { hasClaudePanelMarker } from "../server/harness/claude/panel-markers.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { hasCodexPanelMarker } from "../server/harness/codex/panel-markers.js";
import {
  classifyPostEnterScreen,
  verifyPostEnterSubmission,
  type PostEnterTimingOptions,
} from "../server/harness/tui-prompt-post-enter.js";
import { createTuiPromptSupport } from "../server/harness/tui-prompt.js";
import type { GuardedPromptHarnessId } from "../server/harness/prompt-guards.js";
import type { HarnessAdapter, PromptDeliveryContext } from "../server/harness/types.js";
import { observability } from "../server/observability.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const FIXTURES_ROOT = fileURLToPath(new URL("./fixtures/tui", import.meta.url));
const readFixture = (rel: string): string => readFileSync(join(FIXTURES_ROOT, rel), "utf8");

const FAST_TIMING: PostEnterTimingOptions = {
  initialDelayMs: 0,
  pollIntervalMs: 5,
  windowMs: 25,
};

const ANSI_GUARDED_CAPS: BackendCapabilities = {
  closePane: true,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: true,
  ansiScreenRead: true,
};

const REX_LIKE_CAPS: BackendCapabilities = {
  closePane: true,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: false,
  ansiScreenRead: true,
};

const NON_ANSI_SLASH_CAPS: BackendCapabilities = {
  closePane: true,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: true,
  ansiScreenRead: false,
  styledObservation: true,
  requireRecognisedInputBox: true,
};

const RULE = "─".repeat(48);

function claudeScreen(inputLine: string, below: readonly string[] = ["  ? for shortcuts"]): string {
  return ["Claude Code v2.1", "", RULE, inputLine, RULE, ...below].join("\n");
}

function codexScreen(inputLine: string, below: readonly string[] = ["  ? for shortcuts · 95% context left"]): string {
  return ["Codex CLI", "", inputLine, ...below].join("\n");
}

function agyScreen(inputLine: string): string {
  return [
    "Antigravity",
    `╭${"─".repeat(46)}╮`,
    `│ ${inputLine.padEnd(44)} │`,
    `╰${"─".repeat(46)}╯`,
  ].join("\n");
}

function emptyScreenFor(harness: GuardedPromptHarnessId): string {
  switch (harness) {
    case "claude":
      return claudeScreen("❯ ");
    case "codex":
      return codexScreen("› ");
    case "agy":
      return agyScreen("> ");
  }
}

function draftScreenFor(harness: GuardedPromptHarnessId, text: string): string {
  switch (harness) {
    case "claude":
      return claudeScreen(`❯ ${text}`);
    case "codex":
      return codexScreen(`› ${text}`);
    case "agy":
      return agyScreen(`> ${text}`);
  }
}

function makeTarget(harness: GuardedPromptHarnessId, paneId = "tmux:%1") {
  return {
    pid: 4242,
    ref: { kind: "id" as const, value: "12345678-1234-1234-1234-1234567890ab" },
    instanceId: "4242:start",
    paneId,
    terminalId: paneId,
    agentKind: harness,
  };
}

function makeAgent(harness: GuardedPromptHarnessId, paneId = "tmux:%1"): AgentInfo {
  return {
    terminal_id: paneId,
    pane_id: paneId,
    agent: harness,
    name: "demo",
    cwd: "/work",
    foreground_cwd: "/work",
    title: null,
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: harness,
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: `mux:${harness}`, agent: harness, kind: "id", value: "12345678-1234-1234-1234-1234567890ab" },
    workspace_id: "ws:0",
    tab_id: "tab:0",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 0,
    revision: 1,
  };
}

interface MockPaneScenario {
  harness?: GuardedPromptHarnessId;
  paneId?: string;
  preScreen?: string;
  postPasteScreen?: string;
  postEnterScreens: Array<string | Error | { raw: unknown }>;
  onGuardedEnter?: () => void;
  onPostEnterRead?: (pollIndex: number) => void;
}

function createMockPaneBackend(scenario: MockPaneScenario) {
  const harness = scenario.harness ?? "claude";
  const paneId = scenario.paneId ?? "tmux:%1";
  let pasted = false;
  let enterSent = false;
  let postEnterReadCount = 0;
  let sendTextCount = 0;
  let enterCount = 0;
  const calls: string[] = [];

  const request = mockBackendRequest(async (method, params) => {
    calls.push(method);
    if (method === "agent.get") {
      return { type: "agent_info", agent: makeAgent(harness, paneId) };
    }
    if (method === "pane.process_info") {
      return {
        type: "pane_process_info",
        process_info: {
          pane_id: paneId,
          foreground_process_group_id: 4242,
          tty: "/dev/pts/1",
          foreground_processes: [{ pid: 4242, name: harness }],
        },
      };
    }
    if (method === "pane.send_text") {
      sendTextCount += 1;
      pasted = true;
      return { type: "ok" };
    }
    if (method === "pane.guarded_send_keys") {
      const keys = (params as { keys?: readonly string[] } | undefined)?.keys ?? [];
      if (keys.includes("enter")) {
        enterCount += 1;
        enterSent = true;
        scenario.onGuardedEnter?.();
      }
      return { type: "ok", mode: "best-effort" };
    }
    if (method === "pane.read") {
      if (enterSent) {
        const idx = postEnterReadCount;
        postEnterReadCount += 1;
        scenario.onPostEnterRead?.(idx);
        const next = scenario.postEnterScreens[Math.min(idx, scenario.postEnterScreens.length - 1)];
        if (next instanceof Error) throw next;
        if (next && typeof next === "object" && "raw" in next) return next.raw;
        return { type: "pane_read", read: { pane_id: paneId, text: next ?? emptyScreenFor(harness) } };
      }
      const screen = pasted
        ? (scenario.postPasteScreen ?? draftScreenFor(harness, "hello world"))
        : (scenario.preScreen ?? emptyScreenFor(harness));
      return { type: "pane_read", read: { pane_id: paneId, text: screen } };
    }
    return { type: "ok" };
  });

  return {
    request,
    calls,
    counts: () => ({ sendTextCount, enterCount, postEnterReadCount }),
  };
}

describe("classifyPostEnterScreen", () => {
  it("reports still_present when our exact text, paste badge, attachment prefix, or slash menu remains", () => {
    expect(
      classifyPostEnterScreen(claudeScreen("❯ hello world"), {
        harness: "claude",
        text: "hello world",
        drawnCursor: true,
        detectPanelMarker: hasClaudePanelMarker,
      }),
    ).toBe("still_present");

    // Collapsed paste badge on Claude (+2 extra lines for 3-line prompt)
    expect(
      classifyPostEnterScreen(claudeScreen("❯ [Pasted text #1 +2 lines]"), {
        harness: "claude",
        text: "line 1\nline 2\nline 3",
        drawnCursor: true,
        detectPanelMarker: hasClaudePanelMarker,
      }),
    ).toBe("still_present");

    // Collapsed paste badge on Codex (210 chars)
    const longPrompt = "x".repeat(210);
    expect(
      classifyPostEnterScreen(codexScreen("› [Pasted Content 210 chars]"), {
        harness: "codex",
        text: longPrompt,
        detectPanelMarker: hasCodexPanelMarker,
      }),
    ).toBe("still_present");

    // Image attachment chip + follow-up text still sitting in box
    expect(
      classifyPostEnterScreen(claudeScreen("❯ [Image #1] describe this"), {
        harness: "claude",
        text: "describe this",
        hasAttachments: true,
        expectedAttachmentPaths: ["/tmp/img.png"],
        drawnCursor: true,
        detectPanelMarker: hasClaudePanelMarker,
      }),
    ).toBe("still_present");

    // Slash completion menu still open with our exact text even if highlight shifted away from /compact
    const slashMenuShifted = claudeScreen("❯ /compact", [
      "  /compact   Compact conversation",
      "❯ /config    Open settings",
    ]);
    expect(
      classifyPostEnterScreen(slashMenuShifted, {
        harness: "claude",
        text: "/compact",
        drawnCursor: true,
        detectPanelMarker: hasClaudePanelMarker,
      }),
    ).toBe("still_present");

    // Multiline prompt whose 2nd line contains approval-like phrasing stays still_present (not falsely cleared)
    const approvalLikePrompt = "Check this:\nDo you want to proceed?";
    const multilineBox = [
      "Claude Code v2.1",
      "",
      RULE,
      "❯ Check this:",
      "  Do you want to proceed?",
      RULE,
      "  ? for shortcuts",
    ].join("\n");
    expect(
      classifyPostEnterScreen(multilineBox, {
        harness: "claude",
        text: approvalLikePrompt,
        drawnCursor: true,
        detectPanelMarker: hasClaudePanelMarker,
      }),
    ).toBe("still_present");
  });

  it("treats queued messages, working screens, slash panels, fast replies, approval dialogs, and grey suggestions as cleared", () => {
    // Real working / queued screens (message echoed above, empty composer below)
    expect(
      classifyPostEnterScreen(readFixture("claude/working.screen.txt"), {
        harness: "claude",
        text: "Read README.md, src/app.ts, src/util.ts, and docs/guide.md, then count from 1 to 60",
        drawnCursor: true,
        detectPanelMarker: hasClaudePanelMarker,
      }),
    ).toBe("cleared");
    expect(
      classifyPostEnterScreen(readFixture("codex/working.screen.txt"), {
        harness: "codex",
        text: "List the files in this directory with a shell command, then count from 1 to 40, one number per line.",
        detectPanelMarker: hasCodexPanelMarker,
      }),
    ).toBe("cleared");
    expect(
      classifyPostEnterScreen(readFixture("agy/working.screen.txt"), {
        harness: "agy",
        text: "List the files in this directory with a shell command, then count from 1 to 40, one number per line.",
        detectPanelMarker: hasAgyPanelMarker,
      }),
    ).toBe("cleared");

    // Queued message echoed directly above emptied box
    const queuedScreen = [
      "Claude Code v2.1",
      "❯ queued follow-up task",
      "  Press up to edit queued messages",
      RULE,
      "❯ ",
      RULE,
      "  ? for shortcuts",
    ].join("\n");
    expect(
      classifyPostEnterScreen(queuedScreen, {
        harness: "claude",
        text: "queued follow-up task",
        drawnCursor: true,
        detectPanelMarker: hasClaudePanelMarker,
      }),
    ).toBe("cleared");

    // Slash commands opening interactive panels (real captures)
    expect(
      classifyPostEnterScreen(readFixture("claude/slash-diff-5.0s.screen.txt"), {
        harness: "claude",
        text: "/diff",
        drawnCursor: true,
        detectPanelMarker: hasClaudePanelMarker,
      }),
    ).toBe("cleared");
    expect(
      classifyPostEnterScreen(readFixture("codex/slash-diff-1.5s.screen.txt"), {
        harness: "codex",
        text: "/diff",
        detectPanelMarker: hasCodexPanelMarker,
      }),
    ).toBe("cleared");
    expect(
      classifyPostEnterScreen(readFixture("agy/slash-model-1.5s.screen.txt"), {
        harness: "agy",
        text: "/model",
        detectPanelMarker: hasAgyPanelMarker,
      }),
    ).toBe("cleared");

    // Fast reply: assistant already answered and returned to idle empty box
    const fastReplyScreen = [
      "Claude Code v2.1",
      "❯ say ok",
      "● OK",
      RULE,
      "❯ ",
      RULE,
      "  ? for shortcuts",
    ].join("\n");
    expect(
      classifyPostEnterScreen(fastReplyScreen, {
        harness: "claude",
        text: "say ok",
        drawnCursor: true,
        detectPanelMarker: hasClaudePanelMarker,
      }),
    ).toBe("cleared");

    // Grey prompt suggestions (ANSI real fixtures + Claude drawnCursor inverse-first-char + non-ANSI dynamic suggestion)
    expect(
      classifyPostEnterScreen(readFixture("claude/input-placeholder.screen.txt"), {
        harness: "claude",
        text: 'Try "fix lint errors"',
        drawnCursor: true,
        detectPanelMarker: hasClaudePanelMarker,
      }),
    ).toBe("cleared");
    // Claude drawnCursor with tmux SGR prefix and inverse+dim delta, even if user sent "r" or "run the tests"
    const claudeDrawnCursorTmux = [
      "Claude Code v2.1",
      "",
      `\x1b[38;5;244m${RULE}\x1b[39m`,
      "\x1b[39m❯\u00a0\x1b[7mr\x1b[2;27mun the tests\x1b[0m",
      `\x1b[38;5;244m${RULE}\x1b[39m`,
      "  ? for shortcuts",
    ].join("\n");
    expect(
      classifyPostEnterScreen(claudeDrawnCursorTmux, {
        harness: "claude",
        text: "run the tests",
        drawnCursor: true,
        detectPanelMarker: hasClaudePanelMarker,
      }),
    ).toBe("cleared");
    expect(
      classifyPostEnterScreen(claudeDrawnCursorTmux, {
        harness: "claude",
        text: "r",
        drawnCursor: true,
        detectPanelMarker: hasClaudePanelMarker,
      }),
    ).toBe("cleared");
    expect(
      classifyPostEnterScreen(readFixture("codex/input-placeholder.screen.txt"), {
        harness: "codex",
        text: "explain this codebase",
        detectPanelMarker: hasCodexPanelMarker,
      }),
    ).toBe("cleared");
    expect(
      classifyPostEnterScreen(readFixture("agy/idle-ansi.screen.txt"), {
        harness: "agy",
        text: "hello",
        detectPanelMarker: hasAgyPanelMarker,
      }),
    ).toBe("cleared");
    // Non-ANSI dynamic suggestion (e.g. herdr-core / NO_COLOR) after submitting a different prompt/slash
    expect(
      classifyPostEnterScreen(claudeScreen("❯ run the sample tests"), {
        harness: "claude",
        text: "/compact",
        drawnCursor: true,
        detectPanelMarker: hasClaudePanelMarker,
      }),
    ).toBe("cleared");

    // Immediate approval dialog replacing the input box (real captures)
    expect(
      classifyPostEnterScreen(readFixture("claude/approval-bash.screen.txt"), {
        harness: "claude",
        text: "run ls",
        drawnCursor: true,
        detectPanelMarker: hasClaudePanelMarker,
      }),
    ).toBe("cleared");
    expect(
      classifyPostEnterScreen(readFixture("codex/approval-command.screen.txt"), {
        harness: "codex",
        text: "run ls",
        detectPanelMarker: hasCodexPanelMarker,
      }),
    ).toBe("cleared");
    expect(
      classifyPostEnterScreen(readFixture("agy/approval-command.screen.txt"), {
        harness: "agy",
        text: "run ls",
        detectPanelMarker: hasAgyPanelMarker,
      }),
    ).toBe("cleared");
  });

  it("returns unrecognised when the input box disappeared without a known panel or approval dialog", () => {
    expect(
      classifyPostEnterScreen("Custom modal view\nPress q to exit", {
        harness: "claude",
        text: "hello world",
        drawnCursor: true,
        detectPanelMarker: hasClaudePanelMarker,
      }),
    ).toBe("unrecognised");
  });
});

describe("post-Enter check in createTuiPromptSupport", () => {
  const makeSupport = (harness: GuardedPromptHarnessId) =>
    createTuiPromptSupport({
      harness,
      label: harness === "claude" ? "Claude Code" : harness === "codex" ? "Codex" : "Antigravity",
      nativeKind: harness,
      drawnCursor: harness === "claude",
      detectPanelMarker:
        harness === "claude" ? hasClaudePanelMarker : harness === "codex" ? hasCodexPanelMarker : hasAgyPanelMarker,
      postEnterCheck: FAST_TIMING,
    });

  const makeCtx = (
    request: PromptDeliveryContext["request"],
    caps: BackendCapabilities = ANSI_GUARDED_CAPS,
    signal = new AbortController().signal,
  ): PromptDeliveryContext => ({
    request,
    signal,
    capabilities: () => caps,
    promptSettleMs: 0,
  });

  it("cleared at once: returns accepted on the first post-Enter read with exactly one Enter", async () => {
    const backend = createMockPaneBackend({
      postPasteScreen: claudeScreen("❯ hello world"),
      postEnterScreens: [claudeScreen("❯ ")],
    });
    const support = makeSupport("claude");

    const result = await support.submitPrompt(makeTarget("claude"), "hello world", makeCtx(backend.request));
    expect(result).toEqual({ type: "accepted" });
    expect(backend.counts()).toEqual({ sendTextCount: 1, enterCount: 1, postEnterReadCount: 1 });
  });

  it("cleared late: polls until cleared within the window, then returns accepted with exactly one Enter", async () => {
    const backend = createMockPaneBackend({
      postPasteScreen: claudeScreen("❯ hello world"),
      postEnterScreens: [
        claudeScreen("❯ hello world"),
        claudeScreen("❯ hello world"),
        claudeScreen("❯ "),
      ],
    });
    const support = makeSupport("claude");

    const result = await support.submitPrompt(makeTarget("claude"), "hello world", makeCtx(backend.request));
    expect(result).toEqual({ type: "accepted" });
    expect(backend.counts()).toEqual({ sendTextCount: 1, enterCount: 1, postEnterReadCount: 3 });
  });

  it("never cleared: returns uncertain (never rejected/written_not_submitted) with exactly one Enter and zero resends", async () => {
    const backend = createMockPaneBackend({
      postPasteScreen: claudeScreen("❯ hello world"),
      postEnterScreens: [claudeScreen("❯ hello world")],
    });
    const support = makeSupport("claude");

    const result = await support.submitPrompt(makeTarget("claude"), "hello world", makeCtx(backend.request));
    expect(result.type).toBe("uncertain");
    if (result.type === "uncertain") {
      expect(result.message).toMatch(/still in the terminal input after pressing Enter/i);
      expect(result.message).toMatch(/check the terminal/i);
    }
    expect(backend.counts().sendTextCount).toBe(1);
    expect(backend.counts().enterCount).toBe(1);
    expect(backend.counts().postEnterReadCount).toBeGreaterThanOrEqual(2);
  });

  it("never cleared with attachments: reports images and prompt text uncertain with exactly one Enter", async () => {
    const backend = createMockPaneBackend({
      preScreen: claudeScreen("❯ [Image #1]"),
      postPasteScreen: claudeScreen("❯ [Image #1] describe this"),
      postEnterScreens: [claudeScreen("❯ [Image #1] describe this")],
    });
    const support = makeSupport("claude");

    const result = await support.submitPrompt(makeTarget("claude"), "describe this", {
      ...makeCtx(backend.request),
      hasPastedAttachments: true,
      expectedAttachmentPaths: ["/tmp/a.png"],
    });
    expect(result.type).toBe("uncertain");
    if (result.type === "uncertain") {
      expect(result.message).toContain("Images and prompt text are still in the terminal input");
      expect(result.message).toMatch(/check the terminal/i);
    }
    expect(backend.counts().sendTextCount).toBe(1);
    expect(backend.counts().enterCount).toBe(1);
  });

  it("read failure: transient failure recovers; all reads failing returns accepted; still_present then failure returns uncertain — each with exactly one Enter", async () => {
    // 1. Transient failure then cleared -> accepted
    const transient = createMockPaneBackend({
      postPasteScreen: claudeScreen("❯ hello world"),
      postEnterScreens: [new Error("transient read timeout"), claudeScreen("❯ ")],
    });
    const support = makeSupport("claude");
    expect(await support.submitPrompt(makeTarget("claude"), "hello world", makeCtx(transient.request))).toEqual({
      type: "accepted",
    });
    expect(transient.counts()).toEqual({ sendTextCount: 1, enterCount: 1, postEnterReadCount: 2 });

    // 2. All reads fail (error or invalid schema) -> accepted (avoids false prompt-uncertain / slash-rebind freeze)
    const allFail = createMockPaneBackend({
      postPasteScreen: claudeScreen("❯ hello world"),
      postEnterScreens: [new Error("capture failed"), { raw: { invalid: true } }],
    });
    expect(await support.submitPrompt(makeTarget("claude"), "hello world", makeCtx(allFail.request))).toEqual({
      type: "accepted",
    });
    expect(allFail.counts().sendTextCount).toBe(1);
    expect(allFail.counts().enterCount).toBe(1);
    expect(allFail.counts().postEnterReadCount).toBeGreaterThanOrEqual(2);

    // 3. First read saw our exact text still present, subsequent reads fail -> uncertain
    const seenThenFail = createMockPaneBackend({
      postPasteScreen: claudeScreen("❯ hello world"),
      postEnterScreens: [claudeScreen("❯ hello world"), new Error("capture failed")],
    });
    const res = await support.submitPrompt(makeTarget("claude"), "hello world", makeCtx(seenThenFail.request));
    expect(res.type).toBe("uncertain");
    expect(seenThenFail.counts().sendTextCount).toBe(1);
    expect(seenThenFail.counts().enterCount).toBe(1);
  });

  it("unrecognised screen: returns accepted at window end without resending Enter", async () => {
    const backend = createMockPaneBackend({
      postPasteScreen: claudeScreen("❯ /unknown-modal"),
      postEnterScreens: ["Custom unknown overlay\nNo box here"],
    });
    const support = makeSupport("claude");

    const result = await support.submitPrompt(makeTarget("claude"), "/unknown-modal", makeCtx(backend.request));
    expect(result).toEqual({ type: "accepted" });
    expect(backend.counts().sendTextCount).toBe(1);
    expect(backend.counts().enterCount).toBe(1);
    expect(backend.counts().postEnterReadCount).toBeGreaterThanOrEqual(2);
  });

  it("aborted signal: returns uncertain immediately (before first read or mid-poll) with exactly one Enter", async () => {
    // 1. Signal aborts right after guarded Enter returns ok (0 post-Enter reads)
    const abortImmediate = new AbortController();
    const backend1 = createMockPaneBackend({
      postPasteScreen: claudeScreen("❯ hello world"),
      postEnterScreens: [claudeScreen("❯ hello world")],
      onGuardedEnter: () => abortImmediate.abort(),
    });
    const support = makeSupport("claude");
    const res1 = await support.submitPrompt(
      makeTarget("claude"),
      "hello world",
      makeCtx(backend1.request, ANSI_GUARDED_CAPS, abortImmediate.signal),
    );
    expect(res1.type).toBe("uncertain");
    if (res1.type === "uncertain") {
      expect(res1.message).toMatch(/aborted/i);
      expect(res1.message).toMatch(/check the terminal/i);
    }
    expect(backend1.counts()).toEqual({ sendTextCount: 1, enterCount: 1, postEnterReadCount: 0 });

    // 2. Signal aborts during post-Enter poll loop
    const abortMidPoll = new AbortController();
    const backend2 = createMockPaneBackend({
      postPasteScreen: claudeScreen("❯ hello world"),
      postEnterScreens: [claudeScreen("❯ hello world"), claudeScreen("❯ hello world")],
      onPostEnterRead: (idx) => {
        if (idx === 0) abortMidPoll.abort();
      },
    });
    const res2 = await support.submitPrompt(
      makeTarget("claude"),
      "hello world",
      makeCtx(backend2.request, ANSI_GUARDED_CAPS, abortMidPoll.signal),
    );
    expect(res2.type).toBe("uncertain");
    expect(backend2.counts()).toEqual({ sendTextCount: 1, enterCount: 1, postEnterReadCount: 1 });
  });

  it("covers all three TUI adapters (claude, codex, agy) and all capability profiles (tmux, rex, herdr-core slash)", async () => {
    for (const harness of ["claude", "codex", "agy"] as const) {
      for (const caps of [ANSI_GUARDED_CAPS, REX_LIKE_CAPS]) {
        const stuck = createMockPaneBackend({
          harness,
          postPasteScreen: draftScreenFor(harness, "ship it"),
          postEnterScreens: [draftScreenFor(harness, "ship it")],
        });
        const support = makeSupport(harness);
        const stuckResult = await support.submitPrompt(makeTarget(harness), "ship it", makeCtx(stuck.request, caps));
        expect(stuckResult.type, `${harness} stuck should be uncertain`).toBe("uncertain");
        expect(stuck.counts().enterCount).toBe(1);
        expect(stuck.counts().sendTextCount).toBe(1);

        const cleared = createMockPaneBackend({
          harness,
          postPasteScreen: draftScreenFor(harness, "ship it"),
          postEnterScreens: [emptyScreenFor(harness)],
        });
        const clearedResult = await support.submitPrompt(makeTarget(harness), "ship it", makeCtx(cleared.request, caps));
        expect(clearedResult, `${harness} cleared should be accepted`).toEqual({ type: "accepted" });
        expect(cleared.counts()).toEqual({ sendTextCount: 1, enterCount: 1, postEnterReadCount: 1 });
      }
    }

    // Non-ANSI slash split-verify (herdr-core capability profile): catches swallowed slash Enter, accepts grey suggestion
    const hcStuck = createMockPaneBackend({
      harness: "claude",
      paneId: "hc:t1",
      preScreen: claudeScreen("❯ "),
      postPasteScreen: claudeScreen("❯ /compact"),
      postEnterScreens: [claudeScreen("❯ /compact")],
    });
    const support = makeSupport("claude");
    const hcStuckResult = await support.submitPrompt(
      makeTarget("claude", "hc:t1"),
      "/compact",
      makeCtx(hcStuck.request, NON_ANSI_SLASH_CAPS),
    );
    expect(hcStuckResult.type).toBe("uncertain");
    expect(hcStuck.counts().enterCount).toBe(1);

    const hcSuggestion = createMockPaneBackend({
      harness: "claude",
      paneId: "hc:t1",
      preScreen: claudeScreen("❯ "),
      postPasteScreen: claudeScreen("❯ /compact"),
      postEnterScreens: [claudeScreen("❯ run the tests")],
    });
    const hcSuggestionResult = await support.submitPrompt(
      makeTarget("claude", "hc:t1"),
      "/compact",
      makeCtx(hcSuggestion.request, NON_ANSI_SLASH_CAPS),
    );
    expect(hcSuggestionResult).toEqual({ type: "accepted" });
    expect(hcSuggestion.counts()).toEqual({ sendTextCount: 1, enterCount: 1, postEnterReadCount: 1 });
  });

  it("submits a multi-line agy prompt collapsed to `+N lines` and reports it uncertain if the badge stays", async () => {
    const prompt = Array.from({ length: 35 }, (_, i) => `step ${i + 1}`).join("\n");
    const badge = agyScreen("> [Pasted text #1 +34 lines]");
    const submit = async (postPasteScreen: string, postEnterScreen: string) => {
      const backend = createMockPaneBackend({ harness: "agy", postPasteScreen, postEnterScreens: [postEnterScreen] });
      const result = await makeSupport("agy").submitPrompt(makeTarget("agy"), prompt, makeCtx(backend.request));
      return { result, enterCount: backend.counts().enterCount };
    };

    expect(await submit(badge, agyScreen("> "))).toEqual({ result: { type: "accepted" }, enterCount: 1 });
    expect(await submit(badge, badge)).toMatchObject({ result: { type: "uncertain" }, enterCount: 1 });
    expect(await submit(agyScreen("> [Pasted text #1 +33 lines]"), agyScreen("> "))).toMatchObject({
      result: { type: "written_not_submitted" },
      enterCount: 0,
    });
  });

  it("verifyPostEnterSubmission honours injectable clock and bounds total polls", async () => {
    let clock = 1_000;
    let reads = 0;
    const request = mockBackendRequest(async () => {
      reads += 1;
      return { type: "pane_read", read: { pane_id: "tmux:%1", text: claudeScreen("❯ stuck") } };
    });
    const result = await verifyPostEnterSubmission({
      harness: "claude",
      paneId: "tmux:%1",
      text: "stuck",
      request,
      signal: new AbortController().signal,
      initialDelayMs: 60,
      pollIntervalMs: 80,
      windowMs: 240,
      now: () => clock,
      sleepFn: async (ms) => {
        clock += ms;
      },
    });
    expect(result.type).toBe("uncertain");
    // 60ms initial delay + 240ms window = 300ms total elapsed, 4 reads (t=60, 140, 220, 300)
    expect(clock).toBe(1_300);
    expect(reads).toBe(4);
  });
});

describe("MuxHarnessSession integration: swallowed Enter emits prompt-uncertain and dedup never resends", () => {
  it("reports uncertain turn + warning notice and never resends duplicate clientMessageId", async () => {
    const transcript = new FakeTranscript();
    transcript.set([{ id: "a0", kind: "assistant", text: "Ready" }]);
    const base = makeFakeAdapter(transcript);
    const tui = createTuiPromptSupport({
      harness: "claude",
      label: "Claude Code",
      nativeKind: base.nativeKinds[0]!,
      drawnCursor: true,
      detectPanelMarker: hasClaudePanelMarker,
      postEnterCheck: FAST_TIMING,
    });
    const adapter: HarnessAdapter = {
      ...base,
      checkPromptInput: tui.checkPromptInput,
      submitPrompt: tui.submitPrompt,
    };

    const paneId = "tmux:%9";
    const agent = makeAgent("claude", paneId);
    const sessionAgent: AgentInfo = {
      ...agent,
      agent: base.nativeKinds[0]!,
      agent_session: { source: `mux:${base.id}`, agent: base.nativeKinds[0]!, kind: "id", value: "fake-session-1" },
    };

    let pasted = false;
    let sendTextCount = 0;
    let enterCount = 0;
    const request = mockBackendRequest(async (method, params) => {
      if (method === "agent.get") return { type: "agent_info", agent: sessionAgent };
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: paneId,
            foreground_process_group_id: 77,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: 77, name: "fake" }],
          },
        };
      }
      if (method === "pane.send_text") {
        sendTextCount += 1;
        pasted = true;
        return { type: "ok" };
      }
      if (method === "pane.guarded_send_keys") {
        const keys = (params as { keys?: readonly string[] } | undefined)?.keys ?? [];
        if (keys.includes("enter")) enterCount += 1;
        return { type: "ok", mode: "best-effort" };
      }
      if (method === "pane.read") {
        // Text remains stuck in the input box after Enter
        return {
          type: "pane_read",
          read: { pane_id: paneId, text: pasted ? claudeScreen("❯ stuck prompt") : claudeScreen("❯ ") },
        };
      }
      return { type: "ok" };
    });

    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("sess-post-enter-uncertain", bindingOf(sessionAgent, adapter), {
      adapter,
      listAgents: async () => [sessionAgent],
      request,
      capabilities: () => ANSI_GUARDED_CAPS,
      promptSettleMs: 0,
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (event) => events.push(event),
    });

    const config: ProviderSessionConfig = {
      cwd: "/work",
      env: { PASEO_AGENT_ID: "agent-post-enter" },
      mcpServers: {},
      settings: {},
      persist: true,
    };

    try {
      await session.open(config, "skip");

      await session.prompt({
        clientMessageId: "msg-stuck-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "stuck prompt" }] },
      });

      expect(sendTextCount).toBe(1);
      expect(enterCount).toBe(1);
      expect(session.state.tracker.isUncertain).toBe(true);
      expect(
        events.find((e) => e.type === "session.notice" && e.notice.id === "prompt-uncertain"),
      ).toMatchObject({
        type: "session.notice",
        notice: {
          id: "prompt-uncertain",
          severity: "warning",
          description: expect.stringMatching(/still in the terminal input after pressing Enter/i),
        },
      });
      const firstResult = events.find(
        (e) => e.type === "session.prompt_result" && e.clientMessageId === "msg-stuck-1",
      );
      expect(firstResult).toMatchObject({
        type: "session.prompt_result",
        result: { type: "turn" },
      });

      // Replaying the same clientMessageId must NEVER re-send text or Enter.
      await session.prompt({
        clientMessageId: "msg-stuck-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "stuck prompt" }] },
      });
      expect(sendTextCount).toBe(1);
      expect(enterCount).toBe(1);
    } finally {
      session.close();
    }
  });

  it("defers acceptPending during post-Enter verification so fast transcript watch (Linux inotify) never races an immediate steer", async () => {
    const transcript = new FakeTranscript();
    transcript.set([{ id: "a0", kind: "assistant", text: "Ready" }]);
    const base = makeFakeAdapter(transcript);
    const tui = createTuiPromptSupport({
      harness: "claude",
      label: "Claude Code",
      nativeKind: base.nativeKinds[0]!,
      drawnCursor: true,
      detectPanelMarker: hasClaudePanelMarker,
      postEnterCheck: { initialDelayMs: 0, pollIntervalMs: 5, windowMs: 25 },
    });
    const adapter: HarnessAdapter = {
      ...base,
      supportsSteer: true,
      checkPromptInput: tui.checkPromptInput,
      submitPrompt: tui.submitPrompt,
    };

    const paneId = "tmux:%10";
    let agentStatus: AgentInfo["agent_status"] = "idle";
    const makeLiveAgent = (): AgentInfo => ({
      ...makeAgent("claude", paneId),
      agent: base.nativeKinds[0]!,
      agent_status: agentStatus,
      agent_session: { source: `mux:${base.id}`, agent: base.nativeKinds[0]!, kind: "id", value: "fake-session-1" },
    });

    let pasted = false;
    let entered = false;
    let releasePostEnterRead!: () => void;
    const postEnterReadStarted = new Promise<void>((resolve) => {
      releasePostEnterRead = resolve;
    });
    let resumePostEnterRead!: () => void;
    const postEnterGate = new Promise<void>((resolve) => {
      resumePostEnterRead = resolve;
    });
    let steerPromptCount = 0;

    const request = mockBackendRequest(async (method) => {
      if (method === "agent.get") return { type: "agent_info", agent: makeLiveAgent() };
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: paneId,
            foreground_process_group_id: 77,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: 77, name: "fake" }],
          },
        };
      }
      if (method === "pane.send_text") {
        pasted = true;
        return { type: "ok" };
      }
      if (method === "pane.guarded_send_keys") {
        entered = true;
        agentStatus = "working";
        return { type: "ok", mode: "best-effort" };
      }
      if (method === "pane.read") {
        if (entered) {
          releasePostEnterRead();
          await postEnterGate;
          return { type: "pane_read", read: { pane_id: paneId, text: claudeScreen("❯ ") } };
        }
        return {
          type: "pane_read",
          read: { pane_id: paneId, text: pasted ? claudeScreen("❯ primary turn") : claudeScreen("❯ ") },
        };
      }
      if (method === "agent.prompt") {
        steerPromptCount += 1;
        return { type: "agent_prompted", agent: makeLiveAgent() };
      }
      return { type: "ok" };
    });

    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("sess-post-enter-inotify-race", bindingOf(makeLiveAgent(), adapter), {
      adapter,
      listAgents: async () => [makeLiveAgent()],
      request,
      capabilities: () => ANSI_GUARDED_CAPS,
      promptSettleMs: 0,
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (event) => events.push(event),
    });

    const config: ProviderSessionConfig = {
      cwd: "/work",
      env: { PASEO_AGENT_ID: "agent-inotify-race" },
      mcpServers: {},
      settings: {},
      persist: true,
    };

    try {
      await session.open(config, "skip");

      const primaryPromise = session.prompt({
        clientMessageId: "msg-primary-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "primary turn" }] },
      });

      // Wait until Enter has been written and post-Enter verification is paused mid-flight (`state.admitting === true`).
      await postEnterReadStarted;
      expect(session.state.admitting).toBe(true);

      // Simulate Linux inotify delivering the new transcript user row while post-Enter verification is still running.
      transcript.set([
        { id: "a0", kind: "assistant", text: "Ready" },
        { id: "u1", kind: "user", text: "primary turn" },
      ]);
      await session.live.reconcile();

      // Must correlate clientMessageId immediately without prematurely resolving prompt_result while `admitting === true`.
      expect(Object.values(session.state.binding.submittedMessages)).toEqual(["msg-primary-1"]);
      expect(events.some((e) => e.type === "session.prompt_result" && e.clientMessageId === "msg-primary-1")).toBe(false);
      expect(session.state.tracker.isPending).toBe(true);

      // Finish post-Enter verification -> primary prompt settles and releases `state.admitting`.
      resumePostEnterRead();
      await primaryPromise;

      expect(session.state.admitting).toBe(false);
      expect(session.state.tracker.isActive).toBe(true);
      expect(
        events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "msg-primary-1"),
      ).toMatchObject({ result: { type: "turn" } });

      // Immediate steer right after primary prompt resolves must succeed (never fail with `already_admitting`).
      await session.prompt({
        clientMessageId: "msg-steer-1",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "follow-up steer" }] },
      });

      expect(steerPromptCount).toBe(1);
      expect(
        events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "msg-steer-1"),
      ).toMatchObject({ result: { type: "steer" } });
    } finally {
      resumePostEnterRead();
      session.close();
    }
  });

  it("settles an uncertain delivery immediately on reconcile when transcript already linked clientMessageId during admitting", async () => {
    const transcript = new FakeTranscript();
    transcript.set([{ id: "a0", kind: "assistant", text: "Ready" }]);
    const base = makeFakeAdapter(transcript);
    const tui = createTuiPromptSupport({
      harness: "claude",
      label: "Claude Code",
      nativeKind: base.nativeKinds[0]!,
      drawnCursor: true,
      detectPanelMarker: hasClaudePanelMarker,
      postEnterCheck: FAST_TIMING,
    });
    const adapter: HarnessAdapter = {
      ...base,
      checkPromptInput: tui.checkPromptInput,
      submitPrompt: tui.submitPrompt,
    };

    const paneId = "tmux:%11";
    const sessionAgent: AgentInfo = {
      ...makeAgent("claude", paneId),
      agent: base.nativeKinds[0]!,
      agent_session: { source: `mux:${base.id}`, agent: base.nativeKinds[0]!, kind: "id", value: "fake-session-1" },
    };

    let pasted = false;
    let entered = false;
    let releaseFirstPostRead!: () => void;
    const firstPostRead = new Promise<void>((resolve) => {
      releaseFirstPostRead = resolve;
    });
    let resumeFirstPostRead!: () => void;
    const firstPostGate = new Promise<void>((resolve) => {
      resumeFirstPostRead = resolve;
    });
    let sendTextCount = 0;
    let enterCount = 0;
    let postReads = 0;

    const request = mockBackendRequest(async (method, params) => {
      if (method === "agent.get") return { type: "agent_info", agent: sessionAgent };
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: paneId,
            foreground_process_group_id: 77,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: 77, name: "fake" }],
          },
        };
      }
      if (method === "pane.send_text") {
        sendTextCount += 1;
        pasted = true;
        return { type: "ok" };
      }
      if (method === "pane.guarded_send_keys") {
        const keys = (params as { keys?: readonly string[] } | undefined)?.keys ?? [];
        if (keys.includes("enter")) enterCount += 1;
        entered = true;
        return { type: "ok", mode: "best-effort" };
      }
      if (method === "pane.read") {
        if (entered) {
          postReads += 1;
          if (postReads === 1) {
            releaseFirstPostRead();
            await firstPostGate;
          }
          // Screen still shows text so post-Enter check concludes `uncertain`
          return { type: "pane_read", read: { pane_id: paneId, text: claudeScreen("❯ late-render prompt") } };
        }
        return {
          type: "pane_read",
          read: { pane_id: paneId, text: pasted ? claudeScreen("❯ late-render prompt") : claudeScreen("❯ ") },
        };
      }
      return { type: "ok" };
    });

    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("sess-post-enter-uncertain-linked", bindingOf(sessionAgent, adapter), {
      adapter,
      listAgents: async () => [sessionAgent],
      request,
      capabilities: () => ANSI_GUARDED_CAPS,
      promptSettleMs: 0,
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (event) => events.push(event),
    });

    const config: ProviderSessionConfig = {
      cwd: "/work",
      env: { PASEO_AGENT_ID: "agent-uncertain-linked" },
      mcpServers: {},
      settings: {},
      persist: true,
    };

    try {
      await session.open(config, "skip");

      const beforeUncertain = observability.snapshot()?.delivery?.deliveryUncertain ?? 0;
      const promptPromise = session.prompt({
        clientMessageId: "msg-late-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "late-render prompt" }] },
      });

      await firstPostRead;
      transcript.set([
        { id: "a0", kind: "assistant", text: "Ready" },
        { id: "u1", kind: "user", text: "late-render prompt" },
      ]);
      await session.live.reconcile();
      expect(Object.values(session.state.binding.submittedMessages)).toEqual(["msg-late-1"]);

      resumeFirstPostRead();
      await promptPromise;

      // Because the transcript already linked this prompt during admitting, acceptPending() runs directly
      // without emitting a false "still in the terminal input" prompt-uncertain warning or metric.
      expect(session.state.admitting).toBe(false);
      expect(session.state.tracker.isUncertain).toBe(false);
      expect(session.state.tracker.isActive).toBe(true);
      expect(
        events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "msg-late-1"),
      ).toMatchObject({ result: { type: "turn" } });
      expect(events.filter((e) => e.type === "session.notice" && e.notice.id === "prompt-uncertain")).toEqual([]);
      expect(
        events.some(
          (e) => e.type === "session.notice" && /still in the terminal input/i.test(e.notice.description ?? ""),
        ),
      ).toBe(false);
      expect(observability.snapshot()?.delivery?.deliveryUncertain ?? 0).toBe(beforeUncertain);

      // Replaying the same clientMessageId still never resends.
      await session.prompt({
        clientMessageId: "msg-late-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "late-render prompt" }] },
      });
      expect(sendTextCount).toBe(1);
      expect(enterCount).toBe(1);

      await session.live.reconcile();
      expect(session.state.tracker.isUncertain).toBe(false);
      expect(session.state.tracker.isActive).toBe(true);
    } finally {
      resumeFirstPostRead();
      session.close();
    }
  });

  it("keeps uncertain warning when only backend working status arrives (no transcript link), and allows immediate steer when linked", async () => {
    const transcript = new FakeTranscript();
    transcript.set([{ id: "a0", kind: "assistant", text: "Ready" }]);
    const base = makeFakeAdapter(transcript);
    const tui = createTuiPromptSupport({
      harness: "claude",
      label: "Claude Code",
      nativeKind: base.nativeKinds[0]!,
      drawnCursor: true,
      detectPanelMarker: hasClaudePanelMarker,
      postEnterCheck: FAST_TIMING,
    });
    const adapter: HarnessAdapter = {
      ...base,
      supportsSteer: true,
      checkPromptInput: tui.checkPromptInput,
      submitPrompt: tui.submitPrompt,
    };

    const paneId = "tmux:%12";
    let agentStatus: AgentInfo["agent_status"] = "idle";
    const makeLiveAgent = (): AgentInfo => ({
      ...makeAgent("claude", paneId),
      agent: base.nativeKinds[0]!,
      agent_status: agentStatus,
      agent_session: { source: `mux:${base.id}`, agent: base.nativeKinds[0]!, kind: "id", value: "fake-session-1" },
    });

    let pasted = false;
    let entered = false;
    let steerPromptCount = 0;
    let currentText = "";
    let releaseFirstPostRead!: () => void;
    let firstPostRead = new Promise<void>((resolve) => {
      releaseFirstPostRead = resolve;
    });
    let resumeFirstPostRead!: () => void;
    let firstPostGate = new Promise<void>((resolve) => {
      resumeFirstPostRead = resolve;
    });
    let postReads = 0;

    const resetGate = () => {
      pasted = false;
      entered = false;
      postReads = 0;
      firstPostRead = new Promise<void>((resolve) => {
        releaseFirstPostRead = resolve;
      });
      firstPostGate = new Promise<void>((resolve) => {
        resumeFirstPostRead = resolve;
      });
    };

    const request = mockBackendRequest(async (method, params) => {
      if (method === "agent.get") return { type: "agent_info", agent: makeLiveAgent() };
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: paneId,
            foreground_process_group_id: 77,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: 77, name: "fake" }],
          },
        };
      }
      if (method === "pane.send_text") {
        currentText = String((params as { text?: unknown } | undefined)?.text ?? "");
        pasted = true;
        return { type: "ok" };
      }
      if (method === "pane.guarded_send_keys") {
        entered = true;
        agentStatus = "working";
        return { type: "ok", mode: "best-effort" };
      }
      if (method === "pane.read") {
        if (entered) {
          postReads += 1;
          if (postReads === 1) {
            releaseFirstPostRead();
            await firstPostGate;
          }
          return { type: "pane_read", read: { pane_id: paneId, text: claudeScreen(`❯ ${currentText}`) } };
        }
        return {
          type: "pane_read",
          read: { pane_id: paneId, text: pasted ? claudeScreen(`❯ ${currentText}`) : claudeScreen("❯ ") },
        };
      }
      if (method === "agent.prompt") {
        steerPromptCount += 1;
        return { type: "agent_prompted", agent: makeLiveAgent() };
      }
      return { type: "ok" };
    });

    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("sess-post-enter-status-vs-transcript", bindingOf(makeLiveAgent(), adapter), {
      adapter,
      listAgents: async () => [makeLiveAgent()],
      request,
      capabilities: () => ANSI_GUARDED_CAPS,
      promptSettleMs: 0,
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (event) => events.push(event),
    });

    const config: ProviderSessionConfig = {
      cwd: "/work",
      env: { PASEO_AGENT_ID: "agent-status-vs-transcript" },
      mcpServers: {},
      settings: {},
      persist: true,
    };

    try {
      await session.open(config, "skip");

      // Case 1: Backend reports `working` during post-Enter check, but transcript has NOT linked the prompt.
      // Status alone must NEVER prove an uncertain prompt arrived.
      const unlinkedPromise = session.prompt({
        clientMessageId: "msg-status-only",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "status only prompt" }] },
      });
      await firstPostRead;
      await session.live.reconcile();
      resumeFirstPostRead();
      await unlinkedPromise;

      expect(session.state.tracker.isUncertain).toBe(true);
      expect(events.filter((e) => e.type === "session.notice" && e.notice.id === "prompt-uncertain")).toHaveLength(1);

      // Finish turn 1 via transcript so turn 2 can start cleanly.
      transcript.set([
        { id: "a0", kind: "assistant", text: "Ready" },
        { id: "u1", kind: "user", text: "status only prompt" },
        { id: "a1", kind: "assistant", text: "Done", end: "completed" },
      ]);
      agentStatus = "idle";
      await session.live.reconcile();
      expect(session.state.tracker.activeTurn).toBeNull();

      // Case 2: Transcript links turn 2 during admitting while post-Enter ends uncertain ->
      // accepts with no second prompt-uncertain warning and an immediate steer succeeds (no already_admitting).
      resetGate();
      const linkedPromise = session.prompt({
        clientMessageId: "msg-linked-steer",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "linked prompt" }] },
      });
      await firstPostRead;
      transcript.set([
        { id: "a0", kind: "assistant", text: "Ready" },
        { id: "u1", kind: "user", text: "status only prompt" },
        { id: "a1", kind: "assistant", text: "Done", end: "completed" },
        { id: "u2", kind: "user", text: "linked prompt" },
      ]);
      await session.live.reconcile();
      resumeFirstPostRead();
      await linkedPromise;

      expect(session.state.admitting).toBe(false);
      expect(session.state.tracker.isUncertain).toBe(false);
      expect(session.state.tracker.isActive).toBe(true);
      expect(events.filter((e) => e.type === "session.notice" && e.notice.id === "prompt-uncertain")).toHaveLength(1);

      await session.prompt({
        clientMessageId: "msg-steer-after-linked",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "immediate steer" }] },
      });
      expect(steerPromptCount).toBe(1);
      expect(
        events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "msg-steer-after-linked"),
      ).toMatchObject({ result: { type: "steer" } });
    } finally {
      resumeFirstPostRead();
      session.close();
    }
  });
});

describe("real shipped adapters wire post-Enter verification", () => {
  it.each([
    ["claude", claudeAdapter],
    ["codex", codexAdapter],
    ["agy", agyAdapter],
  ] as const)("%s adapter returns uncertain when Enter does not clear the input box", async (harness, adapter) => {
    const backend = createMockPaneBackend({
      harness,
      postPasteScreen: draftScreenFor(harness, "verify adapter wiring"),
      postEnterScreens: [draftScreenFor(harness, "verify adapter wiring")],
    });
    const result = await adapter.submitPrompt(makeTarget(harness), "verify adapter wiring", {
      request: backend.request,
      signal: new AbortController().signal,
      capabilities: () => ANSI_GUARDED_CAPS,
      promptSettleMs: 0,
    });
    expect(result.type).toBe("uncertain");
    expect(backend.counts().sendTextCount).toBe(1);
    expect(backend.counts().enterCount).toBe(1);
  });

  it("returns still_present -> uncertain when a swallowed Enter leaves a scrolled prompt in the composer (#583)", async () => {
    const rule80 = "─".repeat(80);
    const topOverflow7 = `─── ↑ 7 more ${"─".repeat(80 - "─── ↑ 7 more ".length)}`;
    const ascii700 = `${Array.from(
      { length: 14 },
      (_, i) => `seg${String(i + 1).padStart(2, "0")}_abcdefghijklmnopqrstuvwxyz_0123456789_abcd`,
    ).join(" ")} _END700`;
    const scrolledScreen = [
      "Claude Code v2.1",
      "",
      topOverflow7,
      "  seg08_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
      "  seg09_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
      "  seg10_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
      "  seg11_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
      "  seg12_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
      "  seg13_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
      "  seg14_abcdefghijklmnopqrstuvwxyz_0123456789_abcd _END700",
      rule80,
      "  ⏸ manual mode on",
    ].join("\n");

    expect(
      classifyPostEnterScreen(scrolledScreen, {
        harness: "claude",
        text: ascii700,
        preBoxText: "",
        drawnCursor: true,
        detectPanelMarker: hasClaudePanelMarker,
      }),
    ).toBe("still_present");

    const backend = createMockPaneBackend({
      harness: "claude",
      postPasteScreen: scrolledScreen,
      postEnterScreens: [scrolledScreen],
    });
    const support = createTuiPromptSupport({
      harness: "claude",
      label: "Claude Code",
      nativeKind: "claude",
      drawnCursor: true,
      detectPanelMarker: hasClaudePanelMarker,
      postEnterCheck: FAST_TIMING,
    });
    const result = await support.submitPrompt(makeTarget("claude"), ascii700, {
      request: backend.request,
      signal: new AbortController().signal,
      capabilities: () => ANSI_GUARDED_CAPS,
      promptSettleMs: 0,
    });
    expect(result.type).toBe("uncertain");
    expect(backend.counts().sendTextCount).toBe(1);
    expect(backend.counts().enterCount).toBe(1);
  });
});
