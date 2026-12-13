import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import { remoteHostOf } from "../../shared/remote.js";
import { liveForegroundPids } from "../backend/hook-store.js";
import { PaneProcessInfoResultSchema } from "../backend/protocol.js";
import { stripAnsi } from "../backend/shell-quote.js";
import { createLogger, extractErrorCode } from "../log.js";
import {
  formatHeadTailCommand,
  sanitizeHookCommand,
  sanitizeHookText,
} from "./kit/hook-text-sanitize.js";
import { MAX_DIALOG_CHARS } from "./tui-approval-detail.js";
import {
  computeAllowScope,
  formatCardDetail,
  formatCardReason,
  type DialogTruncationReason,
  type ParsedDialog,
} from "./tui-approval-dialog.js";
import type {
  ApprovalAllowScope,
  ApprovalContext,
  ConfigTarget,
  HarnessHostContext,
  PendingApproval,
} from "./types.js";

/** Strictly bounded wait delays (max 120 ms total) before first card emission ONLY when local hooks are installed and none arrived yet. */
export const DEFAULT_HOOK_ARRIVAL_WAIT_DELAYS_MS = [40, 40, 40] as const;
/** Minimum non-whitespace visible characters required to accept a contiguous suffix match on a cut-off dialog. */
const MIN_CUTOFF_SUFFIX_NON_WS_CHARS = 6;
const approvalsLog = createLogger("approvals");

/** Query passed to an optional agent-neutral hook detail source during approval snapshot and Allow re-verification. */
export interface HookApprovalDetailQuery {
  readonly paneId: string;
  readonly terminalId: string;
  readonly target: ConfigTarget;
  readonly livePids: ReadonlySet<number>;
  readonly host?: HarnessHostContext;
  readonly signal?: AbortSignal;
}

/** Validated single pending hook command record returned by a {@link TuiApprovalHookDetailSource}. */
export interface HookApprovalDetailMatch {
  /** Opaque stable identifier of the matched hook record (for exact Allow re-verification). */
  readonly recordId: string;
  /** Tool name reported by the hook record (e.g. `"Bash"`). */
  readonly toolName: string;
  /** Raw unsanitized command string from the hook record. */
  readonly command: string;
  /** Optional hook event timestamp in Unix epoch milliseconds. */
  readonly ts?: number;
}

export type HookApprovalDetailLookupResult =
  | { readonly status: "matched"; readonly detail: HookApprovalDetailMatch }
  | { readonly status: "none"; readonly hooksInstalled: boolean }
  | { readonly status: "ambiguous" | "unavailable" };

/**
 * Optional agent-neutral hook detail provider injected into {@link createTuiApprovalSupport}.
 * Strictly improves card display only — never grants or relaxes approval authority.
 */
export interface TuiApprovalHookDetailSource {
  readPendingCommand(query: HookApprovalDetailQuery): Promise<HookApprovalDetailLookupResult>;
}

export { formatHeadTailCommand, sanitizeHookCommand, sanitizeHookText };

/**
 * Strictly verify that a hook record's raw command matches the command currently visible on screen.
 *
 * - Strips ANSI SGR/CSI/OSC escapes from `rawCommand` only for comparison against `strip_ansi: true`
 *   screen captures (bare `\r` is preserved so CR spoofing fails closed).
 * - Matches backwards in O(N) time (zero regex backtracking) across box-border-stripped visible lines,
 *   tolerating horizontal tab expansion within a line and terminal soft-wrap / hard-newline joins
 *   (`[ \t\n]*`) between consecutive visible lines.
 * - When the dialog is NOT cut off (`!dialog.screenCutOff`), the visible lines must match the ENTIRE
 *   command from start to end.
 * - When the dialog IS cut off (`dialog.screenCutOff`), the visible lines must match a CONTIGUOUS SUFFIX
 *   ending at the end of the command, with at least {@link MIN_CUTOFF_SUFFIX_NON_WS_CHARS} visible
 *   non-whitespace characters (unless the full command itself matched).
 */
