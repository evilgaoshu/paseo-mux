/**
 * Codex draws its confirmation dialogs (`Replace goal?`, `Resume paused goal?`, `Acknowledge findings and continue`, …)
 * centred over the screen and leaves the composer under them as it was. Pasted text is ignored there, and `Enter` picks
 * the highlighted row, so such a screen must never count as an input box that is ready.
 *
 * What gives such a dialog away is its highlighted row, `› …` drawn bold in the selection fill, or bold in reverse
 * video when the terminal reports no background colour (Codex 0.177.4). The highlight begins at the `›`: a bold `›`
 * further into a filled run is transcript text, as in a diff of Markdown. The composer and the menus that take its place
 * start that row in the first column; a centred dialog does not, except in a pane of 8 or 9 columns, where it is missed.
 * Nothing here measures the screen: what stands left of the dialog can be any text.
 */

/** `unstyled`: the screen may show such a dialog, and was read without the styling that would tell. */
export type CodexDialogSight = "dialog" | "none" | "unstyled";

const SGR_RE = /\x1b\[[0-9;:]*m/;
const ESCAPE_RE = /\x1b\[([0-9;:]*)m|\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
/** A cursor row that does not start in the first column, in plain text. */
const INDENTED_CURSOR_RE = /^.+?›[ \u00a0]/;
/** A numbered cursor row in plain text; the group is what stands left of it. */
const NUMBERED_CURSOR_RE = /^(.*?)›[ \u00a0]\d+\./;
/** The key hints of a dialog the user opened, two columns into it or after another hint. */
const FOOTER_RE = /(?: {2}|· ?)esc +(?:back|close)\b/i;

interface Style {
  bold: boolean;
  reverse: boolean;
  background: boolean;
}

function applySgr(style: Style, params: string): void {
  const codes = params.split(";");
  for (let i = 0; i < codes.length; i++) {
    const raw = codes[i]!;
    const code = Number.parseInt(raw || "0", 10);
    if (code === 0) Object.assign(style, { bold: false, reverse: false, background: false });
    else if (code === 1) style.bold = true;
    else if (code === 22) style.bold = false;
    else if (code === 7) style.reverse = true;
    else if (code === 27) style.reverse = false;
    else if (code === 49) style.background = false;
    else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) style.background = true;
    else if (code === 38 || code === 48 || code === 58) {
      if (code === 48) style.background = true;
      // `38;5;n` and `38;2;r;g;b` spread over further codes; the colon form is one code.
      if (!raw.includes(":")) i += codes[i + 1] === "5" ? 2 : 4;
    }
  }
}

/** True when a highlight starts at a cursor past the first column of a styled screen. */
function hasHighlightedIndentedCursor(screen: string): boolean {
  const style: Style = { bold: false, reverse: false, background: false };
  for (const line of screen.split("\n")) {
    let column = 0;
    let cursor = false;
    let litBefore = false;
    let end = 0;
    const take = (text: string): boolean => {
      for (const ch of text) {
        if (cursor && (ch === " " || ch === "\u00a0")) return true;
        const lit = style.bold && (style.reverse || style.background);
        cursor = ch === "›" && column > 0 && lit && !litBefore;
        litBefore = lit;
        column++;
      }
      return false;
    };
    for (const match of line.matchAll(ESCAPE_RE)) {
      if (take(line.slice(end, match.index))) return true;
      if (match[1] !== undefined) applySgr(style, match[1]);
      end = match.index + match[0].length;
    }
    if (take(line.slice(end))) return true;
  }
  return false;
}

export function sightCodexDialog(screen: string): CodexDialogSight {
  if (SGR_RE.test(screen)) return hasHighlightedIndentedCursor(screen) ? "dialog" : "none";
  return screen.split("\n").some((line) => INDENTED_CURSOR_RE.test(line)) ? "unstyled" : "none";
}

/**
 * For telling the agent's status, which goes by the plain screen and writes nothing: the highlighted row when the screen
 * has styling, else the lowest numbered cursor row, if it is indented and has the dialog's key hints below it. Only the
 * lowest counts, so that a dialog quoted above a real menu does not hide that menu. A quote alone can still look like a
 * dialog, and one without hints is missed, so no write is decided by this.
 */
export function hasCodexFloatingDialog(screen: string): boolean {
  const sight = sightCodexDialog(screen);
  if (sight !== "unstyled") return sight === "dialog";
  const lines = screen.split("\n");
  const cursor = lines.findLastIndex((line) => NUMBERED_CURSOR_RE.test(line));
  const left = NUMBERED_CURSOR_RE.exec(lines[cursor] ?? "")?.[1];
  return !!left && lines.slice(cursor + 1).some((line) => FOOTER_RE.test(line));
}
