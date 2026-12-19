import type { PendingDecision } from "./harness/types.js";
import type { OverviewPendingDecision } from "../shared/rpc.js";
import { OVERVIEW_SUMMARY_MAX_CHARS, cleanIso, cleanSummaryText, firstMeaningfulLine } from "./activity.js";

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const DETAIL_BODY_KEYS = ["command", "filePath", "path", "pattern", "query", "text"] as const;
const ARGS_BODY_KEYS = ["command", "cmd", "file_path", "filePath", "path", "url", "query", "pattern", "prompt", "description"] as const;

/**
 * Produce a display-only single-line overview summary for an active pending approval or question.
 * Never serialises full tool arguments; returns `null` when no safe summary or timestamp can be formed.
 */
export function summarizePendingDecision(decision: PendingDecision): OverviewPendingDecision | null {
  const observedAt = cleanIso(decision.createdAt);
  if (!observedAt) return null;

  if (decision.kind === "question") {
    if (decision.overviewSummary !== undefined) {
      const staticSummary = cleanSummaryText(decision.overviewSummary, OVERVIEW_SUMMARY_MAX_CHARS);
      return staticSummary ? { kind: "question", summary: staticSummary, observedAt } : null;
    }
    const first = decision.questions[0];
    const summary =
      firstMeaningfulLine(first?.question) ??
      firstMeaningfulLine(first?.header) ??
      cleanSummaryText(decision.toolName);
    return summary ? { kind: "question", summary, observedAt } : null;
  }

  const tool = cleanSummaryText(decision.toolName, 40);
  let label: string | null = null;
  let body: string | null = null;

  // When an approval card carries an explicit screen-only overview source (e.g. when the card
  // detail/reason was enriched from a local hook payload), NEVER read the enriched `detail`,
  // `reason`, or `args` into overview summaries.
  const hasOverviewSource = decision.overviewSummarySource !== undefined;
  const summaryDetail = hasOverviewSource ? (decision.overviewSummarySource?.detail ?? undefined) : decision.detail;
  const summaryReason = hasOverviewSource ? (decision.overviewSummarySource?.reason ?? undefined) : decision.reason;
  const summaryArgs = hasOverviewSource ? undefined : decision.args;

  if (summaryDetail) {
    if (summaryDetail.type === "shell") {
      body = firstMeaningfulLine(summaryDetail.command);
    } else if (summaryDetail.type === "plain_text") {
      body = firstMeaningfulLine(summaryDetail.text);
      const detailLabel = cleanSummaryText(summaryDetail.label, 40);
      if (detailLabel && !/^approval details(?:\s*\((?:incomplete|truncated)\))?$/i.test(detailLabel)) {
        label = detailLabel;
      }
    } else {
      const detailObj = summaryDetail as Record<string, unknown>;
      for (const key of DETAIL_BODY_KEYS) {
        const candidate = firstMeaningfulLine(detailObj[key]);
        if (candidate) {
          body = candidate;
          break;
        }
      }
    }
  }

  if (!body && summaryArgs !== undefined) {
    if (isPlainObject(summaryArgs) && summaryArgs.truncated !== true) {
      for (const key of ARGS_BODY_KEYS) {
        const value = summaryArgs[key];
        if (typeof value === "string") {
          const candidate = firstMeaningfulLine(value);
          if (candidate) {
            body = candidate;
            break;
          }
        }
      }
    } else if (typeof summaryArgs === "string") {
      body = firstMeaningfulLine(summaryArgs);
    }
  }

  if (!body) {
    body = firstMeaningfulLine(summaryReason) ?? firstMeaningfulLine(decision.title);
  }

  const basePrefix = label ?? tool;
  const truncationTag = decision.truncated
    ? decision.truncationReason === "card_truncated"
      ? "truncated"
      : "incomplete"
    : null;
  const prefix =
    basePrefix && truncationTag && !/\((?:incomplete|truncated)\)$/i.test(basePrefix)
      ? `${basePrefix} (${truncationTag})`
      : basePrefix;
  let rawSummary: string | null;
  if (prefix && body) {
    const bodyLower = body.toLowerCase();
    const prefixLower = prefix.toLowerCase();
    rawSummary = bodyLower === prefixLower || bodyLower.startsWith(`${prefixLower}:`) ? body : `${prefix}: ${body}`;
  } else {
    rawSummary = body ?? prefix;
  }

  const summary = cleanSummaryText(rawSummary, OVERVIEW_SUMMARY_MAX_CHARS);
  return summary ? { kind: "approval", summary, observedAt } : null;
}
