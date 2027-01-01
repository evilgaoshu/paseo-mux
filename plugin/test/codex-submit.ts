import { stripAnsi } from "../server/backend/shell-quote.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { mockBackendRequest } from "./fake-backend.js";

export const agent = {
  terminal_id: "t", agent: "codex", agent_status: "idle", workspace_id: "w", tab_id: "tab", pane_id: "p", focused: false, revision: 0,
};

/**
 * `ansi`: `pane.read` can keep the styling (tmux, Rex). `observed`: it cannot, and `pane.observe_styled` can
 * (herdr-core). `blind`: that look fails.
 */
export type Reads = "ansi" | "observed" | "blind";

/** Submit `text` while the pane shows what `current()` returns, recording everything that writes to it. */
export async function submit(
  text: string,
  current: (pasted: boolean, styled: boolean, entered: boolean) => string,
  reads: Reads,
  delivery: "auto" | "steer" = "auto",
) {
  const writes: string[] = [];
  let pasted = false;
  let entered = false;
  const result = await codexAdapter.submitPrompt!({ paneId: "p", terminalId: "t", instanceId: "1", ref: null, pid: 1 } as never, text, {
    request: mockBackendRequest(async (method, params) => {
      if (method === "pane.read") {
        const plain = reads !== "ansi" || (params as { strip_ansi?: boolean }).strip_ansi === true;
        const text = current(pasted, !plain, entered);
        return { type: "pane_read", read: { pane_id: "p", text: plain ? stripAnsi(text) : text } };
      }
      if (method === "pane.observe_styled") {
        return { type: "pane_styled_screen", screen: reads === "blind" ? null : current(pasted, true, entered) };
      }
      if (method === "agent.get") return { type: "agent_info", agent };
      if (method === "pane.process_info") return { type: "pane_process_info", process_info: { pane_id: "p", foreground_process_group_id: 1 } };
      writes.push(method);
      if (method === "pane.send_text") pasted = true;
      if (method === "pane.guarded_send_keys" || method === "agent.prompt") entered = true;
      if (method === "pane.guarded_send_keys") return { type: "ok", mode: "best-effort" };
      return method === "agent.prompt" ? { type: "agent_prompted", agent } : { type: "ok" };
    }),
    signal: new AbortController().signal,
    delivery,
    capabilities: () =>
      (reads === "ansi"
        ? { ansiScreenRead: true, guardedWrite: "best-effort" }
        : { ansiScreenRead: false, styledObservation: true, requireRecognisedInputBox: true, guardedWrite: "best-effort" }) as never,
    promptSettleMs: 0,
  });
  return { result, writes };
}
