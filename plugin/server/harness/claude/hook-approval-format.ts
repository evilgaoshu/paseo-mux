import { readdir } from "node:fs/promises";
import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import { remoteHostOf } from "../../../shared/remote.js";
import {
  readValidatedHookEvents,
  resolveLocalPaneHookEventsTarget,
  type HookEventRecord,
  type LocalPaneHookEventsTarget,
  type ReadHookEventsOptions,
} from "../../backend/hook-events.js";
import { liveForegroundPids } from "../../backend/hook-store.js";
import { PaneProcessInfoResultSchema } from "../../backend/protocol.js";
import type { HookWirePaneHints, HookWireRequest } from "../../hook-decision-protocol.js";
import { formatHeadTailCommand, sanitizeHookText } from "../kit/hook-text-sanitize.js";
import type { ProcessIdentityReadOptions } from "../process-identity.js";
import { MAX_DIALOG_CHARS } from "../tui-approval-detail.js";
import type {
  ApprovalAllowScope,
  ApprovalContext,
  ApprovalOptionScope,
  BackendRequestFn,
  ConfigTarget,
  DecisionConfirmation,
  HarnessHostContext,
  PendingApproval,
} from "../types.js";

export const DEFAULT_HOOK_APPROVAL_WAIT_SECONDS = 30;
export const MIN_HOOK_APPROVAL_WAIT_SECONDS = 5;
export const MAX_HOOK_APPROVAL_WAIT_SECONDS = 120;
export const SUBAGENT_MAX_HOOK_WAIT_MS = 10_000;
export const DEFAULT_HOOK_CONFIRM_WINDOW_MS = 15_000;
export const HOOK_TIMEOUT_WITHDRAW_NOTE = "Hook approval timed out; falling back to terminal dialog";
export const HOOK_DISCONNECTED_WITHDRAW_NOTE = "Hook connection closed; falling back to terminal dialog";
export const HOOK_CANCELLED_WITHDRAW_NOTE = "Hook approval cancelled; falling back to terminal dialog";
export const HOOK_REPLACED_TUI_WITHDRAW_NOTE = "Replaced by direct hook approval";

export const HOOK_MAX_ANCESTORS = 64;
export const HOOK_MAX_CLOCK_SKEW_MS = 60_000;
export const MAX_DENY_FEEDBACK_CHARS = 500;
export const DEFAULT_DENY_MESSAGE = "Denied by user in Paseo.";
export const DEFAULT_STOP_MESSAGE = "Stopped by user in Paseo.";

const MIN_TEST_WAIT_ENV_MS = 100;
const MAX_TEST_WAIT_ENV_MS = 120_000;
const MAX_AGENT_TYPE_CHARS = 48;
const MAX_BASH_DESCRIPTION_CHARS = 300;
const MAIN_THREAD_MISSING_DIALOG_CANCEL_POLLS = 2;
const WAIT_MS_ENV_RE = /^\d+$/;

/** Interactive / `updatedInput` tools explicitly denied as defense in depth. */
export const CLAUDE_HOOK_INTERACTIVE_DENYLIST: ReadonlySet<string> = new Set([
  "AskUserQuestion",
  "ExitPlanMode",
  "EnterPlanMode",
  "EnterWorktree",
  "ExitWorktree",
]);

/** Strict v1 allowlist of Claude Code tools eligible for synchronous hook approval (§7.3). */
export const CLAUDE_HOOK_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "Bash",
  "Edit",
  "Write",
  "NotebookEdit",
]);

export type AllowedClaudeHookTool = "Bash" | "Edit" | "Write" | "NotebookEdit";

export interface HookCardTemplate {
  readonly toolName: string;
  readonly title: string;
  readonly reason?: string;
  readonly detail: ProviderToolCallDetail;
  readonly overviewSummarySource: NonNullable<PendingApproval["overviewSummarySource"]>;
  readonly allowScope: ApprovalAllowScope;
  readonly truncated: boolean;
  readonly truncationReason?: "card_truncated";
}

export type FormatHookCardResult =
  | { readonly ok: true; readonly card: HookCardTemplate }
  | { readonly ok: false; readonly reason: string };

export type CandidateTerminalIdsResult =
  | { readonly ok: true; readonly terminalIds: readonly string[]; readonly targets: ReadonlyMap<string, LocalPaneHookEventsTarget> }
  | { readonly ok: false; readonly reason: "remote_pane" | "invalid_pane" };

export interface MainThreadWatchState {
  sawBlocked: boolean;
  observedDialogKey: string | null;
  missingDialogPolls: number;
}

