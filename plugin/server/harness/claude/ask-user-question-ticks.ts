import type { NavigateAndConfirmMenuParams, NavigateAndConfirmMenuResult, MenuTargetMatchResult } from "../tui-menu-nav.js";
import { APPROVAL_NAV_SETTLE_DELAYS_MS, navigateAndConfirmMenu } from "../tui-menu-nav.js";
import type { ParsedClaudeQuestionDialog } from "./ask-user-question-parse.js";

type Dialog = ParsedClaudeQuestionDialog | null;
type NavResult = NavigateAndConfirmMenuResult<Dialog, number>;
type Mismatch = Extract<MenuTargetMatchResult<number>, { ok: false }>;

/** The question on the card: the same one must be on screen before every key. */
export interface TickTarget {
  readonly key: string;
  readonly optionsKey: string;
}

/**
 * Paseo sends the chosen labels of a multi-select card as one string joined with `, `. That string has one reading unless
 * a label starts with another label and a comma.
 */
export function labelsJoinUnambiguously(labels: readonly string[]): boolean {
  return !labels.some((a) => labels.some((b) => b.startsWith(`${a}, `)));
}

const ticksOf = (dialog: ParsedClaudeQuestionDialog): boolean[] => dialog.options.map((opt) => opt.checked === true);
const sameTicks = (a: readonly boolean[], b: readonly boolean[]): boolean => a.length === b.length && a.every((tick, i) => tick === b[i]);
/** Rows are numbered from the top: the options, the free-text row, and the Submit row last. */
const cursorRow = (dialog: ParsedClaudeQuestionDialog): number =>
  dialog.cursorOnSubmitRow ? dialog.options.length : dialog.options.findIndex((opt) => opt.highlighted);

/** Why `live` is not the card's multi-select question, complete and with one cursor; `null` when it is. */
export function tickMismatch(live: Dialog, target: TickTarget): Mismatch | null {
  const fail = (code: Mismatch["code"], reason: string, message: string): Mismatch => ({ ok: false, code, reason, message });
  if (!live || live.key !== target.key) return fail("dialog_changed", "key_mismatch", "The terminal now shows a different prompt; review the new card or answer in the terminal.");
  if (live.truncated) return fail("truncated_dialog", live.truncationReason ?? "screen_cutoff", "Part of this question is cut off in the terminal; answer in the terminal.");
  if (live.optionsKey !== target.optionsKey) return fail("dialog_changed", "options_changed", "The terminal options changed; review the new card or answer in the terminal.");
  if (!live.tickable) return fail("unsafe_selection", "options_not_tickable", "Could not safely tick the terminal options; answer in the terminal.");
  return null;
}

/**
 * Answer a multi-select question: toggle only the options whose tick differs from `wanted`, one guarded key at a time,
 * then press Enter on the Submit row. Each toggle must show on screen, with every other tick unchanged, before the next
 * key; anything else after the first key ends as `uncertain` and nothing is submitted.
 */
export async function tickAndSubmit(
  base: Omit<NavigateAndConfirmMenuParams<Dialog, number>, "confirmKeys" | "continued" | "matchTarget" | "checkStepScreen" | "sameItem">,
  target: TickTarget,
  wanted: ReadonlySet<number>,
): Promise<NavResult> {
  const failUncertain = (reason: string, message: string): NavResult => ({ ok: false, response: base.onUncertain(reason, message) });
  let text = base.initialScreenText;
  let live = base.initialDialog;
  const first = tickMismatch(live, target);
  if (first) return { ok: false, response: base.onPreWriteReject(first.code, first.message, first.reason) };
  let ticks = ticksOf(live!);
  const submitRow = ticks.length;
  const rows = Array.from({ length: submitRow + 1 }, (_, row) => row);
  let continued = false;

  /** Walk to `row` and press `keys` there. */
  const press = (row: number, keys: readonly string[]): Promise<NavResult> => navigateAndConfirmMenu<Dialog, number>({
    ...base, initialScreenText: text, initialDialog: live, confirmKeys: keys, continued,
    matchTarget: (dialog) => {
      const mismatch = tickMismatch(dialog, target);
      if (mismatch) return mismatch;
      if (!sameTicks(ticksOf(dialog!), ticks)) return { ok: false, code: "dialog_changed", reason: "ticks_changed", message: "The ticked options changed in the terminal; check the terminal." };
      const currentIndex = cursorRow(dialog!);
      return { ok: true, target: row, targetIndex: row, currentIndex, options: rows, highlighted: currentIndex };
    },
    checkStepScreen: ({ nextDialog, expectedNextIdx, fromIdx }) => {
      const mismatch = tickMismatch(nextDialog, target);
      if (mismatch) return { status: "failed", reason: `nav_${mismatch.reason}`, message: "The terminal question changed after moving the cursor; check the terminal.", clearActive: mismatch.code === "dialog_changed" };
      if (!sameTicks(ticksOf(nextDialog!), ticks)) return { status: "failed", reason: "nav_ticks_changed", message: "The ticked options changed after moving the cursor; check the terminal." };
      const at = cursorRow(nextDialog!);
      if (at === expectedNextIdx) return { status: "settled", currentIndex: at, options: rows };
      if (at === fromIdx) return { status: "pending" };
      return { status: "failed", reason: "nav_wrong_option", message: "The terminal cursor moved to another row than expected; check the terminal." };
    },
    sameItem: (a, b) => a === b,
  });

  /** Wait until the screen shows exactly `expected`, with the cursor still on `row`. */
  const waitForTicks = async (row: number, expected: readonly boolean[]): Promise<NavResult | null> => {
    for (const delayMs of base.settleDelaysMs ?? APPROVAL_NAV_SETTLE_DELAYS_MS) {
      try {
        await base.sleep(delayMs, base.signal);
        text = await base.readScreen();
      } catch {
        return failUncertain("tick_screen_read_failed", "Could not read the terminal after ticking an option; check the terminal.");
      }
      if (!base.isStillActive()) return failUncertain("nav_superseded", "This question changed after ticking an option; check the terminal.");
      live = base.parseScreen(text);
      if (tickMismatch(live, target) || cursorRow(live!) !== row) return failUncertain("tick_dialog_changed", "The terminal question changed after ticking an option; check the terminal.");
      const shown = ticksOf(live!);
      if (sameTicks(shown, expected)) return null;
      if (!sameTicks(shown, ticks)) return failUncertain("tick_wrong_option", "Another option was ticked in the terminal than expected; check the terminal.");
    }
    return failUncertain("tick_not_settled", "Could not confirm the option was ticked in the terminal; check the terminal.");
  };

  for (const option of live!.options.filter((opt) => opt.checked !== wanted.has(opt.index))) {
    const row = option.index - 1;
    const pressed = await press(row, ["space"]);
    if (!pressed.ok) return pressed;
    continued = true;
    const expected = ticks.map((tick, i) => (i === row ? !tick : tick));
    const failure = await waitForTicks(row, expected);
    if (failure) return failure;
    ticks = expected;
  }
  return press(submitRow, ["enter"]);
}
