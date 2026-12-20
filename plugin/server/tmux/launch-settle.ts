import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Who consumes typed bytes on a terminal right now. `"line"`: the kernel line discipline buffers them, so text typed at a
 * process that never reads them is handed to the shell once that process exits. `"raw"`: a TUI reads them itself.
 */
export type TtyInputMode = "raw" | "line" | "unknown";
export type TtyInputModeReader = (tty: string, signal?: AbortSignal) => Promise<TtyInputMode>;

const STTY_TIMEOUT_MS = 1_000;
/** A CLI that fails on its configuration can enter raw mode and still exit a few hundred ms later (Codex 0.177.4: ~300 ms). */
export const LAUNCH_RAW_SETTLE_MS = 1_000;
/** Without a readable terminal mode, only a longer uninterrupted run of the same process counts as started. */
export const LAUNCH_UNKNOWN_SETTLE_MS = 3_000;

/** Reads a terminal's input mode through `stty`. Any failure is `"unknown"`, never a mode. */
export async function readTtyInputMode(tty: string, signal?: AbortSignal): Promise<TtyInputMode> {
  if (!tty.startsWith("/dev/")) return "unknown";
  // macOS ships BSD stty (`-f`) in /bin; a GNU stty earlier in PATH would not accept it.
  const [bin, flag] = process.platform === "darwin" ? ["/bin/stty", "-f"] : ["stty", "-F"];
  try {
    const { stdout } = await execFileAsync(bin!, [flag!, tty, "-a"], {
      timeout: STTY_TIMEOUT_MS,
      env: { ...process.env, LC_ALL: "C" },
      signal,
    });
    const icanon = /(?:^|\s)(-?)icanon(?:[\s;]|$)/.exec(stdout);
    if (!icanon) return "unknown";
    return icanon[1] === "-" ? "raw" : "line";
  } catch {
    return "unknown";
  }
}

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
