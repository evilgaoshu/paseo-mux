import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent, ProviderPrompt, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentProbeTable } from "../server/backend/agent-probes.js";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo, AgentSessionInfo } from "../server/backend/protocol.js";
import { resolveLayeredSessionRef, type LiveResumeOutcome } from "../server/backend/session-ref.js";
import { bindingOf } from "../server/binding.js";
import { codexAdapter, openCodexTranscript, resolveCodexTranscript } from "../server/harness/codex/adapter.js";
import { clearCodexRolloutPathCache, readCodexPidSessionId } from "../server/harness/codex/paths.js";
import type { HarnessAdapter, PromptDelivery } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { DEFAULT_SESSION_SWITCH_TIMEOUT_MS } from "../server/slash-commands.js";
import { mockBackendRequest } from "./fake-backend.js";
import { realBackendCapabilities } from "./support/backend-caps.js";

type BackendKind = "herdr-core" | "rex" | "tmux";

const BACKEND_CONFIGS: Record<
  BackendKind,
  { terminalId: string; paneId: string; argvPrefix: string; caps: BackendCapabilities }
> = {
  "herdr-core": {
    terminalId: "hc:t1",
    paneId: "hc:t1",
    argvPrefix: "hc",
    caps: realBackendCapabilities("herdr-core", "hc:t1"),
  },
  rex: {
    terminalId: "rex:b1",
    paneId: "rex:b1",
    argvPrefix: "rex",
    caps: realBackendCapabilities("rex", "rex:b1"),
  },
  tmux: {
    terminalId: "tmux:%1",
    paneId: "tmux:%1",
    argvPrefix: "tmux",
    caps: realBackendCapabilities("tmux", "tmux:%1"),
  },
};

