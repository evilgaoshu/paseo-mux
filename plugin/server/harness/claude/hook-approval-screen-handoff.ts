import path from "node:path";
import type { GuardedSendKeysResult } from "../../backend/protocol.js";
import { createLogger, extractErrorCode } from "../../log.js";
import { observability } from "../../observability.js";
import type { ProcessIdentityReadOptions } from "../process-identity.js";
import { computeAllowScope, parseDialog, type ParsedDialog } from "../tui-approval-dialog.js";
import { matchesHookCommandOnScreen } from "../tui-approval-hook.js";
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
import type { AllowedClaudeHookTool } from "./hook-approval-format.js";

const approvalsLog = createLogger("approvals");
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CARD_REV_SUFFIX_RE = /^(.*)#([1-9]\d*)$/;

/** Maximum elapsed time (ms) a just-resolved screen-handoff dialog key may suppress ghost TUI cards. */
export const HANDOFF_GHOST_SUPPRESS_WINDOW_MS = 3_000;
/** Maximum poll attempts a just-resolved screen-handoff dialog key may suppress ghost TUI cards. */
export const HANDOFF_GHOST_SUPPRESS_MAX_POLLS = 3;

const FILE_TOOL_HEADER_RES: Readonly<Record<"Edit" | "Write" | "NotebookEdit", RegExp>> = {
  Write: /^(?:create file|write file|edit file|file edit)$/i,
  Edit: /^(?:edit file|file edit|write file)$/i,
  NotebookEdit: /^(?:edit file|file edit|write file|edit notebook)$/i,
};

/** Runtime-private raw match payload; NEVER stored on broker `meta`, logged, serialized, or exposed. */
export type HookScreenMatchTarget =
  | { readonly kind: "bash"; readonly command: string }
  | {
      readonly kind: "file";
      readonly toolName: "Edit" | "Write" | "NotebookEdit";
      readonly filePath: string;
      readonly cwd?: string;
    };

/** Verified live screen dialog bound to an emitted main-thread hook approval card. */
export interface HookScreenBinding {
  readonly dialogKey: string;
  readonly optionsKey: string;
  readonly options: readonly ApprovalOptionDescriptor[];
  readonly optionsNavigable: true;
}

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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

/** Extract a runtime-private screen match target from validated `tool_input` (main-thread non-truncated cards only). */
export function extractHookScreenMatchTarget(
  toolName: AllowedClaudeHookTool,
  toolInput: unknown,
  sessionCwd?: string,
): HookScreenMatchTarget | null {
  if (!isPlainObject(toolInput)) return null;
  if (toolName === "Bash") {
    const command = toolInput.command;
    if (typeof command !== "string" || command.trim().length === 0) return null;
    return { kind: "bash", command };
  }
  const rawPath =
    toolName === "NotebookEdit"
      ? typeof toolInput.notebook_path === "string"
        ? toolInput.notebook_path
        : toolInput.file_path
      : toolInput.file_path;
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) return null;
  const trimmedCwd = typeof sessionCwd === "string" && sessionCwd.trim().length > 0 ? sessionCwd.trim() : undefined;
  return { kind: "file", toolName, filePath: rawPath.trim(), ...(trimmedCwd ? { cwd: trimmedCwd } : {}) };
}

function normalizeComparePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  const normalized = path.posix.normalize(trimmed.replace(/\\/g, "/"));
  if (!normalized || normalized === ".") return null;
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

/**
 * Strict fail-closed matcher verifying a live file-tool dialog (`Write` / `Edit` / `NotebookEdit`)
 * displays the exact normalized `rawFilePath` (or exact `sessionCwd`-relative path when inside `sessionCwd`).
 */
export function matchHookFileDialogOnScreen(
  dialog: ParsedDialog,
  toolName: "Edit" | "Write" | "NotebookEdit",
  rawFilePath: string,
  sessionCwd?: string,
): boolean {
  if (dialog.key === null || dialog.truncated || dialog.screenCutOff || dialog.commandCandidate) return false;
  if (dialog.detail?.type !== "plain_text") return false;
  if (typeof dialog.detail.label !== "string" || typeof dialog.detail.text !== "string") return false;
  if (!FILE_TOOL_HEADER_RES[toolName].test(dialog.detail.label.trim())) return false;

  const firstLine = dialog.detail.text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return false;

  const displayed = normalizeComparePath(firstLine);
  const normRaw = normalizeComparePath(rawFilePath);
  if (!displayed || !normRaw) return false;
  if (displayed === normRaw) return true;

  if (sessionCwd) {
    const normCwd = normalizeComparePath(sessionCwd);
    if (normCwd && path.posix.isAbsolute(normRaw) && path.posix.isAbsolute(normCwd)) {
      const rel = path.posix.relative(normCwd, normRaw);
      if (rel && rel !== "." && rel !== ".." && !rel.startsWith("../") && !path.posix.isAbsolute(rel)) {
        return displayed === rel;
      }
    }
  }
  return false;
}

