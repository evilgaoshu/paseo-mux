import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { detectBlockedPromptBeforeEnter, detectScreenBlockedPrompt } from "../server/backend/screen-blocked.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { mockBackendRequest } from "./fake-backend.js";

const screen = async (scenario: string) =>
  stripAnsi(await readFile(new URL(`./fixtures/tui/codex/${scenario}.screen.txt`, import.meta.url), "utf8"));

const DIALOGS = [
  "dialog-goal-replace-120x40",
  "dialog-goal-replace-30x20",
  "dialog-goal-replace-120x10",
  "dialog-goal-resume-80x24",
  "dialog-archive-80x24",
];

const agent = {
  terminal_id: "t", agent: "codex", agent_status: "idle", workspace_id: "w", tab_id: "tab", pane_id: "p", focused: false, revision: 0,
};

/** Submit `text` while the pane shows what `current()` returns, recording everything that writes to it. */
async function submit(text: string, current: (pasted: boolean) => string, options: { delivery: "auto" | "steer"; ansi: boolean }) {
  const writes: string[] = [];
  let pasted = false;
  const result = await codexAdapter.submitPrompt!({ paneId: "p", terminalId: "t", instanceId: "1", ref: null, pid: 1 } as never, text, {
    request: mockBackendRequest(async (method) => {
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: "p", text: current(pasted) } };
      if (method === "agent.get") return { type: "agent_info", agent };
      if (method === "pane.process_info") return { type: "pane_process_info", process_info: { pane_id: "p", foreground_process_group_id: 1 } };
      writes.push(method);
      if (method === "pane.send_text") pasted = true;
      return method === "agent.prompt" ? { type: "agent_prompted", agent } : { type: "ok" };
    }),
    signal: new AbortController().signal,
    delivery: options.delivery,
    capabilities: () => ({ ansiScreenRead: options.ansi, guardedWrite: "best-effort" }) as never,
    promptSettleMs: 0,
  });
  return { result, writes };
}

describe("Codex dialogs floating above the composer (real captures)", () => {
  it("writes nothing while one is open, idle or mid-turn, with or without ANSI reads", async () => {
    for (const scenario of DIALOGS) {
      const dialog = await screen(scenario);
      for (const options of [{ delivery: "auto", ansi: true }, { delivery: "steer", ansi: true }, { delivery: "auto", ansi: false }] as const) {
        const { result, writes } = await submit("hello from paseo", () => dialog, options);
        expect(result, `${scenario} ${options.delivery}`).toMatchObject({ type: "rejected", reason: "terminal_panel_open" });
        expect(writes, `${scenario} ${options.delivery}`).toEqual([]);
      }
    }
  });

  it("presses no Enter when one opens after the paste, over an input box that still holds the text", async () => {
    const idle = await screen("idle");
    const dialog = (await screen("dialog-goal-resume-80x24")).replace("Ask Codex to do anything", "hello from paseo");
    const { result, writes } = await submit("hello from paseo", (pasted) => (pasted ? dialog : idle), { delivery: "auto", ansi: true });
    expect(result).toMatchObject({ type: "written_not_submitted", reason: "terminal_panel_open" });
    expect(writes).toEqual(["pane.send_text"]);
  }, 20_000);

  it("is no blocked state, stops a backend's own Enter, and is not seen in a quoted dialog", async () => {
    for (const scenario of DIALOGS) {
      const dialog = await screen(scenario);
      // `blocked` would leave no card to answer and refuse Close panel.
      expect(detectScreenBlockedPrompt("codex", dialog), scenario).toBeNull();
      expect(detectBlockedPromptBeforeEnter("codex", dialog, "hello"), scenario).not.toBeNull();
    }
    for (const scenario of ["dialog-quoted-80x24", "dialog-quoted-draft-60x24"]) {
      const quoted = await screen(scenario);
      expect(codexAdapter.detectTerminalPanelMarker!(quoted), scenario).toBe(false);
      expect(detectBlockedPromptBeforeEnter("codex", quoted, "hello"), scenario).toBeNull();
    }
  });
});
