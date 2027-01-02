import { remoteHostOf } from "../../shared/remote.js";
import { hashGuardedScreen } from "../backend/guarded-write.js";
import {
  AgentInfoSchema, GuardedSendKeysResultSchema, PaneProcessIdentityResultSchema, PaneProcessInfoResultSchema,
  type GuardedSendKeysResult, type PaneProcessInfo,
} from "../backend/protocol.js";
import { extractErrorCode } from "../log.js";
import { processInstanceId, type ProcessIdentityReadOptions } from "./process-identity.js";
import type { BackendCapabilities, BackendRequestFn, ConfigTarget, ResolveResult } from "./types.js";

/** Default settle polling delays (ms) after each single-step arrow key. */
export const APPROVAL_NAV_SETTLE_DELAYS_MS = [80, 120, 200, 300, 400] as const;

/** Hard cap on single-step arrow moves per menu confirmation. */
export const MAX_APPROVAL_NAV_STEPS = 8;

export type LiveProcessIdentityCheckResult =
  | { readonly ok: true; readonly procInfo: PaneProcessInfo; readonly isRemote: boolean }
  | { readonly ok: false; readonly code: "unavailable" | "identity_mismatch"; readonly reason: string; readonly message: string; readonly errorCode?: string };

export type LiveBlockedCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "unavailable" | "already_resolved"; readonly reason: string; readonly message: string; readonly errorCode?: string };

export type GuardedKeyWriteAttempt =
  | { readonly ok: true; readonly result: Extract<GuardedSendKeysResult, { type: "ok" }> }
  | { readonly ok: false; readonly uncertain: boolean; readonly response: ResolveResult };

export type MenuTargetMatchResult<TItem> =
  | { readonly ok: true; readonly target: TItem; readonly targetIndex: number; readonly currentIndex: number; readonly options: readonly TItem[]; readonly highlighted: TItem }
  | { readonly ok: false; readonly code: "dialog_changed" | "truncated_dialog" | "unsafe_selection" | "invalid_decision"; readonly reason: string; readonly message: string };

export type MenuStepCheckResult<TItem> =
  | { readonly status: "settled"; readonly currentIndex: number; readonly options: readonly TItem[] }
  | { readonly status: "pending" }
  | { readonly status: "failed"; readonly reason: string; readonly message: string; readonly clearActive?: boolean };

export interface MenuNavMessages {
  readonly cancelled?: string;
  readonly cancelledAfterMove?: string;
  readonly superseded?: string;
  readonly supersededAfterMove?: string;
  readonly notBlocked?: string;
  readonly identityFailed?: string;
  readonly stepWriteRejected?: string;
  readonly screenReadFailed?: (error: unknown) => string;
  readonly notSettled?: string;
  readonly highlightMismatchUncertain?: string;
  readonly highlightMismatchPreWrite?: string;
  readonly confirmRejected?: string;
}

export interface NavigateAndConfirmMenuParams<TDialog, TItem> {
  readonly initialScreenText: string;
  readonly initialDialog: TDialog;
  readonly confirmKeys: readonly string[];
  /** Keys of the same decision were sent before this call: live state is verified before its first key too, and every failure is `uncertain`. */
  readonly continued?: boolean;
  readonly paneId: string;
  readonly terminalId: string;
  readonly target: ConfigTarget;
  readonly request: BackendRequestFn;
  readonly capabilities?: BackendCapabilities;
  readonly signal?: AbortSignal;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly settleDelaysMs?: readonly number[];
  readonly maxSteps?: number;
  readonly readProcessInstanceId?: (pid: number, opts?: ProcessIdentityReadOptions) => Promise<string>;
  readonly readScreen: () => Promise<string>;
  readonly parseScreen: (screenText: string) => TDialog;
  readonly matchTarget: (dialog: TDialog) => MenuTargetMatchResult<TItem>;
  readonly checkStepScreen: (params: { readonly nextDialog: TDialog; readonly expectedNextIdx: number; readonly expectedNextItem: TItem; readonly fromIdx: number }) => MenuStepCheckResult<TItem>;
  readonly sameItem: (a: TItem, b: TItem) => boolean;
  readonly isStillActive: () => boolean;
  readonly clearIfActive: () => void;
  readonly verifyLiveBlocked: () => Promise<LiveBlockedCheckResult>;
  readonly sendGuardedKeys: (keys: readonly string[], screenSnapshot: string, postWrite?: boolean) => Promise<GuardedKeyWriteAttempt>;
  readonly onPreWriteReject: (code: string, message: string, reason: string) => ResolveResult;
  readonly onUncertain: (reason: string, message: string, errorCode?: string) => ResolveResult;
  readonly messages?: MenuNavMessages;
}

