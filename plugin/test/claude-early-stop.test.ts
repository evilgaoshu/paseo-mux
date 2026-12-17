import { appendFile, mkdir, mkdtemp, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent, ProviderPrompt, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { claudeAdapter, openClaudeTranscript } from "../server/harness/claude/adapter.js";
import { encodeClaudeCwd } from "../server/harness/claude/paths.js";
import type { HarnessAdapter, PromptDelivery } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";

const line = (value: unknown) => JSON.stringify(value);

let dir: string;
const sessions: MuxHarnessSession[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "claude-early-stop-test-"));
});

afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  await rm(dir, { recursive: true, force: true });
});

/**
 * Sanitized transcript sequence captured from real Claude Code 2.1.332 (Issue #386):
 * Turn 1 completes with `assistant` + `attachment` + `system/turn_duration`.
 * Turn 2 writes `file-history-snapshot`, `user` (parentUuid = turn_duration), and `api-request`,
 * then is aborted via Esc before any assistant message is written.
 * Follow-up Turn 3 writes `user` with the exact same `parentUuid` as the aborted Turn 2 `user`.
 */
function realClaude21332Lines() {
  const turn1 = [
    line({ type: "mode" }),
    line({ type: "permission-mode", permissionMode: "default" }),
    line({ type: "file-history-snapshot", snapshot: {} }),
    line({
      type: "user",
      uuid: "u-turn1",
      parentUuid: null,
      isSidechain: false,
      timestamp: "2026-12-14T06:10:00.000Z",
      message: { role: "user", content: "Reply with OK" },
    }),
    line({
      type: "attachment",
      uuid: "att-turn1-a",
      parentUuid: "u-turn1",
      isSidechain: false,
      timestamp: "2026-12-14T06:10:00.050Z",
      attachment: { type: "context_note" },
    }),
    line({ type: "api-request", params: { model: "claude-sonnet-4-6" } }),
    line({
      type: "assistant",
      uuid: "a-turn1",
      parentUuid: "att-turn1-a",
      isSidechain: false,
      timestamp: "2026-12-14T06:10:02.000Z",
      message: {
        id: "msg-turn1",
        model: "claude-sonnet-4-6",
        role: "assistant",
        content: [{ type: "text", text: "OK" }],
        stop_reason: "end_turn",
      },
    }),
    line({
      type: "attachment",
      uuid: "att-turn1-post",
      parentUuid: "a-turn1",
      isSidechain: false,
      timestamp: "2026-12-14T06:10:02.050Z",
      attachment: { type: "post_turn" },
    }),
    line({
      type: "system",
      subtype: "turn_duration",
      uuid: "sys-dur-1",
      parentUuid: "att-turn1-post",
      isMeta: false,
      isSidechain: false,
      durationMs: 2000,
      timestamp: "2026-12-14T06:10:02.100Z",
    }),
  ];

  const turn2EarlyStopped = [
    line({ type: "file-history-snapshot", snapshot: {} }),
    line({
      type: "user",
      uuid: "u-turn2-aborted",
      parentUuid: "sys-dur-1",
      isSidechain: false,
      timestamp: "2026-12-14T06:10:05.000Z",
      message: { role: "user", content: "Write an essay about Unix history." },
    }),
    line({ type: "api-request", params: { model: "claude-sonnet-4-6" } }),
  ];

  const turn3FollowUpUser = [
    line({ type: "file-history-snapshot", snapshot: {} }),
    line({
      type: "user",
      uuid: "u-turn3-followup",
      parentUuid: "sys-dur-1",
      isSidechain: false,
      timestamp: "2026-12-14T06:10:15.000Z",
      message: { role: "user", content: "Reply with OK2" },
    }),
    line({
      type: "attachment",
      uuid: "att-turn3",
      parentUuid: "u-turn3-followup",
      isSidechain: false,
      timestamp: "2026-12-14T06:10:15.050Z",
      attachment: { type: "context_note" },
    }),
    line({ type: "api-request", params: { model: "claude-sonnet-4-6" } }),
  ];

  const turn3Assistant = [
    line({
      type: "assistant",
      uuid: "a-turn3",
      parentUuid: "att-turn3",
      isSidechain: false,
      timestamp: "2026-12-14T06:10:17.000Z",
      message: {
        id: "msg-turn3",
        model: "claude-sonnet-4-6",
        role: "assistant",
        content: [{ type: "text", text: "OK2" }],
        stop_reason: "end_turn",
      },
    }),
    line({
      type: "system",
      subtype: "turn_duration",
      uuid: "sys-dur-3",
      parentUuid: "a-turn3",
      isMeta: false,
      isSidechain: false,
      durationMs: 2000,
      timestamp: "2026-12-14T06:10:17.100Z",
    }),
  ];

  return { turn1, turn2EarlyStopped, turn3FollowUpUser, turn3Assistant };
}

