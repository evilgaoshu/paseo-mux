import { remoteHostOf } from "../../../shared/remote.js";
import { readOnlyQuestionNotice } from "../../approvals-questions.js";
import type { GuardedSendKeysResult } from "../../backend/protocol.js";
import { createLogger, extractErrorCode } from "../../log.js";
import { observability } from "../../observability.js";
import { isOptionLabelTruncated } from "../approval-options.js";
import type { ProcessIdentityReadOptions } from "../process-identity.js";
import { readVisibleScreen } from "../tui-approval-resolve.js";
import {
  MAX_APPROVAL_NAV_STEPS, checkLiveApprovalBlocked, navigateAndConfirmMenu,
  sendGuardedApprovalKeys, verifyLiveApprovalProcessIdentity, type MenuTargetMatchResult,
} from "../tui-menu-nav.js";
import type { ApprovalContext, ConfigTarget, Decision, DecisionRecord, PendingQuestion, ResolveResult } from "../types.js";
import { isSyntheticQuestionOptionLabel, parseClaudeQuestionDialog, type ParsedClaudeQuestionDialog, type ParsedClaudeQuestionOption } from "./ask-user-question-parse.js";
import { tickAndSubmit, tickMismatch } from "./ask-user-question-ticks.js";
import { bindScreenToTranscriptQuestion, readPendingClaudeTranscriptQuestion } from "./ask-user-question-transcript.js";

const MAX_RETAINED_OUTCOMES = 32;
const approvalsLog = createLogger("approvals");
const norm = (value: string): string => value.replace(/\s+/g, "").toLowerCase();

export interface BoundClaudeQuestionOption { readonly index: number; readonly fullLabel: string; readonly screenLabel: string; }
export interface ActiveClaudeQuestion {
  readonly id: string; readonly key: string; readonly optionsKey: string; readonly questionId: string;
  readonly truncated: boolean; readonly answerable: boolean; readonly transcriptToolUseId: string | null;
  readonly boundOptions: readonly BoundClaudeQuestionOption[]; readonly card: PendingQuestion;
}
export interface SessionQuestionState {
  nextId: number; seq: number; active: ActiveClaudeQuestion | null; lastResolvedKey: string | null;
  hadApprovalActive: boolean; approvalCursor: number | null; outcomes: DecisionRecord[];
}
export interface ClaudeQuestionResolveConfig {
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly readProcessInstanceId?: (pid: number, opts?: ProcessIdentityReadOptions) => Promise<string>;
  readonly navSettleDelaysMs?: readonly number[];
}

export function pushQuestionOutcome(state: SessionQuestionState, outcome: DecisionRecord): void {
  state.outcomes.push(outcome);
  if (state.outcomes.length > MAX_RETAINED_OUTCOMES) state.outcomes.splice(0, state.outcomes.length - MAX_RETAINED_OUTCOMES);
}

function optionMatchesFullLabel(opt: ParsedClaudeQuestionOption, expectedFullLabel: string): boolean {
  const expected = norm(expectedFullLabel);
  if (!expected) return false;
  if (norm(opt.label) === expected) return true;
  let acc = opt.label;
  for (const cont of opt.continuationLines) { acc = `${acc} ${cont}`; if (norm(acc) === expected) return true; }
  return false;
}

const sameLiveQuestionOption = (a: ParsedClaudeQuestionOption, b: ParsedClaudeQuestionOption): boolean =>
  a.index === b.index && a.label === b.label && a.synthetic === b.synthetic;

