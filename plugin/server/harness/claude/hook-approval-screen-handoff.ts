import type { GuardedSendKeysResult } from "../../backend/protocol.js";
import { isActionableNonOnceOption } from "../../approvals-actions.js";
import { createLogger, extractErrorCode } from "../../log.js";
import { observability } from "../../observability.js";
import type { ProcessIdentityReadOptions } from "../process-identity.js";
import { parseDialog, type ParsedDialog } from "../tui-approval-dialog.js";
import {
  checkLiveApprovalBlocked,
  matchTargetOption,
  navigateAndConfirmOption,
  sendGuardedApprovalKeys,
  verifyLiveApprovalProcessIdentity,
} from "../tui-approval-nav.js";
import { readVisibleScreen } from "../tui-approval-resolve.js";
import type {
  ApprovalContext,
  ApprovalOptionDescriptor,
  ApprovalOptionTarget,
  ConfigTarget,
  ResolveResult,
} from "../types.js";
import type { HookScreenBinding } from "./hook-approval-screen-match.js";

export {
  extractHookScreenMatchTarget,
  isUniqueHookScreenMatchForPostFallback,
  matchHookBashDialogOnScreen,
  matchHookFileDialogOnScreen,
  matchHookScreenDialog,
  resolveUniqueHookScreenBinding,
  type HookFileScreenMatchTarget,
  type HookScreenBinding,
  type HookScreenCandidateEntry,
  type HookScreenMatchTarget,
  type UniqueHookScreenBindingMatch,
} from "./hook-approval-screen-match.js";

const approvalsLog = createLogger("approvals");
const CARD_REV_SUFFIX_RE = /^(.*)#([1-9]\d*)$/;

/** Maximum elapsed time (ms) a just-resolved screen-handoff dialog key may suppress ghost TUI cards. */
export const HANDOFF_GHOST_SUPPRESS_WINDOW_MS = 3_000;
/** Maximum poll attempts a just-resolved screen-handoff dialog key may suppress ghost TUI cards. */
export const HANDOFF_GHOST_SUPPRESS_MAX_POLLS = 3;

/** Active emitted card identity & optional screen binding tracked per broker `requestId`. */
export interface HookCardBindingState {
  cardId: string;
  rev: number;
  supersedes?: string;
  binding: HookScreenBinding | null;
}

export type HookScreenHandoffResult =
  | {
      readonly ok: true;
      readonly writeResult: Extract<GuardedSendKeysResult, { type: "ok" }>;
      readonly matched: ApprovalOptionDescriptor;
      readonly dialogKey: string;
      readonly writeStartedAt: number;
      readonly deliveredAt: number;
    }
  | { readonly ok: false; readonly response: ResolveResult };

/** Parse a hook card ID (`hook-approval:<uuid>` or `hook-approval:<uuid>#<rev>`) back to its broker `requestId`. */
export function parseHookCardId(id: string): { readonly requestId: string; readonly rev: number } {
  const hashIdx = id.indexOf("#");
  if (hashIdx < 0) return { requestId: id, rev: 0 };
  const match = CARD_REV_SUFFIX_RE.exec(id);
  if (!match) return { requestId: id, rev: -1 };
  const rev = Number.parseInt(match[2]!, 10);
  if (!Number.isSafeInteger(rev) || rev < 1) return { requestId: id, rev: -1 };
  return { requestId: match[1]!, rev };
}

export type HookScreenHandoffPreflightPhase = "pre_fallback" | "post_fallback";

export type HookScreenHandoffPreflightResult =
  | { readonly ok: true; readonly liveScreenText: string; readonly live: ParsedDialog }
  | { readonly ok: false; readonly response: ResolveResult };

/** Whether `option` matches a bound option the card could offer as a button (non-once, non-trust, never a mode change). */
export function hasBoundTargetOption(binding: HookScreenBinding, option: ApprovalOptionTarget): boolean {
  if (option.workspaceTrust === true || (option.scope !== "session" && option.scope !== "persistent")) {
    return false;
  }
  return binding.options.some(
    (opt) =>
      opt.index === option.index &&
      opt.label === option.label &&
      opt.scope === option.scope &&
      isActionableNonOnceOption(opt),
  );
}

