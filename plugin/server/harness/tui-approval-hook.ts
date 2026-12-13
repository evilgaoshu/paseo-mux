import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import { remoteHostOf } from "../../shared/remote.js";
import { liveForegroundPids } from "../backend/hook-store.js";
import { PaneProcessInfoResultSchema } from "../backend/protocol.js";
import { stripAnsi } from "../backend/shell-quote.js";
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

function isDangerousFormatCode(code: number): boolean {
  return (
    code === 0x061c || // ARABIC LETTER MARK
    (code >= 0x200b && code <= 0x200f) || // ZWSP, ZWNJ, ZWJ, LRM, RLM
    (code >= 0x2028 && code <= 0x202e) || // LS, PS, LRE, RLE, PDF, LRO, RLO
    code === 0x2060 || // WORD JOINER
    (code >= 0x2066 && code <= 0x2069) || // LRI, RLI, FSI, PDI
    code === 0xfeff // BOM / ZWNBSP
  );
}

/**
 * Render a raw hook-sourced command safely for card display.
 *
 * Commands from hook records bypass terminal rendering, so every C0 control (except `\n` and `\t`,
 * normalizing `\r\n` -> `\n` while visibly escaping bare `\r`), DEL (`0x7f`), 8-bit C1 control
 * (`U+0080..U+009F`, neutralizing CSI/OSC/ESC sequences), Unicode bidirectional control / zero-width
 * spoofing codepoints (`U+061C`, `U+200B..U+200F`, `U+2028..U+202E`, `U+2060`, `U+2066..U+2069`,
 * `U+FEFF`), and lone UTF-16 surrogates are converted to explicit visible escapes.
 */
export function sanitizeHookCommand(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n");
  let out = "";
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    if (code === 0x0a || code === 0x09) {
      out += normalized[i]!;
      continue;
    }
    if (code === 0x0d) {
      out += "\\r";
      continue;
    }
    if (code < 0x20 || code === 0x7f) {
      out += `\\x${code.toString(16).padStart(2, "0")}`;
      continue;
    }
    if ((code >= 0x80 && code <= 0x9f) || isDangerousFormatCode(code)) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < normalized.length ? normalized.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += normalized[i]! + normalized[i + 1]!;
        i += 1;
      } else {
        out += `\\u${code.toString(16).padStart(4, "0")}`;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
      continue;
    }
    out += normalized[i]!;
  }
  return out;
}

function safeHeadEnd(text: string, limit: number): number {
  let end = Math.min(text.length, Math.max(0, limit));
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return end;
}

function safeTailStart(text: string, limit: number): number {
  let start = Math.max(0, text.length - Math.max(0, limit));
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  }
  return start;
}

function formatOmissionMarker(omitted: string): string {
  let omittedLines = 0;
  for (let i = 0; i < omitted.length; i++) {
    if (omitted.charCodeAt(i) === 0x0a) omittedLines += 1;
  }
  return omittedLines > 0
    ? `\n… [${omitted.length} chars, ${omittedLines} lines omitted] …\n`
    : `\n… [${omitted.length} chars omitted] …\n`;
}

/**
 * Format a sanitized command to fit within `maxChars` by showing BOTH head (beginning) and tail
 * (ending) alongside an explicit count of omitted characters (and lines when multiline).
 */
export function formatHeadTailCommand(
  sanitized: string,
  maxChars: number = MAX_DIALOG_CHARS,
): { text: string; truncated: boolean } {
  if (sanitized.length <= maxChars) return { text: sanitized, truncated: false };
  if (maxChars <= 3) return { text: sanitized.slice(0, safeHeadEnd(sanitized, maxChars)), truncated: true };

  const multiline = sanitized.includes("\n");
  let markerReserve = formatOmissionMarker(sanitized).length;
  for (let attempt = 0; attempt < 4; attempt++) {
    const avail = maxChars - markerReserve;
    if (avail < 4) break;
    const headBudget = Math.ceil(avail / 2);
    const tailBudget = avail - headBudget;

    let headEnd = safeHeadEnd(sanitized, headBudget);
    let tailStart = safeTailStart(sanitized, tailBudget);
    if (multiline) {
      const minHead = Math.floor(headBudget * 0.6);
      const nlHead = sanitized.lastIndexOf("\n", headEnd);
      if (nlHead >= minHead) headEnd = nlHead;

      const maxTailStart = sanitized.length - Math.floor(tailBudget * 0.6);
      const nlTail = sanitized.indexOf("\n", tailStart);
      if (nlTail >= 0 && nlTail + 1 <= maxTailStart) tailStart = nlTail + 1;
    }

    if (tailStart <= headEnd) {
      headEnd = safeHeadEnd(sanitized, headBudget);
      tailStart = safeTailStart(sanitized, tailBudget);
      if (tailStart <= headEnd) return { text: sanitized, truncated: false };
    }

    const omitted = sanitized.slice(headEnd, tailStart);
    const marker = formatOmissionMarker(omitted);
    const candidate = `${sanitized.slice(0, headEnd)}${marker}${sanitized.slice(tailStart)}`;
    if (candidate.length <= maxChars) {
      return { text: candidate, truncated: true };
    }
    markerReserve = Math.max(markerReserve + (candidate.length - maxChars), marker.length);
  }

  const compactMarker = "\n…\n";
  const keep = Math.max(0, maxChars - compactMarker.length);
  const headEnd = safeHeadEnd(sanitized, Math.ceil(keep / 2));
  const tailStart = safeTailStart(sanitized, keep - headEnd);
  return {
    text: `${sanitized.slice(0, headEnd)}${compactMarker}${sanitized.slice(tailStart)}`,
    truncated: true,
  };
}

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
): Promise<HookApprovalDetailLookupResult> {
  if (!hookDetailSource) return { status: "unavailable" };
  if (remoteHostOf(paneId) !== null || remoteHostOf(ctx.pane.terminalId) !== null) {
    return { status: "unavailable" };
  }
  let procInfo;
  try {
    procInfo = PaneProcessInfoResultSchema.parse(
      await ctx.pane.request("pane.process_info", { pane_id: paneId }, { signal }),
    ).process_info;
  } catch {
    return { status: "unavailable" };
  }
  if (procInfo.foreground_unknown || procInfo.foreground_process_group_id !== target.pid) {
    return { status: "unavailable" };
  }
  const livePids = liveForegroundPids(procInfo);
  if (!livePids) return { status: "unavailable" };
  try {
    return await hookDetailSource.readPendingCommand({
      paneId,
      terminalId: ctx.pane.terminalId,
      target,
      livePids,
      ...(ctx.host ? { host: ctx.host } : {}),
      signal,
    });
  } catch {
    return { status: "unavailable" };
  }
}
