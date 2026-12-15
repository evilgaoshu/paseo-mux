import { PaneReadResultSchema } from "../../backend/protocol.js";
import { stripAnsi } from "../../backend/shell-quote.js";
import type { InterruptStillWorkingContext, TranscriptSnapshot } from "../types.js";

/**
 * Antigravity CLI renders a live swarm status row below the prompt box (above running worker rows)
 * carrying `alt+s board` (and `alt+x dismiss` once the coordinator settles).
 */
const AGY_SWARM_STATUS_ROW_RE = /\balt\+s\s+board\b|\balt\+x\s+dismiss\b/i;

/** Bottom non-empty lines inspected for the live swarm status row (room for multiple worker rows below it). */
const SWARM_SCREEN_TAIL_LINES = 24;

/** Return true when the bottom chrome of a visible Antigravity screen shows an active swarm status row. */
export function hasAgySwarmStatusOnScreen(screenText: string): boolean {
  const clean = stripAnsi(screenText);
  const tailLines = clean
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-SWARM_SCREEN_TAIL_LINES);
  return tailLines.some((line) => AGY_SWARM_STATUS_ROW_RE.test(line));
}

/**
 * Return true when the latest user turn in an Antigravity transcript spawned or parked on swarm workers
 * (`swarm` with `action: "add"` or `swarm_wait`, excluding failed/canceled calls).
 * Scoped strictly after the last `user_message` so an earlier finished swarm never triggers on later turns.
 */
export function hasAgyActiveSwarmInLatestTurn(snapshot: TranscriptSnapshot | null): boolean {
  if (!snapshot || snapshot.items.length === 0) return false;
  let startIndex = 0;
  for (let i = snapshot.items.length - 1; i >= 0; i--) {
    if (snapshot.items[i]?.type === "user_message") {
      startIndex = i + 1;
      break;
    }
  }
  for (let i = startIndex; i < snapshot.items.length; i++) {
    const item = snapshot.items[i];
    if (item?.type !== "tool_call") continue;
    if (item.status === "failed" || item.status === "canceled") continue;
    if (item.name === "swarm_wait") return true;
    if (item.name === "swarm" && item.detail.type === "unknown") {
      const input = item.detail.input;
      if (input && typeof input === "object" && !Array.isArray(input)) {
        const action = (input as Record<string, unknown>).action;
        if (typeof action === "string" && action.trim().toLowerCase() === "add") {
          return true;
        }
      }
    }
  }
  return false;
}

/** User-facing explanation when Stop (`esc`) leaves an Antigravity swarm running. */
export function formatAgySwarmStillWorkingHint(keyLabel: string): string {
  const key = keyLabel.trim() || "esc";
  return `Sent ${key}, but Antigravity swarm workers are still running (${key} only interrupts the coordinator's current turn). Message the coordinator to stop or kill the swarm workers, or check the attached terminal.`;
}

/**
 * Read-only `still_working` hint for Antigravity: checks the live visible screen for the swarm status row
 * (covering both local and remote panes) and falls back to the latest transcript turn when the status row
 * is clipped, dismissed, or unreadable. Returns `null` for non-swarm turns so the default warning is kept.
 */
export async function describeAgyInterruptStillWorking(
  ctx: InterruptStillWorkingContext,
): Promise<string | null> {
  if (ctx.signal.aborted) return null;

  try {
    const raw = await ctx.request(
      "pane.read",
      { pane_id: ctx.paneId, source: "visible", strip_ansi: true },
      { signal: ctx.signal },
    );
    const parsed = PaneReadResultSchema.safeParse(raw);
    if (parsed.success && hasAgySwarmStatusOnScreen(parsed.data.read.text)) {
      return formatAgySwarmStillWorkingHint(ctx.keyLabel);
    }
  } catch {
    // Best-effort read-only probe: fall through to transcript check on pane.read failure.
  }

  if (ctx.signal.aborted) return null;
  if (hasAgyActiveSwarmInLatestTurn(ctx.snapshot)) {
    return formatAgySwarmStillWorkingHint(ctx.keyLabel);
  }
  return null;
}
