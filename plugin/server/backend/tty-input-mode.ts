import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const STTY_TIMEOUT_MS = 1_000;

/**
 * Who consumes typed bytes on a terminal right now. `"line"`: the kernel line discipline buffers them, so text typed at a
 * process that never reads them is handed to the shell once that process exits. `"raw"`: a TUI reads them itself.
 */
export type TtyInputMode = "raw" | "line" | "unknown";
export type TtyInputModeReader = (tty: string, signal?: AbortSignal) => Promise<TtyInputMode>;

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
