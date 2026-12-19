import type { GuardedSendKeysResult } from "../backend/protocol.js";
import { isDialogOptionsNavigable, isModeChangingOptionLabel, isOptionLabelTruncated, type ApprovalHarnessId } from "./approval-options.js";
import type { ProcessIdentityReadOptions } from "./process-identity.js";
import { isConfirmableOnceOption, isWorkspaceTrustOption, parseDialog, type ParsedDialog } from "./tui-approval-dialog.js";
import {
  APPROVAL_NAV_SETTLE_DELAYS_MS,
  MAX_APPROVAL_NAV_STEPS,
  checkLiveApprovalBlocked,
  navigateAndConfirmMenu,
  sendGuardedApprovalKeys,
  verifyLiveApprovalProcessIdentity,
  type GuardedKeyWriteAttempt,
  type LiveBlockedCheckResult,
  type LiveProcessIdentityCheckResult,
} from "./tui-menu-nav.js";
import type {
  ApprovalAllowScope,
  ApprovalOptionDescriptor,
  ApprovalOptionTarget,
  BackendCapabilities,
  BackendRequestFn,
  ConfigTarget,
  ResolveResult,
} from "./types.js";

export {
  APPROVAL_NAV_SETTLE_DELAYS_MS,
  MAX_APPROVAL_NAV_STEPS,
  checkLiveApprovalBlocked,
  sendGuardedApprovalKeys,
  verifyLiveApprovalProcessIdentity,
  type GuardedKeyWriteAttempt,
  type LiveBlockedCheckResult,
  type LiveProcessIdentityCheckResult,
};

export type TargetOptionMatchResult =
  | { readonly ok: true; readonly target: ApprovalOptionDescriptor; readonly targetIndex: number; readonly currentIndex: number }
  | { readonly ok: false; readonly code: "dialog_changed" | "truncated_dialog" | "unsafe_selection" | "invalid_decision"; readonly reason: string; readonly message: string };

/**
 * Refusal for an explicit Allow target that does not agree with the card's advertised scope, or `null` when it may be
 * navigated to. A card always takes its own answer (a trust card its workspace-trust option, a one-time card its
 * one-time yes); any other non-trust option only when `allowNonOnce` (cards that bind those actions 1:1). A
 * workspace-trust option is never accepted on a card that is not a trust card, and an option that changes the agent's
 * mode or stops it prompting is never accepted at all (judged from its label, so a stale or crafted target is refused).
 */
export function explicitOptionRefusal(
  option: ApprovalOptionTarget,
  cardScope: ApprovalAllowScope,
  allowNonOnce: boolean,
): { readonly reason: string; readonly message: string } | null {
  if (cardScope === "none") return { reason: "allow_scope_none", message: "This prompt cannot be allowed from Paseo; decide in the terminal." };
  if (option.workspaceTrust === true) {
    return cardScope === "trust" ? null : { reason: "option_outside_card_scope", message: "That option was not offered on this card; decide in the terminal." };
  }
  if (option.scope !== "once" && isModeChangingOptionLabel(option.label)) return modeChangeRefusal(option.label);
  if ((cardScope === "once" && option.scope === "once") || allowNonOnce) return null;
  return {
    reason: "grants_beyond_once",
    message: `"${option.label.slice(0, 80)}" (${option.scope}) is not a one-time allow; decide in the terminal.`,
  };
}

function modeChangeRefusal(label: string): { readonly reason: string; readonly message: string } {
  return {
    reason: "mode_change_option",
    message: `"${label.slice(0, 80)}" changes how the agent asks for approval; choose it in the terminal.`,
  };
}

function sameOptionIdentity(a: ApprovalOptionDescriptor, b: ApprovalOptionTarget | ApprovalOptionDescriptor): boolean {
  return a.index === b.index && a.label === b.label && a.scope === b.scope && Boolean(a.workspaceTrust) === Boolean(b.workspaceTrust);
}

