import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderEventSchema, type ProviderEvent, type ProviderPermissionRequest, type ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import {
  MAX_APPROVAL_DESCRIPTION_CHARS,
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
import { parseDialog } from "../server/harness/tui-approval-dialog.js";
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
    { index: 2, scope: "session", label: "Yes, allow for this session", keySequence: ["2"], highlighted: false, readOnly: true },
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
  it("builds primary Allow once, secondary session/persistent buttons, Danger Deny, warning preface, and keeps scope:null read-only", () => {
    const options: ApprovalOptionDescriptor[] = [
      { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: true, readOnly: false },
      { index: 2, scope: "session", label: "Yes, allow all edits during this session", keySequence: ["2"], highlighted: false, readOnly: true },
      { index: 3, scope: "persistent", label: "Yes, and always allow editing files in /work", keySequence: ["3"], highlighted: false, readOnly: true },
      { index: 4, scope: null, label: "Custom policy hook", keySequence: null, highlighted: false, readOnly: true },
      { index: 5, scope: "deny", label: "No", keySequence: ["5"], highlighted: false, readOnly: false },
    ];
    const entry = makeScreenApproval({ options });
    const built = buildPermissionRequest(entry, { canAttachTerminal: true });
    const expectedSessionId = buildOptionActionId(entry.id, { index: 2, scope: "session", label: options[1]!.label });
    const expectedPersistentId = buildOptionActionId(entry.id, { index: 3, scope: "persistent", label: options[2]!.label });

    expect(built.request.actions).toEqual([
      { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
      { id: expectedSessionId, label: "Allow for session", behavior: "allow", variant: "secondary" },
      { id: expectedPersistentId, label: "Always allow (persistent)", behavior: "allow", variant: "secondary" },
      { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
    ]);
    expect(built.actionMap.size).toBe(2);
    expect(built.actionMap.get(expectedSessionId)).toEqual({
      index: 2,
      label: "Yes, allow all edits during this session",
      scope: "session",
    });
    expect(built.actionMap.get(expectedPersistentId)).toEqual({
      index: 3,
      label: "Yes, and always allow editing files in /work",
      scope: "persistent",
    });
    expect(Object.isFrozen(built.actionMap.get(expectedPersistentId))).toBe(true);

    // Description preface warns about persistent options and renders actionable badges without "terminal only".
    expect(built.request.description).toBeDefined();
    expect(built.request.description!.startsWith(`${PERSISTENT_OPTION_WARNING}\nVia screen · sends a guarded terminal keystroke.`)).toBe(true);
    expect(built.request.description).toContain("Options on terminal:");
    expect(built.request.description).not.toContain("Options on terminal (read-only):");
    expect(built.request.description).toContain("▸ 1. Yes [Allow once]");
    expect(built.request.description).toContain("  2. Yes, allow all edits during this session [Session]");
    expect(built.request.description).toContain("  3. Yes, and always allow editing files in /work [Persistent · saved]");
    expect(built.request.description).toContain("  4. Custom policy hook [Read-only · terminal only]");
    expect(built.request.description).toContain("  5. No [Deny]");

    // Metadata reflects readOnly=false for actionable options and readOnly=true for scope:null.
    const metaOptions = (built.request.metadata as { mux: { options: Array<{ index: number; readOnly: boolean }> } }).mux.options;
    expect(metaOptions.map((o) => [o.index, o.readOnly])).toEqual([
      [1, false],
      [2, false],
      [3, false],
      [4, true],
      [5, false],
    ]);
  });

  it("uses SESSION_OPTION_NOTE (not persistent warning) and disambiguates multiple session options", () => {
    const options: ApprovalOptionDescriptor[] = [
      { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: true, readOnly: false },
      { index: 2, scope: "session", label: "Yes, allow this command for this session", keySequence: ["2"], highlighted: false, readOnly: true },
      { index: 3, scope: "session", label: "Yes, allow all commands for this session", keySequence: ["3"], highlighted: false, readOnly: true },
      { index: 4, scope: "deny", label: "No", keySequence: ["4"], highlighted: false, readOnly: false },
    ];
    const entry = makeScreenApproval({ options });
    const built = buildPermissionRequest(entry, { canAttachTerminal: true });

    expect(built.request.actions).toEqual([
      { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
      { id: buildOptionActionId(entry.id, { index: 2, scope: "session", label: options[1]!.label }), label: "Allow for session (#2)", behavior: "allow", variant: "secondary" },
      { id: buildOptionActionId(entry.id, { index: 3, scope: "session", label: options[2]!.label }), label: "Allow for session (#3)", behavior: "allow", variant: "secondary" },
      { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
    ]);
    expect(built.request.description!.startsWith(`${SESSION_OPTION_NOTE}\nVia screen`)).toBe(true);
    expect(built.request.description).not.toContain(PERSISTENT_OPTION_WARNING);
  });

  it("binds claude/approval-bash's two persistent options 1:1 (#2 vs #3) and renders full >80-char labels on codex/approval-command & claude/approval-write", () => {
    const bashEntry = approvalFromFixture("claude", "approval-bash", "Claude Code");
    const bashCard = buildPermissionRequest(bashEntry, { canAttachTerminal: true });
    expect(bashCard.request.actions).toHaveLength(4);
    expect(bashCard.request.actions![0]).toEqual({ id: "allow", label: "Allow once", behavior: "allow", variant: "primary" });
    expect(bashCard.request.actions![1]).toMatchObject({ label: "Always allow (#2 · persistent)", behavior: "allow", variant: "secondary" });
    expect(bashCard.request.actions![2]).toMatchObject({ label: "Always allow (#3 · persistent)", behavior: "allow", variant: "secondary" });
    expect(bashCard.request.actions![3]).toEqual({ id: "deny", label: "Deny", behavior: "deny", variant: "danger" });

    const opt2ActionId = bashCard.request.actions![1]!.id;
    const opt3ActionId = bashCard.request.actions![2]!.id;
    expect(opt2ActionId).not.toBe(opt3ActionId);
    expect(opt2ActionId).toMatch(/^allow-opt:2:persistent:[0-9a-f]{8}$/);
    expect(opt3ActionId).toMatch(/^allow-opt:3:persistent:[0-9a-f]{8}$/);

    // Selecting #3 resolves #3, NOT #2.
    const parsed3 = parsePermissionDecision(
      { native: bashEntry, request: bashCard.request, headers: [], actionMap: bashCard.actionMap },
      { behavior: "allow", selectedActionId: opt3ActionId },
    );
    expect(parsed3).toEqual({
      type: "allow",
      actionId: opt3ActionId,
      option: {
        index: 3,
        label: "Yes, and switch to auto mode · auto mode handles these prompts for you",
        scope: "persistent",
      },
    });
    expect(bashCard.request.description).toContain(
      "  2. Yes, and always allow access to /tmp/pmx-workspace from this project [Persistent · saved]",
    );
    expect(bashCard.request.description).toContain(
      "  3. Yes, and switch to auto mode · auto mode handles these prompts for you [Persistent · saved]",
    );

    // Codex approval-command has an 87-char persistent option: must appear in FULL (never clipped at 80 chars).
    const codexEntry = approvalFromFixture("codex", "approval-command", "Codex");
    const codexCard = buildPermissionRequest(codexEntry, { canAttachTerminal: true });
    const codexOpt2 = codexEntry.options!.find((o) => o.index === 2)!;
    expect(codexOpt2.label.length).toBeGreaterThan(80);
    expect(codexCard.request.actions).toEqual([
      { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
      {
        id: buildOptionActionId(codexEntry.id, { index: 2, scope: "persistent", label: codexOpt2.label }),
        label: "Always allow (persistent)",
        behavior: "allow",
        variant: "secondary",
      },
      { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
    ]);
    expect(codexCard.request.description).toContain(`  2. ${codexOpt2.label} [Persistent · saved]`);

    // Claude approval-write has a >100-char session/persistent option: must also appear in FULL.
    const writeEntry = approvalFromFixture("claude", "approval-write", "Claude Code");
    const writeCard = buildPermissionRequest(writeEntry, { canAttachTerminal: true });
    const writeNonOnce = writeEntry.options!.find((o) => o.scope === "session" || o.scope === "persistent")!;
    expect(writeNonOnce.label.length).toBeGreaterThan(80);
    expect(writeCard.request.description).toContain(writeNonOnce.label);
    expect(writeCard.actionMap.size).toBeGreaterThanOrEqual(1);
  });

  it("suppresses ALL non-once actions on hook transport, companion transport, workspace-trust, truncation, non-navigability, or description overflow", () => {
    // 1. Hook transport NEVER exposes non-once actions even if options & optionsNavigable are attached.
    const hookEntry = makeScreenApproval({ transport: "hook", waitMs: 30_000 });
    const hookCard = buildPermissionRequest(hookEntry, { canAttachTerminal: true });
    expect(hookCard.request.actions).toEqual([
      { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
      { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
    ]);
    expect(hookCard.actionMap.size).toBe(0);
    expect(hookCard.request.description).toContain("Via hook · one-time allow only");
    expect(hookCard.request.description).not.toContain(PERSISTENT_OPTION_WARNING);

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
          { index: 2, scope: "session", label: "Yes, allow for this session", keySequence: ["2"], highlighted: false, readOnly: true },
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
          { index: 2, scope: "session", label: "Yes, allow for this session", keySequence: ["2"], highlighted: false, readOnly: true },
          { index: 3, scope: "persistent", label: hugeOptionLabel, keySequence: ["3"], highlighted: false, readOnly: true },
          { index: 4, scope: "deny", label: "No", keySequence: ["4"], highlighted: false, readOnly: false },
        ],
      }),
      { canAttachTerminal: true },
    );
    expect(longOptCard.request.actions).toEqual([
      { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
      { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
    ]);
    expect(longOptCard.actionMap.size).toBe(0);
    expect(longOptCard.request.description!.length).toBeLessThanOrEqual(MAX_APPROVAL_DESCRIPTION_CHARS);

    // 9. Truncated args also suppresses non-once actions.
    const truncArgsCard = buildPermissionRequest(
      makeScreenApproval({ args: { truncated: true } }),
      { canAttachTerminal: true },
    );
    expect(truncArgsCard.request.actions).toHaveLength(2);
    expect(truncArgsCard.actionMap.size).toBe(0);

    // 10. Direct guard on buildToolActionsAndMap also refuses hook transport & truncated entries.
    const directHookPlan = buildToolActionsAndMap(
      makeScreenApproval({ transport: "hook" }),
      "once",
      makeScreenApproval().options!.slice(1, 3),
    );
    expect(directHookPlan.actions).toHaveLength(2);
    expect(directHookPlan.actionMap.size).toBe(0);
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
      option: { index: 2, label: "Yes, allow for this session", scope: "session" },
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

  it("integrates ApprovalController + createTuiApprovalSupport: clicking Persistent #3 navigates arrows, verifies highlight, presses Enter, and records (Persistent) row", async () => {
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
    expect(card.actions!.map((a) => [a.label, a.variant])).toEqual([
      ["Allow once", "primary"],
      ["Always allow (#2 · persistent)", "secondary"],
      ["Always allow (#3 · persistent)", "secondary"],
      ["Deny", "danger"],
    ]);

    // First verify a tampered selectedActionId sends ZERO keys, re-emits card, and increments invalid_decision refusal.
    await session.approvals.respond(card.id, { behavior: "allow", selectedActionId: "allow-opt:3:persistent:00000000" });
    expect(sentKeys).toEqual([]);
    expect(permissions(events)).toHaveLength(2);
    expect(observability.snapshot()?.approvals?.screenRefusals.byCode?.invalid_decision).toBe(1);

    // Now click the bound secondary button for option #3: navigates down twice (one step at a time), verifies highlight, presses enter.
    const opt3Id = card.actions![2]!.id;
    await session.approvals.respond(card.id, { behavior: "allow", selectedActionId: opt3Id });
    expect(sentKeys).toEqual([["down"], ["down"], ["enter"]]);
    expect(cursorIdx).toBe(2);

    const decided = rows(events).find((row) => row.id === card.id);
    expect(decided?.data).toMatchObject({
      kind: "tool",
      outcome: "approved",
      source: "paseo",
      transport: "screen",
      optionScope: "persistent",
      optionLabel: "Yes, and switch to auto mode · auto mode handles these prompts for you",
    });
    expect(describeDecisionOption(decided!.data)).toBe(
      "Yes, and switch to auto mode · auto mode handles these prompts for you (Persistent)",
    );
  });

  it("integrates ApprovalController + createTuiApprovalSupport: clicking Session #2 navigates down once, presses Enter, and records (Session) row", async () => {
    const screenOn1 = [
      "────────────────",
      "Edit file",
      "  src/index.ts",
      "Do you want to proceed?",
      "❯ 1. Yes",
      "  2. Yes, allow all edits during this session",
      "  3. No",
      "Esc to cancel",
    ].join("\n");
    const screenOn2 = screenOn1.replace(
      "❯ 1. Yes\n  2. Yes, allow all edits during this session",
      "  1. Yes\n❯ 2. Yes, allow all edits during this session",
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
      ["Allow for session", "secondary"],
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
      optionLabel: "Yes, allow all edits during this session",
    });
    expect(describeDecisionOption(decided!.data)).toBe("Yes, allow all edits during this session (Session)");
  });
});
