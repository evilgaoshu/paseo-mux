/**
 * Reader for the first paint of `herdr-core`'s `terminal.attach` stream: a linear VT replay of the screen grid
 * (measured on 0.1.23). It opens with mode resets and tab stops, writes each row as text and SGR ending in CRLF,
 * and closes with the cursor position, modes and `ESC[?9001l`. An alternate-screen program gets the primary screen
 * first, then `ESC[?1049h` and the screen actually shown. Anything else reads as `null`.
 */

/** A complete first paint ends with the win32-input-mode sequence, followed at most by OSC reports (status). */
const PAINT_END = String.raw`\x1b\[\?9001[hl](?:\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))*`;
const PAINT_END_RE = new RegExp(PAINT_END);
const ENDS_WITH_PAINT_END_RE = new RegExp(`${PAINT_END}$`);

/** CSI, OSC, the two- and three-byte escapes the replay uses, CRLF, CAN, or a run of printable text. */
const TOKEN_RE =
  /\x1b\[([<=>?]?)([0-9;:]*)([ -/]*)([@-~])|\x1b\]([^\x07\x1b]*)(?:\x07|\x1b\\)|\x1b(?:[()*+][0-~]|[=>78H])|\r\n|\x18|[^\x00-\x1f\x7f-\x9f]+/y;

const ALT_SCREEN_MODES = new Set(["47", "1047", "1049"]);
const CURSOR_MOVES = "ABCDEFGHdf";
/** Underline colour: irrelevant to the text, and `58;2;r;g;b` would read as "dim" to a simple SGR walker. */
const UNDERLINE_COLOR_RE = /^5[89](?:[;:]|$)/;

/**
 * The first paint out of what the stream has sent so far, or `null` while it has not ended. A working agent redraws
 * several times a second, and that live output can arrive in the same read as the paint, so it is cut off. The end
 * sequence occurs once in a paint (measured on 0.1.23, also with an alternate screen and with win32 input mode on).
 */
export function takeHcFirstPaint(stream: string): string | null {
  const end = PAINT_END_RE.exec(stream);
  return end ? stream.slice(0, end.index + end[0].length) : null;
}

/**
 * The shown screen as newline-separated rows with their SGR sequences (like `tmux capture-pane -e`), or `null`
 * when the paint is incomplete or holds anything this reader does not understand.
 */
export function renderHcPaint(paint: string): string | null {
  if (!ENDS_WITH_PAINT_END_RE.test(paint)) return null;
  let rows = [""];
  // `setup` until the home position is followed by the first row; `trailer` once anything but text/SGR follows.
  let phase: "setup" | "content" | "trailer" = "setup";
  let homed = false;
  TOKEN_RE.lastIndex = 0;
  while (TOKEN_RE.lastIndex < paint.length) {
    const match = TOKEN_RE.exec(paint);
    if (!match) return null;
    const [token, prefix, params = "", intermediates, final, osc] = match;
    if (final !== undefined) {
      if (prefix === "?" && final === "h" && params.split(";").some((mode) => ALT_SCREEN_MODES.has(mode))) {
        rows = [""];
        phase = "setup";
        homed = false;
      } else if (prefix === "" && intermediates === "" && final === "m") {
        if (phase === "setup" && homed) phase = "content";
        if (phase !== "content" || UNDERLINE_COLOR_RE.test(params)) continue;
        if (!/^[34]8;/.test(params) && params.split(";").includes("58")) return null;
        rows[rows.length - 1] += token;
      } else if (phase === "content") {
        phase = "trailer";
      } else if (phase === "setup" && prefix === "" && CURSOR_MOVES.includes(final)) {
        homed = final === "H" && params === "";
      }
    } else if (osc !== undefined) {
      if (phase === "content" && !osc.startsWith("8;")) phase = "trailer";
    } else if (token === "\x18") {
      if (phase !== "setup") return null;
    } else if (token.startsWith("\x1b")) {
      if (phase === "content") phase = "trailer";
    } else {
      // A row or text outside the content block would mean cursor addressing (or live output): not a plain replay.
      if (phase === "trailer" || (phase === "setup" && !homed)) return null;
      phase = "content";
      if (token === "\r\n") rows.push("");
      else rows[rows.length - 1] += token;
    }
  }
  return rows.join("\n");
}
