import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProviderEventSchema,
  type ProviderEvent,
  type ProviderPermissionRequest,
  type ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import type {
  ApprovalSnapshot,
  DecisionRecord,
  PendingApproval,
  ResolveResult,
} from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { DECISION_ROW_KIND, type ApprovalOptionDescriptor, type DecisionRowData } from "../shared/decision.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, makeFakeAdapter } from "./fake-harness.js";

const AT = "2026-12-18T00:00:00.000Z";
const SESSION_CONFIG: ProviderSessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
const sessions: MuxHarnessSession[] = [];

afterEach(() => {
  while (sessions.length) sessions.pop()?.close();
});

function permissions(events: ProviderEvent[]): ProviderPermissionRequest[] {
  return events.flatMap((event) => (event.type === "session.permission" ? [event.request] : []));
}

function resolvedIds(events: ProviderEvent[]): string[] {
  return events.flatMap((event) => (event.type === "session.permission_resolved" ? [event.permissionId] : []));
}

function notices(events: ProviderEvent[]) {
  return events.flatMap((event) => (event.type === "session.notice" ? [event.notice] : []));
}

function rows(events: ProviderEvent[]): Array<{ id: string; data: DecisionRowData }> {
  return events.flatMap((event) =>
    event.type === "timeline.item" && event.item.type === "plugin" && event.item.kind === DECISION_ROW_KIND
      ? [{ id: event.item.id, data: event.item.data as unknown as DecisionRowData }]
      : [],
  );
}

function makeApproval(overrides: Partial<PendingApproval> = {}): PendingApproval {
  const options: ApprovalOptionDescriptor[] = [
    { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: true, readOnly: false },
    { index: 2, scope: "session", label: "Yes, allow this command for this session", keySequence: ["2"], highlighted: false, readOnly: true },
    { index: 3, scope: "deny", label: "No", keySequence: ["3"], highlighted: false, readOnly: false },
  ];
  return {
    id: "hook-approval:req-1",
    kind: "tool",
    toolName: "Bash",
    title: "Bash: echo hello",
    reason: "Bash command\n  echo hello",
    allowScope: "once",
    transport: "hook",
    waitMs: 30_000,
    options,
    optionsKey: "opts-key-1",
    optionsNavigable: true,
    createdAt: AT,
    ...overrides,
  };
}

