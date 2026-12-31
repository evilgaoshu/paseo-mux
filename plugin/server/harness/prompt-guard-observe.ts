/**
 * Tells an agent's dim one-line suggestion from a real draft on backends whose `pane.read` carries no styling, using
 * one `pane.observe_styled` look. What a doubt means depends on what is about to be sent:
 * - a slash command is refused over such text; the look can only lift that refusal, on proof of a suggestion;
 * - an ordinary message goes out over it; the look can only stop it, on proof of a draft (`isProvenDraft`). A doubt must
 *   never refuse here: the text may be a suggestion, which no key dismisses, so the user could not send at all (#587).
 */
import type { BackendCapabilities, BackendRequestFn } from "../backend/pane-backend.js";
import { PaneStyledScreenResultSchema } from "../backend/protocol.js";
import { stripAnsi } from "../backend/shell-quote.js";
import { createLogger } from "../log.js";
import { initialSgrState, normalizeScreen, walkAnsiLine } from "./prompt-guard-ansi.js";
import { BOX_BOTTOM_RE, HORIZONTAL_RULE_RE } from "./prompt-guard-box.js";
import { normalizeComposerColor, parseInputBox } from "./prompt-guard-parsers.js";
import type { GuardedPromptHarnessId, ParsedInputBox } from "./prompt-guards.js";

const log = createLogger("prompt");

/**
 * A TUI that draws its own cursor shows it as one inverse cell over the first character of a suggestion:
 * `❯ ESC[7mr ESC[0m ESC[2mun the tests`. Matched only when visible dim text follows, so a typed draft with the
 * cursor at its start (`❯ ESC[7ms ESC[0mam`) does not match. tmux puts a default-foreground `ESC[39m` before that
 * letter when the `❯` is greyed, as while Claude Code works with messages queued.
 */