function matchLiveQuestionOption(
  live: ParsedClaudeQuestionDialog | null, active: ActiveClaudeQuestion, boundTarget: BoundClaudeQuestionOption,
): MenuTargetMatchResult<ParsedClaudeQuestionOption> {
  const fail = (code: "dialog_changed" | "truncated_dialog" | "unsafe_selection" | "invalid_decision", reason: string, message: string): MenuTargetMatchResult<ParsedClaudeQuestionOption> =>
    ({ ok: false, code, reason, message });

  if (!live || live.key !== active.key) return fail("dialog_changed", "key_mismatch", "The terminal now shows a different prompt; review the new card or answer in the terminal.");
  if (live.truncated) return fail("truncated_dialog", live.truncationReason ?? "screen_cutoff", "Part of this question is cut off in the terminal; answer in the terminal.");
  if (live.optionsKey !== active.optionsKey) return fail("dialog_changed", "options_changed", "The terminal options changed; review the new card or answer in the terminal.");
  // `key` already covers the tab row and the Submit page; only answerable (transcript-bound) cards get here.
  if (live.multiSelect) return fail("unsafe_selection", "unsupported_question_shape", "This question cannot be answered from Paseo; answer in the terminal.");
  if (live.ambiguousCursor || live.highlightedIndex === null) return fail("unsafe_selection", live.ambiguousCursor ? "ambiguous_cursor" : "no_selection", "Could not see which option is selected in the terminal; answer in the terminal.");
  if (live.cursorOnSynthetic) return fail("unsafe_selection", "cursor_on_synthetic", "The terminal cursor is on a free-text option; answer in the terminal.");
  if (!live.navigable) return fail("unsafe_selection", "options_not_navigable", "Could not safely navigate the terminal options; answer in the terminal.");

  const highlighted = live.options.find((opt) => opt.highlighted);
  if (!highlighted || highlighted.synthetic || isSyntheticQuestionOptionLabel(highlighted.label)) {
    return fail("unsafe_selection", "no_selection", "Could not see which option is selected in the terminal; answer in the terminal.");
  }
  const matches = live.options.filter(
    (opt) => opt.index === boundTarget.index && !opt.synthetic && !isSyntheticQuestionOptionLabel(opt.label) &&
      opt.label === boundTarget.screenLabel && optionMatchesFullLabel(opt, boundTarget.fullLabel),
  );
  if (matches.length === 0) return fail("dialog_changed", "target_option_missing", `Option #${boundTarget.index} is no longer visible in the terminal; review the new card or answer in the terminal.`);
  if (matches.length > 1) return fail("unsafe_selection", "ambiguous_target_option", `Multiple terminal options matched option #${boundTarget.index}; answer in the terminal.`);
  if (live.options.filter((opt) => !opt.synthetic && optionMatchesFullLabel(opt, boundTarget.fullLabel)).length !== 1) {
    return fail("unsafe_selection", "ambiguous_target_option", `Option #${boundTarget.index} is ambiguous in the terminal; answer in the terminal.`);
  }
  if (isOptionLabelTruncated(boundTarget.fullLabel)) return fail("truncated_dialog", "option_truncated", `Option #${boundTarget.index} is truncated; answer in the terminal.`);

  const matched = matches[0]!;
  const currentIndex = live.options.indexOf(highlighted);
  const targetIndex = live.options.indexOf(matched);
  if (currentIndex < 0 || targetIndex < 0) return fail("unsafe_selection", "selection_index_missing", "Could not determine the cursor position in the terminal; answer in the terminal.");
  if (Math.abs(targetIndex - currentIndex) > MAX_APPROVAL_NAV_STEPS) return fail("unsafe_selection", "nav_steps_exceeded", "Too many terminal option steps to navigate safely; answer in the terminal.");
  return { ok: true, target: matched, targetIndex, currentIndex, options: live.options, highlighted };
}

/** The one clickable option `label` stands for, or why it is refused; never a default option. */
function bindSelectedLabel(active: ActiveClaudeQuestion, label: string): BoundClaudeQuestionOption | { readonly code: string; readonly reason: string; readonly message: string } {
  if (isSyntheticQuestionOptionLabel(label)) return { code: "unsafe_selection", reason: "synthetic_option", message: "Free-text options can only be answered in the terminal." };
  const matches = active.boundOptions.filter((opt) => opt.fullLabel === label);
  if (matches.length !== 1) return { code: "invalid_decision", reason: matches.length === 0 ? "unknown_option" : "ambiguous_bound_option", message: "The selected answer does not match any clickable option on this card." };
  const bound = matches[0]!;
  if (isSyntheticQuestionOptionLabel(bound.screenLabel)) return { code: "unsafe_selection", reason: "synthetic_option", message: `Option #${bound.index} can only be answered in the terminal.` };
  if (isOptionLabelTruncated(bound.fullLabel)) return { code: "truncated_dialog", reason: "option_truncated", message: `Option #${bound.index} is truncated; answer in the terminal.` };
  return bound;
}