const tempDirs: string[] = [];
const sessions: MuxHarnessSession[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pmx-codex-clear-582-")));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const s of sessions.splice(0)) s.close();
  clearCodexRolloutPathCache();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A Codex session id (UUIDv7) created at `ms`. */
function sessionIdAt(ms: number, tail: string): string {
  const hex = ms.toString(16).padStart(12, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8)}-7bf0-b36a-${tail}`;
}

function textPrompt(clientMessageId: string, text: string): ProviderPrompt {
  return {
    clientMessageId,
    delivery: "auto",
    input: { type: "message", content: [{ type: "text", text }] },
  };
}

function rolloutLines(
  sessionId: string,
  turns: ReadonlyArray<{ turnId: string; user: string; assistant: string }>,
): string {
  const lines: string[] = [
    JSON.stringify({ timestamp: "2026-12-24T10:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: sessionId } }),
  ];
  let ordinal = 1;
  for (const t of turns) {
    lines.push(
      JSON.stringify({
        timestamp: "2026-12-24T10:00:01.000Z",
        ordinal: ordinal++,
        type: "event_msg",
        payload: { type: "task_started", turn_id: t.turnId },
      }),
      JSON.stringify({
        timestamp: "2026-12-24T10:00:01.100Z",
        ordinal: ordinal++,
        type: "response_item",
        payload: {
          type: "message",
          id: `u-${t.turnId}`,
          role: "user",
          content: [{ type: "input_text", text: t.user }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-24T10:00:02.000Z",
        ordinal: ordinal++,
        type: "response_item",
        payload: {
          type: "message",
          id: `a-${t.turnId}`,
          role: "assistant",
          phase: "final_answer",
          status: "completed",
          content: [{ type: "output_text", text: t.assistant }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-24T10:00:02.100Z",
        ordinal: ordinal++,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: t.turnId },
      }),
    );
  }
  return `${lines.join("\n")}\n`;
}

function userRowsOf(events: ProviderEvent[]): Array<{ text: string; clientMessageId?: string }> {
  return events.flatMap((e) =>
    e.type === "timeline.item" && e.item.type === "user_message"
      ? [{ text: e.item.text, ...(e.item.clientMessageId ? { clientMessageId: e.item.clientMessageId } : {}) }]
      : [],
  );
}

function assistantRowsOf(events: ProviderEvent[]): string[] {
  return events.flatMap((e) =>
    e.type === "timeline.item" && e.item.type === "assistant_message" ? [e.item.text] : [],
  );
}

function promptResultsOf(events: ProviderEvent[], clientMessageId: string) {
  return events.flatMap((e) =>
    e.type === "session.prompt_result" && e.clientMessageId === clientMessageId ? [e.result] : [],
  );
}

interface CodexRigOptions {
  backend: BackendKind;
  /** When true, simulates Layer 1 Codex SessionStart hook holding uuid1 across `/clear` and updating lazily on Turn 2. */
  withHooks?: boolean;
  /** Override delivery outcome for `/clear` (used for uncertain/rejected/written_not_submitted negative tests). */
  clearOutcome?: PromptDelivery;
  /** Simulate a no-op `/clear` where Codex never starts a new session and continues appending to uuid1. */
  noopClear?: boolean;
}

async function setupCodexRig(opts: CodexRigOptions) {
  const root = await makeTempDir();
  const codexDir = join(root, "codex-home");
  const dayDir = join(codexDir, "sessions", "2026", "12", "24");
  const locksDir = join(codexDir, "thread-writer-locks");
  const procRoot = join(root, "proc");
  const fdDir = join(procRoot, "4200", "fd");
  await mkdir(dayDir, { recursive: true });
  await mkdir(locksDir, { recursive: true });
  await mkdir(fdDir, { recursive: true });

  const uuid1 = "01a2a70d-1111-7263-8946-0f0e08d414f3";
  // Codex creates the id of the new session when `/clear` runs.
  let uuid2 = sessionIdAt(Date.parse("2026-12-24T10:01:00Z"), "ade484d467df");
  const uuid3 = "01a2a70d-3333-7bf0-b36a-ade484d467df";

  const lock1 = join(locksDir, `${uuid1}.lock`);
  const rollout1 = join(dayDir, `rollout-2026-12-24T10-00-00-${uuid1}.jsonl`);
  await writeFile(lock1, "", "utf8");
  await utimes(lock1, new Date("2026-12-24T10:00:00Z"), new Date("2026-12-24T10:00:00Z"));
  const turns1 = [{ turnId: "t0", user: "initial question", assistant: "initial reply" }];
  await writeFile(rollout1, rolloutLines(uuid1, turns1), "utf8");
  await utimes(rollout1, new Date("2026-12-24T10:00:05Z"), new Date("2026-12-24T10:00:05Z"));
  await symlink(lock1, join(fdDir, "10"));
  await symlink(rollout1, join(fdDir, "11"));

  const lock2 = () => join(locksDir, `${uuid2}.lock`);
  const rollout2 = () => join(dayDir, `rollout-2026-12-24T10-01-00-${uuid2}.jsonl`);
  const turns2: Array<{ turnId: string; user: string; assistant: string }> = [];

  const pathCtx = { home: root, env: { CODEX_HOME: codexDir }, procRoot };
  const probes = createAgentProbeTable([
    {
      kind: "codex",
      isProcess: codexAdapter.isOccupant,
      pidStrategy: "fg-first",
      readPidSessionId: (targetPid, ctx) => readCodexPidSessionId(targetPid, { ...ctx, ...pathCtx }),
    },
  ]);

  const backendCfg = BACKEND_CONFIGS[opts.backend];
  let pid = 4200;
  let tty = "/dev/ttys001";
  let instanceToken = "start-1";
  let status: AgentInfo["agent_status"] = "idle";
  let stateChangeSeq = 1;
  let completionSeq = 1;
  let hookSessionId: string | null = opts.withHooks ? uuid1 : null;
  let oscResume: LiveResumeOutcome = {
    kind: "ref",
    info: { source: "hc:codex", agent: "codex", kind: "id", value: uuid1 },
  };
  let clearedPendingTurn = false;
  let nextTurnNum = 1;
  const submittedTexts: string[] = [];
  /** Outcome of each normal message. */
  const deliveries: PromptDelivery["type"][] = [];
  const events: ProviderEvent[] = [];
  let clockOffsetMs = 0;
  const now = () => Date.now() + clockOffsetMs;
  let newLockFd = 12;

  const resolveCurrentSession = async (): Promise<AgentSessionInfo | null> =>
    resolveLayeredSessionRef({
      paneId: backendCfg.paneId,
      agentKind: "codex",
      argvSourcePrefix: backendCfg.argvPrefix,
      isLocal: true,
      readHook: async () =>
        hookSessionId
          ? { source: `${backendCfg.argvPrefix}:codex-hook`, agent: "codex", kind: "id", value: hookSessionId }
          : null,
      ...(opts.backend === "herdr-core" ? { readLiveResume: async () => oscResume } : {}),
      foregroundArgv: ["codex", "-c", "model_reasoning_effort=low"],
      pid,
      pidContext: pathCtx,
      probes,
    });

  const buildAgent = async (): Promise<AgentInfo> => ({
    terminal_id: backendCfg.terminalId,
    pane_id: backendCfg.paneId,
    workspace_id: `${backendCfg.argvPrefix}:ws:1`,
    tab_id: `${backendCfg.argvPrefix}:tab:1`,
    name: "codex-demo",
    agent: "codex",
    title: "Codex",
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "codex",
    agent_status: status,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: await resolveCurrentSession(),
    focused: true,
    launch_pending: false,
    interactive_ready: status === "idle" || status === "done",
    state_change_seq: stateChangeSeq,
    completion_seq: completionSeq,
    cwd: root,
    foreground_cwd: root,
    revision: stateChangeSeq,
  });

  const applyCodexClear = async () => {
    if (opts.noopClear) return;
    clearedPendingTurn = true;
    uuid2 = sessionIdAt(now(), "ade484d467df");
    // Real codex 0.180.0 keeps rollout1 + lock1 open, opens lock2 immediately with newer mtime,
    // clears OSC 7577 (`record: null`), and does NOT fire SessionStart hook until Turn 2.
    await writeFile(lock2(), "", "utf8");
    await utimes(lock2(), new Date(now()), new Date(now()));
    await symlink(lock2(), join(fdDir, String(newLockFd)));
    newLockFd += 10;
    oscResume = { kind: "cleared" };
  };

  const applyCodexPromptTurn = async (text: string) => {
    const turnId = `t${nextTurnNum++}`;
    const reply = `reply: ${text}`;
    stateChangeSeq++;
    if (clearedPendingTurn) {
      clearedPendingTurn = false;
      turns2.push({ turnId, user: text, assistant: reply });
      await writeFile(rollout2(), rolloutLines(uuid2, turns2), "utf8");
      await utimes(rollout2(), new Date(`2026-12-24T10:01:${String(10 + nextTurnNum).padStart(2, "0")}Z`), new Date(`2026-12-24T10:01:${String(10 + nextTurnNum).padStart(2, "0")}Z`));
      await symlink(rollout2(), join(fdDir, "13")).catch(() => {});
      oscResume = {
        kind: "ref",
        info: { source: "hc:codex", agent: "codex", kind: "id", value: uuid2 },
      };
      if (opts.withHooks) hookSessionId = uuid2;
    } else if (turns2.length > 0) {
      turns2.push({ turnId, user: text, assistant: reply });
      await writeFile(rollout2(), rolloutLines(uuid2, turns2), "utf8");
      await utimes(rollout2(), new Date(`2026-12-24T10:01:${String(10 + nextTurnNum).padStart(2, "0")}Z`), new Date(`2026-12-24T10:01:${String(10 + nextTurnNum).padStart(2, "0")}Z`));
    } else {
      turns1.push({ turnId, user: text, assistant: reply });
      await writeFile(rollout1, rolloutLines(uuid1, turns1), "utf8");
      await utimes(rollout1, new Date(`2026-12-24T10:00:${String(10 + nextTurnNum).padStart(2, "0")}Z`), new Date(`2026-12-24T10:00:${String(10 + nextTurnNum).padStart(2, "0")}Z`));
    }
    completionSeq++;
    status = "idle";
  };

  const adapter: HarnessAdapter = {
    ...codexAdapter,
    resolveTranscript: (ref, ctx) => resolveCodexTranscript(ref, { ...ctx, ...pathCtx }),
    openTranscript: (locator) => openCodexTranscript(locator, { pollMs: 25 }),
    inspectInput: async ({ pid: targetPid }) => ({ pid: targetPid, instanceId: `${targetPid}@${instanceToken}` }),
    submitPrompt: async (target, text, ctx): Promise<PromptDelivery> => {
      submittedTexts.push(text);
      if (text.trim() === "/clear") {
        if (opts.clearOutcome) return opts.clearOutcome;
        await applyCodexClear();
        return { type: "accepted" };
      }
      if (text.trim().startsWith("/resume")) {
        return { type: "accepted" };
      }
      // Exercise real `agent.prompt` reply classification on herdr-core (where SessionStart may update
      // `agent_session` to uuid2 before `agent.prompt` returns!).
      if (opts.backend === "herdr-core") {
        await applyCodexPromptTurn(text);
        const liveAgent = await buildAgent();
        const { classifyPromptDelivery } = await import("../server/prompt.js");
        const delivery = classifyPromptDelivery(
          { type: "agent_prompted", agent: liveAgent },
          undefined,
          {
            terminalId: target.terminalId,
            sessionRef: target.ref,
            accepts: (kind) => kind === "codex",
          },
        );
        deliveries.push(delivery.type);
        return delivery;
      }
      await applyCodexPromptTurn(text);
      void ctx;
      deliveries.push("accepted");
      return { type: "accepted" };
    },
  };

  const initialAgent = await buildAgent();
  const session = new MuxHarnessSession(`codex-${opts.backend}`, bindingOf(initialAgent, adapter), {
    adapter,
    capabilities: () => backendCfg.caps,
    sessionSwitchTimeoutMs: 50,
    now,
    readProcessInstanceId: async (targetPid) => `${targetPid}@${instanceToken}`,
    listAgents: async () => [await buildAgent()],
    request: mockBackendRequest(async (method) => {
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: backendCfg.paneId,
            foreground_process_group_id: pid,
            tty,
            foreground_processes: [{ pid, name: "codex", argv0: "codex", argv: ["codex", "-c", "model_reasoning_effort=low"] }],
          },
        };
      }
      if (method === "agent.get") {
        return { type: "agent_info", agent: await buildAgent() };
      }
      if (method === "pane.read") {
        return {
          type: "pane_read",
          read: {
            pane_id: backendCfg.paneId,
            text: "\n› Ask Codex to do anything\n\n  gpt-5.4 default · /work\n  ? for shortcuts\n",
          },
        };
      }
      return { type: "ok" };
    }),
    subscribe: async (_subs, subOpts) => ({
      async *[Symbol.asyncIterator]() {
        await new Promise<void>((resolve) => {
          if (subOpts?.signal?.aborted) resolve();
          else subOpts?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      },
      close: () => {},
    }),
    emit: (e) => events.push(e),
  });
  sessions.push(session);

  const cfg: ProviderSessionConfig = {
    cwd: root,
    env: { PASEO_AGENT_ID: `paseo-${opts.backend}` },
    mcpServers: {},
    settings: {},
    persist: true,
  };
  await session.open(cfg, "skip");
  await session.live.reconcile();
  events.length = 0;

  return {
    session,
    events,
    submittedTexts,
    deliveries,
    uuid1,
    get uuid2() {
      return uuid2;
    },
    uuid3,
    setHookSessionId: (next: string | null) => {
      hookSessionId = next;
    },
    setOscResume: (next: LiveResumeOutcome) => {
      oscResume = next;
    },
    advanceClock: (ms: number) => {
      clockOffsetMs += ms;
    },
    /** Codex closes a `/clear`ed thread that had a turn about a minute later; one without a turn stays open. */
    releaseFirstThread: async () => {
      await rm(join(fdDir, "10"));
      await rm(join(fdDir, "11"));
    },
    setClearOutcome: (next: PromptDelivery) => {
      opts.clearOutcome = next;
    },
    setPid: (next: number) => {
      pid = next;
    },
    setTty: (next: string) => {
      tty = next;
    },
    setInstanceToken: (next: string) => {
      instanceToken = next;
    },
    switchToUuid3InTerminal: async () => {
      const lock3 = join(locksDir, `${uuid3}.lock`);
      await writeFile(lock3, "", "utf8");
      await utimes(lock3, new Date("2026-12-24T10:05:00Z"), new Date("2026-12-24T10:05:00Z"));
      await symlink(lock3, join(fdDir, "14")).catch(() => {});
      oscResume = {
        kind: "ref",
        info: { source: "hc:codex", agent: "codex", kind: "id", value: uuid3 },
      };
      if (opts.withHooks) hookSessionId = uuid3;
    },
  };
}

describe("Codex /clear rebind across backends (#582)", () => {
  it.each<BackendKind>(["herdr-core", "rex", "tmux"])(
    "Codex without hooks on %s: the first message after /clear moves the chat to the new session, then a second one succeeds",
    async (backend) => {
      const rig = await setupCodexRig({ backend, withHooks: false });
      expect(rig.session.state.binding.sessionRef).toEqual({ kind: "id", value: rig.uuid1 });

      // 1. The new session has no rollout yet, so the chat waits for it on the old one
      await rig.session.prompt(textPrompt("c-clear", "/clear"));
      expect(promptResultsOf(rig.events, "c-clear")).toEqual([{ type: "completed" }]);
      expect(rig.session.state.outcome).toBe("active");
      expect(rig.session.state.binding.sessionRef).not.toEqual({ kind: "id", value: rig.uuid2 });
      expect(rig.events.some((e) => e.type === "session.notice" && e.notice.id === "session-switch-unconfirmed")).toBe(false);

      // 2. First normal message after /clear creates uuid2 rollout and completes cleanly
      await rig.session.prompt(textPrompt("m-1", "first after clear"));
      await rig.session.live.reconcile();
      expect(rig.session.state.binding.sessionRef).toEqual({ kind: "id", value: rig.uuid2 });
      expect(promptResultsOf(rig.events, "m-1")).toEqual([expect.objectContaining({ type: "turn" })]);
      expect(rig.session.state.outcome).toBe("active");
      expect(rig.session.state.tracker.activeTurn).toBeNull();
      expect(userRowsOf(rig.events)).toContainEqual({ text: "first after clear", clientMessageId: "m-1" });
      expect(assistantRowsOf(rig.events)).toContain("reply: first after clear");

      // 3. Second normal message after /clear appends to uuid2 rollout and completes cleanly
      await rig.session.prompt(textPrompt("m-2", "second after clear"));
      await rig.session.live.reconcile();
      expect(rig.session.state.outcome).toBe("active");
      expect(rig.session.state.tracker.activeTurn).toBeNull();
      expect(userRowsOf(rig.events)).toContainEqual({ text: "second after clear", clientMessageId: "m-2" });
      expect(assistantRowsOf(rig.events)).toContain("reply: second after clear");
    },
  );

  it.each<BackendKind>(["herdr-core", "rex", "tmux"])(
    "on %s, releasing the old thread after /clear moves the chat to the new one, which gets the next message",
    async (backend) => {
      // One `/clear`, and two with no turn between them (the first one's thread stays open)
      for (const clears of [1, 2]) {
        const rig = await setupCodexRig({ backend, withHooks: false });
        for (let i = 0; i < clears; i++) {
          // A chat-box `/clear` returns only after the switch wait, so two threads are at least that far apart
          if (i > 0) rig.advanceClock(DEFAULT_SESSION_SWITCH_TIMEOUT_MS);
          await rig.session.prompt(textPrompt(`r-clear-${i}`, "/clear"));
        }
        expect(rig.session.state.binding.sessionRef).toEqual({ kind: "id", value: rig.uuid1 });

        await rig.releaseFirstThread();
        await rig.session.live.reconcile();
        expect(rig.session.state.outcome).toBe("active");
        expect(rig.session.state.binding.sessionRef).toEqual({ kind: "id", value: rig.uuid2 });

        await rig.session.prompt(textPrompt("r-m1", "first after release"));
        await rig.session.live.reconcile();
        expect(rig.session.state.outcome).toBe("active");
        expect(rig.submittedTexts.at(-1)).toBe("first after release");
        expect(promptResultsOf(rig.events, "r-m1")).toEqual([expect.objectContaining({ type: "turn" })]);
        expect(assistantRowsOf(rig.events)).toContain("reply: first after release");
      }
    },
  );

  it.each<BackendKind>(["herdr-core", "rex", "tmux"])(
    "Codex with SessionStart hook on %s: /clear arms one-shot deferred rebind, then two normal messages succeed without freezing",
    async (backend) => {
      const rig = await setupCodexRig({ backend, withHooks: true });
      expect(rig.session.state.binding.sessionRef).toEqual({ kind: "id", value: rig.uuid1 });

      // 1. /clear completes without freezing even though Layer 1 hook still reports uuid1 until Turn 2
      await rig.session.prompt(textPrompt("h-clear", "/clear"));
      expect(promptResultsOf(rig.events, "h-clear")).toEqual([{ type: "completed" }]);
      expect(rig.session.state.outcome).toBe("active");
      expect(rig.session.state.binding.sessionRef).toEqual({ kind: "id", value: rig.uuid1 });
      expect(rig.session.state.pendingSessionSwitch).toMatchObject({
        fromRef: { kind: "id", value: rig.uuid1 },
        pid: 4200,
      });

      // 2. First normal message triggers Codex SessionStart(clear) -> uuid2; deferred rebind consumes one-shot and delivers reply
      await rig.session.prompt(textPrompt("h-m1", "first with hooks"));
      await rig.session.live.reconcile();
      expect(rig.session.state.outcome).toBe("active");
      expect(rig.session.state.pendingSessionSwitch).toBeNull();
      expect(rig.session.state.binding.sessionRef).toEqual({ kind: "id", value: rig.uuid2 });
      expect(rig.session.state.tracker.activeTurn).toBeNull();
      expect(promptResultsOf(rig.events, "h-m1")).toEqual([expect.objectContaining({ type: "turn" })]);
      expect(userRowsOf(rig.events)).toContainEqual({ text: "first with hooks", clientMessageId: "h-m1" });
      expect(assistantRowsOf(rig.events)).toContain("reply: first with hooks");

      // 3. Second normal message works cleanly on uuid2
      await rig.session.prompt(textPrompt("h-m2", "second with hooks"));
      await rig.session.live.reconcile();
      expect(rig.session.state.outcome).toBe("active");
      expect(rig.session.state.tracker.activeTurn).toBeNull();
      expect(promptResultsOf(rig.events, "h-m2")).toEqual([expect.objectContaining({ type: "turn" })]);
      expect(userRowsOf(rig.events)).toContainEqual({ text: "second with hooks", clientMessageId: "h-m2" });
      expect(assistantRowsOf(rig.events)).toContain("reply: second with hooks");

      // herdr-core's reply to the first message already names the new session: that is still an accepted delivery
      expect(rig.deliveries).toEqual(["accepted", "accepted"]);

      // 4. One-shot invariant: a subsequent unrequested session change MUST still freeze
      await rig.switchToUuid3InTerminal();
      await rig.session.live.reconcile();
      expect(rig.session.state.outcome).toBe("readonly");
      expect(
        rig.events.some((e) => e.type === "session.notice" && e.notice.title === "The native session changed"),
      ).toBe(true);
    },
  );

  it.each<BackendKind>(["herdr-core", "rex", "tmux"])(
    "on %s, a session /clear did not create freezes the chat and gets no message",
    async (backend) => {
      const others: Array<(rig: Awaited<ReturnType<typeof setupCodexRig>>) => string | null> = [
        (rig) => rig.uuid3, // `/resume` of an older session in the terminal
        () => sessionIdAt(Date.now() + 60_000, "aaaaaaaaaaaa"), // a later `/new` or a sub-agent
        () => "5f0c1b52-7d0e-4c6b-9a55-0d6a3c1f2e11", // no creation time in the id
      ];
      for (const other of others) {
        const rig = await setupCodexRig({ backend, withHooks: true });
        await rig.session.prompt(textPrompt("o-clear", "/clear"));
        expect(rig.session.state.pendingSessionSwitch).not.toBeNull();
        rig.setHookSessionId(other(rig));
        await rig.session.prompt(textPrompt("o-msg", "meant for the cleared session"));
        expect(rig.submittedTexts).toEqual(["/clear"]);
        expect(promptResultsOf(rig.events, "o-msg")[0]).toMatchObject({ type: "failed", error: { code: "not_written" } });
        expect(rig.session.state.outcome).toBe("readonly");
      }
    },
  );

  it("a second /clear that was not written keeps the first one waiting; one left in the input box does not", async () => {
    for (const [outcome, kept] of [
      [{ type: "rejected", message: "Draft present" }, true],
      [{ type: "written_not_submitted", message: "Not submitted" }, false],
    ] as const) {
      const rig = await setupCodexRig({ backend: "tmux", withHooks: true });
      await rig.session.prompt(textPrompt("k-1", "/clear"));
      const armed = rig.session.state.pendingSessionSwitch;
      expect(armed).not.toBeNull();
      rig.setClearOutcome(outcome);
      await rig.session.prompt(textPrompt("k-2", "/clear"));
      expect(rig.session.state.pendingSessionSwitch).toEqual(kept ? armed : null);
    }
  });

  it("refuses /new typed in the chat box on Codex as panel (not_written, zero writes)", async () => {
    const rig = await setupCodexRig({ backend: "herdr-core", withHooks: false });
    await rig.session.prompt(textPrompt("cmd-new", "/new"));
    expect(rig.submittedTexts).toEqual([]);
    expect(promptResultsOf(rig.events, "cmd-new")[0]).toMatchObject({
      type: "failed",
      error: { code: "not_written" },
    });
    expect(rig.session.state.outcome).toBe("active");
  });

  it("negative safety invariants: unrequested switch freezes, uncertain/rejected/resume never arm, noop disarms, occupant change freezes", async () => {
    // 1. Unrequested session change (without /clear) freezes immediately
    const unreq = await setupCodexRig({ backend: "herdr-core", withHooks: true });
    unreq.setHookSessionId(unreq.uuid2);
    await unreq.session.live.reconcile();
    expect(unreq.session.state.outcome).toBe("readonly");
    expect(unreq.events.some((e) => e.type === "session.notice" && e.notice.title === "The native session changed")).toBe(true);

    // 2. Uncertain /clear delivery never arms deferred rebind, never resends, and later switch freezes
    const unc = await setupCodexRig({
      backend: "herdr-core",
      withHooks: true,
      clearOutcome: { type: "uncertain", message: "Enter could not be confirmed" },
    });
    await unc.session.prompt(textPrompt("unc-1", "/clear"));
    expect(unc.submittedTexts).toEqual(["/clear"]);
    expect(unc.session.state.pendingSessionSwitch).toBeNull();
    expect(promptResultsOf(unc.events, "unc-1")[0]).toEqual({
      type: "failed",
      error: { message: "Enter could not be confirmed", code: "delivery_uncertain" },
    });
    // Duplicate clientMessageId replays delivery_uncertain and never double-sends
    await unc.session.prompt(textPrompt("unc-1", "/clear"));
    expect(unc.submittedTexts).toEqual(["/clear"]);
    // Later ref change freezes because uncertain never armed a deferred rebind
    unc.setHookSessionId(unc.uuid2);
    await unc.session.live.reconcile();
    expect(unc.session.state.outcome).toBe("readonly");

    // 3. Rejected / written_not_submitted never arm deferred rebind
    for (const outcome of [
      { type: "rejected", message: "Draft present" } as const,
      { type: "written_not_submitted", message: "Not submitted" } as const,
    ]) {
      const r = await setupCodexRig({ backend: "tmux", withHooks: true, clearOutcome: outcome });
      await r.session.prompt(textPrompt("fail-clear", "/clear"));
      expect(r.session.state.pendingSessionSwitch).toBeNull();
      r.setHookSessionId(r.uuid2);
      await r.session.live.reconcile();
      expect(r.session.state.outcome).toBe("readonly");
    }

    // 4. No-op /clear auto-disarms once old transcript chainHead advances
    const noop = await setupCodexRig({ backend: "rex", withHooks: true, noopClear: true });
    await noop.session.prompt(textPrompt("noop-clear", "/clear"));
    expect(noop.session.state.pendingSessionSwitch).not.toBeNull();
    await noop.session.prompt(textPrompt("noop-msg", "continued in old session"));
    await noop.session.live.reconcile();
    expect(noop.session.state.pendingSessionSwitch).toBeNull();
    noop.setHookSessionId(noop.uuid2);
    await noop.session.live.reconcile();
    expect(noop.session.state.outcome).toBe("readonly");

    // 5. Occupant replacement (PID reuse / instanceId change or PID change) freezes even while deferred rebind is armed
    const reused = await setupCodexRig({ backend: "tmux", withHooks: true });
    await reused.session.prompt(textPrompt("reused-clear", "/clear"));
    expect(reused.session.state.pendingSessionSwitch).not.toBeNull();
    reused.setInstanceToken("reused-start-2");
    reused.setHookSessionId(reused.uuid2);
    await reused.session.live.reconcile();
    expect(reused.session.state.outcome).toBe("readonly");

    const ttyChanged = await setupCodexRig({ backend: "tmux", withHooks: true });
    await ttyChanged.session.prompt(textPrompt("tty-clear", "/clear"));
    expect(ttyChanged.session.state.pendingSessionSwitch).not.toBeNull();
    ttyChanged.setTty("/dev/ttys999");
    ttyChanged.setHookSessionId(ttyChanged.uuid2);
    await ttyChanged.session.live.reconcile();
    expect(ttyChanged.session.state.outcome).toBe("readonly");

    // 6. Non-reset session command (/resume <id>) does NOT arm deferred rebind
    const res = await setupCodexRig({ backend: "herdr-core", withHooks: true });
    await res.session.prompt(textPrompt("res-1", `/resume ${res.uuid2}`));
    expect(res.session.state.pendingSessionSwitch).toBeNull();
    res.setHookSessionId(res.uuid2);
    await res.session.live.reconcile();
    expect(res.session.state.outcome).toBe("readonly");
  });
});
