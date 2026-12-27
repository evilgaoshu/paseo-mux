import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createCompositeBackend, type PaneBackendClient } from "../server/backend/composite.js";
import type { BackendCapabilities, BackendRequestFn } from "../server/backend/pane-backend.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import type { BackendSubscription } from "../server/backend/types.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { parseInputBox } from "../server/harness/prompt-guard-parsers.js";
import type { GuardedPromptHarnessId } from "../server/harness/prompt-guards.js";
import type { HarnessAdapter, InputTarget, PromptDeliveryContext } from "../server/harness/types.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { createRexClient } from "../server/rex/client.js";
import { createTmuxClient } from "../server/tmux/client.js";
import { mockBackendRequest } from "./fake-backend.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tui");
const EXPECTED_REJECTION_MESSAGE =
  "A panel or dialog is open in the terminal; close it there, then send again.";

const HC_CAPABILITIES: BackendCapabilities = {
  closePane: true,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: true,
  ansiScreenRead: false,
  nativeInterrupt: true,
  liveSessionRef: true,
  requireRecognisedInputBox: true,
};

const TMUX_CAPABILITIES: BackendCapabilities = {
  closePane: true,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: true,
  ansiScreenRead: true,
  nativeInterrupt: false,
  liveSessionRef: false,
  requireRecognisedInputBox: false,
};

const LEGACY_CAPABILITIES: BackendCapabilities = {
  closePane: true,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: false,
  ansiScreenRead: false,
};

const WRITE_METHODS = new Set([
  "agent.prompt",
  "pane.send_text",
  "pane.send_keys",
  "pane.guarded_send_keys",
]);

const ADAPTERS: Record<
  GuardedPromptHarnessId,
  { adapter: HarnessAdapter; nativeKind: string }
> = {
  claude: { adapter: claudeAdapter, nativeKind: "claude" },
  codex: { adapter: codexAdapter, nativeKind: "codex" },
  agy: { adapter: agyAdapter, nativeKind: "agy" },
};

function loadPlainFixture(agent: GuardedPromptHarnessId, scenario: string): string {
  const filePath = path.join(FIXTURES_DIR, agent, `${scenario}.screen.txt`);
  return stripAnsi(fs.readFileSync(filePath, "utf8"));
}

function makeTarget(
  harness: GuardedPromptHarnessId,
  paneId = "hc:t1",
): InputTarget & { instanceId: string; paneId: string; terminalId: string } {
  return {
    pid: 4242,
    ref: { kind: "id", value: "12345678-1234-1234-1234-1234567890ab" },
    instanceId: "4242:start",
    paneId,
    terminalId: paneId,
    agentKind: harness,
  };
}

function makeHarnessBackend(opts: {
  harness: GuardedPromptHarnessId;
  paneId?: string;
  readResult: string | (() => Promise<unknown>);
}): {
  request: BackendRequestFn;
  calls: Array<{ method: string; params: unknown }>;
} {
  const paneId = opts.paneId ?? "hc:t1";
  const nativeKind = ADAPTERS[opts.harness].nativeKind;
  const agentInfo = {
    terminal_id: paneId,
    pane_id: paneId,
    agent: nativeKind,
    name: "demo",
    cwd: "/work",
    foreground_cwd: "/work",
    title: null,
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: nativeKind,
    agent_status: "idle" as const,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: {
      source: `herdr:${nativeKind}`,
      agent: nativeKind,
      kind: "id" as const,
      value: "12345678-1234-1234-1234-1234567890ab",
    },
    workspace_id: "hc:ws:1",
    tab_id: "hc:tab:1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 0,
    revision: 1,
  };
  const calls: Array<{ method: string; params: unknown }> = [];
  const request = mockBackendRequest(async (method, params) => {
    calls.push({ method, params });
    if (method === "pane.read") {
      if (typeof opts.readResult === "function") {
        return await opts.readResult();
      }
      return { type: "pane_read", read: { pane_id: paneId, text: opts.readResult } };
    }
    if (method === "agent.get") {
      return {
        type: "agent_info",
        agent: agentInfo,
      };
    }
    if (method === "pane.process_info") {
      return {
        type: "pane_process_info",
        process_info: {
          pane_id: paneId,
          foreground_process_group_id: 4242,
          tty: "/dev/pts/1",
          foreground_processes: [{ pid: 4242, name: nativeKind }],
        },
      };
    }
    if (method === "agent.prompt") {
      return {
        type: "agent_prompted",
        agent: agentInfo,
      };
    }
    return { type: "ok" };
  });
  return { request, calls };
}

