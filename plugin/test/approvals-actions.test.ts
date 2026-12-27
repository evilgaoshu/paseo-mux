import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderEventSchema, type ProviderEvent, type ProviderPermissionRequest, type ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import {
  MAX_APPROVAL_DESCRIPTION_CHARS,
  MAX_OPTION_ACTION_LABEL_CHARS,
  PERSISTENT_OPTION_WARNING,
  SESSION_OPTION_NOTE,
  buildOptionActionId,
  buildToolActionsAndMap,
  collectActionableNonOnceOptions,
} from "../server/approvals-actions.js";
import { buildPermissionRequest, parsePermissionDecision } from "../server/approvals-cards.js";
import { hashGuardedScreen, isGuardedScreenHashMode } from "../server/backend/guarded-write.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import type { ApprovalHarnessId } from "../server/harness/approval-options.js";
import { computeAllowScope, parseDialog } from "../server/harness/tui-approval-dialog.js";
import { createTuiApprovalSupport } from "../server/harness/tui-approvals.js";
import type { PendingApproval } from "../server/harness/types.js";
import { observability } from "../server/observability.js";
import { MuxHarnessSession } from "../server/session.js";
import {
  DECISION_ROW_KIND,
  describeDecisionOption,
  type ApprovalOptionDescriptor,
  type DecisionRowData,
} from "../shared/decision.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, makeFakeAdapter } from "./fake-harness.js";
import { loadStaticTuiFixture } from "./support/tui-replay.js";

const AT = "2026-12-18T00:00:00.000Z";
const SESSION_CONFIG: ProviderSessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
const sessions: MuxHarnessSession[] = [];

afterEach(() => {
  while (sessions.length) sessions.pop()?.close();
  observability.reset();
});

function makeScreenApproval(overrides: Partial<PendingApproval> = {}): PendingApproval {
  const options: ApprovalOptionDescriptor[] = [
    { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: true, readOnly: false },
    { index: 2, scope: "session", label: "Yes, allow this command for this session", keySequence: ["2"], highlighted: false, readOnly: true },
    { index: 3, scope: "persistent", label: "Yes, and always allow this command", keySequence: ["3"], highlighted: false, readOnly: true },
    { index: 4, scope: "deny", label: "No", keySequence: ["4"], highlighted: false, readOnly: false },
  ];
  return {
    id: "tui-approval:1:abcdef01",
    kind: "tool",
    toolName: "Shell",
    title: "Shell: Do you want to proceed?",
    reason: "Bash command\n  touch demo.txt\nDo you want to proceed?",
    allowScope: "once",
    transport: "screen",
    options,
    optionsKey: "opts-key-1",
    optionsNavigable: true,
    createdAt: AT,
    ...overrides,
  };
}

function approvalFromFixture(harness: ApprovalHarnessId, name: string, label: string, id = `tui-approval:1:${name}`): PendingApproval {
  const screen = loadStaticTuiFixture(harness, name).screen;
  const dialog = parseDialog(screen, label, harness);
  return {
    id,
    kind: "tool",
    toolName: label,
    title: dialog.title,
    reason: dialog.contextPreview,
    allowScope: dialog.truncated ? "none" : dialog.options.some((o) => o.workspaceTrust) ? "trust" : "once",
    transport: "screen",
    options: dialog.options,
    optionsKey: dialog.optionsKey ?? undefined,
    optionsNavigable: dialog.optionsNavigable === true,
    ...(dialog.truncated ? { truncated: true, truncationReason: dialog.truncationReason } : {}),
    createdAt: AT,
  };
}

function permissions(events: ProviderEvent[]): ProviderPermissionRequest[] {
  return events.flatMap((event) => (event.type === "session.permission" ? [event.request] : []));
}

function rows(events: ProviderEvent[]): Array<{ id: string; data: DecisionRowData }> {
  return events.flatMap((event) =>
    event.type === "timeline.item" && event.item.type === "plugin" && event.item.kind === DECISION_ROW_KIND
      ? [{ id: event.item.id, data: event.item.data as unknown as DecisionRowData }]
      : [],
  );
}