export type NavigateAndConfirmMenuResult<TDialog, TItem> =
  | { readonly ok: true; readonly result: Extract<GuardedSendKeysResult, { type: "ok" }>; readonly live: TDialog; readonly matched: TItem }
  | { readonly ok: false; readonly response: ResolveResult };

export function normalizeExpectedInstanceId(instanceId: string): string {
  const stripped = instanceId.startsWith("backend:") ? instanceId.slice("backend:".length) : instanceId;
  const pipeIdx = stripped.lastIndexOf("|");
  return pipeIdx >= 0 ? stripped.slice(0, pipeIdx) : stripped;
}

/**
 * Verify live foreground PID (always uncached `pane.process_info`) and process instance identity:
 * - Local panes: verify fresh `processInstanceId(target.pid, { fresh: true })` against `target.instanceId`.
 * - Remote panes: never call local `processInstanceId`; verify remote `pane.process_identity` when supported,
 *   otherwise rely on uncached remote `pane.process_info` + `pane.guarded_send_keys`.
 */
export async function verifyLiveApprovalProcessIdentity(params: {
  readonly paneId: string; readonly terminalId: string; readonly target: Pick<ConfigTarget, "pid" | "instanceId">;
  readonly request: BackendRequestFn; readonly capabilities?: BackendCapabilities; readonly signal?: AbortSignal;
  readonly readProcessInstanceId?: (pid: number, opts?: ProcessIdentityReadOptions) => Promise<string>;
}): Promise<LiveProcessIdentityCheckResult> {
  const fail = (code: "unavailable" | "identity_mismatch", reason: string, message: string, errorCode?: string): LiveProcessIdentityCheckResult =>
    ({ ok: false, code, reason, message, ...(errorCode ? { errorCode } : {}) });

  let procInfo: PaneProcessInfo;
  try {
    procInfo = PaneProcessInfoResultSchema.parse(await params.request("pane.process_info", { pane_id: params.paneId }, { signal: params.signal })).process_info;
  } catch (error) {
    return fail("unavailable", "process_info_failed", `Could not verify terminal process identity: ${error instanceof Error ? error.message : String(error)}`, extractErrorCode(error));
  }
  if (procInfo.foreground_unknown) return fail("unavailable", "foreground_unknown", "Could not verify terminal process identity.");
  if (procInfo.foreground_process_group_id !== params.target.pid) return fail("identity_mismatch", "pid_mismatch", "The foreground process in the terminal changed.");

  const expectedRaw = params.target.instanceId?.trim() ?? "";
  const isRemote =
    remoteHostOf(params.paneId) !== null || remoteHostOf(params.terminalId) !== null ||
    expectedRaw.startsWith("remote:") || expectedRaw.startsWith("backend:remote:");

  if (!isRemote) {
    if (!expectedRaw) return fail("unavailable", "missing_instance_id", "Could not verify terminal process identity.");
    const readInstanceId = params.readProcessInstanceId ?? ((pid: number, opts?: ProcessIdentityReadOptions) => processInstanceId(pid, opts));
    let liveInstanceId: string;
    try {
      liveInstanceId = await readInstanceId(params.target.pid, { fresh: true });
    } catch (error) {
      return fail("unavailable", "instance_id_unavailable", "Could not verify terminal process identity.", extractErrorCode(error));
    }
    if (!liveInstanceId || liveInstanceId !== normalizeExpectedInstanceId(expectedRaw)) {
      return fail("identity_mismatch", "instance_id_mismatch", "The foreground process in the terminal changed.");
    }
    return { ok: true, procInfo, isRemote: false };
  }

  // Remote pane: NEVER inspect local /proc or local ps. Verify remote `pane.process_identity` when supported.
  if (expectedRaw && params.capabilities?.processIdentity.remote !== false) {
    let rawIdentity: unknown;
    try {
      rawIdentity = await params.request("pane.process_identity", { pane_id: params.paneId }, { signal: params.signal });
    } catch (error) {
      return fail("unavailable", "remote_process_identity_failed", "Could not verify remote terminal process identity.", extractErrorCode(error));
    }
    const parsed = PaneProcessIdentityResultSchema.safeParse(rawIdentity);
    if (!parsed.success) {
      const isEmptyMock = rawIdentity !== null && typeof rawIdentity === "object" && !Array.isArray(rawIdentity) && Object.keys(rawIdentity as Record<string, unknown>).length === 0;
      if (params.capabilities?.processIdentity.remote === true || !isEmptyMock) {
        return fail("unavailable", "remote_process_identity_invalid", "Could not verify remote terminal process identity.");
      }
    } else if (parsed.data.supported) {
      if (!parsed.data.remote || !parsed.data.instanceId) return fail("unavailable", "remote_process_identity_invalid", "Could not verify remote terminal process identity.");
      if (parsed.data.pid !== params.target.pid || parsed.data.instanceId !== normalizeExpectedInstanceId(expectedRaw)) {
        return fail("identity_mismatch", "remote_instance_id_mismatch", "The foreground process in the terminal changed.");
      }
    } else if (params.capabilities?.processIdentity.remote === true) {
      return fail("unavailable", "remote_process_identity_unsupported", "Could not verify remote terminal process identity.");
    }
  }
  return { ok: true, procInfo, isRemote: true };
}