function makeCtx(
  request: BackendRequestFn,
  capabilities: BackendCapabilities | undefined,
  extra: Partial<PromptDeliveryContext> = {},
): PromptDeliveryContext {
  return {
    request,
    signal: new AbortController().signal,
    ...(capabilities ? { capabilities: () => capabilities } : {}),
    ...extra,
  };
}

function writeCallsOf(calls: ReadonlyArray<{ method: string; params: unknown }>): string[] {
  return calls.filter((c) => WRITE_METHODS.has(c.method)).map((c) => c.method);
}

const emptySubscription = (): BackendSubscription => {
  const gen = (async function* () {})();
  return { [Symbol.asyncIterator]: () => gen, close: () => {} };
};

describe("requireRecognisedInputBox pre-send guard (P0-4)", () => {
  describe("refuses unrecognised screens with zero writes when requireRecognisedInputBox is true", () => {
    const OPEN_PANEL_SCREEN = [
      "Usage Summary",
      "",
      "  Session limit:  42% used",
      "  Weekly limit:   18% used",
      "",
      "  Press Esc to close",
    ].join("\n");

    it.each(["claude", "codex", "agy"] as const)(
      "%s: refuses open panel screen in checkPromptInput, submitPrompt, and steer with zero writes",
      async (harness) => {
        expect(parseInputBox(harness, OPEN_PANEL_SCREEN)).toEqual({ kind: "unknown" });

        const { adapter } = ADAPTERS[harness];
        const target = makeTarget(harness, "hc:t1");

        // checkPromptInput
        const checkBackend = makeHarnessBackend({ harness, readResult: OPEN_PANEL_SCREEN });
        const checkResult = await adapter.checkPromptInput!(
          target,
          "hello world",
          makeCtx(checkBackend.request, HC_CAPABILITIES),
        );
        expect(checkResult).toEqual({
          type: "rejected",
          message: EXPECTED_REJECTION_MESSAGE,
          reason: "terminal_screen_unrecognised",
        });
        expect(writeCallsOf(checkBackend.calls)).toEqual([]);

        // submitPrompt (auto)
        const submitBackend = makeHarnessBackend({ harness, readResult: OPEN_PANEL_SCREEN });
        const submitResult = await adapter.submitPrompt(
          target,
          "hello world",
          makeCtx(submitBackend.request, HC_CAPABILITIES, { delivery: "auto" }),
        );
        expect(submitResult).toEqual({
          type: "rejected",
          message: EXPECTED_REJECTION_MESSAGE,
          reason: "terminal_screen_unrecognised",
        });
        expect(writeCallsOf(submitBackend.calls)).toEqual([]);

        // submitPrompt (steer)
        const steerBackend = makeHarnessBackend({ harness, readResult: OPEN_PANEL_SCREEN });
        const steerResult = await adapter.submitPrompt(
          target,
          "change direction",
          makeCtx(steerBackend.request, HC_CAPABILITIES, { delivery: "steer" }),
        );
        expect(steerResult).toEqual({
          type: "rejected",
          message: EXPECTED_REJECTION_MESSAGE,
          reason: "terminal_screen_unrecognised",
        });
        expect(writeCallsOf(steerBackend.calls)).toEqual([]);
      },
    );

    const NON_COMPOSER_FIXTURES: ReadonlyArray<{ harness: GuardedPromptHarnessId; scenario: string }> = [
      { harness: "claude", scenario: "approval-bash" },
      { harness: "claude", scenario: "approval-write" },
      { harness: "claude", scenario: "approval-bash-cutoff" },
      { harness: "claude", scenario: "trust-prompt" },
      { harness: "codex", scenario: "approval-command" },
      { harness: "codex", scenario: "trust-prompt" },
      { harness: "agy", scenario: "trust-prompt" },
      { harness: "agy", scenario: "login-prompt" },
    ];

    it.each(NON_COMPOSER_FIXTURES)(
      "$harness/$scenario (real non-composer fixture, plain text): refuses without writing",
      async ({ harness, scenario }) => {
        const plain = loadPlainFixture(harness, scenario);
        const parsed = parseInputBox(harness, plain);
        expect(parsed).toEqual({ kind: "unknown" });

        const { adapter } = ADAPTERS[harness];
        const target = makeTarget(harness, "hc:t1");

        const checkBackend = makeHarnessBackend({ harness, readResult: plain });
        expect(
          await adapter.checkPromptInput!(target, "hello", makeCtx(checkBackend.request, HC_CAPABILITIES)),
        ).toEqual({
          type: "rejected",
          message: EXPECTED_REJECTION_MESSAGE,
          reason: "terminal_screen_unrecognised",
        });
        expect(writeCallsOf(checkBackend.calls)).toEqual([]);

        const submitBackend = makeHarnessBackend({ harness, readResult: plain });
        expect(
          await adapter.submitPrompt(target, "hello", makeCtx(submitBackend.request, HC_CAPABILITIES)),
        ).toEqual({
          type: "rejected",
          message: EXPECTED_REJECTION_MESSAGE,
          reason: "terminal_screen_unrecognised",
        });
        expect(writeCallsOf(submitBackend.calls)).toEqual([]);
      },
    );

    it.each(["claude", "codex", "agy"] as const)(
      "%s: failed pane.read refuses with rejected and zero writes",
      async (harness) => {
        const { adapter } = ADAPTERS[harness];
        const target = makeTarget(harness, "hc:t1");
        const failingRead = vi.fn(async () => {
          throw new Error("socket disconnected");
        });

        const checkBackend = makeHarnessBackend({ harness, readResult: failingRead });
        const checkResult = await adapter.checkPromptInput!(
          target,
          "hello",
          makeCtx(checkBackend.request, HC_CAPABILITIES),
        );
        expect(checkResult).toEqual({
          type: "rejected",
          message: EXPECTED_REJECTION_MESSAGE,
          reason: "terminal_screen_unrecognised",
        });
        expect(writeCallsOf(checkBackend.calls)).toEqual([]);

        const submitBackend = makeHarnessBackend({ harness, readResult: failingRead });
        const submitResult = await adapter.submitPrompt(
          target,
          "hello",
          makeCtx(submitBackend.request, HC_CAPABILITIES),
        );
        expect(submitResult).toEqual({
          type: "rejected",
          message: EXPECTED_REJECTION_MESSAGE,
          reason: "terminal_screen_unrecognised",
        });
        expect(writeCallsOf(submitBackend.calls)).toEqual([]);

        const steerBackend = makeHarnessBackend({ harness, readResult: failingRead });
        const steerResult = await adapter.submitPrompt(
          target,
          "steer text",
          makeCtx(steerBackend.request, HC_CAPABILITIES, { delivery: "steer" }),
        );
        expect(steerResult).toEqual({
          type: "rejected",
          message: EXPECTED_REJECTION_MESSAGE,
          reason: "terminal_screen_unrecognised",
        });
        expect(writeCallsOf(steerBackend.calls)).toEqual([]);
      },
    );
  });

  describe("allows recognised input boxes (including plain-text boxRecognised: true) when requireRecognisedInputBox is true", () => {
    const BOX_RECOGNISED_PLACEHOLDER_SCREENS: ReadonlyArray<{
      harness: GuardedPromptHarnessId;
      screen: string;
    }> = [
      {
        harness: "claude",
        screen: [
          "  ● Done! All tests pass.",
          "",
          "────────────────────────────────────────────────────────────────────────",
          "❯ run the e2e suite and inspect the logs",
          "────────────────────────────────────────────────────────────────────────",
          "  ? for shortcuts",
        ].join("\n"),
      },
      {
        harness: "codex",
        screen: [
          "Codex CLI",
          "",
          "› refactor the retry loop in worker.ts",
          "  ? for shortcuts · 95% context left",
        ].join("\n"),
      },
      {
        harness: "agy",
        screen: [
          "Antigravity",
          "╭────────────────────────────────────────────────────────────────────────╮",
          "│ > follow up on the migration plan                                      │",
          "╰────────────────────────────────────────────────────────────────────────╯",
          "  ? for shortcuts",
        ].join("\n"),
      },
    ];

    it.each(BOX_RECOGNISED_PLACEHOLDER_SCREENS)(
      "$harness: plain-text screen with recognised input box and unrecognized single-line placeholder STILL SENDS",
      async ({ harness, screen }) => {
        expect(parseInputBox(harness, screen)).toEqual({ kind: "unknown", boxRecognised: true });

        const { adapter } = ADAPTERS[harness];
        const target = makeTarget(harness, "hc:t1");

        const checkBackend = makeHarnessBackend({ harness, readResult: screen });
        expect(
          await adapter.checkPromptInput!(target, "next task", makeCtx(checkBackend.request, HC_CAPABILITIES)),
        ).toBeNull();
        expect(writeCallsOf(checkBackend.calls)).toEqual([]);

        const submitBackend = makeHarnessBackend({ harness, readResult: screen });
        expect(
          await adapter.submitPrompt(target, "next task", makeCtx(submitBackend.request, HC_CAPABILITIES)),
        ).toEqual({ type: "accepted" });
        expect(writeCallsOf(submitBackend.calls)).toEqual(["agent.prompt"]);
      },
    );

    const REAL_IDLE_FIXTURES: ReadonlyArray<{ harness: GuardedPromptHarnessId; scenario: string }> = [
      { harness: "claude", scenario: "idle" },
      { harness: "claude", scenario: "input-placeholder" },
      { harness: "claude", scenario: "input-placeholder-narrow60" },
      { harness: "claude", scenario: "input-placeholder-narrow80" },
      { harness: "codex", scenario: "idle" },
      { harness: "codex", scenario: "input-placeholder" },
      { harness: "agy", scenario: "idle-ansi" },
      { harness: "agy", scenario: "idle-empty-ansi" },
    ];

    it.each(REAL_IDLE_FIXTURES)(
      "real fixture $harness/$scenario (ANSI-stripped for herdr-core): parses with recognised box and submits cleanly",
      async ({ harness, scenario }) => {
        const plain = loadPlainFixture(harness, scenario);
        const parsed = parseInputBox(harness, plain);

        // Must NEVER be bare { kind: "unknown" } (without boxRecognised: true).
        const isRecognised =
          parsed.kind === "empty" ||
          parsed.kind === "draft" ||
          (parsed.kind === "unknown" && parsed.boxRecognised === true);
        expect(isRecognised, `Unexpected parseInputBox verdict for ${harness}/${scenario}: ${JSON.stringify(parsed)}`).toBe(
          true,
        );
        // Idle/placeholder fixtures must also not falsely parse as draft.
        expect(parsed.kind).not.toBe("draft");

        const { adapter } = ADAPTERS[harness];
        const target = makeTarget(harness, "hc:t1");

        const checkBackend = makeHarnessBackend({ harness, readResult: plain });
        expect(
          await adapter.checkPromptInput!(target, "summarize the repo", makeCtx(checkBackend.request, HC_CAPABILITIES)),
        ).toBeNull();

        const submitBackend = makeHarnessBackend({ harness, readResult: plain });
        expect(
          await adapter.submitPrompt(target, "summarize the repo", makeCtx(submitBackend.request, HC_CAPABILITIES)),
        ).toEqual({ type: "accepted" });
        expect(writeCallsOf(submitBackend.calls)).toEqual(["agent.prompt"]);
      },
    );
  });

  describe("preserves unchanged behavior when requireRecognisedInputBox is false or undefined", () => {
    const UNRECOGNISED_SCREEN = "Some custom screen without input box chrome\nNo prompt glyph here";

    it("tmux capabilities (requireRecognisedInputBox: false): bare unknown screen still passes through", async () => {
      const target = makeTarget("claude", "tmux:%1");

      const checkBackend = makeHarnessBackend({
        harness: "claude",
        paneId: "tmux:%1",
        readResult: UNRECOGNISED_SCREEN,
      });
      expect(
        await claudeAdapter.checkPromptInput!(target, "hello", makeCtx(checkBackend.request, TMUX_CAPABILITIES)),
      ).toBeNull();

      const submitBackend = makeHarnessBackend({
        harness: "claude",
        paneId: "tmux:%1",
        readResult: UNRECOGNISED_SCREEN,
      });
      expect(
        await claudeAdapter.submitPrompt(target, "hello", makeCtx(submitBackend.request, TMUX_CAPABILITIES)),
      ).toEqual({ type: "accepted" });
      expect(writeCallsOf(submitBackend.calls)).toEqual(["agent.prompt"]);
    });

    it("legacy/omitted requireRecognisedInputBox (undefined): bare unknown screen still passes through, while failed pane.read fails closed", async () => {
      const target = makeTarget("codex", "rex:block:b1");

      const checkBackend = makeHarnessBackend({
        harness: "codex",
        paneId: "rex:block:b1",
        readResult: UNRECOGNISED_SCREEN,
      });
      expect(
        await codexAdapter.checkPromptInput!(target, "hello", makeCtx(checkBackend.request, LEGACY_CAPABILITIES)),
      ).toBeNull();

      const submitUnknownBackend = makeHarnessBackend({
        harness: "codex",
        paneId: "rex:block:b1",
        readResult: UNRECOGNISED_SCREEN,
      });
      expect(
        await codexAdapter.submitPrompt(target, "hello", makeCtx(submitUnknownBackend.request, undefined)),
      ).toEqual({ type: "accepted" });
      expect(writeCallsOf(submitUnknownBackend.calls)).toEqual(["agent.prompt"]);

      const failedReadBackend = makeHarnessBackend({
        harness: "codex",
        paneId: "rex:block:b1",
        readResult: async () => {
          throw new Error("read timed out");
        },
      });
      expect(
        await codexAdapter.checkPromptInput!(target, "hello", makeCtx(failedReadBackend.request, undefined)),
      ).toEqual({ type: "rejected", message: "Could not read the terminal screen; input was not sent" });
      expect(
        await codexAdapter.submitPrompt(target, "hello", makeCtx(failedReadBackend.request, undefined)),
      ).toEqual({ type: "rejected", message: "Could not read the terminal screen; input was not sent" });
      expect(writeCallsOf(failedReadBackend.calls)).toEqual([]);
    });

    it("fails closed on screen read failure across claude, codex, and agy on tmux/rex (checkPromptInput, auto, steer, /clear, and post-image attachments)", async () => {
      const rexCaps: BackendCapabilities = {
        ...TMUX_CAPABILITIES,
        terminalAttach: false,
      };
      const adapters = [
        { harness: "claude" as const, adapter: claudeAdapter, paneId: "tmux:%1", caps: TMUX_CAPABILITIES },
        { harness: "codex" as const, adapter: codexAdapter, paneId: "rex:block:b1", caps: rexCaps },
        { harness: "agy" as const, adapter: agyAdapter, paneId: "tmux:%2", caps: TMUX_CAPABILITIES },
      ];

      for (const { harness, adapter, paneId, caps } of adapters) {
        const target = makeTarget(harness, paneId);
        for (const [label, readResult] of [
          ["thrown error", async () => { throw new Error("pane.read failed"); }],
          ["invalid schema", async () => ({ type: "ok" })],
        ] as const) {
          const checkBackend = makeHarnessBackend({ harness, paneId, readResult: readResult as never });
          expect(
            await adapter.checkPromptInput!(target, "Run tests", makeCtx(checkBackend.request, caps)),
            `${harness} checkPromptInput (${label})`,
          ).toEqual({ type: "rejected", message: "Could not read the terminal screen; input was not sent" });
          expect(writeCallsOf(checkBackend.calls), `${harness} checkPromptInput writes (${label})`).toEqual([]);

          for (const [text, delivery] of [
            ["Run tests", "auto"],
            ["Steer now", "steer"],
            ["/clear", "auto"],
          ] as const) {
            const submitBackend = makeHarnessBackend({ harness, paneId, readResult: readResult as never });
            expect(
              await adapter.submitPrompt(target, text, makeCtx(submitBackend.request, caps, { delivery })),
              `${harness} submitPrompt ${text}/${delivery} (${label})`,
            ).toEqual({ type: "rejected", message: "Could not read the terminal screen; input was not sent" });
            expect(writeCallsOf(submitBackend.calls), `${harness} submitPrompt writes (${label})`).toEqual([]);
          }

          // When images were already pasted, a failed pre-send read must return written_not_submitted (never rejected).
          const attachBackend = makeHarnessBackend({ harness, paneId, readResult: readResult as never });
          const attachRes = await adapter.submitPrompt(
            target,
            "Describe this image",
            makeCtx(attachBackend.request, caps, { hasPastedAttachments: true }),
          );
          expect(attachRes.type, `${harness} attachments (${label})`).toBe("written_not_submitted");
          expect(writeCallsOf(attachBackend.calls), `${harness} attachments writes (${label})`).toEqual([]);
        }
      }
    });

    it("preserves herdr-core reason='terminal_screen_unrecognised' when pane.read fails", async () => {
      const target = makeTarget("claude", "hc:t1");
      const failedHc = makeHarnessBackend({
        harness: "claude",
        paneId: "hc:t1",
        readResult: async () => {
          throw new Error("terminal.read timeout");
        },
      });
      expect(
        await claudeAdapter.checkPromptInput!(target, "hello", makeCtx(failedHc.request, HC_CAPABILITIES)),
      ).toMatchObject({ type: "rejected", reason: "terminal_screen_unrecognised" });
      expect(
        await claudeAdapter.submitPrompt(target, "hello", makeCtx(failedHc.request, HC_CAPABILITIES)),
      ).toMatchObject({ type: "rejected", reason: "terminal_screen_unrecognised" });
      expect(writeCallsOf(failedHc.calls)).toEqual([]);
    });
  });

  describe("backend capabilities declare requireRecognisedInputBox accurately", () => {
    it("HerdrCoreClient declares true, TmuxClient declares false, RexClient keeps it falsy", () => {
      const hc = createHerdrCoreClient({ socketPath: "/tmp/unused.sock", home: "/tmp", env: {} });
      const tmux = createTmuxClient({ execTmux: async () => ({ stdout: "", stderr: "" }) });
      const rex = createRexClient({ execRex: async () => ({ stdout: "", stderr: "" }) });

      expect(hc.capabilities().requireRecognisedInputBox).toBe(true);
      expect(hc.capabilities("hc:t1").requireRecognisedInputBox).toBe(true);
      expect(hc.capabilities("hc:box/t1").requireRecognisedInputBox).toBe(true);

      expect(tmux.capabilities().requireRecognisedInputBox).toBe(false);
      expect(tmux.capabilities("tmux:%1").requireRecognisedInputBox).toBe(false);

      expect(Boolean(rex.capabilities().requireRecognisedInputBox)).toBe(false);
      expect(Boolean(rex.capabilities("rex:block:b1").requireRecognisedInputBox)).toBe(false);
    });

    it("CompositeBackend routes requireRecognisedInputBox per paneId, aggregates across enabled backends, and defaults per slot", () => {
      const hc = createHerdrCoreClient({ socketPath: "/tmp/unused.sock", home: "/tmp", env: {} });
      const tmux = createTmuxClient({ execTmux: async () => ({ stdout: "", stderr: "" }) });
      const rex = createRexClient({ execRex: async () => ({ stdout: "", stderr: "" }) });

      const composite = createCompositeBackend({
        mode: "auto",
        herdrCore: hc,
        rex,
        tmux,
      });

      expect(composite.capabilities("hc:t1").requireRecognisedInputBox).toBe(true);
      expect(composite.capabilities("tmux:%1").requireRecognisedInputBox).toBe(false);
      expect(Boolean(composite.capabilities("rex:block:b1").requireRecognisedInputBox)).toBe(false);
      expect(composite.capabilities().requireRecognisedInputBox).toBe(true);

      const tmuxOnly = createCompositeBackend({ mode: "tmux", herdrCore: hc, rex, tmux });
      expect(tmuxOnly.capabilities("tmux:%1").requireRecognisedInputBox).toBe(false);
      expect(tmuxOnly.capabilities("hc:t1").requireRecognisedInputBox).toBe(false);
      expect(tmuxOnly.capabilities().requireRecognisedInputBox).toBe(false);

      // Default slot capabilities when mock clients omit capabilities()
      const bareClient = (): PaneBackendClient => ({
        request: mockBackendRequest(async () => ({ type: "ok" })),
        ping: async () => ({ type: "pong", version: "1.0.0", protocol: 1 }),
        integrationList: async () => ({ type: "integration_list", integrations: [] }),
        subscribe: emptySubscription,
      });
      const fallbackComposite = createCompositeBackend({
        mode: "auto",
        herdrCore: bareClient(),
        rex: bareClient(),
        tmux: bareClient(),
      });
      expect(fallbackComposite.capabilities("hc:t1").requireRecognisedInputBox).toBe(true);
      expect(fallbackComposite.capabilities("tmux:%1").requireRecognisedInputBox).toBe(false);
      expect(fallbackComposite.capabilities("rex:block:b1").requireRecognisedInputBox).toBe(false);
      expect(fallbackComposite.capabilities().requireRecognisedInputBox).toBe(true);
    });
  });
});