function recordAndBuildHandoffReject(params: {
  readonly paneId: string;
  readonly cardId: string;
  readonly phase: HookScreenHandoffPreflightPhase;
  readonly code: string;
  readonly message: string;
  readonly stillPending?: boolean;
  readonly reason?: string;
  readonly guardedCode?: string;
  readonly errorCode?: string;
  readonly mode?: Extract<GuardedSendKeysResult, { type: "rejected" }>["mode"];
}): { readonly ok: false; readonly response: ResolveResult } {
  observability.recordApprovalScreenRefusal(params.code);
  approvalsLog.warn("hook_screen_handoff_refused", {
    paneId: params.paneId,
    adapter: "claude",
    channel: "screen",
    requestId: params.cardId,
    action: "allow",
    phase: params.phase,
    code: params.code,
    ...(params.reason ? { reason: params.reason } : {}),
    ...(params.guardedCode ? { guardedCode: params.guardedCode } : {}),
    ...(params.errorCode ? { errorCode: params.errorCode } : {}),
    ...(params.mode ? { mode: params.mode } : {}),
  });
  return {
    ok: false,
    response: {
      type: "rejected",
      code: params.code,
      message: params.message,
      ...(params.mode ? { mode: params.mode } : {}),
      ...(params.stillPending ? { stillPending: true } : {}),
    },
  };
}

/**
 * Run all side-effect-free live verification checks before releasing the hook (`pre_fallback`)
 * and again after releasing the hook (`post_fallback`) before sending any keystroke.
 */
export async function verifyHookScreenHandoffPreconditions(params: {
  readonly phase: HookScreenHandoffPreflightPhase;
  readonly cardId: string;
  readonly binding: HookScreenBinding;
  readonly targetOption: ApprovalOptionTarget;
  readonly paneId: string;
  readonly target: ConfigTarget;
  readonly ctx: ApprovalContext;
  readonly signal?: AbortSignal;
  readonly readProcessInstanceId: (pid: number, opts?: ProcessIdentityReadOptions) => Promise<string>;
  readonly verifyUniqueMatch: (live: ParsedDialog) => boolean;
}): Promise<HookScreenHandoffPreflightResult> {
  const { phase, cardId, binding, targetOption, paneId, target, ctx, signal } = params;
  const isPre = phase === "pre_fallback";
  const phaseClause = isPre ? "before handing off to the terminal" : "after handing back to the terminal";
  const fail = (
    code: string,
    message: string,
    extra: { readonly reason?: string; readonly errorCode?: string } = {},
  ): HookScreenHandoffPreflightResult =>
    recordAndBuildHandoffReject({
      paneId,
      cardId,
      phase,
      code,
      message,
      stillPending: isPre,
      ...extra,
    });

  if (signal?.aborted) {
    return fail("unavailable", `Approval was cancelled ${phaseClause}; no keys were sent.`, { reason: "aborted" });
  }

  const blockedCheck = await checkLiveApprovalBlocked(ctx.pane.request, paneId, signal, {
    failed: () => `Could not verify live terminal status ${phaseClause}; no keys were sent. Decide in the terminal.`,
    invalid: `Could not verify live agent status ${phaseClause}; no keys were sent. Decide in the terminal.`,
    notBlocked: `The agent is no longer waiting for approval ${phaseClause}; no keys were sent.`,
  });
  if (!blockedCheck.ok) {
    return fail(blockedCheck.code, blockedCheck.message, {
      reason: blockedCheck.reason,
      errorCode: blockedCheck.errorCode,
    });
  }

  const identityCheck = await verifyLiveApprovalProcessIdentity({
    paneId,
    terminalId: ctx.pane.terminalId,
    target,
    request: ctx.pane.request,
    capabilities: ctx.capabilities,
    signal,
    readProcessInstanceId: ctx.readProcessInstanceId ?? params.readProcessInstanceId,
  });
  if (!identityCheck.ok) {
    const suffix = isPre
      ? "The hook approval was not handed off and no keys were sent."
      : "The decision was handed back to the terminal and no keys were sent.";
    return fail(identityCheck.code, `${identityCheck.message} ${suffix}`, {
      reason: identityCheck.reason,
      errorCode: identityCheck.errorCode,
    });
  }

  let liveScreenText: string;
  let live: ParsedDialog;
  try {
    liveScreenText = await readVisibleScreen(ctx, paneId, signal);
    live = parseDialog(liveScreenText, "Claude Code", "claude");
  } catch (error) {
    return fail("unavailable", `Could not read the terminal ${phaseClause}; no keys were sent. Decide in the terminal.`, {
      reason: "screen_read_failed",
      errorCode: extractErrorCode(error),
    });
  }

  if (live.key === null || live.key !== binding.dialogKey) {
    return fail(
      "dialog_changed",
      `The terminal now shows a different request ${phaseClause}; no keys were sent. Review the new card or decide in the terminal.`,
      { reason: "key_mismatch" },
    );
  }
  if (live.truncated || live.screenCutOff) {
    return fail(
      "truncated_dialog",
      `Part of this approval dialog is cut off in the terminal ${phaseClause}; no keys were sent. Inspect and decide in the terminal.`,
      { reason: live.truncationReason ?? "screen_cutoff" },
    );
  }
  if ((live.optionsKey ?? null) !== binding.optionsKey) {
    return fail(
      "dialog_changed",
      `The terminal options changed ${phaseClause}; no keys were sent. Review the new card or decide in the terminal.`,
      { reason: "options_changed" },
    );
  }

  const optMatch = matchTargetOption({
    live,
    activeKey: binding.dialogKey,
    activeOptionsKey: binding.optionsKey,
    target: targetOption,
  });
  if (!optMatch.ok) {
    const suffix = isPre
      ? "The hook approval was not handed off and no keys were sent."
      : "The decision was handed back to the terminal and no keys were sent.";
    return fail(optMatch.code, `${optMatch.message} ${suffix}`, { reason: optMatch.reason });
  }

  if (!params.verifyUniqueMatch(live)) {
    return fail(
      "unsafe_selection",
      `Could not uniquely match this approval card to the live terminal dialog ${phaseClause}; no keys were sent.${isPre ? "" : " Decide in the terminal."}`,
      { reason: "ambiguous_or_unmatched_dialog" },
    );
  }

  return { ok: true, liveScreenText, live };
}