/** Verify live `agent_status === "blocked"` via `agent.get` (fails closed on error or non-blocked status). */
export async function checkLiveApprovalBlocked(
  request: BackendRequestFn,
  paneId: string,
  signal?: AbortSignal,
  messages?: { readonly failed?: (error: unknown) => string; readonly invalid?: string; readonly notBlocked?: string },
): Promise<LiveBlockedCheckResult> {
  let raw: unknown;
  try {
    raw = await request("agent.get", { target: paneId }, { signal });
  } catch (error) {
    return {
      ok: false, code: "unavailable", reason: "agent_get_failed",
      message: messages?.failed ? messages.failed(error) : `Could not verify live terminal status before sending key: ${error instanceof Error ? error.message : String(error)}`,
      errorCode: extractErrorCode(error),
    };
  }
  const parsed = raw && typeof raw === "object" ? AgentInfoSchema.safeParse((raw as { agent?: unknown }).agent) : null;
  if (!parsed?.success) return { ok: false, code: "unavailable", reason: "agent_get_invalid", message: messages?.invalid ?? "Could not verify live agent status before sending key." };
  if (parsed.data.agent_status !== "blocked") return { ok: false, code: "already_resolved", reason: "not_blocked", message: messages?.notBlocked ?? "The agent is no longer waiting for approval." };
  return { ok: true };
}

/**
 * Send keys via `pane.guarded_send_keys` with `approval_dialog` screen hash and `expected_pid`,
 * latching `uncertain` on any post-write rejection, malformed reply, or transport error.
 */
