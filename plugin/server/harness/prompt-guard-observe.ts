/**
 * Tells an agent's dim one-line suggestion from a real draft on backends whose `pane.read` carries no styling, using
 * one `pane.observe_styled` look. It can only remove a refusal, and only on positive proof; every doubt keeps it.
 */
import type { BackendCapabilities, BackendRequestFn } from "../backend/pane-backend.js";
import { PaneStyledScreenResultSchema } from "../backend/protocol.js";
import { stripAnsi } from "../backend/shell-quote.js";
import { createLogger } from "../log.js";
import { parseInputBox } from "./prompt-guard-parsers.js";
import type { GuardedPromptHarnessId, ParsedInputBox } from "./prompt-guards.js";

const log = createLogger("prompt");

/**
 * A TUI that draws its own cursor shows it as one inverse cell over the first character of a suggestion:
 * `❯ ESC[7mr ESC[0m ESC[2mun the tests`. Matched only when visible dim text follows, so a typed draft with the
 * cursor at its start (`❯ ESC[7ms ESC[0mam`) does not match.
 */
const DRAWN_CURSOR_RE =
  /^((?:\x1b\[[0-9;]*m)*[ \t]*(?:[│┃](?:\x1b\[[0-9;]*m)*[ \t]*)?(?:\x1b\[[0-9;]*m)*❯[ \u00a0](?:\x1b\[[0-9;]*m)*)\x1b\[7m([^\x1b\s])\x1b\[(?:0?m\x1b\[2|0;2|27m\x1b\[2|2;27|27;2)m(?=[^\x1b\n]*[^\x1b\s])/gmu;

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
}

/** `suggestion` / `draft`: the observed box holds exactly `text`, all of it dim / none of it dim. */
async function observeDraftStyle(text: string, ctx: DraftStyleContext): Promise<"suggestion" | "draft" | "unknown"> {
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
  if (ctx.detectPanelMarker?.(plain)) return "unknown";
  const strict = { allowUnstyledSingleLineDraft: true };
  const observed = parseInputBox(ctx.harness, plain, strict);
  if (observed.kind !== "draft" || observed.text !== text) return "unknown";
  const styled = parseInputBox(ctx.harness, ctx.drawnCursor ? normalizeDrawnCursor(screen) : screen, strict);
  if (styled.kind === "empty") return "suggestion";
  return styled.kind === "draft" && styled.text === text ? "draft" : "unknown";
}

/**
 * Applied to a pre-send parse. A one-line draft read without styling becomes `empty` when proven to be a
 * suggestion; `unverified` says its style stayed unknown, so the refusal must not claim it is a draft.
 */
export async function resolveUnstyledDraft(
  parsed: ParsedInputBox,
  ctx: DraftStyleContext,
): Promise<{ parsed: ParsedInputBox; unverified: boolean }> {
  if (
    parsed.kind !== "draft" ||
    parsed.scrolled !== undefined ||
    parsed.text.includes("\n") ||
    ctx.capabilities?.ansiScreenRead !== false
  ) {
    return { parsed, unverified: false };
  }
  const style = ctx.capabilities.styledObservation ? await observeDraftStyle(parsed.text, ctx) : "unknown";
  log.info("draft_style_observed", { paneId: ctx.paneId, adapter: ctx.harness, reason: style });
  if (style === "suggestion") return { parsed: { kind: "empty" }, unverified: false };
  return { parsed, unverified: style === "unknown" };
}
