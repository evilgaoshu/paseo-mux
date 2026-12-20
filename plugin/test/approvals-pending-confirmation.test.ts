import { afterEach, expect, it, vi } from "vitest";
import { ProviderEventSchema, type ProviderEvent } from "@getpaseo/plugin/server/provider";
import { bindingOf } from "../server/binding.js";
import { PENDING_CONFIRMATION_MAX_MS } from "../server/approvals-pending.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import type { DecisionRecord, PendingApproval } from "../server/harness/types.js";
import { DecisionRowSchema, type DecisionRowData } from "../shared/decision.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeApprovals, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

/** A decision row that the harness reports as sent but not yet confirmed must reach a final state (never wait forever). */

const config = { cwd: "/work", env: { PASEO_AGENT_ID: "agent-1" }, mcpServers: {}, settings: {}, persist: true };
const SENT_AT = "2026-12-20T10:00:00.000Z";
const SENT_MS = Date.parse(SENT_AT);

const agent: AgentInfo = {
  terminal_id: "terminal", pane_id: "pane", agent: "fake", name: "demo", agent_status: "blocked",
  agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: "fake-session-1" },
  workspace_id: "w", tab_id: "t", focused: true, screen_detection_skipped: false,
  state_labels: {}, tokens: {}, launch_pending: false, interactive_ready: true,
  state_change_seq: 0, completion_seq: null, cwd: "/work", revision: 0,
};

const tool = (id: string): PendingApproval =>
  ({ id, kind: "tool", toolName: "bash", title: "Allow tool: bash", reason: "writes a file", args: { command: "touch x" }, approvalMode: "always-ask", createdAt: SENT_AT, transport: "hook" });

const sessions: MuxHarnessSession[] = [];
afterEach(() => { for (const session of sessions.splice(0)) session.close(); });

async function setup(options: { nowMs?: number; stored?: ReturnType<typeof storedPending> } = {}) {
  const clock = { now: options.nowMs ?? SENT_MS };
  const approvals = new FakeApprovals();
  const store = new FakeTranscript();
  store.set([{ id: "u", kind: "user", text: "old" }, { id: "a", kind: "assistant", text: "answer" }]);
  const adapter = makeFakeAdapter(store, { approvals });
  const events: ProviderEvent[] = [];
  const binding = bindingOf(agent, adapter);
  if (options.stored) binding.decisions = [options.stored];
  const session = new MuxHarnessSession("local", binding, {
    adapter,
    listAgents: async () => [agent],
    now: () => clock.now,
    request: mockBackendRequest(async (method) => {
      if (method === "pane.process_info") return { type: "pane_process_info", process_info: {
        pane_id: agent.pane_id, foreground_process_group_id: 100, tty: "/dev/pts/fake",
        foreground_processes: [{ pid: 100, name: "fake" }] } };
      return { type: "agent_prompted", agent };
    }),
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => { events.push(ProviderEventSchema.parse(event)); },
    getPaseo: () => null,
    approvalSleep: (_ms, signal) => new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
  });
  sessions.push(session);
  await session.open(config, options.stored ? "replay" : "skip");
  await session.live.reconcile();
  return { session, approvals, events, clock, binding };
}

const rowsOf = (events: ProviderEvent[], id: string): DecisionRowData[] =>
  events.flatMap((event) => event.type === "timeline.item" && event.item.type === "plugin" && event.item.id === id
    ? [DecisionRowSchema.parse(event.item.data)] : []);
const lastRow = (events: ProviderEvent[], id: string) => rowsOf(events, id).at(-1);

const sentRecord = (id: string, confirmation: DecisionRecord["confirmation"]): DecisionRecord =>
  ({ seq: 1, id, kind: "tool", outcome: "denied", source: "paseo", transport: "hook", optionScope: "deny", confirmation, at: SENT_AT });