export interface HookTurnBoundary {
  readonly ts: number;
  readonly inclusive: boolean;
}

export interface HookConfirmationTracker {
  readonly requestId: string;
  readonly action: "allow" | "deny";
  readonly outcome: "approved" | "denied";
  readonly optionScope: ApprovalOptionScope;
  readonly agentId: string;
  readonly toolName: string;
  readonly entryTs: number;
  readonly writeStartedAt: number;
  readonly deliveredAt: number;
  readonly terminalResolvedBeforeWrite: boolean;
  leftBlocked: boolean;
  turnBoundary?: HookTurnBoundary;
  earliestAmbiguousToolTs?: number;
}

export interface LifecycleReadResult {
  readonly readable: boolean;
  readonly events: HookEventRecord[];
}

export type LiveHookIdentityResult =
  | { readonly ok: true; readonly livePids: ReadonlySet<number> }
  | {
      readonly ok: false;
      readonly code: "unavailable" | "identity_mismatch";
      readonly reason:
        | "invalid_ancestors"
        | "process_info_unavailable"
        | "process_changed"
        | "ancestry_mismatch"
        | "identity_probe_failed"
        | "identity_mismatch"
        | "start_time_unavailable"
        | "stale_timestamp";
      readonly message: string;
    };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Slice a string to at most `maxChars` without splitting a UTF-16 surrogate pair. */
export function safeSliceChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  let end = maxChars;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/** Sanitize optional user-supplied deny feedback for wire delivery (<= 500 chars). */
export function sanitizeDenyFeedback(feedback: string | undefined): string {
  if (typeof feedback !== "string") return "";
  const trimmed = feedback.trim();
  if (!trimmed) return "";
  return safeSliceChars(sanitizeHookText(trimmed), MAX_DENY_FEEDBACK_CHARS).trim();
}

/** Check whether a wire request targets an eligible v1 Claude tool (denylist + strict allowlist). */
export function checkClaudeHookToolEligibility(
  request: HookWireRequest,
): { readonly ok: true; readonly toolName: AllowedClaudeHookTool } | { readonly ok: false; readonly reason: string } {
  if (request.agent !== "claude") return { ok: false, reason: "unsupported_agent" };
  if (request.event !== "PermissionRequest") return { ok: false, reason: "unsupported_event" };
  if (request.toolKind === "mcp_skill" || request.raw.tool_kind === "mcp_skill") {
    return { ok: false, reason: "unsupported_tool" };
  }
  const toolName = typeof request.toolName === "string" ? request.toolName.trim() : "";
  if (!toolName || CLAUDE_HOOK_INTERACTIVE_DENYLIST.has(toolName) || !CLAUDE_HOOK_ALLOWED_TOOLS.has(toolName)) {
    return { ok: false, reason: "unsupported_tool" };
  }
  if (request.toolInputTruncated === true) return { ok: false, reason: "tool_input_truncated" };
  return { ok: true, toolName: toolName as AllowedClaudeHookTool };
}

function clampWaitSecondsToMs(seconds: number): number {
  const base = Number.isFinite(seconds) ? Math.round(seconds) : DEFAULT_HOOK_APPROVAL_WAIT_SECONDS;
  const clamped = Math.min(MAX_HOOK_APPROVAL_WAIT_SECONDS, Math.max(MIN_HOOK_APPROVAL_WAIT_SECONDS, base));
  return clamped * 1000;
}

/**
 * Resolve effective hook wait duration in milliseconds, or `null` when disabled (`configuredSeconds === 0`).
 * Honors test-only `PASEO_MUX_HOOK_WAIT_MS` when parsed integer is in `100..120_000`, caps subagent waits
 * at `SUBAGENT_MAX_HOOK_WAIT_MS` (10 s), and caps at `requestMaxWaitMs` when positive finite.
 */
