import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { hashGuardedScreen } from "../server/backend/guarded-write.js";
import type { BackendCapabilities, BackendRequestFn } from "../server/backend/pane-backend.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { bindingOf } from "../server/binding.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import type { GuardedPromptHarnessId } from "../server/harness/prompt-guards.js";
import { createTuiPromptSupport } from "../server/harness/tui-prompt.js";
import type { HarnessAdapter, InputTarget, PromptDeliveryContext } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tui");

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

const LABELS: Record<GuardedPromptHarnessId, string> = { claude: "Claude Code", codex: "Codex", agy: "Antigravity" };

/** These backends give no styled look either, so the refusal must not claim the text is certainly a draft. */
const unverified = (text: string, label: string) =>
  `Terminal input shows "${text}", which may be an unsent draft or ${label}'s grey suggestion. Send or clear a draft in the terminal, then send again; if it is a suggestion, type your command or message in the terminal instead (typing replaces it).`;

const WRITE_METHODS = new Set([
  "agent.prompt",
  "pane.send_text",
  "pane.send_keys",
  "pane.guarded_send_keys",
]);

const ADAPTERS: Record<GuardedPromptHarnessId, { adapter: HarnessAdapter; nativeKind: string }> = {
  claude: { adapter: claudeAdapter, nativeKind: "claude" },
  codex: { adapter: codexAdapter, nativeKind: "codex" },
  agy: { adapter: agyAdapter, nativeKind: "agy" },
};

function loadPlainFixture(agent: GuardedPromptHarnessId | "pi", scenario: string): string {
  const filePath = path.join(FIXTURES_DIR, agent, `${scenario}.screen.txt`);
  return stripAnsi(fs.readFileSync(filePath, "utf8"));
}

function makeTarget(
  harness: GuardedPromptHarnessId | "pi",
  paneId = "hc:t1",
  instanceId = "4242:start",
): InputTarget & { instanceId: string; paneId: string; terminalId: string } {
  return {
    pid: 4242,
    ref: { kind: "id", value: "12345678-1234-1234-1234-1234567890ab" },
    instanceId,
    paneId,
    terminalId: paneId,
    agentKind: harness,
  };
}