describe("approvals-actions & multi-option screen approval cards", () => {
  it("builds primary Allow once, secondary buttons labelled with the CLI's verbatim text, Danger Deny, warning preface, and keeps scope:null and mode changes read-only", () => {
    const options: ApprovalOptionDescriptor[] = [
      { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: true, readOnly: false },
      { index: 2, scope: "session", label: "Yes, allow edits to `src/index.ts` during this session", keySequence: ["2"], highlighted: false, readOnly: true },
      { index: 3, scope: "persistent", label: "Yes, and always allow editing files in /work", keySequence: ["3"], highlighted: false, readOnly: true },
      { index: 4, scope: null, label: "Custom policy hook", keySequence: null, highlighted: false, readOnly: true },
      { index: 5, scope: "deny", label: "No", keySequence: ["5"], highlighted: false, readOnly: false },
      { index: 6, scope: "persistent", label: "Yes, and switch to auto mode", keySequence: ["6"], highlighted: false, readOnly: true, modeChange: true },
    ];
    const entry = makeScreenApproval({ options });
    const built = buildPermissionRequest(entry, { canAttachTerminal: true });
    const expectedSessionId = buildOptionActionId(entry.id, { index: 2, scope: "session", label: options[1]!.label });
    const expectedPersistentId = buildOptionActionId(entry.id, { index: 3, scope: "persistent", label: options[2]!.label });

    expect(built.request.actions).toEqual([
      { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
      { id: expectedSessionId, label: "Yes, allow edits to `src/index.ts` during this session", behavior: "allow", variant: "secondary" },
      { id: expectedPersistentId, label: "Yes, and always allow editing files in /work", behavior: "allow", variant: "secondary" },
      { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
    ]);
    expect(built.actionMap.size).toBe(2);
    expect(built.actionMap.get(expectedSessionId)).toEqual({
      index: 2,
      label: "Yes, allow edits to `src/index.ts` during this session",
      scope: "session",
    });
    expect(built.actionMap.get(expectedPersistentId)).toEqual({
      index: 3,
      label: "Yes, and always allow editing files in /work",
      scope: "persistent",
    });
    expect(Object.isFrozen(built.actionMap.get(expectedPersistentId))).toBe(true);

    // Description preface warns about persistent options on one compact line and lists only unrepresented terminal-only options.
    expect(built.request.description).toBeDefined();
    expect(built.request.description!.startsWith(`${PERSISTENT_OPTION_WARNING} · via screen`)).toBe(true);
    expect(built.request.description).toContain("Terminal only:");
    expect(built.request.description).not.toContain("Options on terminal:");
    expect(built.request.description).not.toContain("Options on terminal (read-only):");
    expect(built.request.description).not.toContain("▸ 1. Yes [Allow once]");
    expect(built.request.description).toContain("  4. Custom policy hook [Read-only]");
    expect(built.request.description).toContain("  6. Yes, and switch to auto mode [Mode change]");

    // Metadata reflects readOnly=false for actionable options and readOnly=true for scope:null.
    const metaOptions = (built.request.metadata as { mux: { options: Array<{ index: number; readOnly: boolean }> } }).mux.options;
    expect(metaOptions.map((o) => [o.index, o.readOnly])).toEqual([
      [1, false],
      [2, false],
      [3, false],
      [4, true],
      [5, false],
      [6, true],
    ]);
    expect(metaOptions.find((o) => o.index === 6)).toMatchObject({ modeChange: true, readOnly: true });
  });

  it("uses SESSION_OPTION_NOTE (not persistent warning), keeps distinct CLI labels verbatim, and adds the terminal number only to identical labels", () => {
    const options: ApprovalOptionDescriptor[] = [
      { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: true, readOnly: false },
      { index: 2, scope: "session", label: "Yes, allow this command for this session", keySequence: ["2"], highlighted: false, readOnly: true },
      { index: 3, scope: "session", label: "Yes, allow `npm test` for this session", keySequence: ["3"], highlighted: false, readOnly: true },
      { index: 4, scope: "session", label: "Yes, allow all commands for this session", keySequence: ["4"], highlighted: false, readOnly: true },
      { index: 5, scope: "deny", label: "No", keySequence: ["5"], highlighted: false, readOnly: false },
    ];
    const entry = makeScreenApproval({ options });
    const built = buildPermissionRequest(entry, { canAttachTerminal: true });

    // "all commands" is a mode-wide grant even without a `modeChange` flag: read-only, no button.
    expect(built.request.actions).toEqual([
      { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
      { id: buildOptionActionId(entry.id, { index: 2, scope: "session", label: options[1]!.label }), label: options[1]!.label, behavior: "allow", variant: "secondary" },
      { id: buildOptionActionId(entry.id, { index: 3, scope: "session", label: options[2]!.label }), label: options[2]!.label, behavior: "allow", variant: "secondary" },
      { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
    ]);
    expect(built.request.description!.startsWith(`${SESSION_OPTION_NOTE} · via screen`)).toBe(true);
    expect(built.request.description).not.toContain(PERSISTENT_OPTION_WARNING);
    expect(built.request.description).toContain("Terminal only:");
    expect(built.request.description).toContain("  4. Yes, allow all commands for this session [Session]");

    // Two options with the same CLI text keep it verbatim and are told apart by their terminal number.
    const same = "Yes, allow this command for this session";
    const dupEntry = makeScreenApproval({
      options: [options[0]!, { ...options[1]!, label: same }, { ...options[2]!, label: same }, { ...options[4]!, index: 4, keySequence: ["4"] }],
    });
    const dup = buildPermissionRequest(dupEntry, { canAttachTerminal: true });
    expect(dup.request.actions!.map((a) => a.label)).toEqual(["Allow once", `${same} (#2)`, `${same} (#3)`, "Deny"]);

    // The budget applies to the label as shown: a duplicate that fits alone but not with " (#N)" gets no button.
    const nearBudget = `Yes, allow \`${"x".repeat(MAX_OPTION_ACTION_LABEL_CHARS - 30)}\` for this session`;
    expect(nearBudget).toHaveLength(MAX_OPTION_ACTION_LABEL_CHARS);
    const nearEntry = makeScreenApproval({
      options: [options[0]!, { ...options[1]!, label: nearBudget }, { ...options[2]!, label: nearBudget }, { ...options[4]!, index: 4, keySequence: ["4"] }],
    });
    const near = buildPermissionRequest(nearEntry, { canAttachTerminal: true });
    expect(near.request.actions!.map((a) => a.label)).toEqual(["Allow once", "Deny"]);
    expect(near.actionMap.size).toBe(0);
  });

  it("refuses a button whose verbatim CLI text exceeds the label budget instead of shortening it", () => {
    const fits = `Yes, and always allow access to /${"a".repeat(MAX_OPTION_ACTION_LABEL_CHARS - 33)}`;
    const tooLong = `Yes, and always allow access to /${"b".repeat(MAX_OPTION_ACTION_LABEL_CHARS - 32)}`;
    expect(fits).toHaveLength(MAX_OPTION_ACTION_LABEL_CHARS);
    expect(tooLong).toHaveLength(MAX_OPTION_ACTION_LABEL_CHARS + 1);
    const entry = makeScreenApproval({
      reason: "Bash command\n  ls\nDo you want to proceed?",
      options: [
        { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: true, readOnly: false },
        { index: 2, scope: "persistent", label: fits, keySequence: ["2"], highlighted: false, readOnly: true },
        { index: 3, scope: "persistent", label: tooLong, keySequence: ["3"], highlighted: false, readOnly: true },
        { index: 4, scope: "deny", label: "No", keySequence: ["4"], highlighted: false, readOnly: false },
      ],
    });
    const built = buildPermissionRequest(entry, { canAttachTerminal: true });
    expect(built.request.actions!.map((a) => a.label)).toEqual(["Allow once", fits, "Deny"]);
    expect([...built.actionMap.values()].map((t) => t.index)).toEqual([2]);
    // No shortened variant of the long option is ever offered; it stays listed under Terminal only.
    expect(built.request.actions!.some((a) => a.label.startsWith("Yes, and always allow access to /bbb"))).toBe(false);
    expect(built.request.description).toContain("Terminal only:");
    expect(built.request.description).toContain("[Persistent]");
    expect(collectActionableNonOnceOptions(entry, "once").map((o) => o.index)).toEqual([2]);
  });

  it("claude/approval-bash: per-path option #2 is a button with its own CLI text, auto-mode #3 stays read-only (forced id refused); codex verbatim 87-char label; claude/approval-write accept-edits stays read-only", () => {
    const bashEntry = approvalFromFixture("claude", "approval-bash", "Claude Code");
    const bashCard = buildPermissionRequest(bashEntry, { canAttachTerminal: true });
    const opt2Label = "Yes, and always allow access to /tmp/pmx-workspace from this project";
    const opt3Label = "Yes, and switch to auto mode · auto mode handles these prompts for you";
    expect(bashCard.request.actions).toEqual([
      { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
      { id: buildOptionActionId(bashEntry.id, { index: 2, scope: "persistent", label: opt2Label }), label: opt2Label, behavior: "allow", variant: "secondary" },
      { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
    ]);
    expect([...bashCard.actionMap.values()]).toEqual([{ index: 2, label: opt2Label, scope: "persistent" }]);
    const opt2ActionId = bashCard.request.actions![1]!.id;
    expect(opt2ActionId).toMatch(/^allow-opt:2:persistent:[0-9a-f]{8}$/);

    // #3 is shown under Terminal only so the user knows it exists and can pick it in the terminal,
    // without repeating #1/#2/#4 that already appear on the action buttons.
    expect(bashCard.request.description).not.toContain(`  2. ${opt2Label}`);
    expect(bashCard.request.description).toContain("Terminal only:");
    expect(bashCard.request.description).toContain(`  3. ${opt3Label} [Mode change]`);
    const metaOptions = (bashCard.request.metadata as { mux: { options: Array<{ index: number; readOnly: boolean; modeChange?: boolean }> } }).mux.options;
    expect(metaOptions.find((o) => o.index === 3)).toMatchObject({ readOnly: true, modeChange: true });

    // A forced action id for #3 (built exactly like a real one) is not on the card and fails closed.
    const bashView = { native: bashEntry, request: bashCard.request, headers: [], actionMap: bashCard.actionMap };
    const forced3 = buildOptionActionId(bashEntry.id, { index: 3, scope: "persistent", label: opt3Label });
    expect(parsePermissionDecision(bashView, { behavior: "allow", selectedActionId: forced3 })).toHaveProperty("invalid");
    expect(parsePermissionDecision(bashView, { behavior: "allow", selectedActionId: opt2ActionId })).toEqual({
      type: "allow",
      actionId: opt2ActionId,
      option: { index: 2, label: opt2Label, scope: "persistent" },
    });
    // Even a caller passing #3 straight to the gate gets nothing back.
    expect(collectActionableNonOnceOptions(bashEntry, "once").map((o) => o.index)).toEqual([2]);
    expect(buildToolActionsAndMap(bashEntry, "once", bashEntry.options!.filter((o) => o.index === 3)).actionMap.size).toBe(0);

    // Codex approval-command has an 87-char persistent option: must appear in FULL (never clipped at 80 chars).
    const codexEntry = approvalFromFixture("codex", "approval-command", "Codex");
    const codexCard = buildPermissionRequest(codexEntry, { canAttachTerminal: true });
    const codexOpt2 = codexEntry.options!.find((o) => o.index === 2)!;
    expect(codexOpt2.label.length).toBeGreaterThan(80);
    expect(codexCard.request.actions).toEqual([
      { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
      {
        id: buildOptionActionId(codexEntry.id, { index: 2, scope: "persistent", label: codexOpt2.label }),
        label: codexOpt2.label,
        behavior: "allow",
        variant: "secondary",
      },
      { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
    ]);
    expect(codexOpt2.label).toBe("Yes, and don't ask again for commands that start with `touch PASEO_TUI_FIXTURE.txt` (p)");
    // All Codex options (#1 once, #2 persistent button, #3 deny) are already represented by buttons,
    // so no redundant terminal option list is repeated in the description.
    expect(codexCard.request.description).not.toContain("Options on terminal");
    expect(codexCard.request.description).not.toContain("Terminal only:");

    // Claude approval-write's only non-once option switches to accept-edits mode: listed read-only, no button.
    const writeEntry = approvalFromFixture("claude", "approval-write", "Claude Code");
    const writeCard = buildPermissionRequest(writeEntry, { canAttachTerminal: true });
    const writeNonOnce = writeEntry.options!.find((o) => o.scope === "session" || o.scope === "persistent")!;
    expect(writeNonOnce).toMatchObject({ index: 2, scope: "session", modeChange: true });
    expect(writeCard.request.actions).toEqual([
      { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
      { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
    ]);
    expect(writeCard.actionMap.size).toBe(0);
    expect(writeCard.request.description).toContain("[Mode change · terminal only]");
  });

  it("keeps trust grants other than plain workspace trust read-only (pi/trust-prompt capture) and covers Antigravity menus", () => {
    const piDialog = parseDialog(loadStaticTuiFixture("pi", "trust-prompt").screen, "Pi", "pi");
    expect(piDialog.options.map((o) => [o.index, o.scope, o.workspaceTrust === true, o.modeChange === true])).toEqual([
      [1, "persistent", true, false],
      [2, "persistent", false, true],
      [3, "session", false, true],
      [4, "deny", false, false],
      [5, "deny", false, false],
    ]);

    // Antigravity has no tool-approval capture yet; its parser gets the same agent-neutral classification.
    const agy = parseDialog(
      [
        "Command",
        "─".repeat(40),
        "Requesting permission for:",
        "  ls -la",
        "Run this command?",
        "> 1. Yes, allow once",
        "  2. Yes, and always allow `ls -la`",
        "  3. Always allow",
        "  4. Yes, allow everything without asking",
        "  5. No, exit",
        "  ↑/↓ Navigate · enter Confirm",
      ].join("\n"),
      "Antigravity",
      "agy",
    );
    expect(agy.options.map((o) => [o.index, o.scope, o.modeChange === true])).toEqual([
      [1, "once", false],
      [2, "persistent", false],
      [3, "persistent", true],
      [4, "persistent", true],
      [5, "deny", false],
    ]);
    const agyEntry: PendingApproval = {
      ...makeScreenApproval(),
      options: agy.options,
      optionsNavigable: agy.optionsNavigable === true,
      optionsKey: agy.optionsKey ?? undefined,
    };
    const agyCard = buildPermissionRequest(agyEntry, { canAttachTerminal: true });
    expect(agyCard.request.actions!.map((a) => a.label)).toEqual(["Allow once", "Yes, and always allow `ls -la`", "Deny"]);
  });

  it("deduplicates shell title, boilerplate reason, and redundant options when every option maps to a button while keeping extra Reason context", () => {
    const simpleDialog = parseDialog(
      [
        "Command",
        "─".repeat(40),
        "Requesting permission for:",
        "  whoami",
        "Run this command?",
        "> 1. Yes, run command",
        "  2. Yes, and always allow in this conversation for commands that start with 'whoami'",
        "  3. Yes, and always allow for commands that start with 'whoami' (Persist to settings.json)",
        "  4. No, cancel",
        "  ↑/↓ Navigate · enter Confirm",
      ].join("\n"),
      "Antigravity",
      "agy",
    );
    const simpleEntry: PendingApproval = {
      id: "tui-approval:1:whoami",
      kind: "tool",
      toolName: "Antigravity",
      title: simpleDialog.title,
      reason: simpleDialog.contextPreview,
      detail: simpleDialog.detail,
      allowScope: "once",
      transport: "screen",
      options: simpleDialog.options,
      optionsKey: simpleDialog.optionsKey ?? undefined,
      optionsNavigable: simpleDialog.optionsNavigable === true,
      createdAt: AT,
    };
    const built = buildPermissionRequest(simpleEntry, { canAttachTerminal: true });
    expect(built.request.title).toBe("Antigravity · Run command");
    expect(built.request.detail).toEqual({ type: "shell", command: "whoami" });
    expect(built.request.description).toBe("Persistent choices are saved beyond this session · via screen\n\n$ whoami");
    expect(built.request.actions!.map((a) => a.label)).toEqual([
      "Allow once",
      "Yes, and always allow in this conversation for commands that start with 'whoami'",
      "Yes, and always allow for commands that start with 'whoami' (Persist to settings.json)",
      "Deny",
    ]);
  });

  it("keeps the command first in the description and only drops the stock question wording", () => {
    const cardFor = (question: string) =>
      buildPermissionRequest(
        {
          id: "tui-approval:1:ctx",
          kind: "tool",
          toolName: "Codex",
          title: "Codex: Would you like to run the following command?",
          reason: ["Command", "Reason: needs network", "$ curl example.test", question].join("\n"),
          detail: { type: "shell", command: "curl example.test" },
          allowScope: "once",
          transport: "screen",
          createdAt: AT,
        },
        { canAttachTerminal: true },
      ).request.description!;
    const preface = "Via screen · sends a guarded terminal keystroke.";
    expect(cardFor("Do you want to proceed?")).toBe(`${preface}\n\n$ curl example.test\nReason: needs network`);
    for (const question of ["Allow this command to run outside the sandbox?", "Allow unsandboxed command?", "Do you want to proceed on host prod?"]) {
      expect(cardFor(question)).toBe(`${preface}\n\n$ curl example.test\nReason: needs network\n${question}`);
    }
  });

  it("suppresses ALL non-once actions on subagent hook transport, companion transport, workspace-trust, truncation, non-navigability, or description overflow, while allowing main-thread hook cards with matched options", () => {
    // 1a. Main-thread hook transport WITH matched navigable options exposes secondary actions and omits " · one-time allow only".
    const hookEntry = makeScreenApproval({ transport: "hook", waitMs: 30_000 });
    const hookCard = buildPermissionRequest(hookEntry, { canAttachTerminal: true });
    expect(hookCard.request.actions!.map((a) => [a.label, a.variant])).toEqual([
      ["Allow once", "primary"],
      ["Yes, allow this command for this session", "secondary"],
      ["Yes, and always allow this command", "secondary"],
      ["Deny", "danger"],
    ]);
    expect(hookCard.actionMap.size).toBe(2);
    expect(hookCard.request.description).toContain(PERSISTENT_OPTION_WARNING);
    expect(hookCard.request.description).toContain("Via hook · falls back to terminal in 30s (or decide in the terminal).");
    expect(hookCard.request.description).not.toContain("one-time allow only");

    // 1b. Main-thread hook transport WITHOUT matched options stays [Allow once, Deny] and keeps " · one-time allow only" verbatim.
    const unboundHookCard = buildPermissionRequest(
      makeScreenApproval({ transport: "hook", waitMs: 30_000, options: undefined, optionsKey: undefined, optionsNavigable: undefined }),
      { canAttachTerminal: true },
    );
    expect(unboundHookCard.request.actions).toEqual([
      { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
      { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
    ]);
    expect(unboundHookCard.actionMap.size).toBe(0);
    expect(unboundHookCard.request.description).toContain("Via hook · one-time allow only · falls back to terminal in 30s");
    expect(unboundHookCard.request.description).not.toContain(PERSISTENT_OPTION_WARNING);

    // 1c. Subagent hook transport NEVER exposes non-once actions even if options & optionsNavigable are attached.
    const subagentHookCard = buildPermissionRequest(
      makeScreenApproval({ transport: "hook", subagent: true, waitMs: 10_000 }),
      { canAttachTerminal: true },
    );
    expect(subagentHookCard.request.actions).toEqual([
      { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
      { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
    ]);
    expect(subagentHookCard.actionMap.size).toBe(0);
    expect(subagentHookCard.request.description).toContain("Via hook (subagent) · one-time allow only · falls back to terminal in 10s.");
    expect(subagentHookCard.request.description).not.toContain(PERSISTENT_OPTION_WARNING);

    // 1d. Main-thread hook card whose full options overflow 2048 chars fails closed and restores " · one-time allow only".
    const overflowHookCard = buildPermissionRequest(
      makeScreenApproval({ transport: "hook", waitMs: 30_000, reason: `Bash command\n  ${"x".repeat(1900)}` }),
      { canAttachTerminal: true },
    );
    expect(overflowHookCard.request.actions).toEqual([
      { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
      { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
    ]);
    expect(overflowHookCard.actionMap.size).toBe(0);
    expect(overflowHookCard.request.description).toContain("Via hook · one-time allow only");

    // 2. Companion transport NEVER exposes non-once actions.
    const companionCard = buildPermissionRequest(makeScreenApproval({ transport: "companion" }), { canAttachTerminal: true });
    expect(companionCard.request.actions).toHaveLength(2);
    expect(companionCard.actionMap.size).toBe(0);

    // 3. Workspace-trust stays [Trust folder (primary), Deny] unchanged across real fixtures.
    for (const [harness, label] of [
      ["claude", "Claude Code"],
      ["codex", "Codex"],
      ["agy", "Antigravity"],
    ] as const) {
      const trustEntry = approvalFromFixture(harness, "trust-prompt", label);
      const trustCard = buildPermissionRequest(trustEntry, { canAttachTerminal: true });
      expect(trustCard.request.actions, harness).toEqual([
        { id: "allow", label: "Trust folder", behavior: "allow", variant: "primary" },
        { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
      ]);
      expect(trustCard.actionMap.size, harness).toBe(0);
    }

    // 4. entry.truncated -> Deny-only, zero non-once actions.
    const truncCard = buildPermissionRequest(
      makeScreenApproval({ truncated: true, truncationReason: "screen_cutoff" }),
      { canAttachTerminal: true },
    );
    expect(truncCard.request.actions).toEqual([{ id: "deny", label: "Deny", behavior: "deny", variant: "danger" }]);
    expect(truncCard.actionMap.size).toBe(0);

    // 5. Cut-off real fixture (claude/approval-bash-cutoff) -> Deny-only, zero non-once actions.
    const cutoffEntry = approvalFromFixture("claude", "approval-bash-cutoff", "Claude Code");
    expect(cutoffEntry.truncated).toBe(true);
    const cutoffCard = buildPermissionRequest(cutoffEntry, { canAttachTerminal: true });
    expect(cutoffCard.request.actions).toEqual([{ id: "deny", label: "Deny", behavior: "deny", variant: "danger" }]);
    expect(cutoffCard.actionMap.size).toBe(0);

    // 6. Individual truncated option (flag OR trailing ellipsis / unclosed delimiter) suppresses ALL non-once actions.
    for (const badPersistent of [
      { index: 3, scope: "persistent" as const, label: "Yes, always allow this command", truncated: true, keySequence: ["3"], highlighted: false, readOnly: true },
      { index: 3, scope: "persistent" as const, label: "Yes, always allow commands starting with `git push origin main...", keySequence: ["3"], highlighted: false, readOnly: true },
      { index: 3, scope: "persistent" as const, label: "Yes, always allow access to /very/long/path…", keySequence: ["3"], highlighted: false, readOnly: true },
    ]) {
      const entry = makeScreenApproval({
        options: [
          { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: true, readOnly: false },
          { index: 2, scope: "session", label: "Yes, allow this command for this session", keySequence: ["2"], highlighted: false, readOnly: true },
          badPersistent,
          { index: 4, scope: "deny", label: "No", keySequence: ["4"], highlighted: false, readOnly: false },
        ],
      });
      const built = buildPermissionRequest(entry, { canAttachTerminal: true });
      expect(built.request.actions, badPersistent.label).toEqual([
        { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
        { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
      ]);
      expect(built.actionMap.size, badPersistent.label).toBe(0);
      expect(built.request.description, badPersistent.label).toContain("[Session · terminal only]");
      expect(built.request.description, badPersistent.label).toContain("[Persistent · terminal only]");
    }

    // 7. Non-navigable / omitted optionsNavigable / non-contiguous indices / missing or ambiguous cursor -> suppress ALL non-once.
    expect(collectActionableNonOnceOptions(makeScreenApproval({ optionsNavigable: false }), "once")).toEqual([]);
    expect(collectActionableNonOnceOptions(makeScreenApproval({ optionsNavigable: undefined }), "once")).toEqual([]);
    expect(
      collectActionableNonOnceOptions(
        makeScreenApproval({
          options: [
            { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: true, readOnly: false },
            { index: 3, scope: "session", label: "Allow for this session", keySequence: ["3"], highlighted: false, readOnly: true },
            { index: 4, scope: "deny", label: "No", keySequence: ["4"], highlighted: false, readOnly: false },
          ],
        }),
        "once",
      ),
    ).toEqual([]);
    expect(
      collectActionableNonOnceOptions(
        makeScreenApproval({
          options: [
            { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: false, readOnly: false },
            { index: 2, scope: "session", label: "Allow for this session", keySequence: ["2"], highlighted: false, readOnly: true },
          ],
        }),
        "once",
      ),
    ).toEqual([]);
    expect(
      collectActionableNonOnceOptions(
        makeScreenApproval({
          options: [
            { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: true, readOnly: false },
            { index: 2, scope: "session", label: "Allow for this session", keySequence: ["2"], highlighted: true, readOnly: true },
          ],
        }),
        "once",
      ),
    ).toEqual([]);

    // 8. Description overflow (> 2048 chars from long reason OR long option label) fails closed & suppresses ALL non-once actions.
    const longReasonCard = buildPermissionRequest(
      makeScreenApproval({ reason: `Bash command\n  ${"x".repeat(1900)}` }),
      { canAttachTerminal: true },
    );
    expect(longReasonCard.request.actions).toEqual([
      { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
      { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
    ]);
    expect(longReasonCard.actionMap.size).toBe(0);
    expect(longReasonCard.request.description!.length).toBeLessThanOrEqual(MAX_APPROVAL_DESCRIPTION_CHARS);
    expect(longReasonCard.request.description).toContain("Options on terminal (read-only):");
    expect(longReasonCard.request.description).toContain("Preview truncated");

    const hugeOptionLabel = `Yes, and always allow commands matching ${"segment/".repeat(260)}end`;
    const longOptCard = buildPermissionRequest(
      makeScreenApproval({
        options: [
          { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: true, readOnly: false },
          { index: 2, scope: "session", label: "Yes, allow this command for this session", keySequence: ["2"], highlighted: false, readOnly: true },
          { index: 3, scope: "persistent", label: hugeOptionLabel, keySequence: ["3"], highlighted: false, readOnly: true },
          { index: 4, scope: "deny", label: "No", keySequence: ["4"], highlighted: false, readOnly: false },
        ],
      }),
      { canAttachTerminal: true },
    );
    // An over-budget option is never a button (see the label-budget test), so it cannot push the card over the
    // description budget either: the narrow #2 stays clickable and the long #3 is listed read-only.
    expect(longOptCard.request.actions!.map((a) => a.label)).toEqual(["Allow once", "Yes, allow this command for this session", "Deny"]);
    expect([...longOptCard.actionMap.values()].map((t) => t.index)).toEqual([2]);
    expect(longOptCard.request.description!.length).toBeLessThanOrEqual(MAX_APPROVAL_DESCRIPTION_CHARS);

    // 9. Truncated args also suppresses non-once actions.
    const truncArgsCard = buildPermissionRequest(
      makeScreenApproval({ args: { truncated: true } }),
      { canAttachTerminal: true },
    );
    expect(truncArgsCard.request.actions).toHaveLength(2);
    expect(truncArgsCard.actionMap.size).toBe(0);

    // 10. Direct guard on buildToolActionsAndMap refuses subagent hook transport, companion transport & truncated entries.
    const directSubagentHookPlan = buildToolActionsAndMap(
      makeScreenApproval({ transport: "hook", subagent: true }),
      "once",
      makeScreenApproval().options!.slice(1, 3),
    );
    expect(directSubagentHookPlan.actions).toHaveLength(2);
    expect(directSubagentHookPlan.actionMap.size).toBe(0);

    const directCompanionPlan = buildToolActionsAndMap(
      makeScreenApproval({ transport: "companion" }),
      "once",
      makeScreenApproval().options!.slice(1, 3),
    );
    expect(directCompanionPlan.actions).toHaveLength(2);
    expect(directCompanionPlan.actionMap.size).toBe(0);
  });

  it("enforces fail-closed selectedActionId validation in parsePermissionDecision and never auto-selects non-once when omitted", () => {
    const entry = makeScreenApproval();
    const built = buildPermissionRequest(entry, { canAttachTerminal: true });
    const card = { native: entry, request: built.request, headers: [], actionMap: built.actionMap };
    const sessionId = built.request.actions![1]!.id;
    const persistentId = built.request.actions![2]!.id;

    // Valid secondary actions carry exact bound option.
    expect(parsePermissionDecision(card, { behavior: "allow", selectedActionId: sessionId })).toEqual({
      type: "allow",
      actionId: sessionId,
      option: { index: 2, label: "Yes, allow this command for this session", scope: "session" },
    });
    expect(parsePermissionDecision(card, { behavior: "allow", selectedActionId: persistentId })).toEqual({
      type: "allow",
      actionId: persistentId,
      option: { index: 3, label: "Yes, and always allow this command", scope: "persistent" },
    });

    // Omitted selectedActionId or "allow" ONLY hits primary (no `option`, never auto-selects session/persistent).
    expect(parsePermissionDecision(card, { behavior: "allow" })).toEqual({ type: "allow" });
    expect(parsePermissionDecision(card, { behavior: "allow", selectedActionId: "allow" })).toEqual({ type: "allow" });
    expect(parsePermissionDecision(card, { behavior: "deny" })).toEqual({ type: "deny" });
    expect(parsePermissionDecision(card, { behavior: "deny", selectedActionId: "deny", message: "  stop  " })).toEqual({
      type: "deny",
      feedback: "stop",
    });

    // Tampered, unknown, empty, or behavior-mismatched selectedActionId fails closed (`{ invalid }`).
    expect(parsePermissionDecision(card, { behavior: "allow", selectedActionId: "allow-opt:2:session:deadbeef" })).toHaveProperty("invalid");
    expect(parsePermissionDecision(card, { behavior: "allow", selectedActionId: "allow-opt:9:persistent:00000000" })).toHaveProperty("invalid");
    expect(parsePermissionDecision(card, { behavior: "allow", selectedActionId: "" })).toHaveProperty("invalid");
    expect(parsePermissionDecision(card, { behavior: "allow", selectedActionId: "deny" })).toHaveProperty("invalid");
    expect(parsePermissionDecision(card, { behavior: "deny", selectedActionId: sessionId })).toHaveProperty("invalid");
    expect(parsePermissionDecision(card, { behavior: "deny", selectedActionId: "allow" })).toHaveProperty("invalid");

    // Deny-only card rejects allow in parsePermissionDecision.
    const denyOnlyEntry = makeScreenApproval({ allowScope: "none" });
    const denyOnlyBuilt = buildPermissionRequest(denyOnlyEntry, { canAttachTerminal: true });
    const denyOnlyCard = { native: denyOnlyEntry, request: denyOnlyBuilt.request, headers: [], actionMap: denyOnlyBuilt.actionMap };
    expect(parsePermissionDecision(denyOnlyCard, { behavior: "allow" })).toHaveProperty("invalid");
    expect(parsePermissionDecision(denyOnlyCard, { behavior: "allow", selectedActionId: "allow" })).toHaveProperty("invalid");
    expect(parsePermissionDecision(denyOnlyCard, { behavior: "allow", selectedActionId: persistentId })).toHaveProperty("invalid");
  });

  it("integrates ApprovalController + createTuiApprovalSupport: clicking the per-path button (#2) navigates one guarded arrow, presses Enter, and records (Persistent) row; forced #3 sends zero keys", async () => {
    const baseScreen = loadStaticTuiFixture("claude", "approval-bash").screen;
    const screenOn1 = baseScreen;
    const screenOn2 = baseScreen.replace(
      " ❯ 1. Yes\n   2. Yes, and always allow access to /tmp/pmx-workspace from this project",
      "   1. Yes\n ❯ 2. Yes, and always allow access to /tmp/pmx-workspace from this project",
    );
    const screenOn3 = screenOn2.replace(
      " ❯ 2. Yes, and always allow access to /tmp/pmx-workspace from this project\n   3. Yes, and switch to auto mode · auto mode handles these prompts for you",
      "   2. Yes, and always allow access to /tmp/pmx-workspace from this project\n ❯ 3. Yes, and switch to auto mode · auto mode handles these prompts for you",
    );
    const screens = [screenOn1, screenOn2, screenOn3];
    let cursorIdx = 0;
    const sentKeys: string[][] = [];
    const agent: AgentInfo = {
      terminal_id: "term-multi-1",
      name: "claude-multi",
      agent: FAKE_HARNESS_ID,
      title: "Claude Multi",
      terminal_title: null,
      terminal_title_stripped: null,
      display_agent: "claude",
      agent_status: "blocked",
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: { source: "herdr:claude", agent: FAKE_HARNESS_ID, kind: "id", value: "s-multi-1" },
      workspace_id: "w1",
      tab_id: "t1",
      pane_id: "pane-multi-1",
      focused: true,
      launch_pending: false,
      interactive_ready: true,
      state_change_seq: 1,
      completion_seq: 0,
      cwd: "/work",
      foreground_cwd: "/work",
      revision: 1,
    };

    const tuiApprovals = createTuiApprovalSupport({
      label: "Claude Code",
      harness: "claude",
      sleep: async () => {},
      navSettleDelaysMs: [1, 1],
      readProcessInstanceId: async () => "fake-instance",
      allowNonOnceOptionTargets: true,
    });
    const adapter = { ...makeFakeAdapter(), label: "Claude Code", ...tuiApprovals };
    const events: ProviderEvent[] = [];
    const binding = bindingOf(agent, adapter);
    const session = new MuxHarnessSession("multi-persistent", binding, {
      adapter,
      listAgents: async () => [agent],
      readProcessInstanceId: async () => "fake-instance",
      request: mockBackendRequest(async (method, params = {}) => {
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: agent.pane_id, text: screens[cursorIdx]! } };
        if (method === "agent.get") return { type: "agent_info", agent };
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: agent.pane_id,
              foreground_process_group_id: 100,
              tty: "/dev/pts/claude",
              foreground_processes: [{ pid: 100, name: "claude" }],
            },
          };
        }
        if (method === "pane.guarded_send_keys") {
          const hashMode = isGuardedScreenHashMode(params.screen_hash_mode) ? params.screen_hash_mode : "raw";
          const currentScreen = screens[cursorIdx]!;
          if (params.expected_screen_hash !== hashGuardedScreen(currentScreen, hashMode)) {
            return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "Screen changed" };
          }
          const keys = params.keys as string[];
          sentKeys.push(keys);
          if (keys.length === 1 && keys[0] === "down" && cursorIdx < screens.length - 1) cursorIdx += 1;
          if (keys.length === 1 && keys[0] === "up" && cursorIdx > 0) cursorIdx -= 1;
          return { type: "ok", mode: "best-effort" };
        }
        return { type: "agent_prompted", agent };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => { events.push(ProviderEventSchema.parse(event)); },
      approvalSleep: (_ms, signal) => new Promise<void>((resolve) => { signal.addEventListener("abort", () => resolve(), { once: true }); }),
    });
    sessions.push(session);

    await session.open(SESSION_CONFIG, "skip");
    await session.live.reconcile();
    await vi.waitFor(() => expect(permissions(events)).toHaveLength(1));

    const card = permissions(events)[0]!;
    const opt2Label = "Yes, and always allow access to /tmp/pmx-workspace from this project";
    const opt3Label = "Yes, and switch to auto mode · auto mode handles these prompts for you";
    expect(card.actions!.map((a) => [a.label, a.variant])).toEqual([
      ["Allow once", "primary"],
      [opt2Label, "secondary"],
      ["Deny", "danger"],
    ]);

    // A tampered id and a forced id for #3 (built exactly like a real one) both send ZERO keys and re-emit the card.
    await session.approvals.respond(card.id, { behavior: "allow", selectedActionId: "allow-opt:3:persistent:00000000" });
    const forced3 = buildOptionActionId(card.id, { index: 3, scope: "persistent", label: opt3Label });
    await session.approvals.respond(card.id, { behavior: "allow", selectedActionId: forced3 });
    expect(sentKeys).toEqual([]);
    expect(permissions(events)).toHaveLength(3);
    expect(observability.snapshot()?.approvals?.screenRefusals.byCode?.invalid_decision).toBe(2);

    // Now click the bound secondary button for option #2: one guarded arrow, verified highlight, then Enter.
    const opt2Id = card.actions![1]!.id;
    await session.approvals.respond(card.id, { behavior: "allow", selectedActionId: opt2Id });
    expect(sentKeys).toEqual([["down"], ["enter"]]);
    expect(cursorIdx).toBe(1);

    const decided = rows(events).find((row) => row.id === card.id);
    expect(decided?.data).toMatchObject({
      kind: "tool",
      outcome: "approved",
      source: "paseo",
      transport: "screen",
      optionScope: "persistent",
      optionLabel: opt2Label,
    });
    expect(describeDecisionOption(decided!.data)).toBe(`${opt2Label} (Persistent)`);
  });

  it("integrates ApprovalController + createTuiApprovalSupport: clicking Session #2 navigates down once, presses Enter, and records (Session) row", async () => {
    const screenOn1 = [
      "────────────────",
      "Edit file",
      "  src/index.ts",
      "Do you want to proceed?",
      "❯ 1. Yes",
      "  2. Yes, allow edits to `src/index.ts` during this session",
      "  3. No",
      "Esc to cancel",
    ].join("\n");
    const screenOn2 = screenOn1.replace(
      "❯ 1. Yes\n  2. Yes, allow edits to `src/index.ts` during this session",
      "  1. Yes\n❯ 2. Yes, allow edits to `src/index.ts` during this session",
    );
    const screens = [screenOn1, screenOn2];
    let cursorIdx = 0;
    const sentKeys: string[][] = [];
    const agent: AgentInfo = {
      terminal_id: "term-session-1",
      name: "claude-session",
      agent: FAKE_HARNESS_ID,
      title: "Claude Session",
      terminal_title: null,
      terminal_title_stripped: null,
      display_agent: "claude",
      agent_status: "blocked",
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: { source: "herdr:claude", agent: FAKE_HARNESS_ID, kind: "id", value: "s-session-1" },
      workspace_id: "w1",
      tab_id: "t1",
      pane_id: "pane-session-1",
      focused: true,
      launch_pending: false,
      interactive_ready: true,
      state_change_seq: 1,
      completion_seq: 0,
      cwd: "/work",
      foreground_cwd: "/work",
      revision: 1,
    };

    const tuiApprovals = createTuiApprovalSupport({
      label: "Claude Code",
      harness: "claude",
      sleep: async () => {},
      navSettleDelaysMs: [1, 1],
      readProcessInstanceId: async () => "fake-instance",
      allowNonOnceOptionTargets: true,
    });
    const adapter = { ...makeFakeAdapter(), label: "Claude Code", ...tuiApprovals };
    const events: ProviderEvent[] = [];
    const binding = bindingOf(agent, adapter);
    const session = new MuxHarnessSession("multi-session", binding, {
      adapter,
      listAgents: async () => [agent],
      readProcessInstanceId: async () => "fake-instance",
      request: mockBackendRequest(async (method, params = {}) => {
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: agent.pane_id, text: screens[cursorIdx]! } };
        if (method === "agent.get") return { type: "agent_info", agent };
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: agent.pane_id,
              foreground_process_group_id: 100,
              tty: "/dev/pts/claude",
              foreground_processes: [{ pid: 100, name: "claude" }],
            },
          };
        }
        if (method === "pane.guarded_send_keys") {
          const hashMode = isGuardedScreenHashMode(params.screen_hash_mode) ? params.screen_hash_mode : "raw";
          if (params.expected_screen_hash !== hashGuardedScreen(screens[cursorIdx]!, hashMode)) {
            return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "Screen changed" };
          }
          const keys = params.keys as string[];
          sentKeys.push(keys);
          if (keys.length === 1 && keys[0] === "down" && cursorIdx < screens.length - 1) cursorIdx += 1;
          return { type: "ok", mode: "best-effort" };
        }
        return { type: "agent_prompted", agent };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => { events.push(ProviderEventSchema.parse(event)); },
      approvalSleep: (_ms, signal) => new Promise<void>((resolve) => { signal.addEventListener("abort", () => resolve(), { once: true }); }),
    });
    sessions.push(session);

    await session.open(SESSION_CONFIG, "skip");
    await session.live.reconcile();
    await vi.waitFor(() => expect(permissions(events)).toHaveLength(1));

    const card = permissions(events)[0]!;
    expect(card.actions!.map((a) => [a.label, a.variant])).toEqual([
      ["Allow once", "primary"],
      ["Yes, allow edits to `src/index.ts` during this session", "secondary"],
      ["Deny", "danger"],
    ]);
    expect(card.description).toContain(SESSION_OPTION_NOTE);

    await session.approvals.respond(card.id, { behavior: "allow", selectedActionId: card.actions![1]!.id });
    expect(sentKeys).toEqual([["down"], ["enter"]]);

    const decided = rows(events).find((row) => row.id === card.id);
    expect(decided?.data).toMatchObject({
      kind: "tool",
      outcome: "approved",
      source: "paseo",
      transport: "screen",
      optionScope: "session",
      optionLabel: "Yes, allow edits to `src/index.ts` during this session",
    });
    expect(describeDecisionOption(decided!.data)).toBe("Yes, allow edits to `src/index.ts` during this session (Session)");
  });

  it("shows persistent warning (not session note) when a persistent rule path or command contains 'session' or 'conversation'", () => {
    const base = loadStaticTuiFixture("claude", "approval-bash").screen;
    const baseOption2 = "Yes, and always allow access to /tmp/pmx-workspace from this project";

    for (const label of [
      "Yes, and always allow access to /home/u/session-service from this project",
      "Yes, and don\u2019t ask again for npm test commands in /home/u/conversation-api",
    ]) {
      const dialog = parseDialog(base.replace(baseOption2, () => label), "Claude Code", "claude");
      const entry = makeScreenApproval({
        title: dialog.title,
        reason: dialog.contextPreview,
        allowScope: computeAllowScope(dialog),
        options: dialog.options,
        optionsKey: dialog.optionsKey ?? undefined,
        optionsNavigable: dialog.optionsNavigable === true,
      });
      expect(dialog.options[1]?.scope, label).toBe("persistent");
      expect(collectActionableNonOnceOptions(entry, "once"), label).toHaveLength(1);
      const built = buildPermissionRequest(entry, { canAttachTerminal: true });
      expect(built.request.actions![1]!.id, label).toMatch(/^allow-opt:2:persistent:[0-9a-f]{8}$/);
      expect(built.request.actions![1]!.label, label).toBe(label);
      expect(built.request.description, label).toContain(PERSISTENT_OPTION_WARNING);
      expect(built.request.description, label).not.toContain(SESSION_OPTION_NOTE);
    }

    const sessionLabel = "Yes, and always allow in this conversation for commands that start with 'gh'";
    const sessionDialog = parseDialog(base.replace(baseOption2, () => sessionLabel), "Claude Code", "claude");
    const sessionEntry = makeScreenApproval({
      title: sessionDialog.title,
      reason: sessionDialog.contextPreview,
      allowScope: computeAllowScope(sessionDialog),
      options: sessionDialog.options,
      optionsKey: sessionDialog.optionsKey ?? undefined,
      optionsNavigable: sessionDialog.optionsNavigable === true,
    });
    expect(sessionDialog.options[1]?.scope).toBe("session");
    const sessionBuilt = buildPermissionRequest(sessionEntry, { canAttachTerminal: true });
    expect(sessionBuilt.request.actions![1]!.id).toMatch(/^allow-opt:2:session:[0-9a-f]{8}$/);
    expect(sessionBuilt.request.description).toContain(SESSION_OPTION_NOTE);
    expect(sessionBuilt.request.description).not.toContain(PERSISTENT_OPTION_WARNING);
  });
});
