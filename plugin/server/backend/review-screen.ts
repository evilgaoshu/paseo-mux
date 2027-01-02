import { sleep } from "./async.js";

/**
 * Antigravity (`agy` 1.6.7) ends a turn that left an artifact to review with OSC 7501 `blocked`/`permission` and the
 * message `Approve plan`, and keeps that report until the next turn. Nothing blocks the terminal: the input box is
 * empty and usable under a `1 artifact · /artifact to review` line (#761). A real approval has another message
 * (`Approve Bash: …`), but only the screen proves that nothing is open, e.g. the `/artifact` panel, where `y` approves.
 */
export const REVIEW_REPORT_KIND = "agy";

interface ReviewReport {
  readonly app?: string | null;
  readonly state?: string | null;
  readonly kind?: string | null;
  readonly msg?: string | null;
}

const normalized = (value: string | null | undefined): string => value?.trim().toLowerCase() ?? "";

/**
 * True when every `blocked` report of a terminal is the artifact-review one, and there is at least one. Another blocked
 * report beside it is a dialog of its own.
 */
export function isOnlyReviewBlocked(reports: Iterable<ReviewReport | null | undefined>): boolean {
  let found = false;
  for (const report of reports) {
    if (normalized(report?.state) !== "blocked") continue;
    if (
      normalized(report?.app) !== "antigravity" ||
      normalized(report?.kind) !== "permission" ||
      normalized(report?.msg) !== "approve plan"
    ) {
      return false;
    }
    found = true;
  }
  return found;
}

/** Starts at column 0: a rule inside a draft is indented like the rest of the draft. */
const RULE_RE = /^[─━═]{8,}$/;
const PROMPT_ROW_RE = /^>(?:\s|$)/;
const DRAFT_ROW_RE = /^(?: {2}|$)/;
const SHORTCUTS_HINT_RE = /^\? for shortcuts(?=\s{2,}|$)/;
const NEEDS_YOU_RE = /\s*·\s*⚑\s*\d+\s.*$/;
const STATUS_RE =
  /^(?:(?:plan|accept-edits|auto) · )?(?:Gemini|Claude|GPT)\b[-\w .()]*(?: · (?:none|minimal|low|medium|high|xhigh|max))?$/;

/**
 * True only when the screen ends in agy's own input box, empty or holding a draft, with nothing but the idle status row
 * below it. The `? for shortcuts` hint is missing next to a draft, and the model when the terminal is narrow. A running
 * turn, shell mode, a completion menu, a panel and a dialog all put something else there, and then this is false.
 */
export function endsInIdleAgyComposer(plainScreen: string): boolean {
  const rows = plainScreen.replace(/\r\n?/g, "\n").split("\n").map((row) => row.trimEnd());
  const bottom = rows.findLastIndex((row) => RULE_RE.test(row));
  const top = rows.slice(0, Math.max(bottom, 0)).findLastIndex((row) => RULE_RE.test(row));
  // The box's two rules are equally wide; the rule between two turns is usually shorter.
  if (top < 0 || rows[top]!.length !== rows[bottom]!.length) return false;
  const box = rows.slice(top + 1, bottom);
  // A long draft scrolls inside the box, and its first row then has no prompt glyph.
  if (box.length === 0 || !(PROMPT_ROW_RE.test(box[0]!) || box[0]!.startsWith("  "))) return false;
  if (!box.slice(1).every((row) => DRAFT_ROW_RE.test(row))) return false;
  const below = rows.slice(bottom + 1).filter((row) => row !== "");
  if (below.length !== 1) return false;
  const hint = SHORTCUTS_HINT_RE.test(below[0]!);
  const status = below[0]!.replace(SHORTCUTS_HINT_RE, "").replace(NEEDS_YOU_RE, "").trim();
  return status === "" ? hint : STATUS_RE.test(status);
}

/** `"idle"` is proven by the screen; `"unproven"` is anything else on it; `null` means it could not be read. */
export type ReviewScreen = "idle" | "unproven" | null;

const REPAINT_MS = 150;

/** Looks a second time before giving up: the report can arrive just before agy draws the finished turn. */
export async function checkReviewScreen(read: () => Promise<string | null>): Promise<ReviewScreen> {
  let screen = await read();
  if (screen !== null && endsInIdleAgyComposer(screen)) return "idle";
  await sleep(REPAINT_MS);
  screen = await read();
  if (screen === null) return null;
  return endsInIdleAgyComposer(screen) ? "idle" : "unproven";
}