async function openReaderFor(file: string, sessionId = "early-stop-session") {
  const reader = openClaudeTranscript(
    { path: file, nativeSessionKey: sessionId, resolved: true },
    { pollMs: 50 },
  );
  return reader;
}

describe("Claude early-Stop transcript continuation vs real branching (#386)", () => {
  it("allows same-parent continuation after an unanswered early-stopped user record (real Claude 2.1.332 shape)", async () => {
    const file = join(dir, "s-real.jsonl");
    const { turn1, turn2EarlyStopped, turn3FollowUpUser, turn3Assistant } = realClaude21332Lines();
    await writeFile(file, `${turn1.join("\n")}\n`);
    const reader = await openReaderFor(file, "s-real");
    try {
      const s1 = await reader.snapshot();
      expect(s1.turnState).toBe("idle");
      expect(s1.chainIds).toEqual(["u-turn1", "att-turn1-a", "a-turn1", "att-turn1-post", "sys-dur-1"]);

      await appendFile(file, `${turn2EarlyStopped.join("\n")}\n`);
      const s2 = await reader.snapshot();
      expect(s2.turnState).toBe("working");
      expect(s2.extendsPrevious(s1)).toBe(true);
      expect(s2.chainHead).toBe("u-turn2-aborted");

      await appendFile(file, `${turn3FollowUpUser.join("\n")}\n`);
      const s3 = await reader.snapshot();
      expect(s3.extendsPrevious(s2)).toBe(true);
      expect(s3.chainIds).toEqual([
        "u-turn1",
        "att-turn1-a",
        "a-turn1",
        "att-turn1-post",
        "sys-dur-1",
        "u-turn3-followup",
        "att-turn3",
      ]);

      await appendFile(file, `${turn3Assistant.join("\n")}\n`);
      const s4 = await reader.snapshot();
      expect(s4.extendsPrevious(s3)).toBe(true);
      expect(s4.turnState).toBe("idle");
      expect(s4.lastTurnEnd).toBe("completed");
      expect(s4.items.filter((i) => i.type === "user_message").map((i) => i.text)).toEqual([
        "Reply with OK",
        "Reply with OK2",
      ]);
    } finally {
      reader.close();
    }
  });

  it("allows same-parent continuation when the aborted user prompt already had non-prompt attachment or isMeta children", async () => {
    const file = join(dir, "s-attachments.jsonl");
    const { turn1 } = realClaude21332Lines();
    await writeFile(file, `${turn1.join("\n")}\n`);
    const reader = await openReaderFor(file, "s-attachments");
    try {
      const s1 = await reader.snapshot();
      await appendFile(
        file,
        `${[
          line({
            type: "user",
            uuid: "u-aborted",
            parentUuid: "sys-dur-1",
            timestamp: "2026-12-14T06:10:05.000Z",
            message: { role: "user", content: "/custom-skill" },
          }),
          line({
            type: "user",
            uuid: "u-aborted-meta",
            parentUuid: "u-aborted",
            isMeta: true,
            timestamp: "2026-12-14T06:10:05.010Z",
            message: { role: "user", content: "<command-message>expanded</command-message>" },
          }),
          line({
            type: "attachment",
            uuid: "att-aborted-1",
            parentUuid: "u-aborted-meta",
            timestamp: "2026-12-14T06:10:05.020Z",
            attachment: { type: "context_note" },
          }),
        ].join("\n")}\n`,
      );
      const s2 = await reader.snapshot();
      expect(s2.extendsPrevious(s1)).toBe(true);
      expect(s2.turnState).toBe("working");

      await appendFile(
        file,
        `${line({
          type: "user",
          uuid: "u-next",
          parentUuid: "sys-dur-1",
          timestamp: "2026-12-14T06:10:15.000Z",
          message: { role: "user", content: "Continue" },
        })}\n`,
      );
      const s3 = await reader.snapshot();
      expect(s3.extendsPrevious(s2)).toBe(true);
      expect(s3.chainHead).toBe("u-next");
    } finally {
      reader.close();
    }
  });

  it("handles Turn-1 early Stop (both prompts have parentUuid: null) and consecutive early Stops without branching", async () => {
    const file = join(dir, "s-turn1.jsonl");
    await writeFile(
      file,
      `${line({
        type: "user",
        uuid: "u1-root",
        parentUuid: null,
        timestamp: "2026-12-14T06:10:00.000Z",
        message: { role: "user", content: "Aborted turn 1" },
      })}\n`,
    );
    const reader = await openReaderFor(file, "s-turn1");
    try {
      const s1 = await reader.snapshot();
      expect(s1.chainIds).toEqual(["u1-root"]);
      expect(s1.turnState).toBe("working");

      await appendFile(
        file,
        `${line({
          type: "user",
          uuid: "u2-root",
          parentUuid: null,
          timestamp: "2026-12-14T06:10:05.000Z",
          message: { role: "user", content: "Aborted turn 1 retry" },
        })}\n`,
      );
      const s2 = await reader.snapshot();
      expect(s2.extendsPrevious(s1)).toBe(true);
      expect(s2.chainIds).toEqual(["u2-root"]);

      await appendFile(
        file,
        `${line({
          type: "user",
          uuid: "u3-root",
          parentUuid: null,
          timestamp: "2026-12-14T06:10:10.000Z",
          message: { role: "user", content: "Real turn 1" },
        })}\n`,
      );
      const s3 = await reader.snapshot();
      expect(s3.extendsPrevious(s2)).toBe(true);
      expect(s3.chainIds).toEqual(["u3-root"]);

      await appendFile(
        file,
        `${line({
          type: "assistant",
          uuid: "a3",
          parentUuid: "u3-root",
          timestamp: "2026-12-14T06:10:11.000Z",
          message: { id: "m3", role: "assistant", content: [{ type: "text", text: "Done" }], stop_reason: "end_turn" },
        })}\n`,
      );
      const s4 = await reader.snapshot();
      expect(s4.extendsPrevious(s3)).toBe(true);
      expect(s4.chainIds).toEqual(["u3-root", "a3"]);
      expect(s4.turnState).toBe("idle");
    } finally {
      reader.close();
    }
  });

  it("still rejects real /rewind branches after an assistant reply, between-poll reply+rewind, earlier-turn rewind, tool-loop rewind, and file rewrite", async () => {
    // 1. Real /rewind after an assistant reply
    const file1 = join(dir, "rewind-after-reply.jsonl");
    const { turn1 } = realClaude21332Lines();
    await writeFile(
      file1,
      `${[
        ...turn1,
        line({
          type: "user",
          uuid: "u2",
          parentUuid: "sys-dur-1",
          timestamp: "2026-12-14T06:10:05.000Z",
          message: { role: "user", content: "Turn 2" },
        }),
        line({
          type: "assistant",
          uuid: "a2",
          parentUuid: "u2",
          timestamp: "2026-12-14T06:10:06.000Z",
          message: { id: "m2", role: "assistant", content: [{ type: "text", text: "Reply 2" }], stop_reason: "end_turn" },
        }),
      ].join("\n")}\n`,
    );
    const r1 = await openReaderFor(file1, "rewind-1");
    try {
      const s1 = await r1.snapshot();
      await appendFile(
        file1,
        `${line({
          type: "user",
          uuid: "u2-rewound",
          parentUuid: "sys-dur-1",
          timestamp: "2026-12-14T06:10:09.000Z",
          message: { role: "user", content: "Different Turn 2" },
        })}\n`,
      );
      const s2 = await r1.snapshot();
      expect(s2.extendsPrevious(s1)).toBe(false);
    } finally {
      r1.close();
    }

    // 2. Fast reply + /rewind both landing between two polls while s1 was still working on u2
    const file2 = join(dir, "rewind-between-polls.jsonl");
    await writeFile(
      file2,
      `${[
        ...turn1,
        line({
          type: "user",
          uuid: "u2",
          parentUuid: "sys-dur-1",
          timestamp: "2026-12-14T06:10:05.000Z",
          message: { role: "user", content: "Turn 2" },
        }),
      ].join("\n")}\n`,
    );
    const r2 = await openReaderFor(file2, "rewind-2");
    try {
      const s1 = await r2.snapshot();
      expect(s1.turnState).toBe("working");
      await appendFile(
        file2,
        `${[
          line({
            type: "assistant",
            uuid: "a2-fast",
            parentUuid: "u2",
            timestamp: "2026-12-14T06:10:06.000Z",
            message: { id: "m2f", role: "assistant", content: [{ type: "text", text: "Fast reply" }], stop_reason: "end_turn" },
          }),
          line({
            type: "user",
            uuid: "u2-rewound",
            parentUuid: "sys-dur-1",
            timestamp: "2026-12-14T06:10:07.000Z",
            message: { role: "user", content: "Rewound after fast reply" },
          }),
        ].join("\n")}\n`,
      );
      const s2 = await r2.snapshot();
      expect(s2.extendsPrevious(s1)).toBe(false);
    } finally {
      r2.close();
    }

    // 3. Rewind to an EARLIER turn while working on u2
    const file3 = join(dir, "rewind-earlier.jsonl");
    await writeFile(
      file3,
      `${[
        ...turn1,
        line({
          type: "user",
          uuid: "u2",
          parentUuid: "sys-dur-1",
          timestamp: "2026-12-14T06:10:05.000Z",
          message: { role: "user", content: "Turn 2" },
        }),
      ].join("\n")}\n`,
    );
    const r3 = await openReaderFor(file3, "rewind-3");
    try {
      const s1 = await r3.snapshot();
      await appendFile(
        file3,
        `${line({
          type: "user",
          uuid: "u-earlier-branch",
          parentUuid: "u-turn1",
          timestamp: "2026-12-14T06:10:07.000Z",
          message: { role: "user", content: "Rewound past Turn 1 reply" },
        })}\n`,
      );
      const s2 = await r3.snapshot();
      expect(s2.extendsPrevious(s1)).toBe(false);
    } finally {
      r3.close();
    }

    // 4. Rewind mid-tool-loop (last entry is tool_result, not an unanswered user prompt)
    const file4 = join(dir, "rewind-tool-loop.jsonl");
    await writeFile(
      file4,
      `${[
        line({
          type: "user",
          uuid: "u1",
          parentUuid: null,
          timestamp: "2026-12-14T06:10:00.000Z",
          message: { role: "user", content: "Run check" },
        }),
        line({
          type: "assistant",
          uuid: "a1-tool",
          parentUuid: "u1",
          timestamp: "2026-12-14T06:10:01.000Z",
          message: {
            id: "m1-t",
            role: "assistant",
            content: [{ type: "tool_use", id: "tu-1", name: "Bash", input: { command: "pwd" } }],
            stop_reason: "tool_use",
          },
        }),
        line({
          type: "user",
          uuid: "tr-1",
          parentUuid: "a1-tool",
          timestamp: "2026-12-14T06:10:02.000Z",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-1", content: "/repo" }] },
        }),
      ].join("\n")}\n`,
    );
    const r4 = await openReaderFor(file4, "rewind-4");
    try {
      const s1 = await r4.snapshot();
      expect(s1.turnState).toBe("working");
      await appendFile(
        file4,
        `${line({
          type: "user",
          uuid: "u-rewound-tool",
          parentUuid: "u1",
          timestamp: "2026-12-14T06:10:03.000Z",
          message: { role: "user", content: "Branch off u1 dropping tool loop" },
        })}\n`,
      );
      const s2 = await r4.snapshot();
      expect(s2.extendsPrevious(s1)).toBe(false);
    } finally {
      r4.close();
    }

    // 5. Atomic file rewrite / truncation (even with same-parent user replacement)
    const file5 = join(dir, "rewrite-reset.jsonl");
    await writeFile(
      file5,
      `${[
        ...turn1,
        line({
          type: "user",
          uuid: "u2",
          parentUuid: "sys-dur-1",
          timestamp: "2026-12-14T06:10:05.000Z",
          message: { role: "user", content: "Turn 2" },
        }),
      ].join("\n")}\n`,
    );
    const r5 = await openReaderFor(file5, "rewind-5");
    try {
      const s1 = await r5.snapshot();
      const tmp = join(dir, "rewrite-reset.tmp");
      await writeFile(
        tmp,
        `${[
          ...turn1,
          line({
            type: "user",
            uuid: "u2-rewritten",
            parentUuid: "sys-dur-1",
            timestamp: "2026-12-14T06:10:08.000Z",
            message: { role: "user", content: "Rewritten file" },
          }),
        ].join("\n")}\n`,
      );
      await rename(tmp, file5);
      const s2 = await r5.snapshot();
      expect(s2.extendsPrevious(s1)).toBe(false);
    } finally {
      r5.close();
    }

    // 6. Mixed [tool_result, text] user entry (not a plain unanswered prompt)
    const file6 = join(dir, "rewind-mixed-tool-result.jsonl");
    await writeFile(
      file6,
      `${[
        line({
          type: "user",
          uuid: "u1",
          parentUuid: null,
          timestamp: "2026-12-14T06:10:00.000Z",
          message: { role: "user", content: "Run check" },
        }),
        line({
          type: "assistant",
          uuid: "a1-tool",
          parentUuid: "u1",
          timestamp: "2026-12-14T06:10:01.000Z",
          message: {
            id: "m1-t",
            role: "assistant",
            content: [{ type: "tool_use", id: "tu-1", name: "Bash", input: { command: "pwd" } }],
            stop_reason: "tool_use",
          },
        }),
        line({
          type: "user",
          uuid: "tr-mixed",
          parentUuid: "a1-tool",
          timestamp: "2026-12-14T06:10:02.000Z",
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "tu-1", content: "denied", is_error: true },
              { type: "text", text: "Please do something else" },
            ],
          },
        }),
      ].join("\n")}\n`,
    );
    const r6 = await openReaderFor(file6, "rewind-6");
    try {
      const s1 = await r6.snapshot();
      await appendFile(
        file6,
        `${line({
          type: "user",
          uuid: "u-alt-mixed",
          parentUuid: "a1-tool",
          timestamp: "2026-12-14T06:10:03.000Z",
          message: { role: "user", content: "Replaced mixed tool_result" },
        })}\n`,
      );
      const s2 = await r6.snapshot();
      expect(s2.extendsPrevious(s1)).toBe(false);
    } finally {
      r6.close();
    }

    // 7. Benign same-size mtime bump (FileTail onReset without divergence) MUST still extend cleanly
    const file7 = join(dir, "benign-mtime.jsonl");
    await writeFile(file7, `${turn1.join("\n")}\n`);
    const r7 = await openReaderFor(file7, "benign-7");
    try {
      const s1 = await r7.snapshot();
      const future = new Date(Date.now() + 5000);
      await utimes(file7, future, future);
      const s2 = await r7.snapshot();
      expect(s2.extendsPrevious(s1)).toBe(true);
    } finally {
      r7.close();
    }
  });
});

