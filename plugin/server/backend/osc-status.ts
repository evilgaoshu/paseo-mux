import type { BlockedOn } from "./protocol.js";

const SHELLS = "(?:1 shell|(?:[2-9]|[1-9]\\d+) shells)";
const MONITORS = "(?:1 monitor|(?:[2-9]|[1-9]\\d+) monitors)";
/**
 * OSC 7501 `working` whose whole message is `2 shells still running`, `1 monitor still running` or
 * `1 shell, 1 monitor still running`: the agent has ended its turn and sits at its prompt while background commands or
 * monitors run. During a turn the message names the current work instead.
 */
const BACKGROUND_ONLY_MSG_RE = new RegExp(`^(?:${SHELLS}(?:, ${MONITORS})?|${MONITORS}) still running$`);

/** Whether a `working` report only means "background shells or monitors are running", so the agent itself is idle. */
export function isBackgroundOnlyWorkingMsg(msg: string | null | undefined): boolean {
  return BACKGROUND_ONLY_MSG_RE.test(msg?.trim() ?? "");
}

interface OscReport {
  state?: string | null;
  kind?: string | null;
  msg?: string | null;
}

const isBlockedReport = (report: OscReport | null | undefined): boolean =>
  report?.state?.trim().toLowerCase() === "blocked";

/** What an OSC 7501 `blocked` report waits for; `undefined` for `auth`, an unknown kind or none. */
export function blockedOnOfReport(report: OscReport | null | undefined): BlockedOn | undefined {
  if (!isBlockedReport(report)) return undefined;
  const kind = report?.kind?.trim().toLowerCase();
  if (kind === "permission") return "approval";
  return kind === "question" ? "question" : undefined;
}

/**
 * The report's message when it may name the pane. While blocked it is the question with its options, or the command
 * waiting for approval (`approve Bash: …`), which must not reach titles and the notifications built from them.
 */
export function titleMsgOfReport(report: OscReport | null | undefined): string | null {
  return isBlockedReport(report) ? null : report?.msg?.trim() || null;
}