export async function sendGuardedApprovalKeys(params: {
  readonly request: BackendRequestFn; readonly paneId: string; readonly expectedPid: number;
  readonly keys: readonly string[]; readonly screenSnapshot: string; readonly signal?: AbortSignal;
  readonly postWrite?: boolean; readonly isStillActive?: () => boolean; readonly onNotActive?: () => ResolveResult;
  readonly onBeforeRequest?: () => void; readonly onClearIfActive?: () => void;
  readonly onPreWriteReject: (code: string, message: string, extra: { readonly guardedCode: "screen_changed" | "process_changed" | "unavailable"; readonly mode: Extract<GuardedSendKeysResult, { type: "rejected" }>["mode"] }) => ResolveResult;
  readonly onUncertain: (reason: string, message: string, errorCode?: string) => ResolveResult;
  readonly preWriteMessages?: { readonly screenChanged?: string; readonly processChanged?: string; readonly unavailable?: string };
}): Promise<GuardedKeyWriteAttempt> {
  const postWrite = params.postWrite === true;
  if (params.isStillActive && !params.isStillActive()) {
    return postWrite
      ? { ok: false, uncertain: true, response: params.onUncertain("nav_superseded", "This approval request changed after navigation started; check the terminal.") }
      : { ok: false, uncertain: false, response: params.onNotActive?.() ?? { type: "rejected", code: "not_pending", message: "This approval request is no longer active." } };
  }
  params.onBeforeRequest?.();
  let writeResult: GuardedSendKeysResult;
  try {
    const raw = await params.request(
      "pane.guarded_send_keys",
      {
        pane_id: params.paneId, keys: params.keys,
        expected_screen_hash: hashGuardedScreen(params.screenSnapshot, "approval_dialog"),
        expected_pid: params.expectedPid, screen: { source: "visible", strip_ansi: true }, screen_hash_mode: "approval_dialog",
      },
      { signal: params.signal },
    );
    const parsed = GuardedSendKeysResultSchema.safeParse(raw);
    if (!parsed.success) return { ok: false, uncertain: true, response: params.onUncertain("malformed_guarded_reply", "Unexpected pane.guarded_send_keys reply.") };
    writeResult = parsed.data;
  } catch (error) {
    return { ok: false, uncertain: true, response: params.onUncertain("guarded_send_error", error instanceof Error ? error.message : String(error), extractErrorCode(error)) };
  }
  if (writeResult.type === "rejected") {
    if (writeResult.code === "screen_changed" || writeResult.code === "process_changed") params.onClearIfActive?.();
    if (postWrite) {
      return {
        ok: false, uncertain: true,
        response: params.onUncertain(
          `nav_write_${writeResult.code}`,
          writeResult.code === "process_changed"
            ? "The foreground process in the terminal changed after navigation started; check the terminal."
            : "The terminal changed before the next key could be sent; check the terminal.",
        ),
      };
    }
    const mode = writeResult.mode;
    if (writeResult.code === "screen_changed") {
      return { ok: false, uncertain: false, response: params.onPreWriteReject("dialog_changed", params.preWriteMessages?.screenChanged ?? "The terminal screen changed before the key could be sent; review the new card or decide in the terminal.", { guardedCode: "screen_changed", mode }) };
    }
    if (writeResult.code === "process_changed") {
      return { ok: false, uncertain: false, response: params.onPreWriteReject("identity_mismatch", params.preWriteMessages?.processChanged ?? (writeResult.message || "The foreground process in the terminal changed."), { guardedCode: "process_changed", mode }) };
    }
    return { ok: false, uncertain: false, response: params.onPreWriteReject("unavailable", params.preWriteMessages?.unavailable ?? (writeResult.message || "Could not verify the terminal before sending key."), { guardedCode: "unavailable", mode }) };
  }
  return { ok: true, result: writeResult };
}

/**
 * Shared single-step guarded arrow (`up`/`down`) + `Enter` menu navigation loop with per-step
 * live re-read/re-verify and a strict post-first-write `uncertain` latch.
 * Never sends bare digit/letter shortcuts and never combines arrow keys with Enter in one write.
 */