export function matchesHookCommandOnScreen(dialog: ParsedDialog, rawCommand: string): boolean {
  if (dialog.key === null || !dialog.commandCandidate) return false;
  if (typeof rawCommand !== "string") return false;
  const cmdNorm = stripAnsi(rawCommand).replace(/\r\n/g, "\n").trim();
  if (!cmdNorm) return false;
  const lines = dialog.commandCandidate.visibleLines;
  if (lines.length === 0) return false;

  let cIdx = cmdNorm.length - 1;
  let matchedNonWs = 0;

  for (let li = lines.length - 1; li >= 0; li--) {
    const line = lines[li]!;
    let si = line.length - 1;
    while (si >= 0) {
      const ch = line[si]!;
      if (ch === " " || ch === "\t") {
        while (si >= 0 && (line[si] === " " || line[si] === "\t")) si -= 1;
        if (cIdx < 0 || (cmdNorm[cIdx] !== " " && cmdNorm[cIdx] !== "\t")) return false;
        while (cIdx >= 0 && (cmdNorm[cIdx] === " " || cmdNorm[cIdx] === "\t")) cIdx -= 1;
      } else {
        if (cIdx < 0 || cmdNorm[cIdx] !== ch) return false;
        si -= 1;
        cIdx -= 1;
        matchedNonWs += 1;
      }
    }
    if (li > 0) {
      while (cIdx >= 0 && (cmdNorm[cIdx] === " " || cmdNorm[cIdx] === "\t" || cmdNorm[cIdx] === "\n")) {
        cIdx -= 1;
      }
    }
  }

  if (cIdx === -1) return true;
  if (!dialog.screenCutOff) return false;
  return matchedNonWs >= MIN_CUTOFF_SUFFIX_NON_WS_CHARS;
}

export function buildHookEnrichedPresentation(
  dialog: ParsedDialog,
  match: HookApprovalDetailMatch,
): {
  reason: string;
  detail: ProviderToolCallDetail;
  truncated: boolean;
  truncationReason?: DialogTruncationReason;
  allowScope: ApprovalAllowScope;
  overviewSummarySource: NonNullable<PendingApproval["overviewSummarySource"]>;
} {
  const sanitized = sanitizeHookCommand(match.command);
  const header = dialog.commandCandidate?.header ?? `${match.toolName} command`;
  const titleLine = dialog.titleLine?.trim() || "";
  const prefix = header ? `${header}\n` : "";
  const suffix = titleLine ? `\n${titleLine}` : "";
  const commandBudget = Math.max(200, MAX_DIALOG_CHARS - prefix.length - suffix.length);
  const formatted = formatHeadTailCommand(sanitized, commandBudget);

  // Principle: hook ONLY improves displayed content — it NEVER relaxes screen_cutoff or card_truncated refusal.
  const truncated = dialog.truncated || formatted.truncated;
  const truncationReason: DialogTruncationReason | undefined = dialog.truncationReason
    ?? (formatted.truncated ? "card_truncated" : undefined);
  const allowScope = computeAllowScope({ ...dialog, truncated, ...(truncationReason ? { truncationReason } : {}) });

  const screenReason = formatCardReason(dialog);
  const screenDetail = formatCardDetail(dialog);
  return {
    reason: `${prefix}${formatted.text}${suffix}`.trim(),
    detail: { type: "shell", command: formatted.text },
    truncated,
    ...(truncationReason ? { truncationReason } : {}),
    allowScope,
    overviewSummarySource: {
      detail: screenDetail ?? null,
      reason: screenReason || null,
    },
  };
}

export async function queryLocalHookDetail(
  hookDetailSource: TuiApprovalHookDetailSource | undefined,
  target: ConfigTarget,
  ctx: ApprovalContext,
  paneId: string,
  signal?: AbortSignal,
  adapter = "unknown",
): Promise<HookApprovalDetailLookupResult> {
  if (!hookDetailSource) return { status: "unavailable" };
  const logSkip = (reason: string, errorCode?: string) => {
    approvalsLog.warn(
      "hook_detail_skipped",
      { paneId, adapter, detailStatus: "unavailable", reason, ...(errorCode ? { errorCode } : {}) },
      { key: `hook_detail:${paneId}:${reason}`, windowMs: 60_000, maxInWindow: 3 },
    );
  };
  if (remoteHostOf(paneId) !== null || remoteHostOf(ctx.pane.terminalId) !== null) {
    logSkip("remote_pane");
    return { status: "unavailable" };
  }
  let procInfo;
  try {
    procInfo = PaneProcessInfoResultSchema.parse(
      await ctx.pane.request("pane.process_info", { pane_id: paneId }, { signal }),
    ).process_info;
  } catch (error) {
    logSkip("process_info_failed", extractErrorCode(error));
    return { status: "unavailable" };
  }
  if (procInfo.foreground_unknown) {
    logSkip("foreground_unknown");
    return { status: "unavailable" };
  }
  if (procInfo.foreground_process_group_id !== target.pid) {
    logSkip("pid_mismatch");
    return { status: "unavailable" };
  }
  const livePids = liveForegroundPids(procInfo);
  if (!livePids) {
    logSkip("no_live_pids");
    return { status: "unavailable" };
  }
  try {
    return await hookDetailSource.readPendingCommand({
      paneId,
      terminalId: ctx.pane.terminalId,
      target,
      livePids,
      ...(ctx.host ? { host: ctx.host } : {}),
      signal,
    });
  } catch (error) {
    logSkip("lookup_error", extractErrorCode(error));
    return { status: "unavailable" };
  }
}
