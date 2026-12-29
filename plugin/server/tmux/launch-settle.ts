import type { TtyInputMode } from "../backend/tty-input-mode.js";

export { readTtyInputMode, type TtyInputMode, type TtyInputModeReader } from "../backend/tty-input-mode.js";

/** A CLI that fails on its configuration can enter raw mode and still exit a few hundred ms later (Codex 0.177.4: ~300 ms). */
export const LAUNCH_RAW_SETTLE_MS = 1_000;
/** Without a readable terminal mode, only a longer uninterrupted run of the same process counts as started. */
export const LAUNCH_UNKNOWN_SETTLE_MS = 3_000;

/** What one observation of a launching pane saw. */
export interface LaunchObservation {
  inputMode: TtyInputMode;
  foregroundPid: number | null;
  /** The pane is verifiably back at its plain interactive shell. */
  atShell: boolean;
}

/** Uninterrupted run of one foreground process in one input mode. */
export interface LaunchSettle {
  pid: number;
  inputMode: "raw" | "unknown";
  since: number;
}

/** Continues or restarts the settle run; `null` while the process cannot be taking input. */
export function nextLaunchSettle(
  prev: LaunchSettle | null,
  { inputMode, foregroundPid }: LaunchObservation,
  nowMs: number,
): LaunchSettle | null {
  if (inputMode === "line" || foregroundPid === null) return null;
  if (prev && prev.pid === foregroundPid && prev.inputMode === inputMode) return prev;
  return { pid: foregroundPid, inputMode, since: nowMs };
}

export function isLaunchSettled(settle: LaunchSettle | null, nowMs: number): boolean {
  if (!settle) return false;
  return nowMs - settle.since >= (settle.inputMode === "raw" ? LAUNCH_RAW_SETTLE_MS : LAUNCH_UNKNOWN_SETTLE_MS);
}
