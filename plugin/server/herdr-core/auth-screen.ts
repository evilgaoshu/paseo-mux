import { classifyAuthScreen, type AuthScreen } from "../backend/screen-blocked.js";
import { stripAnsi } from "../backend/shell-quote.js";
import type { HerdrCoreRpc } from "./rpc.js";

/** The visible screen as plain text; `null` when it could not be read or is empty (unknown). */
export async function readHcPlainScreen(rpc: HerdrCoreRpc, addr: string, timeoutMs: number): Promise<string | null> {
  try {
    const reply = (await rpc.rpcCall("terminal.read", { terminal: addr, lines: 0 }, timeoutMs)) as {
      text?: string;
    } | null;
    return typeof reply?.text === "string" && reply.text ? stripAnsi(reply.text) : null;
  } catch {
    return null;
  }
}

/** Screen check for a sign-in `blocked` report; `null` when the screen could not be read (unknown). */
export async function probeHcAuthScreen(
  rpc: HerdrCoreRpc,
  addr: string,
  agentKind: string,
  timeoutMs: number,
): Promise<AuthScreen | null> {
  const screen = await readHcPlainScreen(rpc, addr, timeoutMs);
  return screen === null ? null : classifyAuthScreen(agentKind, screen);
}

const AUTH_RECHECK_MS = 1_000;
/** Probes per occupant; a sign-in outlasting them is left to the 30 s fallback poll. */
const AUTH_RECHECK_LIMIT = 60;

/**
 * Re-probe timers for terminals whose screen can change what their OSC 7501 status means while that status, and so the
 * event stream, stays unchanged: shown as `working` only because the screen says a sign-in is running (a login menu may
 * follow), or as `blocked` on an artifact to review because the screen did not prove the input box idle yet.
 */
export class HcAuthRechecks {
  private readonly entries = new Map<string, { pid: number | null; left: number; timer?: NodeJS.Timeout }>();

  private disposed = false;

  constructor(private readonly due: (addr: string) => void) {}

  has(addr: string): boolean {
    return this.entries.has(addr);
  }

  /** Schedule one probe unless one is pending; a new foreground process starts a new budget. */
  arm(addr: string, pid: number | null, delayMs: number = AUTH_RECHECK_MS): void {
    if (this.disposed) return;
    if (this.entries.get(addr)?.pid !== pid) this.cancel(addr);
    const entry = this.entries.get(addr) ?? { pid, left: AUTH_RECHECK_LIMIT };
    this.entries.set(addr, entry);
    if (entry.timer || entry.left <= 0) return;
    entry.left--;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      this.due(addr);
    }, delayMs);
    entry.timer.unref?.();
  }

  cancel(addr: string): void {
    clearTimeout(this.entries.get(addr)?.timer);
    this.entries.delete(addr);
  }

  clear(): void {
    for (const addr of [...this.entries.keys()]) this.cancel(addr);
  }

  /** For a closed subscription: a probe still in flight cannot arm another timer. */
  dispose(): void {
    this.disposed = true;
    this.clear();
  }
}
