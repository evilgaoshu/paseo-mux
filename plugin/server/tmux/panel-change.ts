import { stripAnsi } from "../backend/shell-quote.js";

/**
 * Where the screen changed relative to the terminal panel on the newer sample. `outside` also covers a pane
 * that was not idle before the change; `unknown` means the panel's edge cannot be located.
 */
export type PanelChange = "inside" | "outside" | "unknown";

/** A rule that starts in the first column. Text may follow it (a toast drawn into the line). */
const PANEL_TOP_RULE_RE = /^[─━═▔]{12,}/;
/** A rule that ends in the divider of a right-hand sidebar. */
const SIDEBAR_RULE_RE = /^[─━═]{20,}│/;
/** At most this many lines under the last rule are a status footer, so the panel sits between the last two rules. */
const MAX_FOOTER_LINES = 3;

function screenLines(screen: string): string[] {
  return stripAnsi(screen).replace(/\n$/, "").split("\n").map((line) => line.trimEnd());
}

/**
 * Everything left of the sidebar divider, or `null` when some row has none. Wide characters put a row's divider
 * before `column` in the string, never after it.
 */
function leftOfSidebar(lines: readonly string[], column: number): string | null {
  const left: string[] = [];
  for (const line of lines) {
    const chars = [...line];
    const divider = chars.lastIndexOf("│", column);
    if (divider < 0) return null;
    left.push(chars.slice(0, divider).join("").trimEnd());
  }
  return left.join("\n");
}

/**
 * Tell whether everything outside the panel on `current` was already on `previous`: the columns left of a
 * sidebar, or the rows above the panel's top rule (they may have scrolled up as the panel opened or grew).
 */
export function locatePanelChange(previous: string, current: string): PanelChange {
  const before = screenLines(previous);
  const lines = screenLines(current);

  const sidebarRule = lines.find((line) => SIDEBAR_RULE_RE.test(line));
  if (sidebarRule !== undefined) {
    const column = [...sidebarRule].indexOf("│");
    const left = leftOfSidebar(lines, column);
    const previousLeft = leftOfSidebar(before, column);
    if (left === null || previousLeft === null) return "unknown";
    return left === previousLeft ? "inside" : "outside";
  }

  const rules = lines.flatMap((line, index) => (PANEL_TOP_RULE_RE.test(line) ? [index] : []));
  const last = rules.at(-1);
  if (last === undefined) return "unknown";
  const footer = lines.slice(last + 1).filter((line) => line !== "");
  const betweenRules = rules.length > 1 && footer.length <= MAX_FOOTER_LINES;
  const above = lines.slice(0, betweenRules ? rules.at(-2) : last);
  if (!above.some((line) => line !== "")) return "unknown";

  const wasVisible = before.some((_, start) => above.every((line, offset) => before[start + offset] === line));
  const footerKept =
    !betweenRules || footer.join("\n") === before.filter((line) => line !== "").slice(-footer.length).join("\n");
  return wasVisible && footerKept ? "inside" : "outside";
}
