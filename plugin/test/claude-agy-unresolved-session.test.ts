import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import type { AgentInfo } from "../server/backend/protocol.js";
import { extractSessionRefFromArgv } from "../server/backend/session-ref.js";
import { bindingOf } from "../server/binding.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { genericAdapter } from "../server/harness/generic/adapter.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";

// #509: Claude Code and Antigravity declare a lazy native session ref, so a chat whose ref never resolves stays blank.
// They share the neutral post-turn-1 `unresolved-session-ref` notice that Codex and Pi already use.

const CASES = [
  { adapter: claudeAdapter, kind: "claude", id: "0a1b2c3d-1111-4222-8333-444455556666" },
  { adapter: agyAdapter, kind: "agy", id: "7f3e9a52-2222-4333-8444-555566667777" },
] as const;

function agentOf(kind: string, overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "tmux:%1",
    pane_id: "tmux:%1",
    workspace_id: "tmux:ws:$0",
    tab_id: "tmux:tab:@0",
    name: `${kind}-1`,
    agent: kind,
    display_agent: kind,
    title: kind,
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: null,
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 0,
    cwd: "/repo",
    foreground_cwd: "/repo",
    revision: 1,
    ...overrides,
  };
}

const unresolved = (events: ProviderEvent[]) =>
  events.filter(
    (e): e is Extract<ProviderEvent, { type: "session.notice" }> =>
      e.type === "session.notice" && e.notice.id === "unresolved-session-ref",
  );
const shown = (events: ProviderEvent[]) => unresolved(events).filter((e) => !e.notice.dismissed);
const dismissed = (events: ProviderEvent[]) => unresolved(events).filter((e) => e.notice.dismissed === true);

describe.each(CASES)("$kind unresolved-session-ref notice (#509)", ({ adapter: base, kind, id }) => {
  const adapter = {
    ...base,
    inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `${pid}:fixed` }),
    resolveTranscript: async () => null,
  } as HarnessAdapter;
  const ref = { source: `tmux:resume:${kind}`, agent: kind, kind: "id" as const, value: id };

  function start() {
    const events: ProviderEvent[] = [];
    let current = agentOf(kind);
    const session = new MuxHarnessSession(`sess-${kind}-509`, bindingOf(current, adapter), {
      adapter,
      listAgents: async () => [structuredClone(current)],
      request: mockBackendRequest(async (method) => {
        if (method === "agent.get") return { type: "agent_info", agent: current };
        if (method === "agent.list") return { type: "agent_list", agents: [current] };
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "tmux:%1",
              shell_pid: 100,
              foreground_process_group_id: 200,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 200, name: kind, argv0: kind, argv: [kind] }],
            },
          };
        }
        return { type: "ok" };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => {
        events.push(ev);
      },
      bindHistoryDelayMs: 5,
    });
    const step = async (patch: Partial<AgentInfo>) => {
      current = agentOf(kind, patch);
      await session.live.reconcile();
    };
    return { session, events, step };
  }
  const open = async (session: MuxHarnessSession) => {
    await session.open({ cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
    await session.live.reconcile();
  };

  it("declares a notice that names the cause and the flags that resolve the session", () => {
    expect(base.sessionRefTiming).toBe("lazy");
    const notice = base.unresolvedSessionNotice;
    expect(notice?.title).toMatch(/history and replies are hidden/);
    expect(notice?.description).toContain("messages still run");
    expect(notice?.description).toContain("reopen this chat from the Mux screen");
    expect(notice?.description).toContain(kind === "claude" ? "claude --resume <session-id>" : "agy --conversation <id>");
  });

  it("shows once after turn 1 finishes unresolved, not before, not again on turn 2, and never freezes", async () => {
    const { session, events, step } = start();
    try {
      await open(session);
      expect(unresolved(events)).toHaveLength(0);

      await step({ agent_status: "working", state_change_seq: 2 });
      expect(unresolved(events)).toHaveLength(0);
      await step({ agent_status: "done", state_change_seq: 3, completion_seq: 1 });
      expect(shown(events)).toHaveLength(1);
      expect(shown(events)[0]).toMatchObject({
        notice: {
          id: "unresolved-session-ref",
          severity: "warning",
          title: base.unresolvedSessionNotice!.title,
          description: base.unresolvedSessionNotice!.description,
        },
      });

      await step({ agent_status: "working", state_change_seq: 4, completion_seq: 1 });
      await step({ agent_status: "done", state_change_seq: 5, completion_seq: 2 });
      expect(shown(events)).toHaveLength(1);
      expect(dismissed(events)).toHaveLength(0);
      expect(session.state.outcome).toBe("active");
    } finally {
      session.close();
    }
  });

  it("dismisses the notice when the session is adopted later", async () => {
    const { session, events, step } = start();
    try {
      await open(session);
      await step({ agent_status: "working", state_change_seq: 2 });
      await step({ agent_status: "done", state_change_seq: 3, completion_seq: 1 });
      expect(shown(events)).toHaveLength(1);

      await step({ agent_status: "done", state_change_seq: 3, completion_seq: 1, agent_session: ref });
      expect(dismissed(events)).toHaveLength(1);
      expect(dismissed(events)[0]).toMatchObject({ notice: { title: base.unresolvedSessionNotice!.title } });
      expect(session.state.binding.sessionRef).toEqual({ kind: "id", value: id });
      expect(session.state.outcome).toBe("active");
    } finally {
      session.close();
    }
  });

  it("never shows for a session that resolves before or on the tick turn 1 finishes (slow first resolve)", async () => {
    const early = start();
    try {
      await open(early.session);
      await early.step({ agent_status: "working", state_change_seq: 2, agent_session: ref });
      await early.step({ agent_status: "done", state_change_seq: 3, completion_seq: 1, agent_session: ref });
      expect(unresolved(early.events)).toHaveLength(0);
    } finally {
      early.session.close();
    }

    // The ref first shows up on the very poll that reports the turn as finished.
    const slow = start();
    try {
      await open(slow.session);
      await slow.step({ agent_status: "working", state_change_seq: 2 });
      await slow.step({ agent_status: "done", state_change_seq: 3, completion_seq: 1, agent_session: ref });
      expect(unresolved(slow.events)).toHaveLength(0);
    } finally {
      slow.session.close();
    }
  });
});

describe("unresolved-session-ref notice coverage (#509)", () => {
  it("every adapter with a lazy native session ref declares a notice; generic needs none", () => {
    const lazy = [piAdapter, claudeAdapter, codexAdapter, agyAdapter, genericAdapter].filter(
      (a) => a.binding === "native-ref" && a.sessionRefTiming === "lazy",
    );
    expect(lazy.map((a) => a.id).sort()).toEqual(["agy", "claude", "codex", "pi"]);
    for (const a of lazy) expect(a.unresolvedSessionNotice, a.id).toBeDefined();
    expect(genericAdapter.binding).toBe("pane");
    expect(genericAdapter.unresolvedSessionNotice).toBeUndefined();
  });

  it("the restart flags the notices suggest are the ones Mux reads from a pane's argv (remote panes included)", () => {
    const uuid = "0a1b2c3d-1111-4222-8333-444455556666";
    expect(extractSessionRefFromArgv("claude", ["claude", "--resume", uuid])).toEqual({ kind: "id", value: uuid });
    expect(extractSessionRefFromArgv("claude", ["claude", "--session-id", uuid])).toEqual({ kind: "id", value: uuid });
    expect(extractSessionRefFromArgv("agy", ["agy", "--conversation", uuid])).toEqual({ kind: "id", value: uuid });
  });
});
