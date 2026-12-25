import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { detectScreenBlockedPrompt, isInteractiveModelPickerScreen } from "../server/backend/screen-blocked.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { parseCodexScreenConfig } from "../server/harness/codex/configure.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { hasApprovalDialogOnScreen } from "../server/harness/tui-approval-dialog.js";
import type { HarnessAdapter, HarnessModel } from "../server/harness/types.js";
import { classifyTmuxScreenStatus } from "../server/tmux/detect.js";
import { mockBackendRequest } from "./fake-backend.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tui");

async function readFixture(relPath: string): Promise<string> {
  return readFile(path.join(FIXTURES_DIR, relPath), "utf8");
}

const SAMPLE_CODEX_MODELS: readonly HarnessModel[] = [
  {
    id: "gpt-6.3-astra",
    label: "GPT-6.3-Astra",
    thinkingLevels: ["low", "medium", "high"],
    defaultThinkingLevel: "low",
  },
];

describe("Claude & Codex /model panel classification (#500)", () => {
  it("classifies real captured Claude 2.1.352 /model (120x40 & 80x24) as idle panel, never blocked or working", async () => {
    for (const file of ["claude/slash-model.screen.txt", "claude/slash-model-narrow80.screen.txt"]) {
      const raw = await readFixture(file);
      const plain = stripAnsi(raw);

      expect(isInteractiveModelPickerScreen("claude", plain), file).toBe(true);
      expect(detectScreenBlockedPrompt("claude", plain), file).toBeNull();
      expect(classifyTmuxScreenStatus("claude", raw), file).toEqual({ status: "idle", rule: "idle_default" });
      expect(classifyTmuxScreenStatus("claude", raw, { changedSinceLastSample: true }), `${file} changed`).toEqual({
        status: "idle",
        rule: "idle_default",
      });
      expect(hasApprovalDialogOnScreen(plain), file).toBe(false);
      expect(claudeAdapter.detectTerminalPanelMarker!(raw), `${file} marker raw`).toBe(true);
      expect(claudeAdapter.detectTerminalPanelMarker!(plain), `${file} marker plain`).toBe(true);
    }
  });

  it("classifies real captured Codex 0.179.0 /model (Step 1 120x40 & 80x24, Step 2 reasoning level, and Step 3 advanced reasoning) and 0.180.0 /permissions as idle panel", async () => {
    const codexFixtures = [
      "codex/slash-model.screen.txt",
      "codex/slash-model-narrow80.screen.txt",
      "codex/slash-model-effort.screen.txt",
      // `/permissions` (#589): on tmux the open menu used to count as an approval.
      "codex/slash-permissions-switch-120x40.03-after-open.screen.txt",
      "codex/slash-permissions-switch-80x24.10-after-down-2.screen.txt",
    ];
    for (const file of codexFixtures) {
      const raw = await readFixture(file);
      const plain = stripAnsi(raw);

      expect(isInteractiveModelPickerScreen("codex", plain), file).toBe(true);
      expect(detectScreenBlockedPrompt("codex", plain), file).toBeNull();
      expect(classifyTmuxScreenStatus("codex", raw), file).toEqual({ status: "idle", rule: "idle_default" });
      expect(classifyTmuxScreenStatus("codex", raw, { changedSinceLastSample: true }), `${file} changed`).toEqual({
        status: "idle",
        rule: "idle_default",
      });
      expect(hasApprovalDialogOnScreen(plain), file).toBe(false);
      expect(codexAdapter.detectTerminalPanelMarker!(raw), `${file} marker raw`).toBe(true);
      expect(codexAdapter.detectTerminalPanelMarker!(plain), `${file} marker plain`).toBe(true);
      // `codex/configure.ts` invariant: `/model` screens must never parse as an idle status footer.
      expect(parseCodexScreenConfig(raw, SAMPLE_CODEX_MODELS), `${file} parseCodexScreenConfig`).toBeNull();
    }

    // Step 3 (`Advanced Reasoning`, reachable via `6. More reasoning…` in Codex 0.179.0).
    const codexAdvancedReasoning = [
      "  Advanced Reasoning",
      "  ⚠ Consumes usage limits faster",
      "",
      "› 1. Max    For difficult problems when quality matters more than speed · higher usage",
      "  2. Ultra  For demanding work using multiple agents · highest usage",
      "",
      "  enter default · s session · esc back",
    ].join("\n");
    expect(isInteractiveModelPickerScreen("codex", codexAdvancedReasoning)).toBe(true);
    expect(detectScreenBlockedPrompt("codex", codexAdvancedReasoning)).toBeNull();
    expect(classifyTmuxScreenStatus("codex", codexAdvancedReasoning)).toEqual({
      status: "idle",
      rule: "idle_default",
    });
    expect(codexAdapter.detectTerminalPanelMarker!(codexAdvancedReasoning)).toBe(true);
    expect(parseCodexScreenConfig(codexAdvancedReasoning, SAMPLE_CODEX_MODELS)).toBeNull();

    // Non-regression: idle Codex screen still parses footer config normally.
    const codexIdleFooter = [
      "─".repeat(80),
      "› Ask Codex to do anything",
      "─".repeat(80),
      "  GPT-6.3-Astra default · /tmp/pmx-workspace",
      "  ← for agents · ? for shortcuts",
    ].join("\n");
    expect(codexAdapter.detectTerminalPanelMarker!(codexIdleFooter)).toBe(false);
    expect(parseCodexScreenConfig(codexIdleFooter, SAMPLE_CODEX_MODELS)).toEqual({
      model: "gpt-6.3-astra",
      thinkingLevel: "low",
    });
  });

  it("refuses prompt sends with zero writes and terminal_panel_open on Claude and Codex /model screens across tmux, Rex, and herdr-core capabilities", async () => {
    const cases: Array<{ adapter: HarnessAdapter; file: string }> = [
      { adapter: claudeAdapter, file: "claude/slash-model.screen.txt" },
      { adapter: claudeAdapter, file: "claude/slash-model-narrow80.screen.txt" },
      { adapter: codexAdapter, file: "codex/slash-model.screen.txt" },
      { adapter: codexAdapter, file: "codex/slash-model-narrow80.screen.txt" },
      { adapter: codexAdapter, file: "codex/slash-model-effort.screen.txt" },
    ];
    const backends = [
      { name: "tmux", ansiScreenRead: true, guardedWrite: "best-effort" as const, requireRecognisedInputBox: false },
      { name: "rex", ansiScreenRead: true, guardedWrite: "best-effort" as const, requireRecognisedInputBox: false },
      { name: "herdr-core", ansiScreenRead: false, guardedWrite: "best-effort" as const, requireRecognisedInputBox: true },
    ];

    for (const { adapter, file } of cases) {
      const screen = await readFixture(file);
      for (const backend of backends) {
        const calls: string[] = [];
        const ac = new AbortController();
        const ctx = {
          request: mockBackendRequest(async (method) => {
            calls.push(method);
            if (method === "pane.read") {
              return { type: "pane_read", read: { pane_id: "p1", text: backend.ansiScreenRead ? screen : stripAnsi(screen) } };
            }
            throw new Error(`Unexpected write/backend call ${method}`);
          }),
          signal: ac.signal,
          capabilities: () => ({
            closePane: true,
            processIdentity: { local: true, remote: false },
            guardedWrite: backend.guardedWrite,
            terminalAttach: backend.name !== "rex",
            ansiScreenRead: backend.ansiScreenRead,
            nativeInterrupt: backend.name === "herdr-core",
            liveSessionRef: backend.name === "herdr-core",
            requireRecognisedInputBox: backend.requireRecognisedInputBox,
          }),
        };
        const target = { pid: 100, ref: null, instanceId: "inst-1", paneId: "p1", terminalId: "p1" };

        const preCheck = await adapter.checkPromptInput!(target, "hello from paseo", ctx);
        expect(preCheck, `${file} (${backend.name}) checkPromptInput`).toMatchObject({
          type: "rejected",
          reason: "terminal_panel_open",
        });

        const delivery = await adapter.submitPrompt(target, "hello from paseo", ctx);
        expect(delivery, `${file} (${backend.name}) submitPrompt`).toMatchObject({
          type: "rejected",
          reason: "terminal_panel_open",
        });

        // Strictly zero write calls (only `pane.read`).
        expect(calls.every((m) => m === "pane.read"), `${file} (${backend.name}) calls=${calls.join(",")}`).toBe(true);
      }
    }
  });

  it("safety invariant: never weakens real approval, workspace-trust, AskUserQuestion, or adversarial hybrid screens", async () => {
    const mustStayBlocked: Array<{ kind: "claude" | "codex"; adapter: HarnessAdapter; file: string }> = [
      { kind: "claude", adapter: claudeAdapter, file: "claude/approval-bash.screen.txt" },
      { kind: "claude", adapter: claudeAdapter, file: "claude/approval-write.screen.txt" },
      { kind: "claude", adapter: claudeAdapter, file: "claude/approval-bash-cutoff.screen.txt" },
      { kind: "claude", adapter: claudeAdapter, file: "claude/trust-prompt.screen.txt" },
      { kind: "claude", adapter: claudeAdapter, file: "claude/trust-prompt-v2.1.332.screen.txt" },
      { kind: "claude", adapter: claudeAdapter, file: "claude/question-single-select.screen.txt" },
      { kind: "claude", adapter: claudeAdapter, file: "claude/question-overflow.screen.txt" },
      { kind: "claude", adapter: claudeAdapter, file: "claude/question-multi-question.screen.txt" },
      { kind: "claude", adapter: claudeAdapter, file: "claude/question-multi-select.screen.txt" },
      { kind: "codex", adapter: codexAdapter, file: "codex/approval-command.screen.txt" },
      { kind: "codex", adapter: codexAdapter, file: "codex/trust-prompt.screen.txt" },
    ];
    for (const { kind, adapter, file } of mustStayBlocked) {
      const raw = await readFixture(file);
      const plain = stripAnsi(raw);
      expect(isInteractiveModelPickerScreen(kind, plain), `${file} model picker`).toBe(false);
      expect(detectScreenBlockedPrompt(kind, plain), `${file} blocked`).not.toBeNull();
      expect(classifyTmuxScreenStatus(kind, raw).status, `${file} tmux`).toBe("blocked");
      expect(adapter.detectTerminalPanelMarker!(raw), `${file} panel marker`).toBe(false);
    }

    // Adversarial hybrid 1: approval wording paired with `/model` footer must NEVER be treated as a model picker.
    const claudeHybrid = [
      "▔".repeat(80),
      "  Select model",
      "  Do you want to proceed?",
      "  ❯ 1. Yes",
      "    2. No",
      "  ↑/↓ to navigate · s to use this session only · enter to save · esc to cancel",
    ].join("\n");
    expect(isInteractiveModelPickerScreen("claude", claudeHybrid)).toBe(false);
    expect(detectScreenBlockedPrompt("claude", claudeHybrid)).toBe("blocked_prompt");
    expect(classifyTmuxScreenStatus("claude", claudeHybrid).status).toBe("blocked");

    // Approval question with a panel-like navigation footer (`enter to select · esc to cancel`) stays excluded from panels.
    const claudeApprovalNavFooter = [
      "▔".repeat(80),
      "  Select model",
      "  Do you want to proceed?",
      "  ❯ 1. Yes",
      "    2. No",
      "  ↑/↓ to navigate · enter to select · esc to cancel",
    ].join("\n");
    expect(isInteractiveModelPickerScreen("claude", claudeApprovalNavFooter)).toBe(false);
    expect(detectScreenBlockedPrompt("claude", claudeApprovalNavFooter)).toBe("blocked_prompt");
    expect(claudeAdapter.detectTerminalPanelMarker!(claudeApprovalNavFooter)).toBe(false);

    const codexHybrid = [
      "  Select Model and Effort",
      "  Would you like to run the following command?",
      "  $ rm -rf /tmp/demo",
      "› 1. Yes, proceed (y)",
      "  2. No, and tell Codex what to do differently (esc)",
      "  enter select · esc back",
    ].join("\n");
    expect(isInteractiveModelPickerScreen("codex", codexHybrid)).toBe(false);
    expect(detectScreenBlockedPrompt("codex", codexHybrid)).toBe("blocked_prompt");
    expect(codexAdapter.detectTerminalPanelMarker!(codexHybrid)).toBe(false);

    // Adversarial hybrid 2: quoted `/model` text in scrollback ABOVE an unknown future approval menu must stay blocked.
    const quotedModelAboveUnknownApproval = [
      "  Select Model and Effort",
      "  enter select · esc back",
      "",
      "  Confirm destructive action",
      "› 1. Approve action",
      "  2. Reject action",
      "  esc to cancel",
    ].join("\n");
    expect(isInteractiveModelPickerScreen("codex", quotedModelAboveUnknownApproval)).toBe(false);
    expect(detectScreenBlockedPrompt("codex", quotedModelAboveUnknownApproval)).toBe("selection_menu");
    expect(classifyTmuxScreenStatus("codex", quotedModelAboveUnknownApproval).status).toBe("blocked");
  });

  it("negative cases: conversation text, command output, and user drafts quoting /model strings are never panels", () => {
    // 1. Codex conversation output quoting `Select Model and Effort` + footer above an idle composer.
    const codexProseAboveComposer = [
      "• Ran command: cat notes.txt",
      "  Select Model and Effort",
      "  › 1. GPT-6.3-Astra",
      "    2. GPT-6.2-Sol",
      "  enter select · esc back",
      "  Select Reasoning Level for GPT-6.3-Astra",
      "  enter default · s session · esc back",
      "─".repeat(80),
      "› Ask Codex to do anything",
      "─".repeat(80),
      "  GPT-6.3-Astra default · /tmp/pmx-workspace",
      "  ← for agents · ? for shortcuts",
    ].join("\n");
    expect(isInteractiveModelPickerScreen("codex", codexProseAboveComposer)).toBe(false);
    expect(codexAdapter.detectTerminalPanelMarker!(codexProseAboveComposer)).toBe(false);

    // 2. Codex user draft quoting `/model` text inside the composer box.
    const codexDraftQuotingModel = [
      "─".repeat(80),
      "› Why did Select Model and Effort show:",
      "  enter select · esc back",
      "  enter default · s session · esc back",
      "─".repeat(80),
      "  GPT-6.3-Astra default · /tmp/pmx-workspace",
    ].join("\n");
    expect(isInteractiveModelPickerScreen("codex", codexDraftQuotingModel)).toBe(false);
    expect(codexAdapter.detectTerminalPanelMarker!(codexDraftQuotingModel)).toBe(false);

    // 3. Claude conversation output & draft quoting `/model` text above/inside composer.
    const claudeDraftQuotingModel = [
      "● Output from docs:",
      "  Select model",
      "  ↑/↓ to navigate · s to use this session only · enter to save · esc to cancel",
      "─".repeat(80),
      "❯ Check why Select model footer says:",
      "  ↑/↓ to navigate · s to use this session only · enter to save · esc to cancel",
      "─".repeat(80),
      "  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents",
    ].join("\n");
    expect(isInteractiveModelPickerScreen("claude", claudeDraftQuotingModel)).toBe(false);
    expect(claudeAdapter.detectTerminalPanelMarker!(claudeDraftQuotingModel)).toBe(false);
  });

  it("sibling checks: agy and pi /model panels stay idle panels and Codex /new worktree picker stays unchanged", async () => {
    const agyModel = await readFixture("agy/slash-model-1.5s.screen.txt");
    expect(classifyTmuxScreenStatus("agy", agyModel).status).toBe("idle");
    expect(agyAdapter.detectTerminalPanelMarker!(agyModel)).toBe(true);

    const piModel = await readFixture("pi/slash-model-1.5s.screen.txt");
    expect(classifyTmuxScreenStatus("pi", piModel).status).toBe("idle");
    expect(piAdapter.detectTerminalPanelMarker!(piModel)).toBe(true);

    const codexNewPicker = await readFixture("codex/slash-new-1.5s.screen.txt");
    expect(isInteractiveModelPickerScreen("codex", stripAnsi(codexNewPicker))).toBe(false);
    expect(codexAdapter.detectTerminalPanelMarker!(codexNewPicker)).toBe(true);
  });
});