async function denyViaHook(rig: Awaited<ReturnType<typeof setup>>, id: string): Promise<void> {
  rig.approvals.add(tool(id));
  rig.session.approvals.wake();
  await vi.waitFor(() => expect(rig.events.some((event) => event.type === "session.permission")).toBe(true));
  rig.approvals.resolveOverride = { type: "resolved", outcome: sentRecord(id, "pending") };
  await rig.session.approvals.respond(id, { behavior: "deny", selectedActionId: "deny" });
  expect(lastRow(rig.events, id)).toMatchObject({ outcome: "denied", transport: "hook", confirmation: "pending" });
}

const storedPending = (id: string) => ({
  id,
  data: { kind: "tool" as const, outcome: "denied" as const, source: "paseo" as const, transport: "hook" as const,
    optionScope: "deny" as const, confirmation: "pending" as const, title: "Claude Code: Allow Bash", at: SENT_AT },
});

it("settles a Deny row to unconfirmed when the adapter never reports evidence", async () => {
  const rig = await setup();
  await denyViaHook(rig, "hook-approval:a");
  // Inside the bound the row keeps waiting for the adapter.
  rig.clock.now = SENT_MS + PENDING_CONFIRMATION_MAX_MS - 1_000;
  rig.session.approvals.wake();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(lastRow(rig.events, "hook-approval:a")?.confirmation).toBe("pending");
  rig.clock.now = SENT_MS + PENDING_CONFIRMATION_MAX_MS + 1_000;
  rig.session.approvals.wake();
  await vi.waitFor(() => expect(lastRow(rig.events, "hook-approval:a")?.confirmation).toBe("unconfirmed"));
  expect(rig.binding.decisions?.find((row) => row.id === "hook-approval:a")?.data.confirmation).toBe("unconfirmed");
});

it("still takes the adapter's own settlement when it arrives inside the bound", async () => {
  const rig = await setup();
  await denyViaHook(rig, "hook-approval:b");
  rig.clock.now = SENT_MS + 16_000;
  rig.approvals.outcomes.push({ ...sentRecord("hook-approval:b", "confirmed"), seq: ++rig.approvals.seq });
  rig.session.approvals.wake();
  await vi.waitFor(() => expect(lastRow(rig.events, "hook-approval:b")?.confirmation).toBe("confirmed"));
});

it("settles a row still waiting for confirmation when the chat is frozen", async () => {
  const rig = await setup();
  await denyViaHook(rig, "hook-approval:c");
  rig.session.approvals.withdrawAll("The foreground process identity changed");
  expect(lastRow(rig.events, "hook-approval:c")?.confirmation).toBe("unconfirmed");
  expect(rig.binding.decisions?.find((row) => row.id === "hook-approval:c")?.data.confirmation).toBe("unconfirmed");
});

it("settles a persisted pending row older than the bound when the chat is opened again", async () => {
  // Nothing tracks that row any more (plugin reloaded); only the clock at open decides.
  const rig = await setup({ nowMs: SENT_MS + PENDING_CONFIRMATION_MAX_MS + 5_000, stored: storedPending("hook-approval:d") });
  expect(rowsOf(rig.events, "hook-approval:d")[0]?.confirmation).toBe("pending");
  expect(lastRow(rig.events, "hook-approval:d")?.confirmation).toBe("unconfirmed");
  expect(rig.binding.decisions?.[0]?.data.confirmation).toBe("unconfirmed");
});

it("keeps listening for a persisted pending row that is still inside the bound", async () => {
  const rig = await setup({ nowMs: SENT_MS + 5_000, stored: storedPending("hook-approval:e") });
  expect(lastRow(rig.events, "hook-approval:e")?.confirmation).toBe("pending");
  rig.approvals.outcomes.push({ ...sentRecord("hook-approval:e", "confirmed"), seq: ++rig.approvals.seq });
  rig.session.approvals.wake();
  await vi.waitFor(() => expect(lastRow(rig.events, "hook-approval:e")?.confirmation).toBe("confirmed"));
});