/** Match a live parsed screen dialog to a waiting main-thread hook request when secondary non-once options exist. */
export function matchHookScreenDialog(
  dialog: ParsedDialog,
  target: HookScreenMatchTarget,
): HookScreenBinding | null {
  if (dialog.key === null || dialog.truncated || dialog.screenCutOff) return null;
  if (dialog.optionsNavigable !== true || !dialog.optionsKey || dialog.options.length === 0) return null;
  if (computeAllowScope(dialog) !== "once") return null;
  const hasNonOnce = dialog.options.some(
    (opt) => (opt.scope === "session" || opt.scope === "persistent") && opt.workspaceTrust !== true,
  );
  if (!hasNonOnce) return null;

  const matched =
    target.kind === "bash"
      ? matchesHookCommandOnScreen(dialog, target.command)
      : matchHookFileDialogOnScreen(dialog, target.toolName, target.filePath, target.cwd);
  if (!matched) return null;

  return {
    dialogKey: dialog.key,
    optionsKey: dialog.optionsKey,
    options: dialog.options,
    optionsNavigable: true,
  };
}

/** Minimal active main-thread hook entry metadata used for 1:1 live screen disambiguation. */
export interface HookScreenCandidateEntry {
  readonly requestId: string;
  readonly state: string;
  readonly truncated: boolean;
}

/** Unique live screen dialog binding matched to exactly one waiting, non-truncated main-thread hook entry. */
export interface UniqueHookScreenBindingMatch {
  readonly requestId: string;
  readonly binding: HookScreenBinding;
}

export type HookScreenHandoffPreflightPhase = "pre_fallback" | "post_fallback";

export type HookScreenHandoffPreflightResult =
  | { readonly ok: true; readonly liveScreenText: string; readonly live: ParsedDialog }
  | { readonly ok: false; readonly response: ResolveResult };

/**
 * Match a live parsed screen dialog against ALL active owned main-thread hook entries on a session
 * and return a binding ONLY when the dialog matches a unique entry that is `waiting` and not truncated.
 *
 * Fail-closed: if multiple active main-thread entries exist and any lacks a match target, or if >= 2
 * entries match the live screen dialog, returns `null` so NONE of them bind secondary screen options.
 */
export function resolveUniqueHookScreenBinding(
  dialog: ParsedDialog,
  mainThreadEntries: readonly HookScreenCandidateEntry[],
  getMatchTarget: (requestId: string) => HookScreenMatchTarget | undefined,
): UniqueHookScreenBindingMatch | null {
  if (mainThreadEntries.length === 0) return null;
  if (dialog.key === null || dialog.truncated || dialog.screenCutOff) return null;
  const matches: Array<{ readonly entry: HookScreenCandidateEntry; readonly binding: HookScreenBinding }> = [];
  for (const entry of mainThreadEntries) {
    const target = getMatchTarget(entry.requestId);
    if (!target) {
      if (mainThreadEntries.length > 1) return null;
      continue;
    }
    const binding = matchHookScreenDialog(dialog, target);
    if (binding) {
      matches.push({ entry, binding });
      if (matches.length > 1) return null;
    }
  }
  if (matches.length !== 1) return null;
  const single = matches[0]!;
  if (single.entry.state !== "waiting" || single.entry.truncated) return null;
  return { requestId: single.entry.requestId, binding: single.binding };
}

/**
 * Post-fallback uniqueness check using `selfMatchTarget` snapshotted before `broker.fallback`:
 * requires `selfMatchTarget` to match `dialog` and ZERO other active main-thread entries to match
 * (failing closed if any other active entry lacks a match target).
 */
export function isUniqueHookScreenMatchForPostFallback(
  dialog: ParsedDialog,
  selfRequestId: string,
  selfMatchTarget: HookScreenMatchTarget,
  otherMainThreadEntries: readonly HookScreenCandidateEntry[],
  getMatchTarget: (requestId: string) => HookScreenMatchTarget | undefined,
): boolean {
  if (matchHookScreenDialog(dialog, selfMatchTarget) === null) return false;
  for (const other of otherMainThreadEntries) {
    if (other.requestId === selfRequestId) continue;
    const target = getMatchTarget(other.requestId);
    if (!target) return false;
    if (matchHookScreenDialog(dialog, target) !== null) return false;
  }
  return true;
}

/** Whether `option` matches a non-once, non-trust option bound on `binding`. */
export function hasBoundTargetOption(binding: HookScreenBinding, option: ApprovalOptionTarget): boolean {
  if (option.workspaceTrust === true || (option.scope !== "session" && option.scope !== "persistent")) {
    return false;
  }
  return binding.options.some(
    (opt) =>
      opt.index === option.index &&
      opt.label === option.label &&
      opt.scope === option.scope &&
      opt.workspaceTrust !== true,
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