function makeAgentInfo(harness: GuardedPromptHarnessId | "pi", paneId: string): AgentInfo {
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
    agent_session: {
      source: `herdr:${harness}`,
      agent: harness,
      kind: "id",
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
}

function makeBackend(opts: {
  harness: GuardedPromptHarnessId | "pi";
  paneId?: string;
  preScreen: string;
  postScreen?: string;
}): {
  request: BackendRequestFn;
  calls: Array<{ method: string; params: unknown }>;
} {
  const paneId = opts.paneId ?? "hc:t1";
  const agentInfo = makeAgentInfo(opts.harness, paneId);
  const calls: Array<{ method: string; params: unknown }> = [];
  let readCount = 0;
  let submitted = false;

  const request = mockBackendRequest(async (method, params) => {
    calls.push({ method, params });
    if (method === "pane.read") {
      readCount += 1;
      const text = submitted || readCount === 1 ? opts.preScreen : (opts.postScreen ?? opts.preScreen);
      return { type: "pane_read", read: { pane_id: paneId, text } };
    }
    if (method === "agent.get") {
      return { type: "agent_info", agent: agentInfo };
    }
    if (method === "pane.process_info") {
      return {
        type: "pane_process_info",
        process_info: {
          pane_id: paneId,
          foreground_process_group_id: 4242,
          tty: "/dev/pts/1",
          foreground_processes: [{ pid: 4242, name: opts.harness }],
        },
      };
    }
    if (method === "agent.prompt") {
      return { type: "agent_prompted", agent: agentInfo };
    }
    if (method === "pane.guarded_send_keys") {
      submitted = true;
      return { type: "ok", mode: "best-effort" };
    }
    return { type: "ok" };
  });

  return { request, calls };
}

function makeCtx(
  request: BackendRequestFn,
  capabilities: BackendCapabilities,
  extra: Partial<PromptDeliveryContext> = {},
): PromptDeliveryContext {
  return {
    request,
    signal: new AbortController().signal,
    capabilities: () => capabilities,
    promptSettleMs: 0,
    ...extra,
  };
}

function writeCallsOf(calls: ReadonlyArray<{ method: string; params: unknown }>): string[] {
  return calls.filter((c) => WRITE_METHODS.has(c.method)).map((c) => c.method);
}

const SINGLE_LINE_DRAFT_SCREENS: Record<GuardedPromptHarnessId, string> = {
  claude: [
    "Claude Code v2.1",
    "",
    "────────────────────────────────────────────────────────────────────────",
    "❯ draft text",
    "────────────────────────────────────────────────────────────────────────",
    "  ? for shortcuts",
  ].join("\n"),
  codex: [
    "Codex CLI",
    "",
    "› draft text",
    "  ? for shortcuts · 95% context left",
  ].join("\n"),
  agy: [
    "Antigravity",
    "────────────────────────────────────────────────────────────────────────",
    "> draft text",
    "────────────────────────────────────────────────────────────────────────",
    "  ? for shortcuts",
  ].join("\n"),
};

function postPasteSlashScreen(harness: GuardedPromptHarnessId, cmd: string): string {
  switch (harness) {
    case "claude":
      return [
        "Claude Code v2.1",
        "",
        "────────────────────────────────────────────────────────────────────────",
        `❯ ${cmd}`,
        "────────────────────────────────────────────────────────────────────────",
        "  ? for shortcuts",
      ].join("\n");
    case "codex":
      return [
        "Codex CLI",
        "",
        `› ${cmd}`,
        "  ? for shortcuts · 95% context left",
      ].join("\n");
    case "agy":
      return [
        "Antigravity",
        "────────────────────────────────────────────────────────────────────────",
        `> ${cmd}`,
        "────────────────────────────────────────────────────────────────────────",
        "  ? for shortcuts",
      ].join("\n");
  }
}

describe("non-ANSI slash-input single-line draft guard (Option 2 / Bug A)", () => {
  describe("refuses single-line terminal drafts with rejected and zero bytes on !ansiScreenRead backends", () => {
    it.each(["claude", "codex", "agy"] as const)(
      "%s: rejects /compact, leading-whitespace /compact, /clear, and steer /custom with zero writes",
      async (harness) => {
        const { adapter } = ADAPTERS[harness];
        const target = makeTarget(harness, "hc:t1");
        const screen = SINGLE_LINE_DRAFT_SCREENS[harness];
        const expectedMsg = unverified("draft text", LABELS[harness]);

        for (const slashText of ["/compact", "  /compact", "/clear", "/zzqnotacommand"]) {
          const checkBackend = makeBackend({ harness, preScreen: screen });
          expect(
            await adapter.checkPromptInput!(target, slashText, makeCtx(checkBackend.request, HC_CAPABILITIES)),
          ).toEqual({ type: "rejected", message: expectedMsg, unverifiedDraft: true });
          expect(writeCallsOf(checkBackend.calls)).toEqual([]);

          const submitBackend = makeBackend({ harness, preScreen: screen });
          expect(
            await adapter.submitPrompt(target, slashText, makeCtx(submitBackend.request, HC_CAPABILITIES)),
          ).toEqual({ type: "rejected", message: expectedMsg, unverifiedDraft: true });
          expect(writeCallsOf(submitBackend.calls)).toEqual([]);
        }

        // Mid-turn steer with a slash input also refuses without writing.
        const steerBackend = makeBackend({ harness, preScreen: screen });
        expect(
          await adapter.submitPrompt(
            target,
            "/custom-skill",
            makeCtx(steerBackend.request, HC_CAPABILITIES, { delivery: "steer" }),
          ),
        ).toEqual({ type: "rejected", message: expectedMsg, unverifiedDraft: true });
        expect(writeCallsOf(steerBackend.calls)).toEqual([]);
      },
    );

    it.each([
      { harness: "claude" as const, scenario: "input-draft" },
      { harness: "codex" as const, scenario: "input-draft" },
      { harness: "agy" as const, scenario: "draft-ansi" },
    ])(
      "real ANSI-stripped draft fixture $harness/$scenario: refuses /compact with zero bytes written",
      async ({ harness, scenario }) => {
        const plain = loadPlainFixture(harness, scenario);
        const { adapter } = ADAPTERS[harness];
        const target = makeTarget(harness, "hc:t1");

        const checkBackend = makeBackend({ harness, preScreen: plain });
        const checkRes = await adapter.checkPromptInput!(
          target,
          "/compact",
          makeCtx(checkBackend.request, HC_CAPABILITIES),
        );
        expect(checkRes?.type).toBe("rejected");
        expect(checkRes?.message).toContain("may be an unsent draft or");
        expect(writeCallsOf(checkBackend.calls)).toEqual([]);

        const submitBackend = makeBackend({ harness, preScreen: plain });
        const submitRes = await adapter.submitPrompt(
          target,
          "/compact",
          makeCtx(submitBackend.request, HC_CAPABILITIES),
        );
        expect(submitRes.type).toBe("rejected");
        if (submitRes.type === "rejected") {
          expect(submitRes.message).toContain("may be an unsent draft or");
        }
        expect(writeCallsOf(submitBackend.calls)).toEqual([]);
      },
    );

    it("claude: post-reply grey suggestion without ANSI refuses /compact with zero writes (documented trade-off)", async () => {
      const suggestionScreen = [
        "  ● Done! All tests pass.",
        "",
        "────────────────────────────────────────────────────────────────────────",
        "❯ run the e2e suite and inspect the logs",
        "────────────────────────────────────────────────────────────────────────",
        "  ? for shortcuts",
      ].join("\n");
      const target = makeTarget("claude", "hc:t1");
      const backend = makeBackend({ harness: "claude", preScreen: suggestionScreen });

      const res = await claudeAdapter.submitPrompt(target, "/compact", makeCtx(backend.request, HC_CAPABILITIES));
      expect(res).toEqual({
        type: "rejected",
        unverifiedDraft: true,
        message:
          unverified("run the e2e suite and inspect the logs", LABELS.claude),
      });
      expect(writeCallsOf(backend.calls)).toEqual([]);
    });

    it("codex: framed-box single-line draft also refuses /compact with zero writes", async () => {
      const framedCodexDraft = [
        "Codex CLI",
        "────────────────────────────────────────────────────────────────────────",
        "› draft text",
        "────────────────────────────────────────────────────────────────────────",
        "  ? for shortcuts · 95% context left",
      ].join("\n");
      const target = makeTarget("codex", "hc:t1");
      const backend = makeBackend({ harness: "codex", preScreen: framedCodexDraft });

      const res = await codexAdapter.submitPrompt(target, "/compact", makeCtx(backend.request, HC_CAPABILITIES));
      expect(res).toEqual({
        type: "rejected",
        unverifiedDraft: true,
        message:
          unverified("draft text", LABELS.codex),
      });
      expect(writeCallsOf(backend.calls)).toEqual([]);
    });
  });

  describe("branches strictly on capabilities().ansiScreenRead (never on backend id)", () => {
    it("tmux-prefixed pane with ansiScreenRead: false refuses single-line draft + /compact with zero writes", async () => {
      const target = makeTarget("claude", "tmux:%9");
      const backend = makeBackend({
        harness: "claude",
        paneId: "tmux:%9",
        preScreen: SINGLE_LINE_DRAFT_SCREENS.claude,
      });

      const res = await claudeAdapter.submitPrompt(
        target,
        "/compact",
        makeCtx(backend.request, { ...TMUX_CAPABILITIES, ansiScreenRead: false }),
      );
      expect(res).toEqual({
        type: "rejected",
        unverifiedDraft: true,
        message:
          unverified("draft text", LABELS.claude),
      });
      expect(writeCallsOf(backend.calls)).toEqual([]);
    });

    it("hc-prefixed pane with ansiScreenRead: true allows dim ANSI suggestion + /compact", async () => {
      const dimSuggestionScreen = [
        "Claude Code v2.1",
        "",
        "\x1b[38;5;244m────────────────────────────────────────────────────────────────────────\x1b[39m",
        "\x1b[39m❯ \x1b[2mrun the e2e suite and inspect the logs\x1b[0m",
        "\x1b[38;5;244m────────────────────────────────────────────────────────────────────────\x1b[39m",
        "  ? for shortcuts",
      ].join("\n");
      const postScreen = postPasteSlashScreen("claude", "/compact");
      const target = makeTarget("claude", "hc:t1");
      const backend = makeBackend({
        harness: "claude",
        paneId: "hc:t1",
        preScreen: dimSuggestionScreen,
        postScreen,
      });

      const res = await claudeAdapter.submitPrompt(
        target,
        "/compact",
        makeCtx(backend.request, { ...HC_CAPABILITIES, ansiScreenRead: true }),
      );
      expect(res).toEqual({ type: "accepted" });
      expect(writeCallsOf(backend.calls)).toEqual(["pane.send_text", "pane.guarded_send_keys"]);
    });

    it("non-ANSI backend with guardedWrite: none still refuses single-line draft + /compact with zero writes", async () => {
      const target = makeTarget("agy", "hc:t1");
      const backend = makeBackend({
        harness: "agy",
        preScreen: SINGLE_LINE_DRAFT_SCREENS.agy,
      });

      const res = await agyAdapter.submitPrompt(
        target,
        "/compact",
        makeCtx(backend.request, { ...HC_CAPABILITIES, guardedWrite: "none" }),
      );
      expect(res).toEqual({
        type: "rejected",
        unverifiedDraft: true,
        message:
          unverified("draft text", LABELS.agy),
      });
      expect(writeCallsOf(backend.calls)).toEqual([]);
    });
  });

  describe("preserves static placeholders and plain (non-slash) prompts on !ansiScreenRead backends", () => {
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
      "real fixture $harness/$scenario (ANSI-stripped): known idle/static placeholder allows /compact via split-verify",
      async ({ harness, scenario }) => {
        const preScreen = loadPlainFixture(harness, scenario);
        const postScreen = postPasteSlashScreen(harness, "/compact");
        const { adapter } = ADAPTERS[harness];
        const target = makeTarget(harness, "hc:t1");

        const checkBackend = makeBackend({ harness, preScreen });
        expect(
          await adapter.checkPromptInput!(target, "/compact", makeCtx(checkBackend.request, HC_CAPABILITIES)),
        ).toBeNull();
        expect(writeCallsOf(checkBackend.calls)).toEqual([]);

        const submitBackend = makeBackend({ harness, preScreen, postScreen });
        expect(
          await adapter.submitPrompt(target, "/compact", makeCtx(submitBackend.request, HC_CAPABILITIES)),
        ).toEqual({ type: "accepted" });
        expect(writeCallsOf(submitBackend.calls)).toEqual(["pane.send_text", "pane.guarded_send_keys"]);
        const guardedCall = submitBackend.calls.find((c) => c.method === "pane.guarded_send_keys");
        expect((guardedCall?.params as { expected_screen_hash?: string } | undefined)?.expected_screen_hash).toBe(
          hashGuardedScreen(postScreen),
        );
      },
    );

    it.each([
      "Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
      "Plan mode: research & plan only (shift+tab to cycle)",
      "Accept-edits mode: file edits auto-approved (shift+tab to cycle)",
    ])("agy: known permission-mode static placeholder allows /compact (%s)", async (placeholder) => {
      const preScreen = [
        "Antigravity",
        "────────────────────────────────────────────────────────────────────────",
        `> ${placeholder}`,
        "────────────────────────────────────────────────────────────────────────",
        "  ? for shortcuts",
      ].join("\n");
      const postScreen = postPasteSlashScreen("agy", "/compact");
      const target = makeTarget("agy", "hc:t1");
      const backend = makeBackend({ harness: "agy", preScreen, postScreen });

      expect(await agyAdapter.submitPrompt(target, "/compact", makeCtx(backend.request, HC_CAPABILITIES))).toEqual({
        type: "accepted",
      });
      expect(writeCallsOf(backend.calls)).toEqual(["pane.send_text", "pane.guarded_send_keys"]);
    });

    it.each(["claude", "codex", "agy"] as const)(
      "%s: plain (non-slash) prompt with unrecognised single-line text STILL sends via agent.prompt",
      async (harness) => {
        const { adapter } = ADAPTERS[harness];
        const target = makeTarget(harness, "hc:t1");
        const screen = SINGLE_LINE_DRAFT_SCREENS[harness];

        const checkBackend = makeBackend({ harness, preScreen: screen });
        expect(
          await adapter.checkPromptInput!(
            target,
            "Reply with the single word OK.",
            makeCtx(checkBackend.request, HC_CAPABILITIES),
          ),
        ).toBeNull();
        expect(writeCallsOf(checkBackend.calls)).toEqual([]);

        const submitBackend = makeBackend({ harness, preScreen: screen });
        expect(
          await adapter.submitPrompt(
            target,
            "Reply with the single word OK.",
            makeCtx(submitBackend.request, HC_CAPABILITIES),
          ),
        ).toEqual({ type: "accepted" });
        expect(writeCallsOf(submitBackend.calls)).toEqual(["agent.prompt"]);
      },
    );
  });

  describe("sibling check: Pi degraded fallback on !ansiScreenRead protects single-line drafts", () => {
    it("refuses /compact on a single-line Pi editor draft with zero writes, and allows clean pi/idle fixture", async () => {
      const piDraftScreen = [
        "Pi v1.10",
        "────────────────────────────────────────────────────────────────────────",
        "draft text",
        "────────────────────────────────────────────────────────────────────────",
        "/work",
      ].join("\n");
      const target = makeTarget("pi", "hc:t1", "backend:4242:start");

      const draftBackend = makeBackend({ harness: "pi", preScreen: piDraftScreen });
      const draftRes = await piAdapter.submitPrompt(
        target,
        "/compact",
        makeCtx(draftBackend.request, HC_CAPABILITIES),
      );
      expect(draftRes.type).toBe("rejected");
      if (draftRes.type === "rejected") {
        expect(draftRes.message).toContain("unsent draft");
      }
      expect(writeCallsOf(draftBackend.calls)).toEqual([]);

      const idleBackend = makeBackend({ harness: "pi", preScreen: loadPlainFixture("pi", "idle") });
      const idleRes = await piAdapter.submitPrompt(
        target,
        "/compact",
        makeCtx(idleBackend.request, HC_CAPABILITIES),
      );
      expect(idleRes).toEqual({ type: "accepted" });
      expect(writeCallsOf(idleBackend.calls)).toEqual(["agent.prompt"]);
    });
  });

  describe("end-to-end MuxHarnessSession delivery for local/session slash commands on !ansiScreenRead", () => {
    it("emits not_written with zero writes when sending /compact or /clear over a single-line draft", async () => {
      const paneId = "hc:t1";
      const transcript = new FakeTranscript();
      transcript.set([{ id: "a0", kind: "assistant", text: "Ready" }]);
      const base = makeFakeAdapter(transcript);
      const tuiPrompt = createTuiPromptSupport({
        harness: "claude",
        label: "Claude Code",
        nativeKind: base.id,
      });
      const adapter: HarnessAdapter = {
        ...base,
        ...tuiPrompt,
        classifySlashInput: claudeAdapter.classifySlashInput,
        inProcessResetCommand: claudeAdapter.inProcessResetCommand,
      };
      const agent = makeAgentInfo("claude", paneId);
      const fakeAgent: AgentInfo = { ...agent, agent: base.id, display_agent: base.id };
      const screen = SINGLE_LINE_DRAFT_SCREENS.claude;
      const calls: Array<{ method: string; params: unknown }> = [];
      const events: ProviderEvent[] = [];

      const request = mockBackendRequest(async (method, params) => {
        calls.push({ method, params });
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: paneId, text: screen } };
        }
        if (method === "agent.list") {
          return { type: "agent_list", agents: [fakeAgent] };
        }
        if (method === "agent.get") {
          return { type: "agent_info", agent: fakeAgent };
        }
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: paneId,
              foreground_process_group_id: 4242,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 4242, name: base.id }],
            },
          };
        }
        throw new Error(`unexpected write method: ${method}`);
      });

      const baseConfig: ProviderSessionConfig = {
        cwd: "/work",
        env: { PASEO_AGENT_ID: "agent-slash-draft" },
        mcpServers: {},
        settings: {},
        persist: true,
      };
      const session = new MuxHarnessSession("sess-slash-draft", bindingOf(fakeAgent, adapter), {
        adapter,
        request,
        capabilities: () => HC_CAPABILITIES,
        listAgents: async () => [fakeAgent],
        subscribe: async () => ({
          async *[Symbol.asyncIterator]() {},
          close: () => {},
        }),
        emit: (ev) => events.push(ev),
        promptSettleMs: 0,
      });
      await session.open(baseConfig, "skip");
      try {
        for (const [id, cmd] of [
          ["m-compact", "/compact"],
          ["m-clear", "/clear"],
        ] as const) {
          await session.prompt({
            clientMessageId: id,
            delivery: "auto",
            input: { type: "message", content: [{ type: "text", text: cmd }] },
          });
          const res = events.find(
            (e): e is Extract<ProviderEvent, { type: "session.prompt_result" }> =>
              e.type === "session.prompt_result" && e.clientMessageId === id,
          );
          expect(res?.result).toEqual({
            type: "failed",
            error: {
              code: "not_written",
              message:
                unverified("draft text", LABELS.claude),
            },
          });
        }
        expect(writeCallsOf(calls)).toEqual([]);
      } finally {
        await session.close();
      }
    });
  });
});