/** Match an explicit target option in `live` by exact `(index, label, scope, workspaceTrust)` with integrity checks. */
export function matchTargetOption(params: {
  readonly live: ParsedDialog;
  readonly activeKey: string | null;
  readonly activeOptionsKey: string | null;
  readonly target: ApprovalOptionTarget;
}): TargetOptionMatchResult {
  const { live, activeKey, activeOptionsKey, target } = params;
  const fail = (code: "dialog_changed" | "truncated_dialog" | "unsafe_selection" | "invalid_decision", reason: string, message: string): TargetOptionMatchResult => ({ ok: false, code, reason, message });

  if (target.scope !== "once" && target.scope !== "session" && target.scope !== "persistent") return fail("invalid_decision", "invalid_target_scope", "Unsupported approval option scope.");
  if (live.key === null || activeKey === null || live.key !== activeKey) {
    return fail("dialog_changed", "key_mismatch", "The terminal now shows a different request; review the new card or decide in the terminal.");
  }
  if (live.truncated) {
    const reason = live.truncationReason ?? "screen_cutoff";
    return fail("truncated_dialog", reason, reason === "card_truncated" ? "This approval request was truncated on the card; inspect the full request and decide in the terminal." : "Part of this approval dialog is cut off in the terminal; inspect the full request and decide in the terminal.");
  }
  if (activeOptionsKey === null || (live.optionsKey ?? null) !== activeOptionsKey) {
    return fail("dialog_changed", "options_changed", "The terminal options changed; review the new card or decide in the terminal.");
  }
  if (live.ambiguousCursor || !live.highlightedOption) {
    return fail("unsafe_selection", live.ambiguousCursor ? "ambiguous_cursor" : "no_selection", "Could not see which option is selected in the terminal; decide in the terminal.");
  }
  const nav = isDialogOptionsNavigable({ options: live.options, highlightedOption: live.highlightedOption, ambiguousCursor: live.ambiguousCursor, numbered: live.optionsNumbered, bottomCutOff: live.optionsBottomCutOff });
  if (!nav.navigable) return fail("unsafe_selection", nav.reason ?? "options_not_navigable", "Could not safely navigate the terminal options; decide in the terminal.");

  const matches = live.options.filter((opt) => sameOptionIdentity(opt, target));
  if (matches.length === 0) return fail("dialog_changed", "target_option_missing", "The selected option is no longer visible in the terminal; review the new card or decide in the terminal.");
  if (matches.length > 1) return fail("unsafe_selection", "ambiguous_target_option", "Multiple terminal options matched the requested choice; decide in the terminal.");

  const matched = matches[0]!;
  if (matched.truncated || isOptionLabelTruncated(matched.label)) {
    return fail("truncated_dialog", "option_truncated", "This approval option is truncated in the terminal; inspect the full request and decide in the terminal.");
  }
  if (target.scope === "once" && !isConfirmableOnceOption(matched)) return fail("unsafe_selection", "not_once_option", `The option "${matched.label.slice(0, 80)}" is not a safe one-time allow; decide in the terminal.`);
  if (target.workspaceTrust && !isWorkspaceTrustOption(matched)) return fail("unsafe_selection", "not_trust_option", `The option "${matched.label.slice(0, 80)}" is not a workspace-trust option; decide in the terminal.`);
  if (!matched.workspaceTrust && matched.scope !== "once" && (matched.modeChange === true || isModeChangingOptionLabel(matched.label))) {
    const refusal = modeChangeRefusal(matched.label);
    return fail("unsafe_selection", refusal.reason, refusal.message);
  }

  const currentIndex = live.options.indexOf(live.highlightedOption);
  const targetIndex = live.options.indexOf(matched);
  if (currentIndex < 0 || targetIndex < 0) return fail("unsafe_selection", "selection_index_missing", "Could not determine the cursor position in the terminal; decide in the terminal.");
  if (Math.abs(targetIndex - currentIndex) > MAX_APPROVAL_NAV_STEPS) return fail("unsafe_selection", "nav_steps_exceeded", "Too many terminal option steps to navigate safely; decide in the terminal.");
  return { ok: true, target: matched, targetIndex, currentIndex };
}

export interface NavigateAndConfirmParams {
  readonly activeKey: string;
  readonly activeOptionsKey: string | null;
  readonly targetOption: ApprovalOptionTarget;
  readonly initialScreenText: string;
  readonly initialDialog: ParsedDialog;
  readonly approveKeys: readonly string[];
  readonly paneId: string;
  readonly terminalId: string;
  readonly target: ConfigTarget;
  readonly request: BackendRequestFn;
  readonly capabilities?: BackendCapabilities;
  readonly label: string;
  readonly harness?: ApprovalHarnessId;
  readonly signal?: AbortSignal;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly settleDelaysMs?: readonly number[];
  readonly readProcessInstanceId?: (pid: number, opts?: ProcessIdentityReadOptions) => Promise<string>;
  readonly readScreen: () => Promise<string>;
  readonly isStillActive: () => boolean;
  readonly clearIfActive: () => void;
  readonly verifyLiveBlocked: () => Promise<LiveBlockedCheckResult>;
  readonly sendGuardedKeys: (keys: readonly string[], screenSnapshot: string, postWrite?: boolean) => Promise<GuardedKeyWriteAttempt>;
  readonly onPreWriteReject: (code: string, message: string, reason: string) => ResolveResult;
  readonly onUncertain: (reason: string, message: string, errorCode?: string) => ResolveResult;
}