async function createRig(entry: PendingApproval) {
  let pending: PendingApproval[] = [entry];
  const outcomes: DecisionRecord[] = [];
  let seq = 0;
  let resolveGate: Promise<void> | null = null;
  let resolveResult: ResolveResult = { type: "rejected", code: "unavailable", message: "Transient error", stillPending: true };
  let resolveStarted!: () => void;
  const resolveStartedPromise = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });

  const sleeps: Array<() => void> = [];
  const events: ProviderEvent[] = [];

  const agent: AgentInfo = {
    terminal_id: "tmux:%9",
    name: "claude-test",
    agent: FAKE_HARNESS_ID,
    title: "Claude Test",
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "claude",
    agent_status: "blocked",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: "tmux:claude", agent: FAKE_HARNESS_ID, kind: "id", value: "s-1" },
    workspace_id: "w1",
    tab_id: "t1",
    pane_id: "tmux:%9",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 0,
    cwd: "/work",
    foreground_cwd: "/work",
    revision: 1,
  };

  const adapter = {
    ...makeFakeAdapter(),
    label: "Claude Code",
    snapshotApprovals: async (_target: unknown, cursor: number | null): Promise<ApprovalSnapshot> => ({
      pending: [...pending],
      outcomes: cursor === null ? [...outcomes] : outcomes.filter((record) => record.seq > cursor),
      cursor: seq,
      lost: false,
    }),
    resolveApproval: async (): Promise<ResolveResult> => {
      resolveStarted();
      if (resolveGate) await resolveGate;
      return resolveResult;
    },
  };

  const binding = bindingOf(agent, adapter);
  const session = new MuxHarnessSession("still-pending-seen", binding, {
    adapter,
    listAgents: async () => [agent],
    readProcessInstanceId: async () => "fake-instance",
    request: mockBackendRequest(async (method) => {
      if (method === "agent.get") return { type: "agent_info", agent };
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: agent.pane_id,
            foreground_process_group_id: 100,
            tty: "/dev/pts/claude",
            foreground_processes: [{ pid: 100, name: "claude" }],
          },
        };
      }
      return { type: "agent_prompted", agent };
    }),
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => {
      events.push(ProviderEventSchema.parse(event));
    },
    approvalSleep: (_ms, signal) =>
      new Promise<void>((resolve) => {
        const onAbort = () => resolve();
        signal.addEventListener("abort", onAbort, { once: true });
        sleeps.push(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        });
      }),
  });
  sessions.push(session);

  await session.open(SESSION_CONFIG, "skip");
  await session.live.reconcile();
  await vi.waitFor(() => expect(permissions(events)).toHaveLength(1));

  return {
    session,
    events,
    card: permissions(events)[0]!,
    resolveStartedPromise,
    setResolveGate(gate: Promise<void> | null) {
      resolveGate = gate;
    },
    setResolveResult(next: ResolveResult) {
      resolveResult = next;
    },
    pushOutcome(record: Omit<DecisionRecord, "seq">) {
      pending = pending.filter((item) => item.id !== record.id);
      outcomes.push({ ...record, seq: ++seq });
    },
    async triggerPoll() {
      session.approvals.wake();
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    async releaseSleep(count = 1) {
      for (let i = 0; i < count; i++) {
        const next = sleeps.shift();
        if (next) next();
      }
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

describe("ApprovalController outcomeSeen vs stillPending and pre-write refusals", () => {
  it("withdraws from outcomeSeen instead of re-emitting when a hook expires/disconnects during a stillPending refusal", async () => {
    const rig = await createRig(makeApproval());
    let releaseResolve!: () => void;
    rig.setResolveGate(new Promise<void>((resolve) => {
      releaseResolve = resolve;
    }));
    rig.setResolveResult({
      type: "rejected",
      code: "unavailable",
      message: "Could not verify live terminal status before handing off to the terminal; no keys were sent.",
      stillPending: true,
    });

    const opt2 = rig.card.actions![1]!;
    const click = rig.session.approvals.respond(rig.card.id, { behavior: "allow", selectedActionId: opt2.id });
    await rig.resolveStartedPromise;

    // While Phase A preflight is in flight, the broker expires the hook and a poll records outcomeSeen.
    const timeoutNote = "Approval timed out in Paseo; decide in the terminal";
    rig.pushOutcome({
      id: rig.card.id,
      kind: "tool",
      outcome: "withdrawn",
      source: "system",
      transport: "hook",
      note: timeoutNote,
      at: AT,
    });
    await rig.triggerPoll();

    releaseResolve();
    await click;

    // Card must NOT be re-emitted; it must settle cleanly with the observed withdrawal outcome.
    expect(permissions(rig.events)).toHaveLength(1);
    expect(resolvedIds(rig.events)).toEqual([rig.card.id]);
    expect(rows(rig.events)).toHaveLength(1);
    expect(rows(rig.events)[0]!.data).toMatchObject({
      outcome: "withdrawn",
      source: "system",
      transport: "hook",
      note: timeoutNote,
    });
    expect(notices(rig.events).some((notice) => notice.id === "approval-not-sent")).toBe(false);
    expect(rig.session.approvals.currentPendingDecision()).toBeNull();
  });

  it("settles from Paseo outcomeSeen (e.g. Stop interrupt) instead of re-emitting on stillPending refusal", async () => {
    const rig = await createRig(makeApproval());
    let releaseResolve!: () => void;
    rig.setResolveGate(new Promise<void>((resolve) => {
      releaseResolve = resolve;
    }));
    rig.setResolveResult({
      type: "rejected",
      code: "dialog_changed",
      message: "Dialog changed before handing off.",
      stillPending: true,
    });

    const opt2 = rig.card.actions![1]!;
    const click = rig.session.approvals.respond(rig.card.id, { behavior: "allow", selectedActionId: opt2.id });
    await rig.resolveStartedPromise;

    rig.pushOutcome({
      id: rig.card.id,
      kind: "tool",
      outcome: "denied",
      source: "paseo",
      transport: "hook",
      optionScope: "deny",
      confirmation: "pending",
      note: "Stopped by user in Paseo.",
      at: AT,
    });
    await rig.triggerPoll();

    releaseResolve();
    await click;

    expect(permissions(rig.events)).toHaveLength(1);
    expect(resolvedIds(rig.events)).toEqual([rig.card.id]);
    expect(rows(rig.events)).toHaveLength(1);
    expect(rows(rig.events)[0]!.data).toMatchObject({
      outcome: "denied",
      source: "paseo",
      transport: "hook",
      confirmation: "pending",
      note: "Stopped by user in Paseo.",
    });
    expect(notices(rig.events).some((notice) => notice.id === "approval-not-sent")).toBe(false);
  });

  it("settles from external terminal outcomeSeen instead of re-emitting on stillPending refusal", async () => {
    const rig = await createRig(makeApproval());
    let releaseResolve!: () => void;
    rig.setResolveGate(new Promise<void>((resolve) => {
      releaseResolve = resolve;
    }));
    rig.setResolveResult({
      type: "rejected",
      code: "unsafe_selection",
      message: "Could not verify match before handing off.",
      stillPending: true,
    });

    const opt2 = rig.card.actions![1]!;
    const click = rig.session.approvals.respond(rig.card.id, { behavior: "allow", selectedActionId: opt2.id });
    await rig.resolveStartedPromise;

    rig.pushOutcome({
      id: rig.card.id,
      kind: "tool",
      outcome: "approved",
      source: "terminal",
      transport: "hook",
      at: AT,
    });
    await rig.triggerPoll();

    releaseResolve();
    await click;

    expect(permissions(rig.events)).toHaveLength(1);
    expect(resolvedIds(rig.events)).toEqual([rig.card.id]);
    expect(rows(rig.events)).toHaveLength(1);
    expect(rows(rig.events)[0]!.data).toMatchObject({
      outcome: "approved",
      source: "terminal",
      transport: "hook",
    });
    expect(notices(rig.events).some((notice) => notice.id === "approval-not-sent")).toBe(false);
  });

  it("still re-emits the card and shows approval-not-sent when stillPending refusal has no outcomeSeen", async () => {
    const rig = await createRig(makeApproval());
    rig.setResolveResult({
      type: "rejected",
      code: "unavailable",
      message: "Transient read error before handing off.",
      stillPending: true,
    });

    const opt2 = rig.card.actions![1]!;
    await rig.session.approvals.respond(rig.card.id, { behavior: "allow", selectedActionId: opt2.id });

    expect(permissions(rig.events)).toHaveLength(2);
    expect(resolvedIds(rig.events)).toEqual([]);
    expect(rows(rig.events)).toEqual([]);
    expect(notices(rig.events)).toContainEqual(
      expect.objectContaining({
        id: "approval-not-sent",
        severity: "warning",
        description: "Transient read error before handing off.",
      }),
    );
  });

  it("settles a screen card from outcomeSeen instead of re-emitting on a pre-write refusal", async () => {
    const rig = await createRig(makeApproval({ id: "tui-approval:1:abcdef01", transport: "screen", waitMs: undefined }));
    let releaseResolve!: () => void;
    rig.setResolveGate(new Promise<void>((resolve) => {
      releaseResolve = resolve;
    }));
    rig.setResolveResult({
      type: "rejected",
      code: "unavailable",
      message: "Transient screen read error.",
    });

    const click = rig.session.approvals.respond(rig.card.id, { behavior: "allow", selectedActionId: "allow" });
    await rig.resolveStartedPromise;

    // Another session on the same pane resolved the card while our pre-write check was in flight.
    rig.pushOutcome({
      id: rig.card.id,
      kind: "tool",
      outcome: "approved",
      source: "paseo",
      transport: "screen",
      optionScope: "once",
      at: AT,
    });
    await rig.triggerPoll();

    releaseResolve();
    await click;

    expect(permissions(rig.events)).toHaveLength(1);
    expect(resolvedIds(rig.events)).toEqual([rig.card.id]);
    expect(rows(rig.events)).toHaveLength(1);
    expect(rows(rig.events)[0]!.data).toMatchObject({
      outcome: "approved",
      source: "paseo",
      transport: "screen",
    });
    expect(notices(rig.events).some((notice) => notice.id === "approval-not-sent")).toBe(false);
  });
});
