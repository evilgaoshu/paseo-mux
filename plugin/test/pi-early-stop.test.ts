import { appendFile, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProviderEvent, ProviderPrompt, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentInfo, AgentStatus } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { openPiTranscript } from "../server/harness/pi/transcript-reader.js";
import type { HarnessAdapter, InterruptResult } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";

const line = (value: unknown) => JSON.stringify(value);
const dirs: string[] = [];
const sessions: MuxHarnessSession[] = [];

async function sandbox(): Promise<string> {
  const root = await realpath(new URL("../node_modules/", import.meta.url));
  const dir = await mkdtemp(join(root, "pi-early-stop-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  for (const session of sessions.splice(0)) session.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const HEADER = line({
  type: "session",
  version: 3,
  id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  timestamp: "2026-12-17T01:00:00.000Z",
  cwd: "/workspace/example",
});

function userEntry(id: string, parentId: string | null, text: string, sec: number): string {
  return line({
    type: "message",
    id,
    parentId,
    timestamp: `2026-12-17T01:00:${String(sec).padStart(2, "0")}.000Z`,
    message: { role: "user", timestamp: 1797469200000 + sec * 1000, content: text },
  });
}

function assistantEntry(
  id: string,
  parentId: string,
  opts: {
    text?: string;
    stopReason: "stop" | "aborted" | "error" | "toolUse";
    toolCall?: { id: string; name: string; arguments: Record<string, unknown> };
  },
  sec: number,
): string {
  const content: unknown[] = [];
  if (opts.text) content.push({ type: "text", text: opts.text });
  if (opts.toolCall) content.push({ type: "toolCall", ...opts.toolCall });
  return line({
    type: "message",
    id,
    parentId,
    timestamp: `2026-12-17T01:00:${String(sec).padStart(2, "0")}.000Z`,
    message: {
      role: "assistant",
      timestamp: 1797469200000 + sec * 1000,
      api: "openai-completions",
      provider: "example",
      model: "plain-chat",
      stopReason: opts.stopReason,
      content,
    },
  });
}

function toolResultEntry(id: string, parentId: string, toolCallId: string, text: string, sec: number): string {
  return line({
    type: "message",
    id,
    parentId,
    timestamp: `2026-12-17T01:00:${String(sec).padStart(2, "0")}.000Z`,
    message: {
      role: "toolResult",
      toolCallId,
      toolName: "bash",
      isError: true,
      content: [{ type: "text", text }],
      timestamp: 1797469200000 + sec * 1000,
    },
  });
}

function modelChangeEntry(id: string, parentId: string | null, sec: number): string {
  return line({
    type: "model_change",
    id,
    parentId,
    timestamp: `2026-12-17T01:00:${String(sec).padStart(2, "0")}.000Z`,
    provider: "example",
    modelId: "plain-chat-v2",
  });
}

describe("Pi transcript unanswered-tail recovery (#395)", () => {
  it("allows same-parent user continuation after an unanswered trailing user entry (including metadata-only children)", async () => {
    const dir = await sandbox();
    const file = join(dir, "same-parent.jsonl");
    await writeFile(
      file,
      [
        HEADER,
        userEntry("u1", null, "First prompt", 1),
        assistantEntry("a1", "u1", { text: "OK", stopReason: "stop" }, 2),
        userEntry("u2", "a1", "Early stopped prompt", 3),
        modelChangeEntry("mc2", "u2", 4),
      ].join("\n") + "\n",
    );

    const reader = openPiTranscript({ path: file, nativeSessionKey: file });
    try {
      const before = await reader.snapshot();
      expect(before.turnState).toBe("working");
      expect(before.chainIds).toEqual(["u1", "a1", "u2", "mc2"]);

      // Follow-up continues from `a1` (with an optional selection entry before the new user prompt).
      await appendFile(
        file,
        [
          modelChangeEntry("mc3", "a1", 5),
          userEntry("u3", "mc3", "Follow-up prompt", 6),
          assistantEntry("a3", "u3", { text: "OK2", stopReason: "stop" }, 7),
        ].join("\n") + "\n",
      );

      const after = await reader.snapshot();
      expect(after.turnState).toBe("idle");
      expect(after.chainIds).toEqual(["u1", "a1", "mc3", "u3", "a3"]);
      expect(after.extendsPrevious(before)).toBe(true);
    } finally {
      reader.close();
    }
  });

  it("allows exact live-leaf rewind to the interrupted user prompt's parentId (and consecutive early stops)", async () => {
    const dir = await sandbox();
    const file = join(dir, "rewind.jsonl");
    await writeFile(
      file,
      [
        HEADER,
        userEntry("u1", null, "First prompt", 1),
        assistantEntry("a1", "u1", { text: "OK", stopReason: "stop" }, 2),
        userEntry("u2", "a1", "Early stopped #1", 3),
      ].join("\n") + "\n",
    );

    let leaf: string | null | undefined = "u2";
    const reader = openPiTranscript({ path: file, nativeSessionKey: file }, { liveLeaf: () => leaf });
    try {
      const snapU2 = await reader.snapshot();
      expect(snapU2.chainHead).toBe("u2");

      // Rewind leaf back to u2's parent (`a1`) within the 2s racy window.
      leaf = "a1";
      const snapRewound1 = await reader.snapshot();
      expect(snapRewound1.chainHead).toBe("a1");
      expect(snapRewound1.turnState).toBe("idle");
      expect(snapRewound1.extendsPrevious(snapU2)).toBe(true);

      // Consecutive early stop #2 off the same parent `a1`.
      await appendFile(file, `${userEntry("u3", "a1", "Early stopped #2", 4)}\n`);
      leaf = "u3";
      const snapU3 = await reader.snapshot();
      expect(snapU3.extendsPrevious(snapRewound1)).toBe(true);
      expect(snapU3.extendsPrevious(snapU2)).toBe(true);

      leaf = "a1";
      const snapRewound2 = await reader.snapshot();
      expect(snapRewound2.extendsPrevious(snapU3)).toBe(true);

      await appendFile(
        file,
        `${userEntry("u4", "a1", "Third attempt", 5)}\n${assistantEntry("a4", "u4", { text: "Done", stopReason: "stop" }, 6)}\n`,
      );
      leaf = "a4";
      const snapFinal = await reader.snapshot();
      expect(snapFinal.extendsPrevious(snapRewound2)).toBe(true);
      expect(snapFinal.extendsPrevious(snapU3)).toBe(true);
    } finally {
      reader.close();
    }
  });

  it("allows root unanswered prompt (parentId: null) rewind to null and same-root continuation", async () => {
    const dir = await sandbox();
    const file = join(dir, "root-rewind.jsonl");
    await writeFile(file, [HEADER, userEntry("u1", null, "First aborted", 1)].join("\n") + "\n");

    let leaf: string | null | undefined = "u1";
    const reader = openPiTranscript({ path: file, nativeSessionKey: file }, { liveLeaf: () => leaf });
    try {
      const snapU1 = await reader.snapshot();
      expect(snapU1.chainIds).toEqual(["u1"]);

      leaf = null;
      const snapNull = await reader.snapshot();
      expect(snapNull.chainIds).toEqual([]);
      expect(snapNull.extendsPrevious(snapU1)).toBe(true);

      await appendFile(file, `${userEntry("u2", null, "Retry at root", 2)}\n`);
      leaf = "u2";
      const snapU2 = await reader.snapshot();
      expect(snapU2.extendsPrevious(snapNull)).toBe(true);
      expect(snapU2.extendsPrevious(snapU1)).toBe(true);
    } finally {
      reader.close();
    }
  });

  it("refuses recovery when dropped prompt received an assistant reply, toolResult, or branched onto an older sibling", async () => {
    const dir = await sandbox();

    // Case 1: dropped prompt later got an assistant reply -> real branch, MUST return false.
    const repliedFile = join(dir, "replied.jsonl");
    await writeFile(
      repliedFile,
      [
        HEADER,
        userEntry("u1", null, "First", 1),
        assistantEntry("a1", "u1", { text: "OK", stopReason: "stop" }, 2),
        userEntry("u2", "a1", "Prompt 2", 3),
      ].join("\n") + "\n",
    );
    const repliedReader = openPiTranscript({ path: repliedFile, nativeSessionKey: repliedFile });
    try {
      const snapU2 = await repliedReader.snapshot();
      await appendFile(
        repliedFile,
        [
          assistantEntry("a2", "u2", { text: "", stopReason: "aborted" }, 4),
          userEntry("u3", "a1", "Branched prompt", 5),
        ].join("\n") + "\n",
      );
      const snapU3 = await repliedReader.snapshot();
      expect(snapU3.extendsPrevious(snapU2)).toBe(false);
    } finally {
      repliedReader.close();
    }

    // Case 2: pre-existing progressed sibling branch under `a1` -> `/tree` jump or rewind MUST return false.
    const treeFile = join(dir, "tree-sibling.jsonl");
    await writeFile(
      treeFile,
      [
        HEADER,
        userEntry("u1", null, "Root", 1),
        assistantEntry("a1", "u1", { text: "OK", stopReason: "stop" }, 2),
        userEntry("old_u", "a1", "Old branch", 3),
        assistantEntry("old_a", "old_u", { text: "Old answer", stopReason: "stop" }, 4),
        userEntry("u2", "a1", "New unanswered", 5),
      ].join("\n") + "\n",
    );
    let leaf: string | null | undefined = "u2";
    const treeReader = openPiTranscript({ path: treeFile, nativeSessionKey: treeFile }, { liveLeaf: () => leaf });
    try {
      const snapU2 = await treeReader.snapshot();
      // Jump to older sibling branch.
      leaf = "old_a";
      const snapOld = await treeReader.snapshot();
      expect(snapOld.extendsPrevious(snapU2)).toBe(false);

      // Rewind to `a1` when `a1` already has progressed sibling `old_u -> old_a`.
      leaf = "a1";
      const snapParent = await treeReader.snapshot();
      expect(snapParent.extendsPrevious(snapU2)).toBe(false);
    } finally {
      treeReader.close();
    }

    // Case 2b: progressed sibling branch under `a1` starts with a metadata node (`a1 -> model_change -> old_u -> old_a`)
    // -> rewind to `a1` MUST return false.
    const metaTreeFile = join(dir, "tree-meta-sibling.jsonl");
    await writeFile(
      metaTreeFile,
      [
        HEADER,
        userEntry("u1", null, "Root", 1),
        assistantEntry("a1", "u1", { text: "OK", stopReason: "stop" }, 2),
        modelChangeEntry("mc_old", "a1", 3),
        userEntry("old_u", "mc_old", "Old branch after model change", 4),
        assistantEntry("old_a", "old_u", { text: "Old answer", stopReason: "stop" }, 5),
        userEntry("u2", "a1", "New unanswered", 6),
      ].join("\n") + "\n",
    );
    let metaLeaf: string | null | undefined = "u2";
    const metaTreeReader = openPiTranscript(
      { path: metaTreeFile, nativeSessionKey: metaTreeFile },
      { liveLeaf: () => metaLeaf },
    );
    try {
      const snapU2 = await metaTreeReader.snapshot();
      metaLeaf = "a1";
      expect((await metaTreeReader.snapshot()).extendsPrevious(snapU2)).toBe(false);
    } finally {
      metaTreeReader.close();
    }

    // Case 3: rewind past `u2.parentId` (e.g. to `u1` instead of `a1`) -> MUST return false.
    const pastParentFile = join(dir, "past-parent.jsonl");
    await writeFile(
      pastParentFile,
      [
        HEADER,
        userEntry("u1", null, "Root", 1),
        assistantEntry("a1", "u1", { text: "OK", stopReason: "stop" }, 2),
        userEntry("u2", "a1", "Unanswered", 3),
      ].join("\n") + "\n",
    );
    let pastLeaf: string | null | undefined = "u2";
    const pastReader = openPiTranscript(
      { path: pastParentFile, nativeSessionKey: pastParentFile },
      { liveLeaf: () => pastLeaf },
    );
    try {
      const snapU2 = await pastReader.snapshot();
      pastLeaf = "u1";
      expect((await pastReader.snapshot()).extendsPrevious(snapU2)).toBe(false);
      pastLeaf = null;
      expect((await pastReader.snapshot()).extendsPrevious(snapU2)).toBe(false);
    } finally {
      pastReader.close();
    }
  });

  it("refuses recovery after in-place rewrite or file rotation", async () => {
    const dir = await sandbox();
    const file = join(dir, "rewrite.jsonl");
    const prefix = [
      HEADER,
      userEntry("u1", null, "First", 1),
      assistantEntry("a1", "u1", { text: "OK", stopReason: "stop" }, 2),
    ];
    await writeFile(file, [...prefix, userEntry("u2", "a1", "Original prompt", 3)].join("\n") + "\n");

    const reader = openPiTranscript({ path: file, nativeSessionKey: file });
    try {
      const before = await reader.snapshot();
      // In-place rewrite dropping u2 and writing u3 at the same parentId.
      await writeFile(file, [...prefix, userEntry("u3", "a1", "Rewritten prompt", 4)].join("\n") + "\n");
      const rewritten = await reader.snapshot();
      expect(rewritten.extendsPrevious(before)).toBe(false);

      // File rotation (new inode) even when u3 is preserved.
      const rotatedPath = join(dir, "rotated.jsonl");
      await writeFile(
        rotatedPath,
        [...prefix, userEntry("u3", "a1", "Rewritten prompt", 4), userEntry("u4", "a1", "After rotate", 5)].join("\n") +
          "\n",
      );
      await rename(rotatedPath, file);
      const rotated = await reader.snapshot();
      expect(rotated.extendsPrevious(rewritten)).toBe(false);
    } finally {
      reader.close();
    }
  });
});

describe("Pi MuxHarnessSession early Stop via adapter.interrupt (#395)", () => {
  const sessionConfig: ProviderSessionConfig = {
    cwd: "/workspace/example",
    env: {},
    mcpServers: {},
    settings: {},
    persist: true,
  };

  function makeAgent(sessionPath: string, status: AgentStatus = "idle"): AgentInfo {
    return {
      terminal_id: "term-pi",
      pane_id: "pane-pi",
      agent: "pi",
      name: "pi",
      agent_status: status,
      agent_session: { source: "pi", agent: "pi", kind: "path", value: sessionPath },
      workspace_id: "w1",
      tab_id: "t1",
      focused: true,
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      launch_pending: false,
      interactive_ready: true,
      state_change_seq: 0,
      completion_seq: null,
      cwd: "/workspace/example",
      revision: 0,
    };
  }

  function promptOf(id: string, text: string): ProviderPrompt {
    return { clientMessageId: id, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } };
  }

  async function setupPiSession(opts: {
    initialLines: string[];
    interruptResult: () => InterruptResult;
    liveLeaf?: () => string | null | undefined;
    transcriptIdleSettleMs?: number;
  }) {
    const dir = await sandbox();
    const file = join(dir, "session.jsonl");
    await writeFile(file, `${opts.initialLines.join("\n")}\n`);

    const agent = makeAgent(file, "idle");
    const events: ProviderEvent[] = [];
    const submitted: string[] = [];
    const interruptSpy = vi.fn(async () => opts.interruptResult());

    const adapter: HarnessAdapter = {
      id: "pi",
      label: "Pi",
      settingKey: "enablePi",
      nativeKinds: ["pi"],
      muxIntegration: "pi",
      binding: "native-ref",
      turnEvidence: "transcript",
      nativeSessionKey: (ref) => ref.value,
      resolveTranscript: async () => ({ path: file, nativeSessionKey: file }),
      openTranscript: (locator) => openPiTranscript(locator, opts.liveLeaf ? { liveLeaf: opts.liveLeaf } : {}),
      isOccupant: () => true,
      inspectInput: async ({ pid }) => ({ pid, instanceId: `pi-inst-${pid}` }),
      submitPrompt: async (_target, text) => {
        submitted.push(text);
        return { type: "accepted" };
      },
      interrupt: interruptSpy,
      interruptKeys: [],
      promptWhileWorking: "reject",
      blockedHint: "Pi needs attention in its terminal.",
    };

    const session = new MuxHarnessSession("pi-session-1", bindingOf(agent, adapter), {
      adapter,
      transcriptIdleSettleMs: opts.transcriptIdleSettleMs ?? 40,
      listAgents: async () => [structuredClone(agent)],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "pane-pi",
              foreground_process_group_id: 4242,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 4242, name: "pi" }],
            },
          };
        }
        return { type: "ok" };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    sessions.push(session);
    await session.open(sessionConfig, "skip");
    await session.live.reconcile();
    return { session, file, agent, events, submitted, interruptSpy };
  }

  const turnStates = (events: ProviderEvent[]) =>
    events.flatMap((event) => (event.type === "session.turn" ? [event.state] : []));
  const promptResults = (events: ProviderEvent[]) =>
    events.flatMap((event) => (event.type === "session.prompt_result" ? [`${event.clientMessageId}:${event.result.type}`] : []));

  it("settles unanswered user turn and accepts same-parent follow-up when companion abort returns { type: 'idle' } without workingSeen", async () => {
    const { session, file, events, submitted } = await setupPiSession({
      initialLines: [
        HEADER,
        userEntry("u1", null, "Turn 1", 1),
        assistantEntry("a1", "u1", { text: "OK", stopReason: "stop" }, 2),
      ],
      interruptResult: () => ({ type: "idle" }),
    });

    // Prompt 2 is written to the transcript with no assistant reply; backend stays idle (working never observed).
    await session.prompt(promptOf("p2", "Early stopped prompt"));
    await appendFile(file, `${userEntry("u2", "a1", "Early stopped prompt", 3)}\n`);
    await session.live.reconcile();
    expect(session.state.workingSeen).toBe(false);
    expect(session.state.snapshot?.turnState).toBe("working");

    await session.interrupt("stop-idle-unanswered");
    await new Promise((r) => setTimeout(r, 80));
    await session.live.reconcile();

    expect(turnStates(events)).toEqual(["started", "canceled"]);
    expect(session.state.tracker.activeTurn).toBeNull();
    expect(session.state.settledWorkingHead).toBe("u2");
    expect(session.state.outcome).toBe("active");

    // Follow-up from Paseo is admitted (not rejected as agent_busy) and same-parent continuation does not freeze.
    await session.prompt(promptOf("p3", "Follow-up OK2"));
    expect(promptResults(events)).toEqual(["p2:turn", "p3:turn"]);
    expect(submitted).toEqual(["Early stopped prompt", "Follow-up OK2"]);

    await appendFile(
      file,
      `${userEntry("u3", "a1", "Follow-up OK2", 4)}\n${assistantEntry("a3", "u3", { text: "OK2", stopReason: "stop" }, 5)}\n`,
    );
    await session.live.reconcile();

    expect(session.state.outcome).toBe("active");
    expect(turnStates(events)).toEqual(["started", "canceled", "started", "completed"]);
  });

  it("cancels cleanly via early-abort when companion abort returns { type: 'idle' } and no user entry landed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { session, events } = await setupPiSession({
      initialLines: [
        HEADER,
        userEntry("u1", null, "Turn 1", 1),
        assistantEntry("a1", "u1", { text: "OK", stopReason: "stop" }, 2),
      ],
      interruptResult: () => ({ type: "idle" }),
    });

    await session.prompt(promptOf("p2", "Never persisted"));
    await session.interrupt("stop-idle-missing");

    vi.setSystemTime(Date.now() + 1200);
    await session.live.reconcile();
    vi.setSystemTime(Date.now() + 1200);
    await session.live.reconcile();

    expect(turnStates(events)).toEqual(["started", "canceled"]);
    expect(session.state.tracker.activeTurn).toBeNull();
    await session.prompt(promptOf("p3", "Next prompt"));
    expect(promptResults(events)).toEqual(["p2:turn", "p3:turn"]);
  });

  it("does not relabel a naturally completed turn when companion abort returns { type: 'idle' }", async () => {
    const { session, file, events } = await setupPiSession({
      initialLines: [
        HEADER,
        userEntry("u1", null, "Turn 1", 1),
        assistantEntry("a1", "u1", { text: "OK", stopReason: "stop" }, 2),
      ],
      interruptResult: () => ({ type: "idle" }),
    });

    await session.prompt(promptOf("p2", "Fast turn"));
    await appendFile(
      file,
      `${userEntry("u2", "a1", "Fast turn", 3)}\n${assistantEntry("a2", "u2", { text: "Fast answer", stopReason: "stop" }, 4)}\n`,
    );

    await session.interrupt("stop-after-natural-end");
    await session.live.drain();

    expect(turnStates(events)).toEqual(["started", "completed"]);
    expect(session.state.tracker.activeTurn).toBeNull();
  });

  it("marks workingSeen and settles a mid-tool turn without assistant abort when companion abort returns { type: 'stopped' }", async () => {
    const { session, file, events } = await setupPiSession({
      initialLines: [
        HEADER,
        userEntry("u1", null, "Turn 1", 1),
        assistantEntry("a1", "u1", { text: "OK", stopReason: "stop" }, 2),
      ],
      interruptResult: () => ({ type: "stopped" }),
    });

    await session.prompt(promptOf("p2", "Run tool"));
    await appendFile(
      file,
      [
        userEntry("u2", "a1", "Run tool", 3),
        assistantEntry(
          "a2",
          "u2",
          { stopReason: "toolUse", toolCall: { id: "tc-1", name: "bash", arguments: { command: "sleep 60" } } },
          4,
        ),
        toolResultEntry("tr2", "a2", "tc-1", "Operation aborted", 5),
      ].join("\n") + "\n",
    );
    await session.live.reconcile();
    expect(session.state.workingSeen).toBe(false);
    expect(session.state.snapshot?.turnState).toBe("working");

    await session.interrupt("stop-mid-tool");
    expect(session.state.workingSeen).toBe(true);
    await new Promise((r) => setTimeout(r, 80));
    await session.live.reconcile();
    await new Promise((r) => setTimeout(r, 10));

    expect(turnStates(events)).toEqual(["started", "canceled"]);
    expect(session.state.tracker.activeTurn).toBeNull();
    expect(session.state.settledWorkingHead).toBe("tr2");
    expect(events.filter((e) => e.type === "session.notice" && e.notice.id === "restored-prompt")).toEqual([]);
    expect(
      events.flatMap((e) =>
        e.type === "timeline.item" && e.item.type === "notification" ? [e.item] : [],
      ),
    ).toEqual([
      {
        type: "notification",
        id: `pi:${file}:["u2","user",0]:interrupted`,
        level: "info",
        message: "Stopped Pi — turn interrupted.",
      },
    ]);

    await session.prompt(promptOf("p3", "After tool abort"));
    expect(promptResults(events)).toEqual(["p2:turn", "p3:turn"]);
  });

  it("ends the turn as canceled from Pi's aborted assistant row well inside Paseo's 2 s Stop window, then admits the next prompt (#521)", async () => {
    const { session, file, events, submitted } = await setupPiSession({
      initialLines: [
        HEADER,
        userEntry("u1", null, "Turn 1", 1),
        assistantEntry("a1", "u1", { text: "OK", stopReason: "stop" }, 2),
      ],
      interruptResult: () => ({ type: "stopped" }),
    });

    await session.prompt(promptOf("p2", "Slow turn"));
    await appendFile(file, `${userEntry("u2", "a1", "Slow turn", 3)}\n`);
    await session.live.reconcile();
    expect(session.state.snapshot?.turnState).toBe("working");

    // Pi records an aborted run as an empty assistant message with stopReason "aborted" (pi-agent-core handleRunFailure).
    const stoppedAt = Date.now();
    await session.interrupt("stop-slow");
    await appendFile(file, `${assistantEntry("a2", "u2", { text: "", stopReason: "aborted" }, 4)}\n`);
    await session.live.reconcile();
    await new Promise((r) => setTimeout(r, 80));
    await session.live.reconcile();

    expect(Date.now() - stoppedAt).toBeLessThan(1_000);
    expect(turnStates(events)).toEqual(["started", "canceled"]);
    expect(session.state.tracker.activeTurn).toBeNull();

    await session.prompt(promptOf("p3", "After the stop"));
    expect(promptResults(events)).toEqual(["p2:turn", "p3:turn"]);
    expect(submitted).toEqual(["Slow turn", "After the stop"]);
  });

  it("keeps session active on live-leaf rewind of an unanswered prompt, and still freezes on a real /tree branch", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let leaf: string | null | undefined = "a1";
    const { session, file, events } = await setupPiSession({
      initialLines: [
        HEADER,
        userEntry("u1", null, "Turn 1", 1),
        assistantEntry("a1", "u1", { text: "OK", stopReason: "stop" }, 2),
      ],
      interruptResult: () => ({ type: "idle" }),
      liveLeaf: () => leaf,
    });

    await session.prompt(promptOf("p2", "Early stopped"));
    await appendFile(file, `${userEntry("u2", "a1", "Early stopped", 3)}\n`);
    leaf = "u2";
    await session.live.reconcile();

    // Leaf falls back to `a1` (parent of unanswered `u2`): must NOT freeze.
    leaf = "a1";
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");

    await session.interrupt("stop-after-rewind");
    vi.setSystemTime(Date.now() + 1200);
    await session.live.reconcile();
    vi.setSystemTime(Date.now() + 1200);
    await session.live.reconcile();
    expect(session.state.tracker.activeTurn).toBeNull();

    // Real answered turn, then `/tree` back to `a1`: MUST freeze as `conversation_branched`.
    await appendFile(
      file,
      `${userEntry("u3", "a1", "Answered turn", 4)}\n${assistantEntry("a3", "u3", { text: "Reply", stopReason: "stop" }, 5)}\n`,
    );
    leaf = "a3";
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");

    leaf = "a1";
    await session.live.reconcile();
    expect(session.state.outcome).toBe("readonly");
    expect(events.some((e) => e.type === "session.notice" && e.notice.title === "The native conversation branched")).toBe(
      true,
    );
  });
});