/** Verified resolver for Claude Code `AskUserQuestion` dialogs (shared `navigateAndConfirmMenu` loop). */
export async function resolveClaudeQuestion(
  config: ClaudeQuestionResolveConfig, state: SessionQuestionState, target: ConfigTarget,
  id: string, decision: Decision, ctx: ApprovalContext, signal?: AbortSignal,
): Promise<ResolveResult> {
  const resolvedPaneId = () => ctx.pane.paneId() ?? ctx.pane.terminalId;
  const readProcessInstanceId = ctx.readProcessInstanceId ?? config.readProcessInstanceId;
  const reject = (
    code: string, message: string,
    extra: { readonly reason?: string; readonly guardedCode?: string; readonly errorCode?: string; readonly mode?: Extract<GuardedSendKeysResult, { type: "rejected" }>["mode"]; readonly superseded?: boolean; readonly stillPending?: boolean } = {},
  ): ResolveResult => {
    observability.recordApprovalScreenRefusal(code);
    approvalsLog.warn("screen_resolve_refused", {
      paneId: resolvedPaneId(), adapter: "claude", channel: "screen", requestId: id, action: decision.type, code,
      ...(extra.reason ? { reason: extra.reason } : {}), ...(extra.guardedCode ? { guardedCode: extra.guardedCode } : {}),
      ...(extra.errorCode ? { errorCode: extra.errorCode } : {}), ...(extra.mode ? { mode: extra.mode } : {}),
    });
    return { type: "rejected", code, message, ...(extra.mode ? { mode: extra.mode } : {}), ...(extra.superseded ? { superseded: true } : {}), ...(extra.stillPending ? { stillPending: true } : {}) };
  };
  const uncertain = (reason: string, message: string, errorCode?: string): ResolveResult => {
    observability.recordApprovalScreenRefusal("uncertain");
    approvalsLog.warn("screen_resolve_uncertain", { paneId: resolvedPaneId(), adapter: "claude", channel: "screen", requestId: id, action: decision.type, reason, ...(errorCode ? { errorCode } : {}) });
    return { type: "uncertain", message };
  };

  const isStillActive = () => state.active?.id === id;
  const clearIfActive = () => { if (state.active?.id === id) state.active = null; };
  const notPending = (): ResolveResult => {
    const superseded = state.active?.card.supersedes === id;
    return reject("not_pending", "This question is no longer active.", { reason: superseded ? "superseded" : "not_active", superseded });
  };

  const active = state.active;
  if (!active || active.id !== id) return notPending();
  if (!active.answerable) return reject("question_read_only", readOnlyQuestionNotice(ctx.capabilities?.terminalAttach === true), { reason: "question_read_only", stillPending: true });
  if (decision.type !== "answer") return reject("invalid_decision", "Only selecting a listed option is supported for this question card.", { reason: "unsupported_decision_type" });
  if (decision.answers.length !== 1 || decision.answers[0]!.id !== active.questionId) return reject("invalid_decision", "Answer payload does not match this question card.", { reason: "question_id_mismatch" });
  const given = decision.answers[0]!;
  if (given.customInput !== undefined && given.customInput !== "") return reject("invalid_decision", "Custom free-text answers are not supported for this question card.", { reason: "custom_input_disallowed" });
  const multiSelect = active.card.questions[0]!.multi;
  if (given.selectedOptions.length === 0) return reject("invalid_decision", "Select an option for this question.", { reason: "missing_selection" });
  if (!multiSelect && given.selectedOptions.length !== 1) return reject("invalid_decision", "Exactly one option must be selected for this question.", { reason: "multiple_selections" });
  const boundTargets: BoundClaudeQuestionOption[] = [];
  for (const selectedLabel of given.selectedOptions) {
    const bound = bindSelectedLabel(active, selectedLabel);
    if ("code" in bound) return reject(bound.code, bound.message, { reason: bound.reason });
    boundTargets.push(bound);
  }
  if (new Set(boundTargets).size !== boundTargets.length) return reject("invalid_decision", "An option was selected twice.", { reason: "duplicate_selection" });
  const boundTarget = boundTargets[0]!;

  const paneId = ctx.pane.paneId();
  if (!paneId) return reject("unavailable", "The terminal pane is no longer available.", { reason: "no_pane_id" });

  const verifyLiveBlocked = () => checkLiveApprovalBlocked(ctx.pane.request, paneId, signal, { notBlocked: "The agent is no longer waiting for an answer." });

  // Pre-write check #1: live `agent_status === "blocked"`.
  const blockedCheck = await verifyLiveBlocked();
  if (!isStillActive()) return notPending();
  if (!blockedCheck.ok) {
    if (blockedCheck.code === "already_resolved") clearIfActive();
    return reject(blockedCheck.code, blockedCheck.message, { reason: blockedCheck.reason, errorCode: blockedCheck.errorCode });
  }

  // Pre-write check #2: fresh uncached foreground PID + local `processInstanceId` (remote skips local lookup).
  const identityCheck = await verifyLiveApprovalProcessIdentity({ paneId, terminalId: ctx.pane.terminalId, target, request: ctx.pane.request, capabilities: ctx.capabilities, signal, readProcessInstanceId });
  if (!isStillActive()) return notPending();
  if (!identityCheck.ok) {
    if (identityCheck.code === "identity_mismatch") clearIfActive();
    return reject(identityCheck.code, identityCheck.message, { reason: identityCheck.reason, errorCode: identityCheck.errorCode });
  }

  // Pre-write check #3: live visible screen re-read and re-parse.
  let liveScreenText: string;
  let live: ParsedClaudeQuestionDialog | null;
  try {
    liveScreenText = await readVisibleScreen(ctx, paneId, signal);
    live = parseClaudeQuestionDialog(liveScreenText);
  } catch (error) {
    return reject("unavailable", `Could not read the terminal before sending key: ${error instanceof Error ? error.message : String(error)}`, { reason: "screen_read_failed", errorCode: extractErrorCode(error) });
  }
  if (!isStillActive()) return notPending();

  const initialMatch = multiSelect ? tickMismatch(live, active) : matchLiveQuestionOption(live, active, boundTarget);
  if (initialMatch && !initialMatch.ok) {
    if (initialMatch.code === "dialog_changed") clearIfActive();
    return reject(initialMatch.code, initialMatch.message, { reason: initialMatch.reason });
  }

  // Pre-write check #3b (local panes): re-verify unique unanswered transcript entry still matches live screen.
  if (remoteHostOf(paneId) === null) {
    if (!active.transcriptToolUseId) return reject("unsafe_selection", "Could not verify this question against the session transcript; answer in the terminal.", { reason: "missing_transcript_binding" });
    const tx = await readPendingClaudeTranscriptQuestion({ paneId, ref: target.ref, cwd: ctx.cwd, host: ctx.host, signal });
    if (!isStillActive()) return notPending();
    if (tx.status === "none") {
      clearIfActive();
      return reject("already_resolved", "This question was already answered or cancelled in the terminal.", { reason: "transcript_resolved" });
    }
    if (tx.status === "unavailable") {
      return reject("unavailable", "Could not verify the session transcript before answering; answer in the terminal.", { reason: "transcript_unavailable" });
    }
    const binding = tx.status === "found" && tx.pending.toolUseId === active.transcriptToolUseId ? bindScreenToTranscriptQuestion(live!, tx.pending) : null;
    if (!binding?.matched || binding.questionId !== active.questionId) {
      clearIfActive();
      return reject("dialog_changed", "The session transcript no longer matches the terminal question; answer in the terminal.", { reason: tx.status === "found" ? "transcript_mismatch" : `transcript_${tx.status}` });
    }
  }

  const sendGuardedKeys = (keys: readonly string[], screenSnapshot: string, postWrite = false) =>
    sendGuardedApprovalKeys({
      request: ctx.pane.request, paneId, expectedPid: target.pid, keys, screenSnapshot, signal, postWrite,
      isStillActive, onNotActive: notPending, onClearIfActive: clearIfActive,
      onPreWriteReject: (code, message, extra) => reject(code, message, extra), onUncertain: uncertain,
    });

  const menu = {
    initialScreenText: liveScreenText, initialDialog: live,
    paneId, terminalId: ctx.pane.terminalId, target, request: ctx.pane.request, capabilities: ctx.capabilities,
    signal, sleep: config.sleep, settleDelaysMs: config.navSettleDelaysMs, readProcessInstanceId,
    readScreen: () => readVisibleScreen(ctx, paneId, signal), parseScreen: parseClaudeQuestionDialog,
    isStillActive, clearIfActive, verifyLiveBlocked, sendGuardedKeys,
    onPreWriteReject: (code: string, message: string, reason: string) => reject(code, message, { reason }), onUncertain: uncertain,
    messages: {
      cancelled: "Question answer was cancelled after navigation started; check the terminal.",
      cancelledAfterMove: "Question answer was cancelled after moving the terminal cursor; check the terminal.",
      superseded: "This question changed after navigation started; check the terminal.",
      supersededAfterMove: "This question changed after moving the terminal cursor; check the terminal.",
      notBlocked: "Could not confirm the terminal stayed on the same question after navigation; check the terminal.",
    },
  };
  const navResult = multiSelect
    ? await tickAndSubmit(menu, active, new Set(boundTargets.map((opt) => opt.index)))
    : await navigateAndConfirmMenu<ParsedClaudeQuestionDialog | null, ParsedClaudeQuestionOption>({
    ...menu, confirmKeys: ["enter"],
    matchTarget: (dialog) => matchLiveQuestionOption(dialog, active, boundTarget),
    checkStepScreen: ({ nextDialog, expectedNextIdx, expectedNextItem, fromIdx }) => {
      if (!nextDialog || nextDialog.key !== active.key || nextDialog.truncated || nextDialog.optionsKey !== active.optionsKey) {
        return { status: "failed", reason: "nav_dialog_changed", message: "The terminal question changed after moving the cursor; check the terminal.", clearActive: true };
      }
      if (nextDialog.ambiguousCursor) return { status: "failed", reason: "nav_ambiguous_cursor", message: "Could not uniquely identify the terminal cursor after moving it; check the terminal." };
      if (nextDialog.cursorOnSynthetic) return { status: "failed", reason: "nav_cursor_on_synthetic", message: "The terminal cursor moved onto a free-text option; check the terminal." };
      if (!nextDialog.navigable) return { status: "failed", reason: "nav_options_not_navigable", message: "The terminal options became unnavigable after moving the cursor; check the terminal." };
      const nextSelected = nextDialog.options.find((opt) => opt.highlighted);
      if (!nextSelected) return { status: "pending" };
      if (nextSelected.synthetic || isSyntheticQuestionOptionLabel(nextSelected.label)) {
        return { status: "failed", reason: "nav_cursor_on_synthetic", message: "The terminal cursor moved onto a free-text option; check the terminal." };
      }
      const nextIdx = nextDialog.options.indexOf(nextSelected);
      if (nextIdx === expectedNextIdx && sameLiveQuestionOption(nextSelected, expectedNextItem)) return { status: "settled", currentIndex: nextIdx, options: nextDialog.options };
      if (nextIdx === fromIdx) return { status: "pending" };
      return { status: "failed", reason: "nav_wrong_option", message: `The terminal moved to option #${nextSelected.index} instead of option #${expectedNextItem.index}; check the terminal.` };
    },
    sameItem: sameLiveQuestionOption,
    messages: {
      ...menu.messages,
      notSettled: `Could not confirm the terminal selection moved to option #${boundTarget.index}; check the terminal.`,
      highlightMismatchPreWrite: `Option #${boundTarget.index} is not highlighted in the terminal; answer in the terminal.`,
    },
  });
  if (!navResult.ok) return navResult.response;

  const outcome: DecisionRecord = { seq: ++state.seq, id, kind: "question", outcome: "answered", source: "paseo", transport: "screen", at: new Date().toISOString() };
  pushQuestionOutcome(state, outcome);
  state.lastResolvedKey = active.key;
  clearIfActive();
  approvalsLog.info("screen_resolve_ok", { paneId, adapter: "claude", channel: "screen", requestId: id, action: "answer", ...(multiSelect ? { optionCount: boundTargets.length } : { optionIndex: boundTarget.index }), ...(navResult.result.mode ? { mode: navResult.result.mode } : {}) });
  return { type: "resolved", outcome, mode: navResult.result.mode };
}
