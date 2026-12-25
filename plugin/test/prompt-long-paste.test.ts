// Long single-line prompts on Claude Code (#583). Both post-paste screens are real captures of a 24 KiB prompt: as a
// bracketed paste it is one badge; written without paste markers, Claude Code 2.1.358 sometimes split it into two.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LONG_SINGLE_LINE_UTF8_TEXT } from "../../scripts/capture-tui-fixtures.mjs";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { verifyPastedInput } from "../server/harness/prompt-guard-verify.js";
import { mockBackendRequest } from "./fake-backend.js";

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tui", "claude");
const screen = (scenario: string) => fs.readFileSync(path.join(FIXTURES, `${scenario}.screen.txt`), "utf8");

const CLAUDE_AGENT: AgentInfo = {
  terminal_id: "tmux:%1",
  pane_id: "tmux:%1",
  agent: "claude",
  agent_status: "idle",
  screen_detection_skipped: false,
  state_labels: {},
  tokens: {},
  workspace_id: "tmux:ws:$0",
  tab_id: "tmux:tab:@0",
  focused: true,
  launch_pending: false,
  interactive_ready: true,
  state_change_seq: 1,
  completion_seq: 0,
  revision: 1,
};

const TMUX_CAPABILITIES: BackendCapabilities = {
  closePane: true,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: true,
  ansiScreenRead: true,
};

/** Delivers `text` to a tmux pane that shows what Claude Code showed for a marked or unmarked write of it. */
async function deliver(text: string) {
  const writes: Array<Record<string, unknown>> = [];
  let entered = 0;
  const result = await claudeAdapter.submitPrompt(
    {
      pid: 4242,
      ref: { kind: "id", value: "12345678-1234-1234-1234-1234567890ab" },
      instanceId: "4242:start",
      paneId: "tmux:%1",
      terminalId: "tmux:%1",
      agentKind: "claude",
    },
    text,
    {
      signal: new AbortController().signal,
      capabilities: () => TMUX_CAPABILITIES,
      promptSettleMs: 0,
      request: mockBackendRequest((method, params) => {
        if (method === "agent.get") return { type: "agent_info", agent: CLAUDE_AGENT };
        if (method === "pane.process_info") {
          const process_info = {
            pane_id: "tmux:%1",
            foreground_process_group_id: 4242,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: 4242, name: "claude" }],
          };
          return { type: "pane_process_info", process_info };
        }
        if (method === "pane.read") {
          const written = writes[0];
          const shown =
            !written || entered > 0
              ? screen("input-placeholder")
              : screen(written.bracketed === true ? "input-paste-badge-24k" : "input-paste-split-24k");
          return { type: "pane_read", read: { pane_id: "tmux:%1", text: params?.strip_ansi ? stripAnsi(shown) : shown } };
        }
        if (method === "pane.send_text") {
          writes.push(params ?? {});
          return { type: "ok" };
        }
        if (method === "pane.guarded_send_keys") {
          entered += 1;
          return { type: "ok", mode: "best-effort" };
        }
        throw new Error(`unexpected method: ${method}`);
      }),
    },
  );
  return { result, writes, entered };
}

describe("long single-line prompts on Claude Code (#583)", () => {
  it("never confirms a paste that was split into two badges", () => {
    const split = stripAnsi(screen("input-paste-split-24k"));
    expect(split).toContain("[Pasted text #1][Pasted text #2]");
    expect(verifyPastedInput("claude", split, LONG_SINGLE_LINE_UTF8_TEXT, { preBoxText: "" })).toEqual({
      ok: false,
      reason: "mismatch",
    });
  });

  it("writes a 24 KiB prompt once, as a bracketed paste, and presses Enter once", async () => {
    const { result, writes, entered } = await deliver(LONG_SINGLE_LINE_UTF8_TEXT);
    expect(result).toEqual({ type: "accepted" });
    expect(writes).toEqual([
      { pane_id: "tmux:%1", text: LONG_SINGLE_LINE_UTF8_TEXT, bracketed: true, expected_pid: 4242 },
    ]);
    expect(entered).toBe(1);
  });

  it.each([
    ["800 characters", "a".repeat(800), false],
    ["801 characters", "a".repeat(801), true],
    ["a long `/command`", `/review ${"a".repeat(900)}`, false],
  ])("pastes by length, never a `/command`: %s", async (_name, text, bracketed) => {
    const { writes } = await deliver(text);
    expect(writes.map((write) => write.bracketed)).toEqual([bracketed]);
  });
});