export async function navigateAndConfirmMenu<TDialog, TItem>(
  params: NavigateAndConfirmMenuParams<TDialog, TItem>,
): Promise<NavigateAndConfirmMenuResult<TDialog, TItem>> {
  const settleDelaysMs = params.settleDelaysMs ?? APPROVAL_NAV_SETTLE_DELAYS_MS;
  const maxSteps = params.maxSteps ?? MAX_APPROVAL_NAV_STEPS;
  const msg = params.messages;
  const failUncertain = (reason: string, message: string, errorCode?: string): NavigateAndConfirmMenuResult<TDialog, TItem> =>
    ({ ok: false, response: params.onUncertain(reason, message, errorCode) });

  let liveScreenText = params.initialScreenText;
  let live = params.initialDialog;

  let anyKeySent = params.continued === true;
  const initialMatch = params.matchTarget(live);
  if (!initialMatch.ok) {
    if (initialMatch.code === "dialog_changed") params.clearIfActive();
    if (anyKeySent) return failUncertain(`nav_${initialMatch.reason}`, initialMatch.message);
    return { ok: false, response: params.onPreWriteReject(initialMatch.code, initialMatch.message, initialMatch.reason) };
  }

  let currentIndex = initialMatch.currentIndex;
  let currentOptions = initialMatch.options;
  const totalSteps = Math.abs(initialMatch.targetIndex - currentIndex);
  if (totalSteps > maxSteps) {
    if (anyKeySent) return failUncertain("nav_steps_exceeded", "Too many terminal option steps to navigate safely; check the terminal.");
    return { ok: false, response: params.onPreWriteReject("unsafe_selection", "Too many terminal option steps to navigate safely; decide in the terminal.", "nav_steps_exceeded") };
  }

  const dir = initialMatch.targetIndex > currentIndex ? "down" : "up";
  const stepDelta = initialMatch.targetIndex > currentIndex ? 1 : -1;

  const reverifyLiveState = async (): Promise<NavigateAndConfirmMenuResult<TDialog, TItem> | null> => {
    if (params.signal?.aborted) return failUncertain("nav_cancelled", msg?.cancelled ?? "Approval was cancelled after navigation started; check the terminal.");
    if (!params.isStillActive()) return failUncertain("nav_superseded", msg?.superseded ?? "This approval request changed after navigation started; check the terminal.");
    const blocked = await params.verifyLiveBlocked();
    if (!blocked.ok) {
      if (blocked.code === "already_resolved") params.clearIfActive();
      return failUncertain(`nav_${blocked.reason}`, msg?.notBlocked ?? "Could not confirm the terminal stayed on the same approval after navigation; check the terminal.", blocked.errorCode);
    }
    const identity = await verifyLiveApprovalProcessIdentity({
      paneId: params.paneId, terminalId: params.terminalId, target: params.target, request: params.request,
      capabilities: params.capabilities, signal: params.signal, readProcessInstanceId: params.readProcessInstanceId,
    });
    if (!identity.ok) {
      if (identity.code === "identity_mismatch") params.clearIfActive();
      return failUncertain(`nav_${identity.reason}`, msg?.identityFailed ?? "The terminal process identity could not be re-verified after navigation; check the terminal.", identity.errorCode);
    }
    return params.isStillActive() ? null : failUncertain("nav_superseded", msg?.superseded ?? "This approval request changed after navigation started; check the terminal.");
  };

  for (let step = 0; step < totalSteps; step++) {
    const fromIdx = currentIndex;
    const expectedNextIdx = fromIdx + stepDelta;
    const expectedNextOpt = currentOptions[expectedNextIdx];
    if (expectedNextOpt === undefined) {
      return anyKeySent
        ? failUncertain("nav_index_missing", "Terminal option list changed during navigation; check the terminal.")
        : { ok: false, response: params.onPreWriteReject("unsafe_selection", "Could not safely navigate the terminal options; decide in the terminal.", "nav_index_missing") };
    }
    if (anyKeySent) {
      const preStepFailure = await reverifyLiveState();
      if (preStepFailure) return preStepFailure;
    }

    const stepWrite = await params.sendGuardedKeys([dir], liveScreenText, anyKeySent);
    if (!stepWrite.ok) {
      return anyKeySent && !stepWrite.uncertain
        ? failUncertain("nav_step_write_rejected", msg?.stepWriteRejected ?? "Terminal state changed during option navigation; check the terminal.")
        : { ok: false, response: stepWrite.response };
    }
    anyKeySent = true;

    let stepSettled = false;
    for (const delayMs of settleDelaysMs) {
      try { await params.sleep(delayMs, params.signal); }
      catch { return failUncertain("nav_cancelled", msg?.cancelledAfterMove ?? "Approval was cancelled after moving the terminal cursor; check the terminal."); }
      if (params.signal?.aborted) return failUncertain("nav_cancelled", msg?.cancelledAfterMove ?? "Approval was cancelled after moving the terminal cursor; check the terminal.");
      let nextScreenText: string;
      try { nextScreenText = await params.readScreen(); }
      catch (error) {
        return failUncertain("nav_screen_read_failed", msg?.screenReadFailed ? msg.screenReadFailed(error) : `Could not verify terminal selection after moving cursor: ${error instanceof Error ? error.message : String(error)}`, extractErrorCode(error));
      }
      if (!params.isStillActive()) return failUncertain("nav_superseded", msg?.supersededAfterMove ?? "This approval request changed after moving the terminal cursor; check the terminal.");

      const nextLive = params.parseScreen(nextScreenText);
      const stepCheck = params.checkStepScreen({ nextDialog: nextLive, expectedNextIdx, expectedNextItem: expectedNextOpt, fromIdx });
      if (stepCheck.status === "failed") {
        if (stepCheck.clearActive) params.clearIfActive();
        return failUncertain(stepCheck.reason, stepCheck.message);
      }
      if (stepCheck.status === "settled") {
        liveScreenText = nextScreenText;
        live = nextLive;
        currentIndex = stepCheck.currentIndex;
        currentOptions = stepCheck.options;
        stepSettled = true;
        break;
      }
    }
    if (!stepSettled) return failUncertain("nav_not_settled", msg?.notSettled ?? "Could not confirm the terminal selection moved; check the terminal.");
  }

  if (anyKeySent) {
    const preConfirmFailure = await reverifyLiveState();
    if (preConfirmFailure) return preConfirmFailure;
  }

  const finalMatch = params.matchTarget(live);
  if (!finalMatch.ok || finalMatch.currentIndex !== finalMatch.targetIndex || !params.sameItem(finalMatch.highlighted, finalMatch.target)) {
    if (anyKeySent) {
      if (!finalMatch.ok && finalMatch.code === "dialog_changed") params.clearIfActive();
      return failUncertain(finalMatch.ok ? "nav_highlight_mismatch" : `nav_${finalMatch.reason}`, msg?.highlightMismatchUncertain ?? "Could not verify the target option remained highlighted before confirming; check the terminal.");
    }
    const code = finalMatch.ok ? "unsafe_selection" : finalMatch.code;
    if (code === "dialog_changed") params.clearIfActive();
    return {
      ok: false,
      response: params.onPreWriteReject(
        code,
        finalMatch.ok ? (msg?.highlightMismatchPreWrite ?? "The target option is not highlighted in the terminal; decide in the terminal.") : finalMatch.message,
        finalMatch.ok ? "highlight_mismatch" : finalMatch.reason,
      ),
    };
  }

  const finalWrite = await params.sendGuardedKeys(params.confirmKeys, liveScreenText, anyKeySent);
  if (!finalWrite.ok) {
    return anyKeySent && !finalWrite.uncertain
      ? failUncertain("nav_confirm_rejected", msg?.confirmRejected ?? "The terminal changed before the final confirmation key could be sent; check the terminal.")
      : { ok: false, response: finalWrite.response };
  }
  return { ok: true, result: finalWrite.result, live, matched: finalMatch.target };
}