/**
 * Execute verified screen-path option selection immediately after `broker.fallback(id, "non_once_option")`.
 *
 * Re-verifies live `agent_status === "blocked"`, uncached foreground PID + fresh `processInstanceId`,
 * exact `(dialogKey, optionsKey)` + target option + unique 1:1 dialog match on a freshly read screen
 * before sending any key. Pre-write mismatches send ZERO keys and report an honest terminal handoff;
 * any error after the first key latches `uncertain` and never resends.
 */
export async function executeHookScreenHandoff(params: {
  readonly cardId: string;
  readonly binding: HookScreenBinding;
  readonly targetOption: ApprovalOptionTarget;
  readonly paneId: string;
  readonly target: ConfigTarget;
  readonly ctx: ApprovalContext;
  readonly signal?: AbortSignal;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly navSettleDelaysMs?: readonly number[];
  readonly readProcessInstanceId: (pid: number, opts?: ProcessIdentityReadOptions) => Promise<string>;
  readonly verifyUniqueMatch: (live: ParsedDialog) => boolean;
  readonly now: () => number;
}): Promise<HookScreenHandoffResult> {
  const { cardId, binding, targetOption, paneId, target, ctx, signal } = params;
  let writeStartedAt: number | undefined;

  const reject = (
    code: string,
    message: string,
    extra: {
      readonly reason?: string;
      readonly guardedCode?: string;
      readonly errorCode?: string;
      readonly mode?: Extract<GuardedSendKeysResult, { type: "rejected" }>["mode"];
    } = {},
  ): { readonly ok: false; readonly response: ResolveResult } =>
    recordAndBuildHandoffReject({ paneId, cardId, phase: "post_fallback", code, message, ...extra });

  const uncertain = (reason: string, message: string, errorCode?: string): ResolveResult => {
    observability.recordApprovalScreenRefusal("uncertain");
    approvalsLog.warn("hook_screen_handoff_uncertain", {
      paneId,
      adapter: "claude",
      channel: "screen",
      requestId: cardId,
      action: "allow",
      reason,
      ...(errorCode ? { errorCode } : {}),
    });
    return { type: "uncertain", message };
  };

  const verifyLiveBlocked = () =>
    checkLiveApprovalBlocked(ctx.pane.request, paneId, signal, {
      failed: () => "Could not verify live terminal status after handing back to the terminal; no keys were sent. Decide in the terminal.",
      invalid: "Could not verify live agent status after handing back to the terminal; no keys were sent. Decide in the terminal.",
      notBlocked: "The agent is no longer waiting for approval after handing back to the terminal; no keys were sent.",
    });

  const preflight = await verifyHookScreenHandoffPreconditions({
    phase: "post_fallback",
    cardId,
    binding,
    targetOption,
    paneId,
    target,
    ctx,
    signal,
    readProcessInstanceId: params.readProcessInstanceId,
    verifyUniqueMatch: params.verifyUniqueMatch,
  });
  if (!preflight.ok) return preflight;
  const { liveScreenText, live } = preflight;

  const sendGuardedKeys = (keysToSend: readonly string[], screenSnapshot: string, postWrite = false) =>
    sendGuardedApprovalKeys({
      request: ctx.pane.request,
      paneId,
      expectedPid: target.pid,
      keys: keysToSend,
      screenSnapshot,
      signal,
      postWrite,
      isStillActive: () => !signal?.aborted,
      onNotActive: () =>
        reject("unavailable", "Approval was cancelled after handing back to the terminal; no keys were sent.", { reason: "aborted" }).response,
      onBeforeRequest: () => {
        if (writeStartedAt === undefined) writeStartedAt = params.now();
      },
      onPreWriteReject: (code, message, extra) => reject(code, message, extra).response,
      onUncertain: uncertain,
      preWriteMessages: {
        screenChanged:
          "The terminal screen changed after handing back to the terminal; no keys were sent. Review the new card or decide in the terminal.",
        processChanged: "The foreground process in the terminal changed after handing back to the terminal; no keys were sent.",
        unavailable: "Could not verify the terminal after handing back to the terminal; no keys were sent. Decide in the terminal.",
      },
    });

  const navResult = await navigateAndConfirmOption({
    activeKey: binding.dialogKey,
    activeOptionsKey: binding.optionsKey,
    targetOption,
    initialScreenText: liveScreenText,
    initialDialog: live,
    approveKeys: ["enter"],
    paneId,
    terminalId: ctx.pane.terminalId,
    target,
    request: ctx.pane.request,
    capabilities: ctx.capabilities,
    label: "Claude Code",
    harness: "claude",
    signal,
    sleep: params.sleep,
    settleDelaysMs: params.navSettleDelaysMs,
    readProcessInstanceId: ctx.readProcessInstanceId ?? params.readProcessInstanceId,
    readScreen: () => readVisibleScreen(ctx, paneId, signal),
    isStillActive: () => !signal?.aborted,
    clearIfActive: () => {},
    verifyLiveBlocked,
    sendGuardedKeys,
    onPreWriteReject: (code, message, reason) =>
      reject(code, `${message} The decision was handed back to the terminal and no keys were sent.`, { reason }).response,
    onUncertain: uncertain,
  });

  if (!navResult.ok) return { ok: false, response: navResult.response };

  const deliveredAt = params.now();
  approvalsLog.info("hook_screen_handoff_ok", {
    paneId,
    adapter: "claude",
    channel: "screen",
    requestId: cardId,
    action: "allow",
    optionScope: navResult.matched.scope ?? targetOption.scope,
    ...(navResult.result.mode ? { mode: navResult.result.mode } : {}),
  });
  return {
    ok: true,
    writeResult: navResult.result,
    matched: navResult.matched,
    dialogKey: binding.dialogKey,
    writeStartedAt: writeStartedAt ?? deliveredAt,
    deliveredAt,
  };
}