const DRAWN_CURSOR_RE =
  /^((?:\x1b\[[0-9;]*m)*[ \t]*(?:[│┃](?:\x1b\[[0-9;]*m)*[ \t]*)?(?:\x1b\[[0-9;]*m)*❯[ \u00a0](?:\x1b\[[0-9;]*m)*)\x1b\[7m(?:\x1b\[39m)?([^\x1b\s])\x1b\[(?:0?m\x1b\[2|0;2|27m\x1b\[2|2;27|27;2)m(?=[^\x1b\n]*[^\x1b\s])/gmu;

/**
 * Normalize an inverse-video TUI cursor drawn over the first cell of a dim grey suggestion
 * (`❯ ESC[7mr ESC[0m ESC[2mun the tests`) into a dim cell so `parseInputBox` recognizes the whole
 * suggestion as placeholder text rather than a one-character draft.
 */
export function normalizeDrawnCursor(screen: string): string {
  return screen.replace(DRAWN_CURSOR_RE, "$1\x1b[2m$2");
}

export interface DraftStyleContext {
  readonly harness: GuardedPromptHarnessId;
  readonly paneId: string;
  readonly capabilities: BackendCapabilities | undefined;
  readonly request: BackendRequestFn;
  readonly signal: AbortSignal;
  /** The agent draws its cursor as an inverse cell (see `DRAWN_CURSOR_RE`). */
  readonly drawnCursor?: boolean;
  readonly detectPanelMarker?: (screenText: string) => boolean;
  /** Read unstyled one-line text as a draft: a slash command must never be pasted onto one. */
  readonly refuseUnstyledText: boolean;
  /** Mid-turn input: the screen is moving, so an ordinary message is not checked by observation. */
  readonly steer: boolean;
}

interface StyledCell {
  readonly ch: string;
  readonly dim: boolean;
  readonly colored: boolean;
  readonly inverse: boolean;
}

/**
 * True when the input row holding `text` is certainly typed text. "Not dim" is not enough: an agent told not to use
 * colour (`NO_COLOR`) draws its placeholder like typed text, and some Antigravity colour schemes draw it in a colour that
 * is not grey. Measured on Claude Code 2.1.358, Codex 0.177.4 and `agy` 1.6.4 in every built-in theme (#587):
 * - typed text has the terminal's default foreground; a placeholder is dim or has an explicit colour;
 * - except in Codex 0.180.0, which paints typed text and its dim placeholder in one explicit colour when the terminal
 *   reports its colours (`normalizeComposerColor`). A composer painted that way uses colour, so non-dim text is typed;
 * - with colour switched off the input box's frame loses its colour too, so an uncoloured frame proves nothing. (`agy`
 *   keeps a dim footer then, so dim text elsewhere does not count.) A composer without a frame is Codex's, whose
 *   placeholder stays dim even then; there any styling below the input row is enough.
 */
export function isProvenDraft(screen: string, text: string, harness: GuardedPromptHarnessId): boolean {
  const own = normalizeComposerColor(harness, screen);
  const { rawLines } = normalizeScreen(own);
  const state = initialSgrState();
  const rows = rawLines.map((line) => {
    const cells: StyledCell[] = [];
    walkAnsiLine(line, state, (ch) => {
      if (ch.trim() !== "") cells.push({ ch, dim: state.dim, colored: state.colored, inverse: state.inverse });
    });
    return cells;
  });
  const wanted = text.replace(/\s+/g, "");
  const contentOf = (cells: StyledCell[]): StyledCell[] => {
    const start = /^[│┃]?[❯›»>]/u.exec(cells.map((cell) => cell.ch).join(""))?.[0].length;
    return start === undefined ? [] : cells.slice(start, start + wanted.length);
  };
  const rowIdx = rows.findLastIndex((cells) => contentOf(cells).map((cell) => cell.ch).join("") === wanted);
  if (rowIdx < 0) return false;

  const typed = contentOf(rows[rowIdx]!);
  if (typed.some((cell) => cell.dim || cell.colored)) return false;
  // One inverse cell is a cursor. If it is all there is, the text could still be a one-letter suggestion under it.
  if (typed.filter((cell) => cell.inverse).length > 1 || typed.every((cell) => cell.inverse)) return false;
  if (own !== screen) return true;

  const below = rows.slice(rowIdx + 1);
  const frame = below.find((cells) => {
    const plain = cells.map((cell) => cell.ch).join("");
    return HORIZONTAL_RULE_RE.test(plain) || BOX_BOTTOM_RE.test(plain);
  });
  return frame ? frame.some((cell) => cell.colored) : below.flat().some((cell) => cell.colored || cell.dim);
}

/**
 * `suggestion` / `draft` / `not_dim`: the observed box holds exactly `text`; all of it is dim / it is certainly typed /
 * none of it is dim, but it could still be a placeholder.
 */
async function observeDraftStyle(
  text: string,
  ctx: DraftStyleContext,
): Promise<"suggestion" | "draft" | "not_dim" | "unknown"> {
  let screen: string | null;
  try {
    const raw = await ctx.request("pane.observe_styled", { pane_id: ctx.paneId }, { signal: ctx.signal });
    const parsed = PaneStyledScreenResultSchema.safeParse(raw);
    screen = parsed.success ? parsed.data.screen : null;
  } catch {
    return "unknown";
  }
  if (screen === null || ctx.signal.aborted) return "unknown";
  const plain = stripAnsi(screen);
  if (ctx.detectPanelMarker?.(screen)) return "unknown";
  const strict = { allowUnstyledSingleLineDraft: true };
  const observed = parseInputBox(ctx.harness, plain, strict);
  if (observed.kind !== "draft" || observed.text !== text) return "unknown";
  const styled = parseInputBox(ctx.harness, ctx.drawnCursor ? normalizeDrawnCursor(screen) : screen, strict);
  if (styled.kind === "empty") return "suggestion";
  if (styled.kind !== "draft" || styled.text !== text) return "unknown";
  return isProvenDraft(screen, text, ctx.harness) ? "draft" : "not_dim";
}

/**
 * Parses a pre-send read (`null`: it failed). One-line text read without styling is looked at once more: for a slash
 * command it becomes `empty` when proven to be a suggestion (`unverified` says its style stayed unknown, so the refusal
 * must not claim it is a draft); for an ordinary message it becomes a `draft` when proven to be one.
 */
export async function parsePreSendInput(
  screen: string | null,
  ctx: DraftStyleContext,
): Promise<{ parsed: ParsedInputBox; unverified: boolean }> {
  if (screen === null) return { parsed: { kind: "unknown" }, unverified: false };
  // A cursor drawn over the first cell of a grey suggestion is part of the suggestion.
  const own = ctx.drawnCursor ? normalizeDrawnCursor(screen) : screen;
  const parsed = parseInputBox(ctx.harness, own, { allowUnstyledSingleLineDraft: ctx.refuseUnstyledText });
  const asIs = { parsed, unverified: false };
  if (ctx.capabilities?.ansiScreenRead !== false) return asIs;

  const undecided = !ctx.refuseUnstyledText && parsed.kind === "unknown" && parsed.boxRecognised === true;
  if (undecided && (ctx.steer || !ctx.capabilities.styledObservation)) return asIs;
  const candidate = undecided ? parseInputBox(ctx.harness, own, { allowUnstyledSingleLineDraft: true }) : parsed;
  if (candidate.kind !== "draft" || candidate.scrolled !== undefined || candidate.text.includes("\n")) return asIs;

  const style = ctx.capabilities.styledObservation ? await observeDraftStyle(candidate.text, ctx) : "unknown";
  log.info("draft_style_observed", { paneId: ctx.paneId, adapter: ctx.harness, reason: style });
  if (undecided) return style === "draft" ? { parsed: candidate, unverified: false } : asIs;
  if (style === "suggestion") return { parsed: { kind: "empty" }, unverified: false };
  return { parsed, unverified: style === "unknown" };
}
