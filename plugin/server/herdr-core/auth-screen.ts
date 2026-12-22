import { classifyAuthScreen, type AuthScreen } from "../backend/screen-blocked.js";
import { stripAnsi } from "../backend/shell-quote.js";
import type { HerdrCoreRpc } from "./rpc.js";

/** Screen check for a sign-in `blocked` report; `null` when the screen could not be read (unknown). */
export async function probeHcAuthScreen(
  rpc: HerdrCoreRpc,
  addr: string,
  agentKind: string,
  timeoutMs: number,
): Promise<AuthScreen | null> {
  try {
    const reply = (await rpc.rpcCall("terminal.read", { terminal: addr, lines: 0 }, timeoutMs)) as {
      text?: string;
    } | null;
    return typeof reply?.text === "string" && reply.text ? classifyAuthScreen(agentKind, stripAnsi(reply.text)) : null;
  } catch {
    return null;
  }
}