export type NavigateAndConfirmResult =
  | { readonly ok: true; readonly result: Extract<GuardedSendKeysResult, { type: "ok" }>; readonly live: ParsedDialog; readonly matched: ApprovalOptionDescriptor }
  | { readonly ok: false; readonly response: ResolveResult };

/**
 * Single-step guarded arrow navigation + verified confirm with a strict post-first-write `uncertain` latch.
 * Delegates to the shared neutral menu navigation loop in `tui-menu-nav.ts`.
 */
export async function navigateAndConfirmOption(params: NavigateAndConfirmParams): Promise<NavigateAndConfirmResult> {
  return navigateAndConfirmMenu<ParsedDialog, ApprovalOptionDescriptor>({
    initialScreenText: params.initialScreenText,
    initialDialog: params.initialDialog,
    confirmKeys: params.approveKeys,
    paneId: params.paneId,
    terminalId: params.terminalId,
    target: params.target,
    request: params.request,
    capabilities: params.capabilities,
    signal: params.signal,
    sleep: params.sleep,
    settleDelaysMs: params.settleDelaysMs,
    readProcessInstanceId: params.readProcessInstanceId,
    readScreen: params.readScreen,
    parseScreen: (screenText) => parseDialog(screenText, params.label, params.harness),
    matchTarget: (live) => {
      const m = matchTargetOption({
        live,
        activeKey: params.activeKey,
        activeOptionsKey: params.activeOptionsKey,
        target: params.targetOption,
      });
      if (!m.ok) return m;
      return {
        ok: true,
        target: m.target,
        targetIndex: m.targetIndex,
        currentIndex: m.currentIndex,
        options: live.options,
        highlighted: live.highlightedOption!,
      };
    },
    checkStepScreen: ({ nextDialog, expectedNextIdx, expectedNextItem, fromIdx }) => {
      if (
        nextDialog.key !== params.activeKey ||
        nextDialog.truncated ||
        params.activeOptionsKey === null ||
        (nextDialog.optionsKey ?? null) !== params.activeOptionsKey
      ) {
        return { status: "failed", reason: "nav_dialog_changed", message: "The terminal dialog changed after moving the cursor; check the terminal.", clearActive: true };
      }
      if (nextDialog.ambiguousCursor) {
        return { status: "failed", reason: "nav_ambiguous_cursor", message: "Could not uniquely identify the terminal cursor after moving it; check the terminal." };
      }
      const nextSelected = nextDialog.highlightedOption;
      if (!nextSelected) return { status: "pending" };
      if (!isDialogOptionsNavigable({ options: nextDialog.options, highlightedOption: nextSelected, ambiguousCursor: nextDialog.ambiguousCursor, numbered: nextDialog.optionsNumbered, bottomCutOff: nextDialog.optionsBottomCutOff }).navigable) {
        return { status: "failed", reason: "nav_options_not_navigable", message: "The terminal options became unnavigable after moving the cursor; check the terminal." };
      }
      const nextIdx = nextDialog.options.indexOf(nextSelected);
      if (nextIdx === expectedNextIdx && sameOptionIdentity(nextSelected, expectedNextItem)) {
        return { status: "settled", currentIndex: nextIdx, options: nextDialog.options };
      }
      if (nextIdx === fromIdx) return { status: "pending" };
      return {
        status: "failed",
        reason: "nav_wrong_option",
        message: `The terminal moved to "${nextSelected.label.slice(0, 80)}" instead of "${expectedNextItem.label.slice(0, 80)}"; check the terminal.`,
      };
    },
    sameItem: sameOptionIdentity,
    isStillActive: params.isStillActive,
    clearIfActive: params.clearIfActive,
    verifyLiveBlocked: params.verifyLiveBlocked,
    sendGuardedKeys: params.sendGuardedKeys,
    onPreWriteReject: params.onPreWriteReject,
    onUncertain: params.onUncertain,
    messages: {
      notSettled: `Could not confirm the terminal selection moved to "${params.targetOption.label.slice(0, 80)}"; check the terminal.`,
    },
  });
}