export function resolveHookWaitMs(params: {
  readonly configuredSeconds: number;
  readonly isSubagent: boolean;
  readonly requestMaxWaitMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): number | null {
  if (params.configuredSeconds === 0) return null;

  const rawEnv = params.env?.PASEO_MUX_HOOK_WAIT_MS?.trim();
  let waitMs = clampWaitSecondsToMs(params.configuredSeconds);
  if (rawEnv && WAIT_MS_ENV_RE.test(rawEnv)) {
    const parsed = Number.parseInt(rawEnv, 10);
    if (Number.isSafeInteger(parsed) && parsed >= MIN_TEST_WAIT_ENV_MS && parsed <= MAX_TEST_WAIT_ENV_MS) {
      waitMs = parsed;
    }
  }

  if (params.isSubagent) {
    waitMs = Math.min(waitMs, SUBAGENT_MAX_HOOK_WAIT_MS);
  }
  if (typeof params.requestMaxWaitMs === "number" && Number.isFinite(params.requestMaxWaitMs) && params.requestMaxWaitMs > 0) {
    waitMs = Math.min(waitMs, Math.max(1, Math.trunc(params.requestMaxWaitMs)));
  }
  return waitMs;
}

/**
 * Resolve and strictly validate local candidate terminal IDs from wire `pane` hints.
 * Immediately rejects any remote pane hint with `remote_pane` without touching local PIDs.
 */
export function resolveCandidateLocalTerminalIds(
  pane: HookWirePaneHints | undefined,
  host?: HarnessHostContext,
): CandidateTerminalIdsResult {
  if (!pane) return { ok: false, reason: "invalid_pane" };

  const rawCandidates: string[] = [];
  if (typeof pane.tmux === "string" && pane.tmux.trim()) {
    const raw = pane.tmux.trim();
    rawCandidates.push(raw.startsWith("tmux:") ? raw : `tmux:${raw}`);
  }
  if (typeof pane.hc === "string" && pane.hc.trim()) {
    const raw = pane.hc.trim();
    rawCandidates.push(raw.startsWith("hc:") ? raw : `hc:${raw}`);
  }
  if (typeof pane.rex === "string" && pane.rex.trim()) {
    const raw = pane.rex.trim();
    if (raw.startsWith("rex:")) rawCandidates.push(raw);
    else if (raw.includes("/") || raw.startsWith("block:")) rawCandidates.push(`rex:${raw}`);
    else rawCandidates.push(`rex:block:${raw}`);
  }

  if (rawCandidates.length === 0) return { ok: false, reason: "invalid_pane" };

  for (const candidate of rawCandidates) {
    if (remoteHostOf(candidate) !== null) return { ok: false, reason: "remote_pane" };
  }

  const terminalIds: string[] = [];
  const targets = new Map<string, LocalPaneHookEventsTarget>();
  for (const candidate of rawCandidates) {
    if (targets.has(candidate)) continue;
    const target = resolveLocalPaneHookEventsTarget(candidate, host);
    if (!target) continue;
    terminalIds.push(candidate);
    targets.set(candidate, target);
  }

  if (terminalIds.length === 0) return { ok: false, reason: "invalid_pane" };
  return { ok: true, terminalIds, targets };
}

/** Validate `ancestors` is a non-empty array of `<= 64` positive safe integers. */
export function isValidHookAncestors(ancestors: readonly number[] | undefined): ancestors is readonly number[] {
  if (!Array.isArray(ancestors) || ancestors.length === 0 || ancestors.length > HOOK_MAX_ANCESTORS) return false;
  for (const pid of ancestors) {
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  }
  return true;
}

function formatTitle(sanitizedToolName: string, agentId: string, rawAgentType: string | undefined): string {
  if (!agentId) return `Claude Code: Allow ${sanitizedToolName}`;
  const cleanType =
    typeof rawAgentType === "string" && rawAgentType.trim()
      ? safeSliceChars(sanitizeHookText(rawAgentType.trim()), MAX_AGENT_TYPE_CHARS).trim()
      : "";
  return cleanType
    ? `Claude Code (subagent · ${cleanType}): Allow ${sanitizedToolName}`
    : `Claude Code (subagent): Allow ${sanitizedToolName}`;
}

function buildPrivacySafeOverviewSummary(
  sanitizedToolName: string,
): NonNullable<PendingApproval["overviewSummarySource"]> {
  return {
    detail: { type: "plain_text", label: sanitizedToolName, text: `${sanitizedToolName} approval requested` },
    reason: null,
  };
}

function formatEditBody(input: Record<string, unknown>, sanitizedPath: string): string | null {
  const hasOld = typeof input.old_string === "string";
  const hasNew = typeof input.new_string === "string";
  const replaceAllSuffix = input.replace_all === true ? " (replace_all: true)" : "";
  if (hasOld || hasNew) {
    const parts = [`${sanitizedPath}${replaceAllSuffix}`];
    if (hasOld) parts.push(`--- old\n${sanitizeHookText(input.old_string as string)}`);
    if (hasNew) parts.push(`+++ new\n${sanitizeHookText(input.new_string as string)}`);
    return parts.join("\n");
  }
  try {
    const rest = JSON.stringify(input, null, 2);
    return rest ? `${sanitizedPath}${replaceAllSuffix}\n${sanitizeHookText(rest)}` : null;
  } catch {
    return null;
  }
}

function formatNotebookEditBody(input: Record<string, unknown>, sanitizedPath: string): string | null {
  const metaParts: string[] = [];
  if (typeof input.edit_mode === "string" && input.edit_mode.trim()) metaParts.push(sanitizeHookText(input.edit_mode.trim()));
  if (typeof input.cell_type === "string" && input.cell_type.trim()) metaParts.push(sanitizeHookText(input.cell_type.trim()));
  if (typeof input.cell_id === "string" && input.cell_id.trim()) metaParts.push(`cell:${sanitizeHookText(input.cell_id.trim())}`);
  const header = metaParts.length > 0 ? `${sanitizedPath} (${metaParts.join(", ")})` : sanitizedPath;
  if (typeof input.new_source === "string") return `${header}\n${sanitizeHookText(input.new_source)}`;
  try {
    const rest = JSON.stringify(input, null, 2);
    return rest ? `${header}\n${sanitizeHookText(rest)}` : header;
  } catch {
    return null;
  }
}

/**
 * Validate, sanitize, and format a Claude `PermissionRequest` tool payload into a privacy-isolated card template.
 * Enforces `MAX_DIALOG_CHARS` head+tail truncation with `allowScope: "none"` (Deny-only) whenever truncated.
 */
export function formatClaudeHookApprovalCard(
  toolName: AllowedClaudeHookTool,
  toolInput: unknown,
  agentId: string,
  agentType: string | undefined,
): FormatHookCardResult {
  if (!isPlainObject(toolInput)) return { ok: false, reason: "invalid_tool_input" };

  const sanitizedToolName = sanitizeHookText(toolName);
  const title = formatTitle(sanitizedToolName, agentId, agentType);
  const overviewSummarySource = buildPrivacySafeOverviewSummary(sanitizedToolName);

  if (toolName === "Bash") {
    const rawCommand = toolInput.command;
    if (typeof rawCommand !== "string" || rawCommand.trim().length === 0) {
      return { ok: false, reason: "invalid_tool_input" };
    }
    const formattedCmd = formatHeadTailCommand(sanitizeHookText(rawCommand), MAX_DIALOG_CHARS);

    let reason: string | undefined;
    let descTruncated = false;
    if (typeof toolInput.description === "string" && toolInput.description.trim().length > 0) {
      const formattedDesc = formatHeadTailCommand(sanitizeHookText(toolInput.description.trim()), MAX_BASH_DESCRIPTION_CHARS);
      reason = formattedDesc.text;
      descTruncated = formattedDesc.truncated;
    }

    const truncated = formattedCmd.truncated || descTruncated;
    return {
      ok: true,
      card: {
        toolName: sanitizedToolName,
        title,
        ...(reason ? { reason } : {}),
        detail: { type: "shell", command: formattedCmd.text },
        overviewSummarySource,
        allowScope: truncated ? "none" : "once",
        truncated,
        ...(truncated ? { truncationReason: "card_truncated" as const } : {}),
      },
    };
  }

  let body: string | null = null;
  if (toolName === "Edit") {
    const rawPath = toolInput.file_path;
    if (typeof rawPath !== "string" || rawPath.trim().length === 0) return { ok: false, reason: "invalid_tool_input" };
    body = formatEditBody(toolInput, sanitizeHookText(rawPath.trim()));
  } else if (toolName === "Write") {
    const rawPath = toolInput.file_path;
    const rawContent = toolInput.content;
    if (typeof rawPath !== "string" || rawPath.trim().length === 0 || typeof rawContent !== "string") {
      return { ok: false, reason: "invalid_tool_input" };
    }
    body = `${sanitizeHookText(rawPath.trim())}\n${sanitizeHookText(rawContent)}`;
  } else {
    const rawPath = typeof toolInput.notebook_path === "string" ? toolInput.notebook_path : toolInput.file_path;
    if (typeof rawPath !== "string" || rawPath.trim().length === 0) return { ok: false, reason: "invalid_tool_input" };
    body = formatNotebookEditBody(toolInput, sanitizeHookText(rawPath.trim()));
  }

  if (!body) return { ok: false, reason: "invalid_tool_input" };
  const formatted = formatHeadTailCommand(body, MAX_DIALOG_CHARS);
  return {
    ok: true,
    card: {
      toolName: sanitizedToolName,
      title,
      detail: { type: "plain_text", label: sanitizedToolName, text: formatted.text },
      overviewSummarySource,
      allowScope: formatted.truncated ? "none" : "once",
      truncated: formatted.truncated,
      ...(formatted.truncated ? { truncationReason: "card_truncated" as const } : {}),
    },
  };
}

/** Whether a lifecycle event is a `PostToolUse` / `PostToolUseFailure` matching `(agentId, toolName)`. */
export function isMatchingToolCompletionEvent(ev: HookEventRecord, agentId: string, toolName: string): boolean {
  if (ev.event !== "PostToolUse" && ev.event !== "PostToolUseFailure") return false;
  if ((ev.agentId ?? "") !== agentId) return false;
  if (ev.toolName && ev.toolName !== toolName) return false;
  return true;
}

/** Whether a lifecycle event is a `Stop` / `StopFailure` / `Interrupt` matching scope (`agentId`). */
export function isMatchingStopEvent(ev: HookEventRecord, agentId: string): boolean {
  if (ev.event !== "Stop" && ev.event !== "StopFailure" && ev.event !== "Interrupt") return false;
  return !ev.agentId || ev.agentId === agentId;
}

/** Whether any lifecycle event in `events` resolves a request `(agentId, toolName)` at or after `minTs`. */
export function hasResolvingLifecycleEvent(
  events: readonly HookEventRecord[],
  scope: { readonly agentId: string; readonly toolName: string; readonly minTs: number; readonly maxTsExclusive?: number },
): boolean {
  for (const ev of events) {
    if (ev.ts < scope.minTs) continue;
    if (scope.maxTsExclusive !== undefined && ev.ts >= scope.maxTsExclusive) continue;
    if (isMatchingToolCompletionEvent(ev, scope.agentId, scope.toolName) || isMatchingStopEvent(ev, scope.agentId)) {
      return true;
    }
  }
  return false;
}

/**
 * Shared live Rules 3 & 4 identity verifier used on BOTH request arrival and pre-delivery verification.
 * Queries live `pane.process_info` (never cached), checks `ancestors` + `expectedPid`, calls fresh
 * `processInstanceId(pid, { fresh: true })`, and verifies `ts > processStartMs` + clock-skew bounds.
 * Fails closed on any probe error and never calls `session.freeze()`.
 */
export async function verifyLiveHookIdentity(params: {
  readonly paneId: string;
  readonly request: BackendRequestFn;
  readonly signal?: AbortSignal;
  readonly expectedPid: number;
  readonly expectedInstanceId: string;
  readonly ancestors: readonly number[] | undefined;
  readonly ts: number | undefined;
  readonly checkSymmetricSkew: boolean;
  readonly readProcessInstanceId: (pid: number, opts?: ProcessIdentityReadOptions) => Promise<string>;
  readonly readProcessStartTimeMs: (pid: number) => Promise<number | null>;
  readonly now: () => number;
}): Promise<LiveHookIdentityResult> {
  if (!isValidHookAncestors(params.ancestors)) {
    return {
      ok: false,
      code: "identity_mismatch",
      reason: "invalid_ancestors",
      message: "The hook request process ancestry is invalid.",
    };
  }

  let procInfo;
  try {
    const raw = await params.request("pane.process_info", { pane_id: params.paneId }, { signal: params.signal });
    const parsed = PaneProcessInfoResultSchema.safeParse(raw);
    if (!parsed.success) {
      return {
        ok: false,
        code: "unavailable",
        reason: "process_info_unavailable",
        message: "Could not verify terminal process identity.",
      };
    }
    procInfo = parsed.data.process_info;
  } catch {
    return {
      ok: false,
      code: "unavailable",
      reason: "process_info_unavailable",
      message: "Could not verify terminal process identity.",
    };
  }

  if (procInfo.foreground_unknown) {
    return {
      ok: false,
      code: "unavailable",
      reason: "process_info_unavailable",
      message: "Could not verify terminal process identity.",
    };
  }
  if (procInfo.foreground_process_group_id !== params.expectedPid) {
    return {
      ok: false,
      code: "identity_mismatch",
      reason: "process_changed",
      message: "The foreground process in the terminal changed.",
    };
  }

  const livePids = liveForegroundPids(procInfo);
  if (
    !livePids ||
    !params.ancestors.includes(params.expectedPid) ||
    !params.ancestors.some((pid) => livePids.has(pid))
  ) {
    return {
      ok: false,
      code: "identity_mismatch",
      reason: "ancestry_mismatch",
      message: "The foreground process ancestry no longer matches this approval request.",
    };
  }

  let liveInstanceId: string;
  try {
    liveInstanceId = await params.readProcessInstanceId(params.expectedPid, { fresh: true });
  } catch {
    return {
      ok: false,
      code: "unavailable",
      reason: "identity_probe_failed",
      message: "Could not verify live process identity; no decision was sent.",
    };
  }
  if (liveInstanceId !== params.expectedInstanceId) {
    return {
      ok: false,
      code: "identity_mismatch",
      reason: "identity_mismatch",
      message: "The foreground process instance changed.",
    };
  }

  let startMs: number | null;
  try {
    startMs = await params.readProcessStartTimeMs(params.expectedPid);
  } catch {
    startMs = null;
  }
  if (startMs === null) {
    return {
      ok: false,
      code: "unavailable",
      reason: "start_time_unavailable",
      message: "Could not verify process start time.",
    };
  }

  const ts = params.ts;
  const nowMs = params.now();
  const skewInvalid =
    typeof ts !== "number" ||
    !Number.isSafeInteger(ts) ||
    ts <= 0 ||
    ts <= startMs ||
    (params.checkSymmetricSkew ? Math.abs(nowMs - ts) > HOOK_MAX_CLOCK_SKEW_MS : ts > nowMs + HOOK_MAX_CLOCK_SKEW_MS);
  if (skewInvalid) {
    return {
      ok: false,
      code: "identity_mismatch",
      reason: "stale_timestamp",
      message: "The hook request timestamp is no longer valid for the running process.",
    };
  }

  return { ok: true, livePids };
}

/** Read validated local lifecycle events (`pruneStaleFiles: false`) and report whether the event store was readable. */
export async function readClaudeLifecycleEvents(params: {
  readonly target: ConfigTarget;
  readonly ctx: ApprovalContext;
  readonly paneId: string;
  readonly boundSessionId: string;
  readonly livePids: ReadonlySet<number>;
  readonly defaultHost?: HarnessHostContext;
  readonly readHookEvents?: (opts: ReadHookEventsOptions) => Promise<HookEventRecord[] | null>;
  readonly readProcessStartTimeMs: (pid: number) => Promise<number | null>;
  readonly now: () => number;
}): Promise<LifecycleReadResult> {
  if (remoteHostOf(params.paneId) !== null || remoteHostOf(params.ctx.pane.terminalId) !== null) {
    return { readable: false, events: [] };
  }
  const effectiveHost = params.ctx.host ?? params.defaultHost;
  const paneTarget =
    resolveLocalPaneHookEventsTarget(params.paneId, effectiveHost) ??
    resolveLocalPaneHookEventsTarget(params.ctx.pane.terminalId, effectiveHost);
  if (!paneTarget) return { readable: false, events: [] };

  const baseOpts: ReadHookEventsOptions = {
    eventsDir: paneTarget.eventsDir,
    filePrefix: paneTarget.filePrefix,
    idField: paneTarget.idField,
    expectedId: paneTarget.expectedId,
    expectedAgent: "claude",
    expectedSessionId: params.boundSessionId,
    livePids: params.livePids,
    agentRootPid: params.target.pid,
    isLocal: true,
    pruneStaleFiles: false,
    readProcessStartTimeMs: params.readProcessStartTimeMs,
    now: params.now,
  };

  if (params.readHookEvents) {
    try {
      const events = await params.readHookEvents(baseOpts);
      if (!events) return { readable: false, events: [] };
      return { readable: true, events };
    } catch {
      return { readable: false, events: [] };
    }
  }

  let dirEntries: string[];
  try {
    dirEntries = await readdir(paneTarget.eventsDir);
  } catch {
    return { readable: false, events: [] };
  }

  let startMs: number | null;
  try {
    startMs = await params.readProcessStartTimeMs(params.target.pid);
  } catch {
    return { readable: false, events: [] };
  }
  if (startMs === null) return { readable: false, events: [] };

  try {
    const events = await readValidatedHookEvents({
      ...baseOpts,
      dirEntries,
      readProcessStartTimeMs: async (pid) => (pid === params.target.pid ? startMs : params.readProcessStartTimeMs(pid)),
    });
    return { readable: true, events };
  } catch {
    return { readable: false, events: [] };
  }
}

/** Whether a lifecycle event is a confirmation-eligible `PostToolUse` / `PostToolUseFailure` for `(agentId, toolName)`. */
function isConfirmationToolEvent(ev: HookEventRecord, agentId: string, toolName: string): boolean {
  if (ev.event !== "PostToolUse" && ev.event !== "PostToolUseFailure") return false;
  if ((ev.agentId ?? "") !== agentId) return false;
  return Boolean(ev.toolName) && ev.toolName === toolName;
}

/** Whether a lifecycle event is a same-scope `PostToolUse` / `PostToolUseFailure` missing `toolName` (ambiguous). */
function isAmbiguousToolCompletionEvent(ev: HookEventRecord, agentId: string): boolean {
  if (ev.event !== "PostToolUse" && ev.event !== "PostToolUseFailure") return false;
  if ((ev.agentId ?? "") !== agentId) return false;
  return !ev.toolName;
}

/** Whether a lifecycle event is a `Stop` / `StopFailure` / `Interrupt` belonging strictly to `agentId`. */
function isScopedStopEvent(ev: HookEventRecord, agentId: string): boolean {
  if (ev.event !== "Stop" && ev.event !== "StopFailure" && ev.event !== "Interrupt") return false;
  return (ev.agentId ?? "") === agentId;
}

/** Whether a lifecycle event is a `UserPromptSubmit` belonging strictly to `agentId`. */
function isScopedPromptSubmitEvent(ev: HookEventRecord, agentId: string): boolean {
  if (ev.event !== "UserPromptSubmit") return false;
  return (ev.agentId ?? "") === agentId;
}

function earlierTurnBoundary(current: HookTurnBoundary | undefined, candidate: HookTurnBoundary): HookTurnBoundary {
  if (!current) return candidate;
  if (candidate.ts < current.ts) return candidate;
  if (candidate.ts === current.ts && !candidate.inclusive && current.inclusive) return candidate;
  return current;
}

function isWithinTurnBoundary(ts: number, boundary: HookTurnBoundary | undefined): boolean {
  if (!boundary) return true;
  return boundary.inclusive ? ts <= boundary.ts : ts < boundary.ts;
}

/**
 * Evaluate one step of the Req 5.5 / §7.7 hook decision confirmation state machine.
 * Returns the final confirmation state when settled, or `null` while still `pending`.
 */
export function evaluateConfirmationTransition(
  tracker: HookConfirmationTracker,
  params: {
    readonly status: ApprovalContext["status"];
    readonly lifecycle: LifecycleReadResult;
    readonly nowMs: number;
    readonly confirmWindowMs: number;
  },
): DecisionConfirmation | null {
  if (tracker.action === "deny") {
    if (params.status === "blocked") tracker.leftBlocked = false;
    else if (params.status !== "unknown") tracker.leftBlocked = true;
  }

  const events = params.lifecycle.readable ? params.lifecycle.events : [];
  const matchingToolEvents = events.filter((ev) => isConfirmationToolEvent(ev, tracker.agentId, tracker.toolName));
  const ambiguousToolEvents = events.filter((ev) => isAmbiguousToolCompletionEvent(ev, tracker.agentId));
  const matchingStopEvents = events.filter((ev) => isScopedStopEvent(ev, tracker.agentId));
  const matchingPromptSubmitEvents = events.filter((ev) => isScopedPromptSubmitEvent(ev, tracker.agentId));
  const postWriteMinTs = Math.max(tracker.entryTs, tracker.writeStartedAt);

  const resolvedBeforeWrite =
    tracker.terminalResolvedBeforeWrite ||
    matchingToolEvents.some((ev) => ev.ts >= tracker.entryTs && ev.ts < tracker.writeStartedAt) ||
    matchingStopEvents.some((ev) => ev.ts >= tracker.entryTs && ev.ts < tracker.writeStartedAt) ||
    matchingPromptSubmitEvents.some((ev) => ev.ts > tracker.entryTs && ev.ts < tracker.writeStartedAt);

  for (const ev of matchingStopEvents) {
    if (ev.ts >= postWriteMinTs) {
      tracker.turnBoundary = earlierTurnBoundary(tracker.turnBoundary, { ts: ev.ts, inclusive: true });
    }
  }
  for (const ev of matchingPromptSubmitEvents) {
    if (ev.ts >= postWriteMinTs && ev.ts > tracker.entryTs) {
      tracker.turnBoundary = earlierTurnBoundary(tracker.turnBoundary, { ts: ev.ts, inclusive: false });
    }
  }

  for (const ev of ambiguousToolEvents) {
    if (ev.ts >= tracker.entryTs) {
      tracker.earliestAmbiguousToolTs =
        tracker.earliestAmbiguousToolTs === undefined ? ev.ts : Math.min(tracker.earliestAmbiguousToolTs, ev.ts);
    }
  }

  const turnToolEvents = matchingToolEvents.filter((ev) => isWithinTurnBoundary(ev.ts, tracker.turnBoundary));
  const hasAmbiguousTurnToolEvent =
    tracker.earliestAmbiguousToolTs !== undefined &&
    isWithinTurnBoundary(tracker.earliestAmbiguousToolTs, tracker.turnBoundary);

  const deniedButExecuted =
    tracker.action === "deny" && turnToolEvents.some((ev) => ev.ts >= tracker.entryTs);

  if (resolvedBeforeWrite || deniedButExecuted) return "contradicted";
  if (tracker.action === "allow" && turnToolEvents.some((ev) => ev.ts >= postWriteMinTs)) {
    return "confirmed";
  }
  if (params.nowMs - tracker.deliveredAt >= params.confirmWindowMs) {
    if (tracker.action === "allow") return "unconfirmed";
    return !hasAmbiguousTurnToolEvent &&
      tracker.leftBlocked &&
      params.status !== "blocked" &&
      params.status !== "unknown" &&
      params.lifecycle.readable
      ? "confirmed"
      : "unconfirmed";
  }
  return null;
}

/** Assemble a `PendingApproval` card from an admitted broker entry and its sanitized template. */
export function buildHookPendingApproval(
  requestId: string,
  admittedAt: number,
  card: HookCardTemplate,
  options?: { readonly subagent?: boolean; readonly waitMs?: number },
): PendingApproval {
  const waitMs =
    typeof options?.waitMs === "number" && Number.isFinite(options.waitMs) && options.waitMs > 0
      ? options.waitMs
      : undefined;
  return {
    id: requestId,
    kind: "tool",
    toolName: card.toolName,
    title: card.title,
    ...(card.reason ? { reason: card.reason } : {}),
    detail: card.detail,
    overviewSummarySource: card.overviewSummarySource,
    allowScope: card.allowScope,
    ...(card.truncated
      ? { truncated: true, ...(card.truncationReason ? { truncationReason: card.truncationReason } : {}) }
      : {}),
    transport: "hook",
    ...(options?.subagent ? { subagent: true } : {}),
    ...(waitMs !== undefined ? { waitMs } : {}),
    createdAt: new Date(admittedAt).toISOString(),
  };
}

/** Return request IDs of waiting hook entries resolved by validated disk lifecycle events (FIFO per tool event). */
export function findExternallyResolvedHookIds(
  waiting: ReadonlyArray<{ readonly requestId: string; readonly agentId: string; readonly toolName: string; readonly ts: number }>,
  events: readonly HookEventRecord[],
): string[] {
  const ordered = [...waiting].sort((a, b) => a.ts - b.ts);
  const consumedToolEventIdx = new Set<number>();
  const resolvedIds: string[] = [];
  for (const entry of ordered) {
    let resolved = false;
    for (let i = 0; i < events.length; i++) {
      const ev = events[i]!;
      if (ev.ts < entry.ts) continue;
      if (isMatchingStopEvent(ev, entry.agentId)) {
        resolved = true;
        break;
      }
      if (!consumedToolEventIdx.has(i) && isMatchingToolCompletionEvent(ev, entry.agentId, entry.toolName)) {
        consumedToolEventIdx.add(i);
        resolved = true;
        break;
      }
    }
    if (resolved) resolvedIds.push(entry.requestId);
  }
  return resolvedIds;
}

/**
 * Advance the main-thread dialog watch for one waiting hook entry.
 * Returns `true` when the terminal dialog changed or disappeared (or left `blocked`), meaning the hook should cancel.
 */
export function advanceMainThreadWatch(
  trackers: Map<string, MainThreadWatchState>,
  requestId: string,
  status: ApprovalContext["status"],
  parsedScreenKey: string | null | undefined,
): boolean {
  if (status === "blocked") {
    let watch = trackers.get(requestId);
    if (!watch) {
      watch = { sawBlocked: true, observedDialogKey: null, missingDialogPolls: 0 };
      trackers.set(requestId, watch);
    } else {
      watch.sawBlocked = true;
    }
    if (parsedScreenKey === undefined) return false;
    if (parsedScreenKey !== null) {
      watch.missingDialogPolls = 0;
      if (watch.observedDialogKey === null) {
        watch.observedDialogKey = parsedScreenKey;
        return false;
      }
      return parsedScreenKey !== watch.observedDialogKey;
    }
    if (watch.observedDialogKey !== null) {
      watch.missingDialogPolls += 1;
      return watch.missingDialogPolls >= MAIN_THREAD_MISSING_DIALOG_CANCEL_POLLS;
    }
    return false;
  }
  if (status !== "unknown") {
    return Boolean(trackers.get(requestId)?.sawBlocked);
  }
  return false;
}