describe("MuxHarnessSession early-Stop recovery & safety invariants (#386)", () => {
  async function setupClaudeSession(options: {
    sessionId: string;
    onSubmit?: (text: string) => Promise<PromptDelivery>;
  }) {
    const home = join(dir, `home-${options.sessionId}`);
    const cwd = join(dir, `cwd-${options.sessionId}`);
    const projectDir = join(home, ".claude", "projects", encodeClaudeCwd(cwd));
    await mkdir(projectDir, { recursive: true });
    await mkdir(cwd, { recursive: true });
    const file = join(projectDir, `${options.sessionId}.jsonl`);
    const { turn1 } = realClaude21332Lines();
    await writeFile(file, `${turn1.join("\n")}\n`);

    const agent: AgentInfo = {
      terminal_id: "tmux:%1",
      pane_id: "tmux:%1",
      agent: "claude",
      name: "claude-test",
      agent_status: "idle",
      agent_session: { source: "tmux:claude", agent: "claude", kind: "id", value: options.sessionId },
      workspace_id: "tmux:ws:$0",
      tab_id: "tmux:tab:@0",
      focused: true,
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      launch_pending: false,
      interactive_ready: true,
      state_change_seq: 1,
      completion_seq: 1,
      cwd,
      revision: 1,
    };

    const submittedTexts: string[] = [];
    const adapter: HarnessAdapter = {
      ...claudeAdapter,
      resolveTranscript: () =>
        Promise.resolve({
          path: file,
          nativeSessionKey: options.sessionId,
          ref: { source: "tmux:claude", agent: "claude", kind: "id", value: options.sessionId },
          cwd,
          pathContext: { home, env: {} },
          resolved: true,
        }),
      openTranscript: (locator) => openClaudeTranscript(locator, { pollMs: 50 }),
      inspectInput: async () => ({ mode: "backend", pid: 200, instanceId: "200:1" }),
      submitPrompt: async (_target, text) => {
        submittedTexts.push(text);
        if (options.onSubmit) return options.onSubmit(text);
        return { type: "accepted" };
      },
      isOccupant: () => true,
    };

    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession(`s-${options.sessionId}`, bindingOf(agent, adapter), {
      adapter,
      transcriptIdleSettleMs: 30,
      listAgents: async () => [structuredClone(agent)],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: agent.pane_id,
              foreground_process_group_id: 200,
              tty: "/dev/ttys001",
              foreground_processes: [{ pid: 200, name: "claude" }],
            },
          };
        }
        if (method === "pane.send_keys") return { type: "ok" };
        return { type: "ok" };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    sessions.push(session);
    const cfg: ProviderSessionConfig = { cwd, env: {}, mcpServers: {}, settings: {}, persist: true };
    await session.open(cfg, "skip");
    await session.live.reconcile();
    return { session, agent, file, events, submittedTexts };
  }

  const promptOf = (id: string, text: string): ProviderPrompt => ({
    clientMessageId: id,
    delivery: "auto",
    input: { type: "message", content: [{ type: "text", text }] },
  });

  it("cancels an early-stopped turn, annotates the timeline once, releases nativeBusy, and accepts a Paseo follow-up without freezing", async () => {
    const { turn2EarlyStopped, turn3FollowUpUser, turn3Assistant } = realClaude21332Lines();
    let rejectOnce = false;
    const { session, agent, file, events, submittedTexts } = await setupClaudeSession({
      sessionId: "11111111-1111-1111-1111-111111111111",
      onSubmit: async () => {
        if (rejectOnce) {
          rejectOnce = false;
          return { type: "rejected", message: "Clear or send the draft in the terminal before sending from Paseo." };
        }
        return { type: "accepted" };
      },
    });

    // Send prompt that will be early-stopped.
    await session.prompt(promptOf("m-aborted", "Write an essay about Unix history."));
    await appendFile(file, `${turn2EarlyStopped.join("\n")}\n`);
    agent.agent_status = "working";
    agent.state_change_seq = 2;
    await session.live.reconcile();

    // User clicks Stop before any assistant reply is written.
    await session.interrupt("stop-1");
    agent.agent_status = "idle";
    agent.state_change_seq = 3;
    agent.completion_seq = 2;
    await session.live.reconcile();
    await new Promise((r) => setTimeout(r, 70));

    // Turn must settle as canceled (NOT completed) with a single interrupted notification.
    const turnEnds = events.filter((e) => e.type === "session.turn" && e.state !== "started");
    expect(turnEnds).toHaveLength(1);
    expect(turnEnds[0]).toMatchObject({ type: "session.turn", state: "canceled" });
    const notifications = events.filter(
      (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
        e.type === "timeline.item" && e.item.type === "notification",
    );
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.item).toMatchObject({
      type: "notification",
      level: "info",
    });
    expect(events.filter((e) => e.type === "session.notice" && e.notice.id === "restored-prompt")).toHaveLength(0);
    expect(session.state.outcome).toBe("active");
    expect(session.state.tracker.activeTurn).toBeNull();

    // If a pre-write guard rejects (e.g. restored draft still in input box), settledWorkingHead is preserved for retry!
    rejectOnce = true;
    await session.prompt(promptOf("m-draft-blocked", "Reply with OK2"));
    const draftFailure = events.find(
      (e) => e.type === "session.prompt_result" && e.clientMessageId === "m-draft-blocked",
    );
    expect(draftFailure).toMatchObject({
      type: "session.prompt_result",
      result: { type: "failed", error: { code: "not_written" } },
    });

    // After clearing the draft, sending from Paseo succeeds (NOT rejected as agent_busy!).
    await session.prompt(promptOf("m-followup", "Reply with OK2"));
    const followUpAccepted = events.find(
      (e) => e.type === "session.prompt_result" && e.clientMessageId === "m-followup",
    );
    expect(followUpAccepted).toMatchObject({
      type: "session.prompt_result",
      result: { type: "turn" },
    });
    expect(submittedTexts).toHaveLength(3);

    // Claude writes same-parent follow-up + assistant reply: NO conversation_branched freeze!
    await appendFile(file, `${turn3FollowUpUser.join("\n")}\n`);
    agent.agent_status = "working";
    agent.state_change_seq = 4;
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");

    await appendFile(file, `${turn3Assistant.join("\n")}\n`);
    agent.agent_status = "idle";
    agent.state_change_seq = 5;
    agent.completion_seq = 3;
    await session.live.reconcile();

    expect(session.state.outcome).toBe("active");
    expect(session.state.tracker.activeTurn).toBeNull();
    const userTexts = events.flatMap((e) =>
      e.type === "timeline.item" && e.item.type === "user_message" ? [e.item.text] : [],
    );
    expect(userTexts).toEqual(["Write an essay about Unix history.", "Reply with OK2"]);
    const assistantTexts = events.flatMap((e) =>
      e.type === "timeline.item" && e.item.type === "assistant_message" ? [e.item.text] : [],
    );
    expect(assistantTexts).toEqual(["OK2"]);
  });

  it("clears settledWorkingHead if the agent resumes working and still freezes on a real /rewind branch", async () => {
    const { turn2EarlyStopped } = realClaude21332Lines();
    const { session, agent, file, events } = await setupClaudeSession({
      sessionId: "22222222-2222-2222-2222-222222222222",
    });

    await session.prompt(promptOf("m1", "Write an essay about Unix history."));
    await appendFile(file, `${turn2EarlyStopped.join("\n")}\n`);
    agent.agent_status = "working";
    agent.state_change_seq = 2;
    await session.live.reconcile();

    await session.interrupt("stop-1");
    agent.agent_status = "idle";
    agent.state_change_seq = 3;
    agent.completion_seq = 2;
    await session.live.reconcile();
    await new Promise((r) => setTimeout(r, 70));
    expect(session.state.settledWorkingHead).toBe("u-turn2-aborted");

    // If backend becomes working again, settledWorkingHead is cleared immediately.
    agent.agent_status = "working";
    agent.state_change_seq = 4;
    await session.live.reconcile();
    expect(session.state.settledWorkingHead).toBeNull();

    // Now Claude finishes turn 2 with an actual assistant reply.
    await appendFile(
      file,
      `${line({
        type: "assistant",
        uuid: "a-turn2-real",
        parentUuid: "u-turn2-aborted",
        timestamp: "2026-12-14T06:10:12.000Z",
        message: { id: "m2r", role: "assistant", content: [{ type: "text", text: "Actual answer" }], stop_reason: "end_turn" },
      })}\n`,
    );
    agent.agent_status = "idle";
    agent.state_change_seq = 5;
    agent.completion_seq = 3;
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");

    // Real /rewind back to sys-dur-1 after a real reply MUST still freeze!
    await appendFile(
      file,
      `${line({
        type: "user",
        uuid: "u-real-rewind",
        parentUuid: "sys-dur-1",
        timestamp: "2026-12-14T06:10:20.000Z",
        message: { role: "user", content: "Rewound branch" },
      })}\n`,
    );
    await session.live.reconcile();
    expect(session.state.outcome).toBe("readonly");
    expect(
      events.some(
        (e) => e.type === "session.notice" && e.notice.title === "The native conversation branched",
      ),
    ).toBe(true);
  });

  it("allows a terminal-initiated follow-up after early Stop without freezing (QA step 6)", async () => {
    const { turn2EarlyStopped, turn3FollowUpUser, turn3Assistant } = realClaude21332Lines();
    const { session, agent, file, events } = await setupClaudeSession({
      sessionId: "44444444-4444-4444-4444-444444444444",
    });

    await session.prompt(promptOf("m-term-aborted", "Write an essay about Unix history."));
    await appendFile(file, `${turn2EarlyStopped.join("\n")}\n`);
    agent.agent_status = "working";
    agent.state_change_seq = 2;
    await session.live.reconcile();

    await session.interrupt("stop-term");
    agent.agent_status = "idle";
    agent.state_change_seq = 3;
    agent.completion_seq = 2;
    await session.live.reconcile();
    await new Promise((r) => setTimeout(r, 70));
    expect(session.state.tracker.activeTurn).toBeNull();

    // User types follow-up directly in the terminal (same parentUuid as aborted user record).
    await appendFile(file, `${turn3FollowUpUser.join("\n")}\n`);
    agent.agent_status = "working";
    agent.state_change_seq = 4;
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.tracker.activeTurn).not.toBeNull();

    await appendFile(file, `${turn3Assistant.join("\n")}\n`);
    agent.agent_status = "idle";
    agent.state_change_seq = 5;
    agent.completion_seq = 3;
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.tracker.activeTurn).toBeNull();
    expect(events.some((e) => e.type === "session.notice" && e.notice.title === "The native conversation branched")).toBe(false);
  });

  it("settles a fast early-Stop even when interrupt() lands before any working status reconcile", async () => {
    const { turn2EarlyStopped, turn3FollowUpUser, turn3Assistant } = realClaude21332Lines();
    const { session, agent, file, events } = await setupClaudeSession({
      sessionId: "55555555-5555-5555-5555-555555555555",
    });

    // Prompt accepted while backend never polled working and completion_seq never advanced.
    await session.prompt(promptOf("m-fast-aborted", "Write an essay about Unix history."));
    await appendFile(file, `${turn2EarlyStopped.join("\n")}\n`);
    await session.interrupt("stop-fast");
    agent.agent_status = "idle";
    await session.live.reconcile();
    await new Promise((r) => setTimeout(r, 70));

    expect(session.state.tracker.activeTurn).toBeNull();
    expect(session.state.settledWorkingHead).toBe("u-turn2-aborted");
    expect(events.some((e) => e.type === "session.turn" && e.state === "canceled")).toBe(true);

    // Follow-up from Paseo succeeds cleanly without agent_busy or conversation_branched.
    await session.prompt(promptOf("m-fast-next", "Reply with OK2"));
    expect(
      events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "m-fast-next"),
    ).toMatchObject({ result: { type: "turn" } });
    await appendFile(file, `${[...turn3FollowUpUser, ...turn3Assistant].join("\n")}\n`);
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.tracker.activeTurn).toBeNull();
  });

  it("never treats turnState 'unknown' as settled (failed read stays fail-closed)", async () => {
    const { session, agent, events } = await setupClaudeSession({
      sessionId: "33333333-3333-3333-3333-333333333333",
    });

    // Replace the reader with one returning turnState: "unknown" matching settledWorkingHead.
    const unknownSnap = {
      items: [{ type: "user_message" as const, id: "u-unknown-head", text: "hi" }],
      timestamps: {},
      chainHead: "u-unknown-head",
      chainIds: ["u-unknown-head"],
      turnState: "unknown" as const,
      extendsPrevious: () => true,
    };
    session.state.reader?.close();
    session.state.reader = {
      snapshot: async () => unknownSnap,
      subscribe: () => () => {},
      close: () => {},
    };
    session.state.snapshot = unknownSnap;
    session.state.settledWorkingHead = "u-unknown-head";
    agent.agent_status = "idle";

    await session.prompt(promptOf("m-unknown", "next"));
    const failed = events.find(
      (e) => e.type === "session.prompt_result" && e.clientMessageId === "m-unknown",
    );
    expect(session.state.outcome).toBe("active");
    expect(failed).toMatchObject({
      type: "session.prompt_result",
      result: {
        type: "failed",
        error: {
          code: "not_written",
          message: "The active conversation has an unfinished or unknown turn; finish it in the terminal",
        },
      },
    });
  });

  it("omits restored-prompt notice and emits a single cancel confirmation on mid-tool Stop without native abort (#442)", async () => {
    const sessionId = "66666666-6666-6666-6666-666666666666";
    const { session, agent, file, events } = await setupClaudeSession({ sessionId });

    await session.prompt(promptOf("m-mid-tool", "Run slow build"));
    await appendFile(
      file,
      `${[
        line({
          type: "user",
          uuid: "u-mid-tool",
          parentUuid: "sys-dur-1",
          timestamp: "2026-12-14T06:20:00.000Z",
          message: { role: "user", content: "Run slow build" },
        }),
        line({
          type: "assistant",
          uuid: "a-mid-tool",
          parentUuid: "u-mid-tool",
          timestamp: "2026-12-14T06:20:01.000Z",
          message: {
            id: "msg-mid-tool",
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_mid_1", name: "Bash", input: { command: "sleep 60" } }],
            stop_reason: "tool_use",
          },
        }),
      ].join("\n")}\n`,
    );
    agent.agent_status = "working";
    agent.state_change_seq = 2;
    await session.live.reconcile();

    await session.interrupt("stop-mid-tool");
    agent.agent_status = "idle";
    agent.state_change_seq = 3;
    await session.live.reconcile();
    await new Promise((r) => setTimeout(r, 70));
    await session.live.reconcile();
    await new Promise((r) => setTimeout(r, 10));

    expect(session.state.tracker.activeTurn).toBeNull();
    expect(events.some((e) => e.type === "session.turn" && e.state === "canceled")).toBe(true);
    expect(events.filter((e) => e.type === "session.notice" && e.notice.id === "restored-prompt")).toEqual([]);
    expect(
      events.flatMap((e) =>
        e.type === "timeline.item" && e.item.type === "notification" ? [e.item] : [],
      ),
    ).toEqual([
      {
        type: "notification",
        id: `claude:${sessionId}:["u-mid-tool","user",0]:interrupted`,
        level: "info",
        message: "Stopped Claude Code — turn interrupted.",
      },
    ]);
  });
});
