import { createSocketProvider } from "./support/socket-backend.js";
import { createServer, type Server } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  ProviderEventSchema, ProviderInputSchema, type ProviderConnection, type ProviderEvent, type ProviderPermissionResponse,
} from "@getpaseo/plugin/server/provider";
import { MuxHarnessSession } from "../server/session.js";
import { capabilitiesFor } from "../server/session-types.js";
import { bindingOf, parseBinding, persistenceOf, type Binding } from "../server/binding.js";
import {
  MAX_SETTLED_CARDS,
  supportsApprovals,
} from "../server/approvals.js";
import {
  buildPermissionRequest,
  formatApprovalOptions,
  parseAnswer,
  uniqueHeaders,
} from "../server/approvals-cards.js";
import { summarizePendingDecision } from "../server/approvals-summary.js";
import { createTuiApprovalSupport, UNRECOGNIZED_BLIND_CARD_POLLS } from "../server/harness/tui-approvals.js";
import type { ApprovalHarnessId } from "../server/harness/approval-options.js";
import { loadStaticTuiFixture } from "./support/tui-replay.js";
import { hashGuardedScreen, isGuardedScreenHashMode } from "../server/backend/guarded-write.js";
import type { PaseoSessionApi } from "../server/host.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { ApprovalOptionDescriptor, PendingApproval, PendingQuestion, ResolveResult } from "../server/harness/types.js";
import { DecisionRowSchema, describeDecision, describeDecisionOption, formatOptionScope } from "../shared/decision.js";
import { FakeApprovals, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { mockBackendRequest } from "./fake-backend.js";

const config = { cwd: "/work", env: { PASEO_AGENT_ID: "agent-1" }, mcpServers: {}, settings: {}, persist: true };
function makeAgent(status: AgentInfo["agent_status"] = "idle"): AgentInfo {
  return { terminal_id: "terminal", pane_id: "pane", agent: "fake", name: "demo", agent_status: status,
    agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: "fake-session-1" },
    workspace_id: "w", tab_id: "t", focused: true, screen_detection_skipped: false,
    state_labels: {}, tokens: {}, launch_pending: false, interactive_ready: true,
    state_change_seq: 0, completion_seq: null, cwd: "/work", revision: 0 };
}
const AT = "2026-10-14T00:00:00.000Z";
const tool = (id = "t1", extra: Partial<PendingApproval> = {}): PendingApproval =>
  ({ id, kind: "tool", toolName: "bash", title: "Allow tool: bash", reason: "writes a file", args: { command: "touch x" }, approvalMode: "always-ask", createdAt: AT, ...extra });
const question = (id = "q1", extra: Partial<PendingQuestion> = {}): PendingQuestion => ({ id, kind: "question", toolName: "ask", createdAt: AT,
  questions: [{ id: "a", question: "Which colour?", header: "Colour", multi: true, options: [{ label: "Red, dark" }, { label: "Blue", description: "cool" }, { label: "Green" }] }], ...extra });

const sessions: MuxHarnessSession[] = [];
afterEach(() => { for (const session of sessions.splice(0)) session.close(); });

interface Rig {
  session: MuxHarnessSession; agent: AgentInfo; approvals: FakeApprovals; events: ProviderEvent[]; log: string[];
  responded: Array<{ requestId: string; response: ProviderPermissionResponse }>; sleeps: number[];
  paseo: { fail: boolean; present: boolean };
  release(count?: number): Promise<void>;
}
async function setup(options: { approvals?: boolean; status?: AgentInfo["agent_status"]; open?: boolean; binding?: (binding: Binding) => void;
  history?: "skip" | "replay"; capabilities?: (paneId?: string) => BackendCapabilities } = {}): Promise<Rig> {
  const agent = makeAgent(options.status);
  const store = new FakeTranscript();
  store.set([{ id: "old-user", kind: "user", text: "old" }, { id: "old-end", kind: "assistant", text: "answer" }]);
  const approvals = new FakeApprovals();
  const adapter = makeFakeAdapter(store, options.approvals === false ? {} : { approvals });
  const events: ProviderEvent[] = [];
  const log: string[] = [];
  const responded: Rig["responded"] = [];
  const sleeps: number[] = [];
  const waiting: Array<() => void> = [];
  const paseoState = { fail: false, present: true };
  const binding = bindingOf(agent, adapter);
  options.binding?.(binding);
  const session: MuxHarnessSession = new MuxHarnessSession("local", binding, {
    adapter, listAgents: async () => [agent],
    ...(options.capabilities ? { capabilities: options.capabilities } : {}),
    request: mockBackendRequest(async (method) => {
      if (method === "pane.process_info") return { type: "pane_process_info", process_info: {
        pane_id: agent.pane_id, foreground_process_group_id: 100, tty: "/dev/pts/fake",
        foreground_processes: [{ pid: 100, name: "fake" }] } };
      return { type: "agent_prompted", agent };
    }),
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => {
      events.push(ProviderEventSchema.parse(event));
      if (event.type === "session.permission") log.push(`permission:${event.request.id}`);
      if (event.type === "session.permission_resolved") log.push(`resolved:${event.permissionId}`);
      if (event.type === "timeline.item" && event.item.type === "plugin") log.push(`row:${event.item.id}`);
      if (event.type === "session.persistence") log.push("persist");
    },
    // Paseo forwards the response to the provider after caching it, exactly like PluginAgentSession.respondToPermission.
    getPaseo: () => paseoState.present ? ({ agents: { ref: (agentId: string) => ({
      respondToPermission: async ({ requestId, response }: { requestId: string; response: ProviderPermissionResponse }) => {
        expect(agentId).toBe("agent-1");
        ProviderInputSchema.parse({ type: "session.permission", sessionId: "local", permissionId: requestId, response });
        responded.push({ requestId, response });
        log.push(`respond:${requestId}`);
        if (paseoState.fail) throw new Error("paseo is gone");
        await session.approvals.respond(requestId, response);
      },
    }) } } satisfies PaseoSessionApi) : null,
    approvalSleep: (ms, signal) => new Promise<void>((resolve) => {
      sleeps.push(ms);
      const done = () => resolve();
      waiting.push(done);
      signal.addEventListener("abort", done, { once: true });
    }),
  });
  sessions.push(session);
  if (options.open !== false) await session.open(config, options.history ?? "skip");
  return { session, agent, approvals, events, log, responded, sleeps, paseo: paseoState,
    release: async (count = 1) => { for (let i = 0; i < count; i++) { await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0)); waiting.shift()?.(); } } };
}
const permissions = (events: ProviderEvent[]) => events.flatMap((event) => event.type === "session.permission" ? [event.request] : []);
const resolvedIds = (events: ProviderEvent[]) => events.flatMap((event) => event.type === "session.permission_resolved" ? [event.permissionId] : []);
const notices = (events: ProviderEvent[]) => events.flatMap((event) => event.type === "session.notice" ? [event.notice] : []);
const rows = (events: ProviderEvent[]) => events.flatMap((event) => event.type === "timeline.item" && event.item.type === "plugin"
  ? [{ id: event.item.id, kind: event.item.kind, version: event.item.version, pluginId: event.item.pluginId, data: DecisionRowSchema.parse(event.item.data) }] : []);
/** The backend reports `blocked`; the live loop observes it and polls. */
async function block(rig: Rig): Promise<void> {
  rig.agent.agent_status = "blocked";
  await rig.session.live.reconcile();
}

it("advertises permission only for an adapter that supports approvals and always advertises plugin timeline rows", async () => {
  expect(supportsApprovals(makeFakeAdapter())).toBe(false);
  expect(capabilitiesFor(makeFakeAdapter())).not.toContain("permission");
  expect(capabilitiesFor(makeFakeAdapter())).toContain("timeline.plugin");
  const half = { ...makeFakeAdapter(undefined, { approvals: new FakeApprovals() }), resolveApproval: undefined };
  expect(capabilitiesFor(half)).not.toContain("permission");
  expect(capabilitiesFor(makeFakeAdapter(undefined, { approvals: new FakeApprovals() }))).toEqual(expect.arrayContaining(["permission", "timeline.plugin"]));
  const on = await setup();
  expect(on.events.find((event) => event.type === "session.opened")).toMatchObject({ capabilities: expect.arrayContaining(["permission", "timeline.plugin"]) });
  const off = await setup({ approvals: false });
  expect(off.events.find((event) => event.type === "session.opened")).toMatchObject({ capabilities: expect.not.arrayContaining(["permission"]) });
  await block(off);
  expect(permissions(off.events)).toEqual([]);
});

it("emits the card of an agent already blocked at open before session.ready, where Paseo cannot miss it", async () => {
  const rig = await setup({ status: "blocked", open: false });
  rig.approvals.add(tool());
  await rig.session.open(config, "skip");
  const at = (type: ProviderEvent["type"]) => rig.events.findIndex((event) => event.type === type);
  expect(at("session.opened")).toBeGreaterThanOrEqual(0);
  expect(at("session.permission")).toBeGreaterThan(at("session.opened"));
  expect(at("session.ready")).toBeGreaterThan(at("session.permission"));
  // The live loop sees the same blocked agent and must not show the card twice.
  await rig.session.live.reconcile();
  await rig.release(2);
  expect(permissions(rig.events).map((request) => request.id)).toEqual(["t1"]);
});

it("polls on open and emits a native tool card on entering blocked, on the 250/500/1000 ms schedule", async () => {
  const rig = await setup();
  expect(rig.approvals.snapshotCalls).toEqual([null]);
  rig.approvals.add(tool());
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(1));
  expect(permissions(rig.events)[0]).toEqual({
    id: "t1", name: "bash", kind: "tool", title: "Allow tool: bash",
    description: expect.stringContaining("writes a file"),
    input: { command: "touch x" },
    actions: [{ id: "allow", label: "Allow", behavior: "allow", variant: "primary" }, { id: "deny", label: "Deny", behavior: "deny", variant: "danger" }],
    metadata: { mux: { kind: "tool", approvalMode: "always-ask" } },
  });
  expect(permissions(rig.events)[0].description).toContain("touch x");
  await rig.release(3);
  await vi.waitFor(() => expect(rig.sleeps.length).toBeGreaterThanOrEqual(3));
  expect(rig.sleeps.slice(0, 3)).toEqual([250, 500, 1000]);
  // The cursor advances; the same pending entry never produces a second card.
  expect(rig.approvals.snapshotCalls.at(-1)).toBe(0);
  expect(permissions(rig.events)).toHaveLength(1);
});

it("takes one final poll on leaving blocked and another when connectivity returns", async () => {
  const rig = await setup();
  await block(rig);
  await vi.waitFor(() => expect(rig.sleeps.length).toBe(1));
  const before = rig.approvals.snapshotCalls.length;
  rig.agent.agent_status = "idle";
  await rig.session.live.reconcile();
  await vi.waitFor(() => expect(rig.approvals.snapshotCalls.length).toBe(before + 1));
  rig.session.state.connected = false;
  await rig.session.live.reconcile();
  await vi.waitFor(() => expect(rig.approvals.snapshotCalls.length).toBe(before + 2));
});

it("keeps the legacy blocked notice when approvals are off or unsupported and suppresses it when on", async () => {
  const none = await setup({ approvals: false, status: "blocked" });
  await none.session.live.reconcile();
  expect(notices(none.events).filter((notice) => notice.id === "blocked" && !notice.dismissed)).toHaveLength(1);
  const old = await setup({ status: "blocked", open: false });
  old.approvals.unsupported = true;
  await old.session.open(config, "skip");
  await old.session.live.reconcile();
  expect(old.session.approvals.enabled).toBe("off");
  expect(notices(old.events).filter((notice) => notice.id === "blocked" && !notice.dismissed)).toHaveLength(1);
  expect(permissions(old.events)).toEqual([]);
  const on = await setup({ status: "blocked" });
  await on.session.live.reconcile();
  expect(on.session.approvals.enabled).toBe("on");
  expect(notices(on.events).filter((notice) => notice.id === "blocked" && !notice.dismissed)).toEqual([]);
});

it("maps a Paseo Allow and a Paseo Deny to the harness and records the decision", async () => {
  const rig = await setup();
  rig.approvals.add(tool("t1"));
  rig.approvals.add(tool("t2"));
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(2));
  await rig.session.approvals.respond("t1", { behavior: "allow", selectedActionId: "allow" });
  await rig.session.approvals.respond("t2", { behavior: "deny", selectedActionId: "deny", message: "no" });
  expect(rig.approvals.resolveCalls).toEqual([{ id: "t1", decision: { type: "allow" } }, { id: "t2", decision: { type: "deny", feedback: "no" } }]);
  expect(resolvedIds(rig.events)).toEqual(["t1", "t2"]);
  expect(rows(rig.events).map((row) => [row.id, row.data.outcome, row.data.source])).toEqual([["t1", "approved", "paseo"], ["t2", "denied", "paseo"]]);
  expect(rows(rig.events)[0]).toMatchObject({ pluginId: "paseo-mux", kind: "mux-decision", version: 1 });
  expect(describeDecision(rows(rig.events)[0].data)).toBe("Approved in Paseo");
  const persisted = rig.events.filter((event) => event.type === "session.persistence").at(-1);
  expect(persisted && persisted.type === "session.persistence" ? (persisted.persistence.data as { decisions: unknown[] }).decisions : []).toHaveLength(2);
  // A repeated click on a decided card, and a click on an unknown id, are acknowledged without touching the harness.
  await rig.session.approvals.respond("t1", { behavior: "deny" });
  await rig.session.approvals.respond("ghost", { behavior: "allow" });
  expect(rig.approvals.resolveCalls).toHaveLength(2);
  expect(resolvedIds(rig.events)).toEqual(["t1", "t2", "ghost"]);
});

it("builds a question card with unique headers and maps answers back: commas inside labels, custom text, multi-select", async () => {
  expect(uniqueHeaders([{ question: "A very long question that goes on and on forever and ever", header: "" }, { question: "Same", header: "X" }, { question: "Other", header: "X" }]))
    .toEqual(["A very long question that goes on and on", "X", "X (2)"]);
  expect(parseAnswer("Red, dark, Blue, mauve", ["Red, dark", "Blue", "Green"], true)).toEqual({ selected: ["Red, dark", "Blue"], custom: "mauve" });
  expect(parseAnswer("Red, dark", ["Red", "Red, dark"], true)).toEqual({ selected: ["Red, dark"], custom: undefined });
  expect(parseAnswer("Blue, custom, with, commas", ["Blue"], true)).toEqual({ selected: ["Blue"], custom: "custom, with, commas" });
  expect(parseAnswer("My own, text", ["Blue"], false)).toEqual({ selected: [], custom: "My own, text" });
  expect(parseAnswer("", ["Blue"], true)).toEqual({ selected: [], custom: undefined });

  const rig = await setup();
  rig.approvals.add(question("q1", { questions: [
    { id: "a", question: "Which colour?", header: "Colour", multi: true, options: [{ label: "Red, dark" }, { label: "Blue", description: "cool" }, { label: "Green" }] },
    { id: "b", question: "Which size?", options: [{ label: "S" }, { label: "M" }], multi: false },
    { id: "c", question: "Which size?", options: [{ label: "S" }], multi: false },
  ] }));
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(1));
  const card = permissions(rig.events)[0];
  expect(card).toMatchObject({ id: "q1", name: "ask", kind: "question", title: "Which colour?" });
  expect(card.input).toEqual({ questions: [
    { question: "Which colour?", header: "Colour", options: [{ label: "Red, dark" }, { label: "Blue", description: "cool" }, { label: "Green" }], multiSelect: true, allowOther: true, allowEmpty: true, dismissLabel: "Chat instead" },
    { question: "Which size?", header: "Which size?", options: [{ label: "S" }, { label: "M" }], multiSelect: false, allowOther: true, allowEmpty: false, dismissLabel: "Chat instead" },
    { question: "Which size?", header: "Which size? (2)", options: [{ label: "S" }], multiSelect: false, allowOther: true, allowEmpty: false, dismissLabel: "Chat instead" },
  ] });
  expect(card.metadata).toEqual({ mux: { kind: "question", questionIds: ["a", "b", "c"], headers: ["Colour", "Which size?", "Which size? (2)"] } });
  await rig.session.approvals.respond("q1", { behavior: "allow", updatedInput: { ...card.input, answers: {
    Colour: "Red, dark, Blue, mauve", "Which size?": "M", "Which size? (2)": "something else" } } });
  expect(rig.approvals.resolveCalls).toEqual([{ id: "q1", decision: { type: "answer", answers: [
    { id: "a", selectedOptions: ["Red, dark", "Blue"], customInput: "mauve" },
    { id: "b", selectedOptions: ["M"] },
    { id: "c", selectedOptions: [], customInput: "something else" },
  ] } }]);
  expect(rows(rig.events)[0].data).toMatchObject({ kind: "question", outcome: "answered", source: "paseo", answers: [
    { header: "Colour", selected: ["Red, dark", "Blue"], custom: "mauve" }, { header: "Which size?", selected: ["M"] }, { header: "Which size? (2)", selected: [], custom: "something else" }] });
  expect(describeDecision(rows(rig.events)[0].data)).toBe("Answered in Paseo: Colour: Red, dark, Blue, mauve; Which size?: M; Which size? (2): something else");
});

it("maps Dismiss on a question to chat and keeps an unusable answer from reaching the harness", async () => {
  const rig = await setup();
  rig.approvals.add(question("q1"));
  rig.approvals.add(question("q2", { questions: [{ id: "a", question: "Pick", header: "Pick", multi: false, options: [{ label: "One" }] }] }));
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(2));
  await rig.session.approvals.respond("q1", { behavior: "deny", message: "Dismissed by user" });
  expect(rig.approvals.resolveCalls).toEqual([{ id: "q1", decision: { type: "chat" } }]);
  expect(rows(rig.events)[0].data).toMatchObject({ outcome: "chat", source: "paseo" });
  expect(describeDecision(rows(rig.events)[0].data)).toBe("Chat instead");
  // Single-select with no answer: refused locally, warning, same card again.
  await rig.session.approvals.respond("q2", { behavior: "allow", updatedInput: { answers: {} } });
  expect(rig.approvals.resolveCalls).toHaveLength(1);
  expect(notices(rig.events).some((notice) => notice.severity === "warning" && notice.id === "approval-answer-invalid")).toBe(true);
  expect(permissions(rig.events).filter((request) => request.id === "q2")).toHaveLength(2);
});

it("records a terminal decision, then answers Paseo with the true response, then resolves the card", async () => {
  const rig = await setup();
  rig.approvals.add(tool("t1"));
  rig.approvals.add(tool("t2"));
  rig.approvals.add(tool("t3"));
  rig.approvals.add(question("q1"));
  rig.approvals.add(question("q2", { questions: [{ id: "a", question: "Pick", header: "Pick", multi: false, options: [{ label: "One" }] }] }));
  rig.approvals.add(question("q3"));
  rig.approvals.add(question("q4"));
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(7));
  rig.log.length = 0;
  rig.approvals.decide("t1", "approved");
  rig.approvals.decide("t2", "denied");
  rig.approvals.decide("t3", "cancelled", "system");
  rig.approvals.decide("q1", "answered", "terminal", [{ id: "a", selectedOptions: ["Red, dark", "Blue"], customInput: "mauve" }]);
  rig.approvals.decide("q2", "timed_out", "system", [{ id: "a", selectedOptions: ["One"] }]);
  rig.approvals.decide("q3", "chat");
  rig.approvals.decide("q4", "cancelled");
  await rig.session.live.reconcile();
  await rig.release(3);
  await vi.waitFor(() => expect(rig.responded).toHaveLength(7));
  // For every card: row, then persistence, then the true response, then the resolution.
  for (const id of ["t1", "t2", "t3", "q1", "q2", "q3", "q4"]) {
    const sequence = rig.log.filter((entry) => entry.endsWith(`:${id}`) || entry === "persist");
    expect(sequence.indexOf(`row:${id}`)).toBeLessThan(sequence.indexOf(`respond:${id}`));
    expect(sequence.indexOf(`respond:${id}`)).toBeLessThan(sequence.indexOf(`resolved:${id}`));
    expect(rig.log.indexOf(`row:${id}`)).toBeLessThan(rig.log.indexOf(`respond:${id}`));
    expect(rig.log.filter((entry) => entry === `resolved:${id}`)).toHaveLength(1);
  }
  const byId = Object.fromEntries(rig.responded.map((call) => [call.requestId, call.response]));
  expect(byId.t1).toEqual({ behavior: "allow", selectedActionId: "allow" });
  expect(byId.t2).toEqual({ behavior: "deny", selectedActionId: "deny", message: "Denied in the terminal" });
  expect(byId.t3).toEqual({ behavior: "deny", message: "Cancelled in the terminal", interrupt: true });
  expect(byId.q1).toMatchObject({ behavior: "allow", updatedInput: { answers: { Colour: "Red, dark, Blue, mauve" }, mux: { outcome: "answered", source: "terminal" } } });
  expect(byId.q2).toMatchObject({ behavior: "allow", updatedInput: { answers: { Pick: "One" }, mux: { outcome: "timed_out", source: "system" } } });
  expect(byId.q3).toMatchObject({ behavior: "allow", updatedInput: { answers: {}, mux: { outcome: "chat", source: "terminal" } } });
  expect(byId.q4).toEqual({ behavior: "deny", message: "Cancelled in the terminal", interrupt: true });
  // The harness was never asked to decide anything: Paseo's forward only acknowledged.
  expect(rig.approvals.resolveCalls).toEqual([]);
  expect(Object.fromEntries(rows(rig.events).map((row) => [row.id, describeDecision(row.data)]))).toMatchObject({
    t1: "Approved in the terminal", t2: "Denied in the terminal", t3: "Cancelled in Fake",
    q1: "Answered in the terminal: Colour: Red, dark, Blue, mauve",
    q2: "Timed out in Fake (default option used): Pick: One", q3: "Chat instead", q4: "Cancelled in the terminal" });
});

it("falls back to a direct resolution plus one notice when Paseo cannot be answered", async () => {
  for (const mode of ["throws", "no handle"] as const) {
    const rig = await setup();
    rig.approvals.add(tool("t1"));
    rig.approvals.add(tool("t2"));
    await block(rig);
    await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(2));
    if (mode === "throws") rig.paseo.fail = true; else rig.paseo.present = false;
    rig.approvals.decide("t1", "denied");
    rig.approvals.decide("t2", "approved");
    await rig.release(1);
    await vi.waitFor(() => expect(resolvedIds(rig.events)).toEqual(["t1", "t2"]));
    expect(rows(rig.events).map((row) => row.data.outcome)).toEqual(["denied", "approved"]);
    expect(notices(rig.events).filter((notice) => notice.id === "decision-wire")).toHaveLength(1);
    expect(rig.log.indexOf("row:t1")).toBeLessThan(rig.log.indexOf("resolved:t1"));
    if (mode === "throws") expect(rig.responded.map((call) => call.requestId)).toEqual(["t1", "t2"]);
    else expect(rig.responded).toEqual([]);
  }
});

it("a Paseo click that lost the race to the terminal records the terminal decision without answering Paseo again", async () => {
  const rig = await setup();
  rig.approvals.add(tool("t1"));
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(1));
  // The terminal decides; the poll has not run yet when the user clicks Allow in Paseo.
  rig.approvals.decide("t1", "denied");
  await rig.session.approvals.respond("t1", { behavior: "allow" });
  expect(rows(rig.events).map((row) => [row.data.outcome, row.data.source])).toEqual([["denied", "terminal"]]);
  expect(resolvedIds(rig.events)).toEqual(["t1"]);
  expect(rig.responded).toEqual([]);
  expect(notices(rig.events).some((notice) => notice.id === "decision-wire")).toBe(true);
  await rig.session.live.reconcile();
  expect(rows(rig.events)).toHaveLength(1);
});

it("re-emits the same card after a refusal before anything was written, then accepts the retry", async () => {
  const rig = await setup();
  rig.approvals.add(tool("t1"));
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(1));
  rig.approvals.resolveOverride = { type: "rejected", code: "bad_request", message: "refused" };
  await rig.session.approvals.respond("t1", { behavior: "allow" });
  expect(permissions(rig.events)).toHaveLength(2);
  expect(permissions(rig.events)[1]).toEqual(permissions(rig.events)[0]);
  expect(resolvedIds(rig.events)).toEqual([]);
  expect(rows(rig.events)).toEqual([]);
  expect(notices(rig.events).some((notice) => notice.id === "approval-not-sent" && notice.severity === "warning")).toBe(true);
  rig.approvals.resolveOverride = null;
  await rig.session.approvals.respond("t1", { behavior: "allow" });
  expect(rows(rig.events).map((row) => row.data.outcome)).toEqual(["approved"]);
  expect(resolvedIds(rig.events)).toEqual(["t1"]);
});

it("withdraws a card whose request the agent no longer knows and asks the live loop to re-check the agent", async () => {
  const rig = await setup();
  rig.approvals.add(tool("t1"));
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(1));
  rig.approvals.resolveOverride = { type: "rejected", code: "identity_mismatch", message: "different process" };
  await rig.session.approvals.respond("t1", { behavior: "allow" });
  expect(rows(rig.events).map((row) => row.data.outcome)).toEqual(["withdrawn"]);
  expect(resolvedIds(rig.events)).toEqual(["t1"]);
  expect(notices(rig.events).some((notice) => notice.id === "approval-agent-changed")).toBe(true);
  expect(permissions(rig.events)).toHaveLength(1);
});

it("withdraws a card whose terminal dialog changed under it and shows the replacement request as a new card", async () => {
  const rig = await setup();
  rig.approvals.add(tool("t1"));
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(1));
  rig.approvals.resolveOverride = { type: "rejected", code: "dialog_changed", message: "different request" };
  await rig.session.approvals.respond("t1", { behavior: "allow" });
  expect(rows(rig.events).map((row) => row.data.outcome)).toEqual(["withdrawn"]);
  expect(resolvedIds(rig.events)).toEqual(["t1"]);
  expect(notices(rig.events).some((notice) => notice.id === "approval-dialog-changed")).toBe(true);
  rig.approvals.resolveOverride = null;
  rig.approvals.add(tool("t2"));
  rig.session.approvals.connectivityRestored();
  await vi.waitFor(() => expect(permissions(rig.events).map((request) => request.id)).toContain("t2"));
});

it("asks the live loop to re-check the agent when a snapshot is refused with an identity code", async () => {
  const rig = await setup();
  const reconcile = vi.spyOn(rig.session.live, "reconcile");
  rig.approvals.snapshotError = Object.assign(new Error("The native session changed; reconnect."), { code: "ref_mismatch" });
  await block(rig);
  // `block` reconciles once itself; the refused snapshot must ask for another.
  await vi.waitFor(() => expect(reconcile.mock.calls.length).toBeGreaterThan(1));
});

it("treats an uncertain write as undecided: it shows the card again after two polls, or settles from the outcome", async () => {
  const uncertain: ResolveResult = { type: "uncertain", message: "no reply" };
  const again = await setup();
  again.approvals.add(tool("t1"));
  await block(again);
  await vi.waitFor(() => expect(permissions(again.events)).toHaveLength(1));
  again.approvals.resolveOverride = uncertain;
  await again.session.approvals.respond("t1", { behavior: "allow" });
  expect(permissions(again.events)).toHaveLength(1);
  expect(resolvedIds(again.events)).toEqual([]);
  // Entering hold emits the confirming notice immediately to avoid a silent gap while polling.
  expect(notices(again.events).filter((notice) => notice.id === "approval-confirming")).toEqual([
    expect.objectContaining({ id: "approval-confirming", severity: "info", title: "Confirming your decision" }),
  ]);
  expect(notices(again.events).find((notice) => notice.id === "approval-confirming")?.dismissed).toBeUndefined();
  await vi.waitFor(() => expect(again.sleeps.length).toBeGreaterThan(0));
  await again.release(1);
  await vi.waitFor(() => expect(again.approvals.snapshotCalls.length).toBeGreaterThanOrEqual(3));
  expect(permissions(again.events)).toHaveLength(1);
  // Still confirming after the first poll: not dismissed yet.
  expect(notices(again.events).filter((notice) => notice.id === "approval-confirming")).toHaveLength(1);
  await again.release(1);
  await vi.waitFor(() => expect(permissions(again.events)).toHaveLength(2));
  expect(notices(again.events).filter((notice) => notice.id === "approval-confirming")).toMatchObject([
    { id: "approval-confirming", severity: "info", title: "Confirming your decision" },
    { id: "approval-confirming", severity: "info", title: "Confirming your decision", dismissed: true },
  ]);
  expect(notices(again.events).some((notice) => notice.id === "approval-uncertain")).toBe(true);
  const dismissedIdx = again.events.findIndex((e) => e.type === "session.notice" && e.notice.id === "approval-confirming" && e.notice.dismissed);
  const uncertainIdx = again.events.findIndex((e) => e.type === "session.notice" && e.notice.id === "approval-uncertain");
  expect(dismissedIdx).toBeGreaterThan(-1);
  expect(dismissedIdx).toBeLessThan(uncertainIdx);

  const landed = await setup();
  landed.approvals.add(tool("t1"));
  await block(landed);
  await vi.waitFor(() => expect(permissions(landed.events)).toHaveLength(1));
  landed.approvals.resolveOverride = uncertain;
  await landed.session.approvals.respond("t1", { behavior: "allow" });
  expect(notices(landed.events).filter((notice) => notice.id === "approval-confirming")).toHaveLength(1);
  // The write did land after all: the next poll reports our own decision and dismisses the confirming notice.
  landed.approvals.decide("t1", "approved", "paseo");
  await landed.release(1);
  await vi.waitFor(() => expect(rows(landed.events)).toHaveLength(1));
  expect(rows(landed.events)[0].data).toMatchObject({ outcome: "approved", source: "paseo" });
  expect(resolvedIds(landed.events)).toEqual(["t1"]);
  expect(landed.responded).toEqual([]);
  expect(permissions(landed.events)).toHaveLength(1);
  expect(notices(landed.events).filter((notice) => notice.id === "approval-confirming")).toMatchObject([
    { id: "approval-confirming", severity: "info" },
    { id: "approval-confirming", severity: "info", dismissed: true },
  ]);
  expect(notices(landed.events).some((notice) => notice.id === "approval-uncertain")).toBe(false);
});

it("manages the confirming notice across withdrawal, freeze, retry, and multiple concurrent held cards", async () => {
  const uncertain: ResolveResult = { type: "uncertain", message: "no reply" };

  // Freezing while a card is held withdraws it and dismisses the confirming notice.
  const frozen = await setup();
  frozen.approvals.add(tool("t1"));
  await block(frozen);
  await vi.waitFor(() => expect(permissions(frozen.events)).toHaveLength(1));
  frozen.approvals.resolveOverride = uncertain;
  await frozen.session.approvals.respond("t1", { behavior: "allow" });
  expect(notices(frozen.events).filter((n) => n.id === "approval-confirming")).toHaveLength(1);
  frozen.session.freeze("Agent replaced", "gone");
  expect(notices(frozen.events).filter((n) => n.id === "approval-confirming")).toMatchObject([
    { id: "approval-confirming", severity: "info" },
    { id: "approval-confirming", severity: "info", dismissed: true },
  ]);

  // Two concurrent held cards emit one confirming notice and keep it until both settle, and a later uncertain retry re-emits it.
  const multi = await setup();
  multi.approvals.add(tool("t1"));
  multi.approvals.add(tool("t2"));
  await block(multi);
  await vi.waitFor(() => expect(permissions(multi.events)).toHaveLength(2));
  multi.approvals.resolveOverride = uncertain;
  await multi.session.approvals.respond("t1", { behavior: "allow" });
  await multi.session.approvals.respond("t2", { behavior: "deny" });
  expect(notices(multi.events).filter((n) => n.id === "approval-confirming")).toHaveLength(1);
  // First card settles; second card is still held, so notice stays active.
  multi.approvals.decide("t1", "approved", "paseo");
  await multi.release(1);
  await vi.waitFor(() => expect(rows(multi.events)).toHaveLength(1));
  expect(notices(multi.events).filter((n) => n.id === "approval-confirming")).toHaveLength(1);
  // Second card re-emits on the next poll -> notice is dismissed.
  await multi.release(1);
  await vi.waitFor(() => expect(permissions(multi.events).filter((p) => p.id === "t2")).toHaveLength(2));
  expect(notices(multi.events).filter((n) => n.id === "approval-confirming")).toMatchObject([
    { id: "approval-confirming", severity: "info" },
    { id: "approval-confirming", severity: "info", dismissed: true },
  ]);
  // Retrying t2 and getting uncertain again emits the confirming notice again.
  await multi.session.approvals.respond("t2", { behavior: "deny" });
  expect(notices(multi.events).filter((n) => n.id === "approval-confirming")).toHaveLength(3);
  expect(notices(multi.events).filter((n) => n.id === "approval-confirming")[2]!.dismissed).toBeUndefined();
});

it("a thrown resolve is uncertain, and an outcome seen while it was in flight settles it", async () => {
  const rig = await setup();
  rig.approvals.add(tool("t1"));
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(1));
  let release!: () => void;
  rig.approvals.resolveGate = new Promise<void>((resolve) => { release = resolve; });
  rig.approvals.resolveOverride = { type: "uncertain", message: "no reply" };
  const click = rig.session.approvals.respond("t1", { behavior: "allow" });
  await vi.waitFor(() => expect(rig.approvals.resolveCalls).toHaveLength(1));
  rig.approvals.decide("t1", "denied");
  await rig.release(1);
  await vi.waitFor(() => expect(rig.approvals.snapshotCalls.length).toBeGreaterThanOrEqual(3));
  release();
  await click;
  expect(rows(rig.events).map((row) => [row.data.outcome, row.data.source])).toEqual([["denied", "terminal"]]);
  expect(resolvedIds(rig.events)).toEqual(["t1"]);
  expect(permissions(rig.events)).toHaveLength(1);
  expect(notices(rig.events).some((notice) => notice.id === "approval-confirming")).toBe(false);
});

it("withdraws every open card with an explicit row when the session freezes, answering Paseo with a deny", async () => {
  const rig = await setup();
  rig.approvals.add(tool("t1"));
  rig.approvals.add(question("q1"));
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(2));
  rig.session.freeze("The bound agent was replaced", "gone");
  await vi.waitFor(() => expect(resolvedIds(rig.events).sort()).toEqual(["q1", "t1"]));
  expect(rows(rig.events).map((row) => row.data.outcome)).toEqual(["withdrawn", "withdrawn"]);
  expect(describeDecision(rows(rig.events)[0].data)).toBe("Card withdrawn: The bound agent was replaced; decide in the terminal");
  expect(rig.responded.every((call) => call.response.behavior === "deny" && /withdrawn/i.test((call.response as { message?: string }).message ?? ""))).toBe(true);
  expect(rig.approvals.resolveCalls).toEqual([]);
});

it("treats pending as authoritative: a card the harness stops listing is withdrawn, also after a lost cursor", async () => {
  const rig = await setup();
  rig.approvals.add(tool("t1"));
  rig.approvals.add(tool("t2"));
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(2));
  // Both vanish without a retained outcome: the ring dropped them.
  rig.approvals.pending = [];
  rig.approvals.lost = true;
  await rig.release(1);
  await vi.waitFor(() => expect(rows(rig.events)).toHaveLength(2));
  expect(rows(rig.events).map((row) => describeDecision(row.data))).toEqual(Array(2).fill("Decided in the terminal; details were not retained"));
  await vi.waitFor(() => expect(resolvedIds(rig.events).sort()).toEqual(["t1", "t2"]));
  expect(rig.responded.map((call) => call.response.behavior)).toEqual(["deny", "deny"]);
});

it("replays persisted decision rows on open and never shows a decided card again", async () => {
  const stored = { id: "t1", data: { kind: "tool" as const, outcome: "approved" as const, source: "terminal" as const, title: "Allow tool: bash", at: AT } };
  const rig = await setup({ history: "replay", binding: (binding) => { binding.decisions = [stored]; } });
  expect(rows(rig.events)).toEqual([{ id: "t1", kind: "mux-decision", version: 1, pluginId: "paseo-mux", data: stored.data }]);
  const replayed = rig.events.findIndex((event) => event.type === "timeline.item" && event.item.type === "plugin");
  expect(replayed).toBeGreaterThan(rig.events.findIndex((event) => event.type === "session.opened"));
  expect(replayed).toBeLessThan(rig.events.findIndex((event) => event.type === "session.ready"));
  rig.approvals.add(tool("t1"));
  await block(rig);
  await vi.waitFor(() => expect(rig.approvals.snapshotCalls.length).toBeGreaterThan(1));
  expect(permissions(rig.events)).toEqual([]);
  const skipped = await setup({ history: "skip", binding: (binding) => { binding.decisions = [stored]; } });
  expect(rows(skipped.events)).toEqual([]);
});

it("persists decision rows as an optional binding field, capped at 64, with the version unchanged", () => {
  const adapter = makeFakeAdapter();
  const binding = bindingOf(makeAgent(), adapter);
  expect(persistenceOf(binding).data).not.toHaveProperty("decisions");
  expect(parseBinding(persistenceOf(binding), adapter).decisions).toBeUndefined();
  binding.decisions = Array.from({ length: 70 }, (_, i) => ({ id: `d${i}`, data: { kind: "tool" as const, outcome: "denied" as const, source: "paseo" as const, title: "t", at: AT } }));
  const persistence = persistenceOf(binding);
  expect(persistence.version).toBe(1);
  const parsed = parseBinding(persistence, adapter);
  expect(parsed.decisions).toHaveLength(64);
  expect(parsed.decisions?.[0].id).toBe("d6");
  // A malformed stored row is dropped; the binding still opens.
  const damaged = { ...persistence, data: { ...(persistence.data as object), decisions: [{ id: "x", data: { nope: true } }, binding.decisions[69]] } };
  expect(parseBinding(damaged as typeof persistence, adapter).decisions?.map((row) => row.id)).toEqual(["d69"]);
});

it("uses the session's Paseo agent id and the provider routes session.permission to the bridge", async () => {
  let directory = "";
  let server: Server | undefined;
  let connection: ProviderConnection | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(), "mux-perm-"));
    const socket = join(directory, "herdr.sock");
    const agent = { ...makeAgent("blocked") };
    server = createServer((stream) => {
      let bytes = "";
      stream.setEncoding("utf8");
      // A client that closes first must not turn the reply write into an uncaught EPIPE.
      stream.on("error", () => {});
      stream.on("data", (chunk: string) => {
        bytes += chunk;
        if (!bytes.includes("\n")) return;
        const request = JSON.parse(bytes.slice(0, bytes.indexOf("\n"))) as { id: string; method: string };
        if (request.method === "events.subscribe") { stream.write(JSON.stringify({ id: request.id, result: { type: "subscription_started" } }) + "\n"); return; }
        const result = request.method === "pane.process_info" ? { type: "pane_process_info", process_info: {
          pane_id: "pane", foreground_process_group_id: 77, tty: "/dev/pts/fake", foreground_processes: [{ pid: 77, name: "fake" }] } } :
          request.method === "agent.list" ? { type: "agent_list", agents: [agent] } : { type: "unknown" };
        stream.end(JSON.stringify({ id: request.id, result }) + "\n");
      });
    });
    await new Promise<void>((resolve) => server?.listen(socket, resolve));
    const approvals = new FakeApprovals();
    approvals.add(tool("t1"));
    const store = new FakeTranscript();
    store.set([{ id: "u1", kind: "user", text: "Hello" }, { id: "a1", kind: "assistant", text: "Hi" }]);
    const provider = createSocketProvider(makeFakeAdapter(store, { approvals }), async () => socket, {
      approvalSleep: (_ms, signal) => new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
    });
    connection = await provider.connect({ versions: [1], capabilities: ["session.list", "session.persistence", "prompt.message", "permission", "timeline.plugin"] });
    expect(connection.capabilities).toEqual(expect.arrayContaining(["permission", "timeline.plugin"]));
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(ProviderEventSchema.parse(event)));
    const persistence = persistenceOf(bindingOf(agent, makeFakeAdapter()));
    await connection.send({ type: "session.open", requestId: "r1", sessionId: "s1", config, persistence, history: "skip" });
    await vi.waitFor(() => expect(permissions(events)).toHaveLength(1));
    await connection.send({ type: "session.permission", sessionId: "s1", permissionId: "t1", response: { behavior: "deny" } });
    await vi.waitFor(() => expect(resolvedIds(events)).toEqual(["t1"]));
    expect(approvals.resolveCalls).toEqual([{ id: "t1", decision: { type: "deny" } }]);
    expect(rows(events).map((row) => row.data.outcome)).toEqual(["denied"]);
    await connection.send({ type: "session.permission", sessionId: "missing", permissionId: "t1", response: { behavior: "deny" } });
  } finally {
    await connection?.close();
    if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

it("displays read-only options and scopes in approval card description and metadata.mux.options while keeping binary Allow/Deny actions", async () => {
  const options: ApprovalOptionDescriptor[] = [
    { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: false, readOnly: false },
    { index: 2, scope: "session", label: "Yes, allow all edits during this session", keySequence: ["2"], highlighted: true, readOnly: true },
    { index: 3, scope: "persistent", label: "Yes, and don't ask again", keySequence: ["3"], highlighted: false, readOnly: true },
    { index: 4, scope: null, label: "Custom policy hook", keySequence: null, highlighted: false, readOnly: true },
    { index: 5, scope: "deny", label: "No", keySequence: ["5"], highlighted: false, readOnly: false },
  ];

  const formatted = formatApprovalOptions(options);
  expect(formatted).toContain("Options on terminal (read-only):");
  expect(formatted).toContain("  1. Yes [Allow once]");
  expect(formatted).toContain("▸ 2. Yes, allow all edits during this session [Session · terminal only]");
  expect(formatted).toContain("  3. Yes, and don't ask again [Persistent · terminal only]");
  expect(formatted).toContain("  4. Custom policy hook [Read-only · terminal only]");
  expect(formatted).toContain("  5. No [Deny]");
  expect(formatted).toContain('Select non-once options in the terminal; mobile Allow only confirms a highlighted "Allow once" option.');

  // When a unique "once" option is highlighted, omit the extra warning line.
  const onceHighlighted = formatApprovalOptions([
    { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: true, readOnly: false },
    { index: 2, scope: "deny", label: "No", keySequence: ["2"], highlighted: false, readOnly: false },
  ]);
  expect(onceHighlighted).toContain("▸ 1. Yes [Allow once]");
  expect(onceHighlighted).not.toContain("Select non-once options in the terminal");

  // When a workspace-trust dialog defaults to Deny (Claude Code 2.1.x), mobile Allow can navigate to the trust option,
  // so omit the terminal-only warning line.
  const trustDenyHighlighted = formatApprovalOptions([
    { index: 1, scope: "deny", label: "No, exit", keySequence: ["enter"], highlighted: true, readOnly: false },
    { index: 2, scope: "persistent", workspaceTrust: true, label: "Yes, I trust this folder", keySequence: ["down", "enter"], highlighted: false, readOnly: false },
  ]);
  expect(trustDenyHighlighted).toContain("▸ 1. No, exit [Deny]");
  expect(trustDenyHighlighted).toContain("  2. Yes, I trust this folder [Trust folder · persistent]");
  expect(trustDenyHighlighted).not.toContain("Select non-once options in the terminal");

  // On a regular tool dialog where Deny is highlighted, keep the terminal-only warning line.
  const toolDenyHighlighted = formatApprovalOptions([
    { index: 1, scope: "once", label: "Yes", keySequence: ["1"], highlighted: false, readOnly: false },
    { index: 2, scope: "deny", label: "No", keySequence: ["enter"], highlighted: true, readOnly: false },
  ]);
  expect(toolDenyHighlighted).toContain('Select non-once options in the terminal; mobile Allow only confirms a highlighted "Allow once" option.');

  const rig = await setup();
  rig.approvals.add(tool("t-opts", { reason: "x".repeat(2500), options }));
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(1));
  const card = permissions(rig.events)[0]!;
  expect(card.actions).toEqual([
    { id: "allow", label: "Allow", behavior: "allow", variant: "primary" },
    { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
  ]);
  expect(card.description!.length).toBeLessThanOrEqual(2048);
  expect(card.description).toContain("Options on terminal (read-only):");
  expect(card.description).toContain("▸ 2. Yes, allow all edits during this session [Session · terminal only]");
  expect(card.metadata).toEqual({
    mux: {
      kind: "tool",
      approvalMode: "always-ask",
      options: [
        { index: 1, label: "Yes", scope: "once", highlighted: false, readOnly: false },
        { index: 2, label: "Yes, allow all edits during this session", scope: "session", highlighted: true, readOnly: true },
        { index: 3, label: "Yes, and don't ask again", scope: "persistent", highlighted: false, readOnly: true },
        { index: 4, label: "Custom policy hook", scope: null, highlighted: false, readOnly: true },
        { index: 5, label: "No", scope: "deny", highlighted: false, readOnly: false },
      ],
    },
  });
});

it("keeps the whole dialog preview (question and command) on the card when the option list is long", async () => {
  const command = `  $ ${"deploy --target production ".repeat(20).trim()}`;
  const reason = ["Would you like to run the following command?", command, "› 1. Yes, proceed (y)"].join("\n");
  const longLabel = `Yes, and don't ask again for commands that start with \`${"deploy --target production ".repeat(20).trim()}\``;
  const options: ApprovalOptionDescriptor[] = [
    { index: 1, scope: "once", label: "Yes, proceed (y)", keySequence: ["enter"], highlighted: true, readOnly: false },
    ...Array.from({ length: 12 }, (_, i): ApprovalOptionDescriptor => (
      { index: i + 2, scope: "persistent", label: longLabel, keySequence: null, highlighted: false, readOnly: true }
    )),
  ];

  const formatted = formatApprovalOptions(options);
  expect(formatted.length).toBeLessThanOrEqual(700);
  expect(formatted).toContain("more option(s) in the terminal");
  expect(formatted).toContain("▸ 1. Yes, proceed (y) [Allow once]");

  // An oversized preview keeps both ends: the command above and the options below.
  const huge = ["Would you like to run the following command?", "  $ head-of-command", "x".repeat(3000), "› 1. Yes, proceed (y)"].join("\n");
  const rig = await setup();
  rig.approvals.add(tool("t-long", { reason, args: undefined, options }));
  rig.approvals.add(tool("t-huge", { reason: huge, args: undefined, options }));
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(2));
  const card = permissions(rig.events).find((request) => request.id === "t-long")!;
  expect(card.description!.length).toBeLessThanOrEqual(2048);
  expect(card.description!.startsWith(reason)).toBe(true);
  expect(card.description).toContain("Options on terminal (read-only):");

  const hugeCard = permissions(rig.events).find((request) => request.id === "t-huge")!;
  expect(hugeCard.description!.length).toBeLessThanOrEqual(2048);
  expect(hugeCard.description).toContain("$ head-of-command");
  expect(hugeCard.description).toContain("› 1. Yes, proceed (y)\n\nOptions on terminal (read-only):");
});

it("persists optionLabel, optionScope, and note into DecisionRowData while keeping legacy rows backward-compatible", async () => {
  expect(formatOptionScope("once")).toBe("Allow once");
  expect(formatOptionScope("session")).toBe("Session");
  expect(formatOptionScope("persistent")).toBe("Persistent");
  expect(formatOptionScope("deny")).toBe("Deny");
  expect(formatOptionScope(null)).toBe("Read-only (terminal only)");
  expect(describeDecisionOption({ optionLabel: "Yes", optionScope: "once" })).toBe("Yes (Allow once)");
  expect(describeDecisionOption({ optionLabel: "  Yes  " })).toBe("Yes");
  expect(describeDecisionOption({ optionScope: "persistent" })).toBe("Persistent");
  expect(describeDecisionOption({ optionLabel: "   " })).toBeNull();

  // Legacy DecisionRowData without optionLabel / optionScope still parses cleanly.
  const legacy = DecisionRowSchema.parse({
    kind: "tool",
    outcome: "approved",
    source: "paseo",
    title: "Allow tool: bash",
    at: AT,
  });
  expect(legacy.optionLabel).toBeUndefined();
  expect(legacy.optionScope).toBeUndefined();

  const rig = await setup();
  rig.approvals.add(tool("t-allow"));
  rig.approvals.add(tool("t-deny"));
  rig.approvals.add(tool("t-ext"));
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(3));

  // Paseo allow with optionLabel & optionScope returned by harness
  rig.approvals.resolveOverride = {
    type: "resolved",
    outcome: {
      seq: 10,
      id: "t-allow",
      kind: "tool",
      outcome: "approved",
      source: "paseo",
      optionLabel: "Yes, proceed (y)",
      optionScope: "once",
      at: AT,
    },
  };
  await rig.session.approvals.respond("t-allow", { behavior: "allow", selectedActionId: "allow" });

  // Paseo deny forwards trimmed feedback (and omits feedback when blank)
  rig.approvals.resolveOverride = {
    type: "resolved",
    outcome: {
      seq: 11,
      id: "t-deny",
      kind: "tool",
      outcome: "denied",
      source: "paseo",
      optionLabel: "No",
      optionScope: "deny",
      note: "Deny feedback (not sent to terminal): Use safe flags",
      at: AT,
    },
  };
  await rig.session.approvals.respond("t-deny", { behavior: "deny", selectedActionId: "deny", message: "  Use safe flags  " });
  expect(rig.approvals.resolveCalls[1]).toEqual({ id: "t-deny", decision: { type: "deny", feedback: "Use safe flags" } });

  // External terminal decision with optionLabel & optionScope
  rig.approvals.resolveOverride = null;
  const extRecord = rig.approvals.decide("t-ext", "approved", "terminal");
  extRecord.optionLabel = "Yes, and don't ask again";
  extRecord.optionScope = "persistent";
  await rig.release(1);
  await vi.waitFor(() => expect(rows(rig.events)).toHaveLength(3));

  const emitted = Object.fromEntries(rows(rig.events).map((r) => [r.id, r.data]));
  expect(emitted["t-allow"]).toMatchObject({ optionLabel: "Yes, proceed (y)", optionScope: "once" });
  expect(emitted["t-deny"]).toMatchObject({
    optionLabel: "No",
    optionScope: "deny",
    note: "Deny feedback (not sent to terminal): Use safe flags",
  });
  expect(emitted["t-ext"]).toMatchObject({ optionLabel: "Yes, and don't ask again", optionScope: "persistent" });

  // Persisted decisions round-trip cleanly through persistenceOf / parseBinding alongside legacy rows.
  const binding = bindingOf(makeAgent(), makeFakeAdapter());
  binding.decisions = [
    { id: "legacy", data: legacy },
    { id: "t-allow", data: emitted["t-allow"]! },
    { id: "t-deny", data: emitted["t-deny"]! },
  ];
  const reparsed = parseBinding(persistenceOf(binding), makeFakeAdapter());
  expect(reparsed.decisions).toHaveLength(3);
  expect(reparsed.decisions?.[0]?.data).toEqual(legacy);
  expect(reparsed.decisions?.[1]?.data).toMatchObject({ optionLabel: "Yes, proceed (y)", optionScope: "once" });
  expect(reparsed.decisions?.[2]?.data).toMatchObject({
    optionLabel: "No",
    optionScope: "deny",
    note: "Deny feedback (not sent to terminal): Use safe flags",
  });
});

it("omits feedback on deny when ProviderPermissionResponse.message is absent or whitespace-only", async () => {
  const rig = await setup();
  rig.approvals.add(tool("t-blank"));
  rig.approvals.add(tool("t-none"));
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(2));

  await rig.session.approvals.respond("t-blank", { behavior: "deny", selectedActionId: "deny", message: "   \n\t  " });
  await rig.session.approvals.respond("t-none", { behavior: "deny", selectedActionId: "deny" });
  expect(rig.approvals.resolveCalls).toEqual([
    { id: "t-blank", decision: { type: "deny" } },
    { id: "t-none", decision: { type: "deny" } },
  ]);
});

it("emits a clean Antigravity TUI approval card with shell detail, no history/footer/option duplication, and zero bogus post-approval withdrawn rows", async () => {
  let screenText = [
    "Run git status",
    "Thought for 1m 10s",
    "Used 5 tools",
    "Ran 11 commands",
    "",
    "Command",
    "────────────────────────────────────────────────────────────────────────────────",
    "Reason: The command mutates persistent host configuration outside the workspace by switching the active GitHub CLI account in ~/.config/gh/hosts.yml.",
    "Requesting permission for:",
    "  gh auth switch --user evilgaoshu",
    "",
    "Run this command?",
    "> 1. Yes, run command",
    "  2. Yes, and always allow in this conversation for commands that start with 'gh'",
    "  3. Yes, and always allow for commands that start with 'gh' (Persist to settings.json)",
    "  4. No, cancel",
    "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command · ctrl+r Review",
    "esc to cancel                                          auto · Gemini 4 Neon · high",
  ].join("\n");

  const agent = makeAgent("blocked");
  const store = new FakeTranscript();
  store.set([{ id: "u1", kind: "user", text: "switch gh account" }]);
  const tuiApprovals = createTuiApprovalSupport({
    label: "Antigravity",
    harness: "agy",
    readProcessInstanceId: async () => "fake-instance",
  });
  const adapter = {
    ...makeFakeAdapter(store),
    label: "Antigravity",
    ...tuiApprovals,
  };
  const events: ProviderEvent[] = [];
  const waiting: Array<() => void> = [];
  const binding = bindingOf(agent, adapter);
  const session = new MuxHarnessSession("agy-ui", binding, {
    adapter,
    listAgents: async () => [agent],
    request: mockBackendRequest(async (method, params = {}) => {
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: agent.pane_id, text: screenText } };
      if (method === "agent.get") return { type: "agent_info", agent };
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: agent.pane_id,
            foreground_process_group_id: 100,
            tty: "/dev/pts/agy",
            foreground_processes: [{ pid: 100, name: "agy" }],
          },
        };
      }
      if (method === "pane.guarded_send_keys") {
        const hashMode = isGuardedScreenHashMode(params.screen_hash_mode) ? params.screen_hash_mode : "raw";
        if (params.expected_screen_hash !== hashGuardedScreen(screenText, hashMode)) {
          return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "Screen changed" };
        }
        return { type: "ok", mode: "best-effort" };
      }
      return { type: "agent_prompted", agent };
    }),
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => {
      // Every emitted event (including `detail` on `session.permission`) must pass protocol schema validation.
      events.push(ProviderEventSchema.parse(event));
    },
    approvalSleep: (_ms, signal) =>
      new Promise<void>((resolve) => {
        const done = () => resolve();
        waiting.push(done);
        signal.addEventListener("abort", done, { once: true });
      }),
  });
  sessions.push(session);

  await session.open(config, "skip");
  await session.live.reconcile();
  await vi.waitFor(() => expect(permissions(events)).toHaveLength(1));

  const card = permissions(events)[0]!;
  expect(card.title).toBe("Antigravity · Run command");
  expect(card.detail).toEqual({ type: "shell", command: "gh auth switch --user evilgaoshu" });
  expect(card.actions).toEqual([
    { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
    // Narrow command-prefix rules: each button carries the CLI's own option text.
    {
      id: expect.stringMatching(/^allow-opt:2:session:[0-9a-f]{8}$/),
      label: "Yes, and always allow in this conversation for commands that start with 'gh'",
      behavior: "allow",
      variant: "secondary",
    },
    {
      id: expect.stringMatching(/^allow-opt:3:persistent:[0-9a-f]{8}$/),
      label: "Yes, and always allow for commands that start with 'gh' (Persist to settings.json)",
      behavior: "allow",
      variant: "secondary",
    },
    { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
  ]);
  // Single-line preface, the command, then the meaningful Reason line; shell boilerplate and terminal options
  // already represented by buttons are omitted.
  expect(card.description).toBe(
    [
      "Persistent choices are saved beyond this session · via screen",
      "$ gh auth switch --user evilgaoshu\nReason: The command mutates persistent host configuration outside the workspace by switching the active GitHub CLI account in ~/.config/gh/hosts.yml.",
    ].join("\n\n"),
  );
  // Paseo's notification preview (`title - description`, whitespace collapsed, 220 characters) must name the command,
  // even though the dialog prints a long Reason above it.
  expect(`${card.title} - ${card.description}`.replace(/\s+/g, " ").slice(0, 217)).toContain("gh auth switch --user evilgaoshu");
  expect(card.description).not.toContain("Requesting permission for:");
  expect(card.description).not.toContain("Options on terminal:");
  expect(card.description).not.toContain("Thought for 1m 10s");
  expect(card.description).not.toContain("Ran 11 commands");
  expect(card.description).not.toContain("↑/↓ Navigate");
  expect(card.description).not.toContain("esc to cancel");
  expect(card.description).not.toContain("auto · Gemini 4 Neon · high");
  expect(card.description).not.toContain("> 1. Yes, run command");

  // User approves in Paseo, then TUI redraws away while status is briefly still "blocked".
  await session.approvals.respond(card.id, { behavior: "allow", selectedActionId: "allow" });
  screenText = "Running gh auth switch --user evilgaoshu...\n⠋ working";
  await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0));
  waiting.shift()?.();
  await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0));

  // Status transitions to working and triggers the leaving-blocked poll.
  agent.agent_status = "working";
  await session.live.reconcile();

  // Zero spurious fallback cards and zero "Decided in the terminal; details were not retained" rows.
  expect(permissions(events)).toHaveLength(1);
  expect(rows(events).map((row) => [row.data.outcome, row.data.source, row.data.title])).toEqual([
    ["approved", "paseo", "Antigravity: Requesting permission for: gh auth switch --user evilgaoshu"],
  ]);
});

it("falls back to plain_text detail on tool requests with no input and no explicit detail, while preserving input-only cards", async () => {
  const rig = await setup();
  rig.approvals.add(tool("t-no-input", { args: undefined, reason: "Approve workspace trust", detail: undefined }));
  rig.approvals.add(tool("t-explicit-detail", { args: undefined, reason: "Run build", detail: { type: "shell", command: "npm run build" } }));
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(2));

  const fallbackCard = permissions(rig.events).find((req) => req.id === "t-no-input")!;
  expect(fallbackCard.input).toBeUndefined();
  expect(fallbackCard.detail).toEqual({
    type: "plain_text",
    label: "bash",
    text: "Approve workspace trust",
  });

  const explicitCard = permissions(rig.events).find((req) => req.id === "t-explicit-detail")!;
  expect(explicitCard.detail).toEqual({ type: "shell", command: "npm run build" });
});

it("evicts oldest settled approval cards past MAX_SETTLED_CARDS while preserving active pending cards and dedup (#154)", async () => {
  const rig = await setup();
  // Open two long-lived pending cards BEFORE resolving > MAX_SETTLED_CARDS other cards.
  rig.approvals.add(tool("keep-open-1"));
  rig.approvals.add(tool("keep-open-2"));
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(2));

  // Batch-add > MAX_SETTLED_CARDS cards so the test finishes quickly while covering all 3 settlement paths.
  const totalSettled = MAX_SETTLED_CARDS + 15;
  for (let i = 0; i < totalSettled; i++) {
    rig.approvals.add(tool(`settled-${i}`));
  }
  await rig.release(1);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(2 + totalSettled));

  const terminalIds: string[] = [];
  const withdrawnIds: string[] = [];
  for (let i = 0; i < totalSettled; i++) {
    const id = `settled-${i}`;
    if (i % 3 === 0) {
      await rig.session.approvals.respond(id, { behavior: "allow", selectedActionId: "allow" });
    } else if (i % 3 === 1) {
      rig.approvals.decide(id, "approved", "terminal");
      terminalIds.push(id);
    } else {
      withdrawnIds.push(id);
    }
  }
  const withdrawnSet = new Set(withdrawnIds);
  rig.approvals.pending = rig.approvals.pending.filter((entry) => !withdrawnSet.has(entry.id));
  await rig.release(1);
  await vi.waitFor(() => expect(resolvedIds(rig.events)).toHaveLength(totalSettled));
  await vi.waitFor(() => expect(rig.session.approvals.cardCount).toBe(MAX_SETTLED_CARDS + 2));

  // Verify terminal-settled and withdrawn cards all settled cleanly.
  for (const id of [...terminalIds, ...withdrawnIds]) {
    expect(resolvedIds(rig.events).filter((seen) => seen === id)).toHaveLength(1);
  }

  // Recent settled card still deduplicates repeat clicks (no second permission_resolved emitted).
  const latestSettledId = `settled-${totalSettled - 1}`;
  const resolvedCountBefore = resolvedIds(rig.events).filter((id) => id === latestSettledId).length;
  await rig.session.approvals.respond(latestSettledId, { behavior: "deny" });
  expect(resolvedIds(rig.events).filter((id) => id === latestSettledId)).toHaveLength(resolvedCountBefore);

  // Both long-lived open cards survived eviction intact and can still be resolved cleanly.
  await rig.session.approvals.respond("keep-open-1", { behavior: "allow", selectedActionId: "allow" });
  await rig.session.approvals.respond("keep-open-2", { behavior: "deny", selectedActionId: "deny" });
  expect(rig.approvals.resolveCalls).toEqual(expect.arrayContaining([
    { id: "keep-open-1", decision: { type: "allow" } },
    { id: "keep-open-2", decision: { type: "deny" } },
  ]));
  expect(rig.session.approvals.cardCount).toBe(MAX_SETTLED_CARDS);
});

it("keeps concurrent withdrawAll() cards until answerPaseo finishes so zero duplicate permission_resolved events are emitted (#154)", async () => {
  const rig = await setup();
  const count = MAX_SETTLED_CARDS + 10;
  for (let i = 0; i < count; i++) rig.approvals.add(tool(`burst-${i}`));
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(count));

  rig.session.freeze("Agent replaced", "gone");
  await vi.waitFor(() => expect(rig.responded).toHaveLength(count));
  await vi.waitFor(() => expect(rig.session.approvals.cardCount).toBe(MAX_SETTLED_CARDS));

  for (let i = 0; i < count; i++) {
    expect(resolvedIds(rig.events).filter((id) => id === `burst-${i}`)).toHaveLength(1);
  }
});

// ---- Blind-card deferral and safe upgrade through ApprovalController (#271 P0-1) ----

const TUI_BLIND_UPGRADE_ADAPTERS: ReadonlyArray<{
  harness: ApprovalHarnessId;
  label: string;
  command: string;
  realScreen: string;
}> = [
  {
    harness: "claude",
    label: "Claude Code",
    command: "rm -rf build/",
    realScreen: loadStaticTuiFixture("claude", "approval-bash").screen.replaceAll("touch PASEO_TUI_FIXTURE.txt", "rm -rf build/"),
  },
  {
    harness: "codex",
    label: "Codex",
    command: "rm -rf build/",
    realScreen: loadStaticTuiFixture("codex", "approval-command").screen.replaceAll("touch PASEO_TUI_FIXTURE.txt", "rm -rf build/"),
  },
  {
    harness: "agy",
    label: "Antigravity",
    command: "rm -rf build/",
    realScreen: [
      "Command",
      "────────────────────────────────────────────────────────────────────────────────",
      "Requesting permission for:",
      "  rm -rf build/",
      "",
      "Run this command?",
      "> 1. Yes, run command",
      "  2. No, cancel",
      "esc to cancel",
    ].join("\n"),
  },
];

interface TuiControllerRig {
  session: MuxHarnessSession;
  agent: AgentInfo;
  events: ProviderEvent[];
  sentKeys: string[][];
  sleeps: number[];
  responded: Array<{ requestId: string; response: ProviderPermissionResponse }>;
  setScreen(next: string): void;
  setReadError(error: Error | null): void;
  setAgentGetHook(hook: (() => Promise<void>) | null): void;
  setPaneReadAfterHook(hook: (() => void) | null): void;
  release(count?: number): Promise<void>;
}

async function setupTuiController(options: {
  harness: ApprovalHarnessId;
  label: string;
  initialStatus?: AgentInfo["agent_status"];
  initialScreen?: string;
  initialReadError?: Error | null;
  open?: boolean;
  capabilities?: (paneId?: string) => BackendCapabilities;
}): Promise<TuiControllerRig> {
  let screen = options.initialScreen ?? "⠋ Loading…";
  let readError: Error | null = options.initialReadError ?? null;
  let agentGetHook: (() => Promise<void>) | null = null;
  let paneReadAfterHook: (() => void) | null = null;
  const agent = makeAgent(options.initialStatus ?? "idle");
  const store = new FakeTranscript();
  store.set([{ id: "u1", kind: "user", text: "build project" }]);
  const adapter = {
    ...makeFakeAdapter(store),
    label: options.label,
    ...createTuiApprovalSupport({
      label: options.label,
      harness: options.harness,
      sleep: async () => {},
      readProcessInstanceId: async () => "fake-instance",
    }),
  };
  const events: ProviderEvent[] = [];
  const sentKeys: string[][] = [];
  const sleeps: number[] = [];
  const waiting: Array<() => void> = [];
  const responded: TuiControllerRig["responded"] = [];
  const binding = bindingOf(agent, adapter);
  const session: MuxHarnessSession = new MuxHarnessSession(`tui-ctrl-${options.harness}`, binding, {
    adapter,
    listAgents: async () => [agent],
    ...(options.capabilities ? { capabilities: options.capabilities } : {}),
    request: mockBackendRequest(async (method, params = {}) => {
      if (method === "pane.read") {
        if (readError) throw readError;
        const reply = { type: "pane_read", read: { pane_id: agent.pane_id, text: screen } };
        paneReadAfterHook?.();
        return reply;
      }
      if (method === "agent.get") {
        if (agentGetHook) await agentGetHook();
        return { type: "agent_info", agent };
      }
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: agent.pane_id,
            foreground_process_group_id: 100,
            tty: "/dev/pts/tui",
            foreground_processes: [{ pid: 100, name: options.harness }],
          },
        };
      }
      if (method === "pane.guarded_send_keys") {
        const hashMode = isGuardedScreenHashMode(params.screen_hash_mode) ? params.screen_hash_mode : "raw";
        if (params.expected_screen_hash !== hashGuardedScreen(screen, hashMode)) {
          return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "Screen changed" };
        }
        sentKeys.push(params.keys as string[]);
        return { type: "ok", mode: "best-effort" };
      }
      return { type: "agent_prompted", agent };
    }),
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => { events.push(ProviderEventSchema.parse(event)); },
    getPaseo: () => ({
      agents: {
        ref: () => ({
          respondToPermission: async ({ requestId, response }: { requestId: string; response: ProviderPermissionResponse }) => {
            responded.push({ requestId, response });
            await session.approvals.respond(requestId, response);
          },
        }),
      },
    } satisfies PaseoSessionApi),
    approvalSleep: (ms, signal) => new Promise<void>((resolve) => {
      sleeps.push(ms);
      const done = () => resolve();
      waiting.push(done);
      signal.addEventListener("abort", done, { once: true });
    }),
  });
  sessions.push(session);
  if (options.open !== false) await session.open(config, "skip");
  return {
    session,
    agent,
    events,
    sentKeys,
    sleeps,
    responded,
    setScreen: (next) => { screen = next; },
    setReadError: (error) => { readError = error; },
    setAgentGetHook: (hook) => { agentGetHook = hook; },
    setPaneReadAfterHook: (hook) => { paneReadAfterHook = hook; },
    release: async (count = 1) => {
      for (let i = 0; i < count; i++) {
        await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0));
        waiting.shift()?.();
      }
    },
  };
}

it("defers transient loading frames through ApprovalController so zero blind cards or bogus withdrawn rows are emitted (#271)", async () => {
  const tc = TUI_BLIND_UPGRADE_ADAPTERS[0]!;
  const rig = await setupTuiController({ harness: tc.harness, label: tc.label, initialScreen: "⠋ Loading dialog…" });

  rig.agent.agent_status = "blocked";
  await rig.session.live.reconcile();
  // Poll 1 saw a loading frame: no card emitted yet, polling loop stays alive on `wasBlocked`.
  await vi.waitFor(() => expect(rig.sleeps).toEqual([250]));
  expect(permissions(rig.events)).toEqual([]);

  // Real dialog renders before the 250ms burst poll.
  rig.setScreen(tc.realScreen);
  await rig.release(1);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(1));

  const card = permissions(rig.events)[0]!;
  expect(card.title).not.toBe(`${tc.label} needs approval`);
  expect(card.detail).toEqual({ type: "shell", command: tc.command });
  expect(card.description).toContain(tc.command);
  expect(rows(rig.events)).toEqual([]);

  await rig.session.approvals.respond(card.id, { behavior: "allow", selectedActionId: "allow" });
  expect(rig.sentKeys).toEqual([["enter"]]);
  expect(rows(rig.events).map((row) => [row.data.outcome, row.data.source])).toEqual([["approved", "paseo"]]);
});

it("keeps polling after initialPoll() defers a loading frame on an already-blocked session, while still emitting recognised cards before session.ready (#271)", async () => {
  const tc = TUI_BLIND_UPGRADE_ADAPTERS[2]!;

  // 1. Already blocked on a recognised dialog at open -> emitted BEFORE session.ready.
  const readyRig = await setupTuiController({
    harness: tc.harness,
    label: tc.label,
    initialStatus: "blocked",
    initialScreen: tc.realScreen,
    open: false,
  });
  await readyRig.session.open(config, "skip");
  const permIdx = readyRig.events.findIndex((e) => e.type === "session.permission");
  const readyIdx = readyRig.events.findIndex((e) => e.type === "session.ready");
  expect(permIdx).toBeGreaterThan(-1);
  expect(permIdx).toBeLessThan(readyIdx);

  // 2. Already blocked on a loading frame at open -> initialPoll defers, loop stays alive via wasBlocked, next poll emits real card.
  const deferredRig = await setupTuiController({
    harness: tc.harness,
    label: tc.label,
    initialStatus: "blocked",
    initialScreen: "Accessing workspace:\n/tmp/pmx-workspace",
    open: false,
  });
  await deferredRig.session.open(config, "skip");
  expect(permissions(deferredRig.events)).toEqual([]);
  await vi.waitFor(() => expect(deferredRig.sleeps).toEqual([250]));

  deferredRig.setScreen(tc.realScreen);
  await deferredRig.release(1);
  await vi.waitFor(() => expect(permissions(deferredRig.events)).toHaveLength(1));
  expect(permissions(deferredRig.events)[0]!.detail).toEqual({ type: "shell", command: tc.command });
  expect(rows(deferredRig.events)).toEqual([]);
});

it.each(TUI_BLIND_UPGRADE_ADAPTERS)(
  "$harness: ApprovalController withdraws an emitted blind card with a truthful note and emits a new card id on real dialog upgrade (#271)",
  async ({ harness: harnessId, label, command, realScreen }) => {
    for (const startMode of ["loading", "read_error"] as const) {
      const rig = await setupTuiController({
        harness: harnessId,
        label,
        initialScreen: "⠋ Still rendering…",
        initialReadError: startMode === "read_error" ? new Error("pane.read failed") : null,
      });

      rig.agent.agent_status = "blocked";
      await rig.session.live.reconcile();

      // Deferral polls produce no blind card yet.
      for (let i = 1; i < UNRECOGNIZED_BLIND_CARD_POLLS; i++) {
        await vi.waitFor(() => expect(rig.sleeps.length).toBeGreaterThanOrEqual(i));
        expect(permissions(rig.events)).toEqual([]);
        await rig.release(1);
      }
      // After UNRECOGNIZED_BLIND_CARD_POLLS consecutive unrecognised polls, blind card appears.
      await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(1));
      const blindCard = permissions(rig.events)[0]!;
      expect(blindCard.title).toBe(`${label} needs approval`);
      expect(blindCard.description ?? "").not.toContain(command);

      // Real dialog arrives on the next poll -> new session.permission event with new id + truthful withdrawal of blind card.
      rig.setReadError(null);
      rig.setScreen(realScreen);
      await rig.release(1);
      await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(2));
      await vi.waitFor(() => expect(resolvedIds(rig.events)).toContain(blindCard.id));

      const realCard = permissions(rig.events)[1]!;
      expect(realCard.id).not.toBe(blindCard.id);
      expect(realCard.detail).toEqual({ type: "shell", command });
      expect(realCard.description).toContain(command);

      // Blind card withdrawal row MUST tell the truth — never "Decided in the terminal; details were not retained".
      const withdrawnRow = rows(rig.events).find((row) => row.id === blindCard.id);
      expect(withdrawnRow).toBeDefined();
      expect(withdrawnRow!.data.outcome).toBe("withdrawn");
      expect(describeDecision(withdrawnRow!.data)).toBe("Replaced by a card with full dialog details");
      expect(describeDecision(withdrawnRow!.data)).not.toContain("Decided in the terminal");

      // Late Allow click on old blind card id sends ZERO keys.
      await rig.session.approvals.respond(blindCard.id, { behavior: "allow", selectedActionId: "allow" });
      expect(rig.sentKeys).toEqual([]);

      // Allow on the new full card sends ["enter"] and records approved.
      await rig.session.approvals.respond(realCard.id, { behavior: "allow", selectedActionId: "allow" });
      expect(rig.sentKeys).toEqual([["enter"]]);
      const approvedRow = rows(rig.events).find((row) => row.id === realCard.id);
      expect(approvedRow?.data.outcome).toBe("approved");
    }
  },
);

it("handles a concurrent Deny on a blind card racing with upgrade in ApprovalController with zero keys and no bogus agent-changed warning (#271)", async () => {
  const tc = TUI_BLIND_UPGRADE_ADAPTERS[0]!;
  const rig = await setupTuiController({ harness: tc.harness, label: tc.label, initialScreen: "⠋ Loading…" });

  rig.agent.agent_status = "blocked";
  await rig.session.live.reconcile();
  for (let i = 1; i < UNRECOGNIZED_BLIND_CARD_POLLS; i++) {
    await vi.waitFor(() => expect(rig.sleeps.length).toBeGreaterThanOrEqual(i));
    await rig.release(1);
  }
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(1));
  const blindCard = permissions(rig.events)[0]!;

  // Pause the blind card's Deny (its reachable button) inside `agent.get` while the next poll upgrades to the real dialog.
  let enteredAgentGet!: () => void;
  const agentGetEntered = new Promise<void>((resolve) => { enteredAgentGet = resolve; });
  let releaseAgentGet!: () => void;
  const agentGetGate = new Promise<void>((resolve) => { releaseAgentGet = resolve; });
  rig.setAgentGetHook(async () => {
    rig.setAgentGetHook(null);
    enteredAgentGet();
    await agentGetGate;
  });

  const racingDeny = rig.session.approvals.respond(blindCard.id, { behavior: "deny", selectedActionId: "deny" });
  await agentGetEntered;

  rig.setScreen(tc.realScreen);
  await rig.release(1);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(2));
  const realCard = permissions(rig.events)[1]!;
  expect(realCard.id).not.toBe(blindCard.id);

  releaseAgentGet();
  await racingDeny;

  expect(rig.sentKeys).toEqual([]);
  expect(notices(rig.events).some((n) => n.id === "approval-agent-changed")).toBe(false);
  const blindRow = rows(rig.events).find((row) => row.id === blindCard.id);
  expect(blindRow?.data.outcome).toBe("withdrawn");
  expect(describeDecision(blindRow!.data)).toBe("Replaced by a card with full dialog details");

  // Upgraded card remains open and approvable.
  await rig.session.approvals.respond(realCard.id, { behavior: "allow", selectedActionId: "allow" });
  expect(rig.sentKeys).toEqual([["enter"]]);
});

it("classifies a blind-card Deny that returns not_pending before apply() registers the replacement card as superseded, not agent-changed (#271)", async () => {
  const tc = TUI_BLIND_UPGRADE_ADAPTERS[0]!;
  const rig = await setupTuiController({ harness: tc.harness, label: tc.label, initialScreen: "⠋ Loading…" });

  rig.agent.agent_status = "blocked";
  await rig.session.live.reconcile();
  for (let i = 1; i < UNRECOGNIZED_BLIND_CARD_POLLS; i++) {
    await vi.waitFor(() => expect(rig.sleeps.length).toBeGreaterThanOrEqual(i));
    await rig.release(1);
  }
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(1));
  const blindCard = permissions(rig.events)[0]!;

  // Pause the blind card's Deny inside `agent.get`, then release it in the exact microtask
  // where `pane.read` returns the real dialog — BEFORE `pollNow()` reaches `apply()`/`show()`.
  let enteredAgentGet!: () => void;
  const agentGetEntered = new Promise<void>((resolve) => { enteredAgentGet = resolve; });
  let releaseAgentGet!: () => void;
  const agentGetGate = new Promise<void>((resolve) => { releaseAgentGet = resolve; });
  rig.setAgentGetHook(async () => {
    rig.setAgentGetHook(null);
    enteredAgentGet();
    await agentGetGate;
  });

  const racingDeny = rig.session.approvals.respond(blindCard.id, { behavior: "deny", selectedActionId: "deny" });
  await agentGetEntered;

  rig.setScreen(tc.realScreen);
  rig.setPaneReadAfterHook(() => {
    rig.setPaneReadAfterHook(null);
    // Queue `agentGetGate` resolution right after `snapshotApprovals` mutates `state.active`
    // and BEFORE `pollNow()` finishes `apply()`.
    queueMicrotask(() => releaseAgentGet());
  });
  await rig.release(1);
  await racingDeny;
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(2));

  expect(rig.sentKeys).toEqual([]);
  expect(notices(rig.events).some((n) => n.id === "approval-agent-changed")).toBe(false);
  const blindRow = rows(rig.events).find((row) => row.id === blindCard.id);
  expect(blindRow?.data.outcome).toBe("withdrawn");
  expect(describeDecision(blindRow!.data)).toBe("Replaced by a card with full dialog details");

  const realCard = permissions(rig.events)[1]!;
  await rig.session.approvals.respond(realCard.id, { behavior: "allow", selectedActionId: "allow" });
  expect(rig.sentKeys).toEqual([["enter"]]);
});

it("surfaces a Deny-only blind card after sustained unrecognised frames in ApprovalController where forced Allow is refused server-side and Deny sends Esc (#271)", async () => {
  const tc = TUI_BLIND_UPGRADE_ADAPTERS[1]!;
  const rig = await setupTuiController({ harness: tc.harness, label: tc.label, initialScreen: "Unrecognised custom prompt [y/n]" });

  rig.agent.agent_status = "blocked";
  await rig.session.live.reconcile();
  for (let i = 1; i < UNRECOGNIZED_BLIND_CARD_POLLS; i++) {
    await vi.waitFor(() => expect(rig.sleeps.length).toBeGreaterThanOrEqual(i));
    expect(permissions(rig.events)).toEqual([]);
    await rig.release(1);
  }
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(1));
  const blind1 = permissions(rig.events)[0]!;
  expect(blind1.title).toBe(`${tc.label} needs approval`);
  expect(blind1.actions).toEqual([{ id: "deny", label: "Deny", behavior: "deny", variant: "danger" }]);
  expect(blind1.actions!.length).toBeGreaterThan(0);

  // Forced Allow on a Deny-only blind card is refused server-side with approval-not-sent, ZERO keys written, and re-emits blind1.
  await rig.session.approvals.respond(blind1.id, { behavior: "allow", selectedActionId: "allow" });
  expect(rig.sentKeys).toEqual([]);
  expect(notices(rig.events).some((n) => n.id === "approval-not-sent" && n.severity === "warning")).toBe(true);
  expect(permissions(rig.events)).toHaveLength(2);
  expect(permissions(rig.events)[1]!.id).toBe(blind1.id);

  // Deny on the same blind card sends ["esc"] and records denied.
  await rig.session.approvals.respond(blind1.id, { behavior: "deny", selectedActionId: "deny" });
  expect(rig.sentKeys).toEqual([["esc"]]);
  expect(rows(rig.events).find((row) => row.id === blind1.id)?.data.outcome).toBe("denied");
});

// ---- Scope-specific card actions, descriptions, and truthful no-longer-pending handling ----

const CAPS_ATTACH: BackendCapabilities = {
  closePane: true,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: true,
  ansiScreenRead: true,
};
const CAPS_NO_ATTACH: BackendCapabilities = {
  closePane: true,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: false,
  ansiScreenRead: true,
};

it("maps allowScope ('once', 'trust', 'none', undefined) to exact non-empty actions, metadata.mux.allowScope, and scope prefaces", async () => {
  const rig = await setup({ capabilities: () => CAPS_ATTACH });
  rig.approvals.add(tool("t-once", { allowScope: "once" }));
  rig.approvals.add(tool("t-trust", { allowScope: "trust", reason: "x".repeat(2500) }));
  rig.approvals.add(tool("t-none", { allowScope: "none", reason: undefined, args: undefined }));
  rig.approvals.add(tool("t-undef", { allowScope: undefined }));
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(4));

  const byId = Object.fromEntries(permissions(rig.events).map((req) => [req.id, req]));

  for (const id of ["t-once", "t-trust", "t-none", "t-undef"]) {
    expect(byId[id]!.actions?.length, id).toBeGreaterThan(0);
  }

  expect(byId["t-once"]!.actions).toEqual([
    { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
    { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
  ]);
  expect(byId["t-once"]!.metadata).toMatchObject({ mux: { kind: "tool", allowScope: "once" } });

  expect(byId["t-trust"]!.actions).toEqual([
    { id: "allow", label: "Trust folder", behavior: "allow", variant: "primary" },
    { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
  ]);
  expect(byId["t-trust"]!.metadata).toMatchObject({ mux: { kind: "tool", allowScope: "trust" } });
  expect(byId["t-trust"]!.description).toBeDefined();
  expect(byId["t-trust"]!.description!.startsWith("This choice is saved for this folder and is not a one-time approval.")).toBe(true);
  expect(byId["t-trust"]!.description!.length).toBeLessThanOrEqual(2048);

  expect(byId["t-none"]!.actions).toEqual([
    { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
  ]);
  expect(byId["t-none"]!.metadata).toMatchObject({ mux: { kind: "tool", allowScope: "none" } });
  expect(byId["t-none"]!.description).toBe(
    "Answer this prompt in the terminal (use Terminal from the chat input), or tap Deny below.",
  );

  expect(byId["t-undef"]!.actions).toEqual([
    { id: "allow", label: "Allow", behavior: "allow", variant: "primary" },
    { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
  ]);
  expect((byId["t-undef"]!.metadata as { mux: Record<string, unknown> }).mux).not.toHaveProperty("allowScope");
});

it("tailors Deny-only guidance and server-side Allow refusal strictly by capabilities().terminalAttach", async () => {
  const nonOnceOptions: ApprovalOptionDescriptor[] = [
    { index: 1, scope: "session", label: "Yes, allow all edits during this session", keySequence: ["1"], highlighted: true, readOnly: true },
    { index: 2, scope: "deny", label: "No", keySequence: ["2"], highlighted: false, readOnly: false },
  ];

  // formatApprovalOptions omits the redundant "mobile Allow only confirms..." hint when allowScope === "none".
  expect(formatApprovalOptions(nonOnceOptions, "none")).not.toContain("Select non-once options in the terminal");
  expect(formatApprovalOptions(nonOnceOptions, "once")).toContain("Select non-once options in the terminal");

  for (const [label, caps, expectedPreface, expectedNotice] of [
    [
      "terminalAttach=true",
      () => CAPS_ATTACH,
      "Answer this prompt in the terminal (use Terminal from the chat input), or tap Deny below.",
      "This prompt cannot be allowed from Paseo. Answer in the terminal (use Terminal from the chat input) or tap Deny.",
    ],
    [
      "terminalAttach=false",
      () => CAPS_NO_ATTACH,
      "Answer this prompt in the terminal, or tap Deny below.",
      "This prompt cannot be allowed from Paseo. Answer in the terminal or tap Deny.",
    ],
    [
      "capabilities omitted",
      undefined,
      "Answer this prompt in the terminal, or tap Deny below.",
      "This prompt cannot be allowed from Paseo. Answer in the terminal or tap Deny.",
    ],
  ] as const) {
    const rig = await setup({ capabilities: caps });
    rig.approvals.add(tool("t-deny-only", { allowScope: "none", reason: "y".repeat(2500), options: nonOnceOptions }));
    await block(rig);
    await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(1));

    const card = permissions(rig.events)[0]!;
    expect(card.actions, label).toEqual([{ id: "deny", label: "Deny", behavior: "deny", variant: "danger" }]);
    expect(card.description!.startsWith(expectedPreface), label).toBe(true);
    expect(card.description!.length, label).toBeLessThanOrEqual(2048);
    expect(card.description, label).not.toContain("Select non-once options in the terminal");
    if (caps?.().terminalAttach) {
      expect(card.description, label).toContain("Terminal from the chat input");
    } else {
      expect(card.description, label).not.toContain("Terminal from the chat input");
    }

    // Forced Allow is refused server-side without ever invoking adapter.resolveApproval.
    await rig.session.approvals.respond("t-deny-only", { behavior: "allow", selectedActionId: "allow" });
    expect(rig.approvals.resolveCalls, label).toEqual([]);
    expect(permissions(rig.events), label).toHaveLength(2);
    expect(permissions(rig.events)[1]!.id, label).toBe("t-deny-only");
    expect(notices(rig.events), label).toContainEqual({
      id: "approval-not-sent",
      severity: "warning",
      title: "Your decision was not sent",
      description: expectedNotice,
    });

    // Deny still reaches the adapter cleanly.
    await rig.session.approvals.respond("t-deny-only", { behavior: "deny", selectedActionId: "deny" });
    expect(rig.approvals.resolveCalls, label).toEqual([{ id: "t-deny-only", decision: { type: "deny" } }]);
  }
});

it("emits scope-matched cards across real claude, codex, and agy TUI fixtures (once, trust, and unrecognised login prompt)", async () => {
  const cases: ReadonlyArray<{
    name: string;
    harness: ApprovalHarnessId;
    label: string;
    screen: string;
    expectedScope: "once" | "trust" | "none";
    expectedActions: Array<{ id: unknown; label: string; behavior: "allow" | "deny"; variant: "primary" | "secondary" | "danger" }>;
    unrecognized?: boolean;
  }> = [
    {
      name: "claude/approval-bash",
      harness: "claude",
      label: "Claude Code",
      screen: loadStaticTuiFixture("claude", "approval-bash").screen,
      expectedScope: "once",
      expectedActions: [
        { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
        // The per-path rule (#2) is a button with its CLI text; the auto-mode switch (#3) stays read-only.
        {
          id: expect.stringMatching(/^allow-opt:2:persistent:[0-9a-f]{8}$/),
          label: "Yes, and always allow access to /tmp/pmx-workspace from this project",
          behavior: "allow",
          variant: "secondary",
        },
        { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
      ],
    },
    {
      name: "codex/approval-command",
      harness: "codex",
      label: "Codex",
      screen: loadStaticTuiFixture("codex", "approval-command").screen,
      expectedScope: "once",
      expectedActions: [
        { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
        {
          id: expect.stringMatching(/^allow-opt:2:persistent:[0-9a-f]{8}$/),
          label: "Yes, and don't ask again for commands that start with `touch PASEO_TUI_FIXTURE.txt` (p)",
          behavior: "allow",
          variant: "secondary",
        },
        { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
      ],
    },
    {
      name: "claude/trust-prompt",
      harness: "claude",
      label: "Claude Code",
      screen: loadStaticTuiFixture("claude", "trust-prompt").screen,
      expectedScope: "trust",
      expectedActions: [
        { id: "allow", label: "Trust folder", behavior: "allow", variant: "primary" },
        { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
      ],
    },
    {
      name: "codex/trust-prompt",
      harness: "codex",
      label: "Codex",
      screen: loadStaticTuiFixture("codex", "trust-prompt").screen,
      expectedScope: "trust",
      expectedActions: [
        { id: "allow", label: "Trust folder", behavior: "allow", variant: "primary" },
        { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
      ],
    },
    {
      name: "agy/trust-prompt",
      harness: "agy",
      label: "Antigravity",
      screen: loadStaticTuiFixture("agy", "trust-prompt").screen,
      expectedScope: "trust",
      expectedActions: [
        { id: "allow", label: "Trust folder", behavior: "allow", variant: "primary" },
        { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
      ],
    },
    {
      name: "agy/login-prompt",
      harness: "agy",
      label: "Antigravity",
      screen: loadStaticTuiFixture("agy", "login-prompt").screen,
      expectedScope: "none",
      expectedActions: [{ id: "deny", label: "Deny", behavior: "deny", variant: "danger" }],
      unrecognized: true,
    },
  ];

  for (const tc of cases) {
    const rig = await setupTuiController({
      harness: tc.harness,
      label: tc.label,
      initialScreen: tc.screen,
      capabilities: () => CAPS_ATTACH,
    });
    rig.agent.agent_status = "blocked";
    await rig.session.live.reconcile();
    if (tc.unrecognized) {
      for (let i = 1; i < UNRECOGNIZED_BLIND_CARD_POLLS; i++) {
        await vi.waitFor(() => expect(rig.sleeps.length).toBeGreaterThanOrEqual(i));
        await rig.release(1);
      }
    }
    await vi.waitFor(() => expect(permissions(rig.events), tc.name).toHaveLength(1));
    const card = permissions(rig.events)[0]!;
    expect(card.actions, tc.name).toEqual(tc.expectedActions);
    expect(card.actions!.length, tc.name).toBeGreaterThan(0);
    expect(card.metadata, tc.name).toMatchObject({ mux: { kind: "tool", allowScope: tc.expectedScope } });
    if (tc.expectedScope === "trust") {
      expect(card.description!.startsWith("This choice is saved for this folder and is not a one-time approval."), tc.name).toBe(true);
    } else if (tc.expectedScope === "none") {
      expect(
        card.description!.startsWith("Answer this prompt in the terminal (use Terminal from the chat input), or tap Deny below."),
        tc.name,
      ).toBe(true);
    }
  }
});

it("keeps Allow once button and existing hint when cursor is temporarily on a non-once option, and re-issues on same-key none -> once upgrade", async () => {
  const bashOnce = loadStaticTuiFixture("claude", "approval-bash").screen;
  const bashCursorOnPersistent = bashOnce.replace(
    " ❯ 1. Yes\n   2. Yes, and always allow access to /tmp/pmx-workspace from this project",
    "   1. Yes\n ❯ 2. Yes, and always allow access to /tmp/pmx-workspace from this project",
  );
  expect(bashCursorOnPersistent).not.toBe(bashOnce);

  // 1. Cursor temporarily on persistent option when a once option exists -> keeps Allow once + hint, refuses click while off once.
  const rigCursor = await setupTuiController({
    harness: "claude",
    label: "Claude Code",
    initialScreen: bashCursorOnPersistent,
    capabilities: () => CAPS_ATTACH,
  });
  rigCursor.agent.agent_status = "blocked";
  await rigCursor.session.live.reconcile();
  await vi.waitFor(() => expect(permissions(rigCursor.events)).toHaveLength(1));

  const card1 = permissions(rigCursor.events)[0]!;
  expect(card1.actions).toEqual([
    { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
    {
      id: expect.stringMatching(/^allow-opt:2:persistent:[0-9a-f]{8}$/),
      label: "Yes, and always allow access to /tmp/pmx-workspace from this project",
      behavior: "allow",
      variant: "secondary",
    },
    { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
  ]);
  expect(card1.description).toContain('Mobile "Allow once" only confirms a highlighted "Allow once" option; use an option button below or change the selection in the terminal.');

  // Clicking Allow while cursor is still on persistent refuses with approval-not-sent, ZERO keys, and re-emits card1.
  await rigCursor.session.approvals.respond(card1.id, { behavior: "allow", selectedActionId: "allow" });
  expect(rigCursor.sentKeys).toEqual([]);
  expect(notices(rigCursor.events).some((n) => n.id === "approval-not-sent" && n.severity === "warning")).toBe(true);

  // Moving cursor back to Yes keeps the SAME card id (no re-issue) and allows cleanly.
  rigCursor.setScreen(bashOnce);
  await rigCursor.release(1);
  await vi.waitFor(() => expect(rigCursor.sleeps.length).toBeGreaterThanOrEqual(2));
  expect(new Set(permissions(rigCursor.events).map((p) => p.id)).size).toBe(1);
  await rigCursor.session.approvals.respond(card1.id, { behavior: "allow", selectedActionId: "allow" });
  expect(rigCursor.sentKeys).toEqual([["enter"]]);

  // 2. Same-key upgrade from none (only non-once options) -> once re-issues a fresh card and withdraws the Deny-only card cleanly.
  const nonOnceSameKey = [
    "────────────────",
    "Bash command",
    "  rm -rf tmp/",
    "Do you want to proceed?",
    "❯ 1. Yes, allow all edits during this session",
    "  2. No",
    "Esc to cancel",
  ].join("\n");
  const onceSameKey = [
    "────────────────",
    "Bash command",
    "  rm -rf tmp/",
    "Do you want to proceed?",
    "❯ 1. Yes",
    "  2. Yes, allow all edits during this session",
    "  3. No",
    "Esc to cancel",
  ].join("\n");

  const rigUpgrade = await setupTuiController({
    harness: "claude",
    label: "Claude Code",
    initialScreen: nonOnceSameKey,
    capabilities: () => CAPS_ATTACH,
  });
  rigUpgrade.agent.agent_status = "blocked";
  await rigUpgrade.session.live.reconcile();
  await vi.waitFor(() => expect(permissions(rigUpgrade.events)).toHaveLength(1));
  const denyOnly = permissions(rigUpgrade.events)[0]!;
  expect(denyOnly.actions).toEqual([{ id: "deny", label: "Deny", behavior: "deny", variant: "danger" }]);

  rigUpgrade.setScreen(onceSameKey);
  await rigUpgrade.release(1);
  await vi.waitFor(() => expect(permissions(rigUpgrade.events)).toHaveLength(2));
  await vi.waitFor(() => expect(resolvedIds(rigUpgrade.events)).toContain(denyOnly.id));

  const upgraded = permissions(rigUpgrade.events)[1]!;
  expect(upgraded.id).not.toBe(denyOnly.id);
  expect(upgraded.actions).toEqual([
    { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
    // "allow all edits during this session" is accept-edits mode: read-only, no button.
    { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
  ]);
  const withdrawnOld = rows(rigUpgrade.events).find((row) => row.id === denyOnly.id);
  expect(withdrawnOld?.data.outcome).toBe("withdrawn");
  expect(describeDecision(withdrawnOld!.data)).toBe("Replaced by a card with full dialog details");

  // Late click on old card id sends ZERO keys; click on new card sends ["enter"].
  await rigUpgrade.session.approvals.respond(denyOnly.id, { behavior: "deny", selectedActionId: "deny" });
  expect(rigUpgrade.sentKeys).toEqual([]);
  await rigUpgrade.session.approvals.respond(upgraded.id, { behavior: "allow", selectedActionId: "allow" });
  expect(rigUpgrade.sentKeys).toEqual([["enter"]]);
});

it("reports truthful no-longer-pending notice and withdrawn row without reconcile on already_resolved (no outcome) and non-superseded not_pending, while identity codes still trigger agent-changed + reconcile", async () => {
  // 1. already_resolved without outcome & plain non-superseded not_pending -> truthful notice, NO agent-changed, NO reconcile().
  for (const code of ["already_resolved", "not_pending"] as const) {
    const rig = await setup();
    rig.approvals.add(tool("t1", { allowScope: "once" }));
    await block(rig);
    await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(1));

    const reconcile = vi.spyOn(rig.session.live, "reconcile");
    rig.approvals.resolveOverride = {
      type: "rejected",
      code,
      message: "The agent is no longer waiting for approval.",
    };
    await rig.session.approvals.respond("t1", { behavior: "allow", selectedActionId: "allow" });

    expect(reconcile, code).not.toHaveBeenCalled();
    expect(resolvedIds(rig.events), code).toEqual(["t1"]);
    expect(rows(rig.events), code).toHaveLength(1);
    expect(rows(rig.events)[0]!.data.outcome, code).toBe("withdrawn");
    expect(describeDecision(rows(rig.events)[0]!.data), code).toBe(
      "Card withdrawn: this request is no longer waiting for approval",
    );
    expect(describeDecision(rows(rig.events)[0]!.data), code).not.toContain("agent changed");
    expect(describeDecision(rows(rig.events)[0]!.data), code).not.toContain("Decided in the terminal");
    expect(notices(rig.events), code).toContainEqual({
      id: "approval-no-longer-pending",
      severity: "info",
      title: "No longer waiting for approval",
      description: "The agent is no longer waiting for approval.",
    });
    expect(notices(rig.events).some((n) => n.id === "approval-agent-changed"), code).toBe(false);
  }

  // 2. End-to-end TUI: answered in terminal (agent leaves blocked -> idle) before Paseo click -> truthful notice, zero keys, no reconcile().
  const tuiRig = await setupTuiController({
    harness: "claude",
    label: "Claude Code",
    initialScreen: loadStaticTuiFixture("claude", "approval-bash").screen,
  });
  tuiRig.agent.agent_status = "blocked";
  await tuiRig.session.live.reconcile();
  await vi.waitFor(() => expect(permissions(tuiRig.events)).toHaveLength(1));
  const card = permissions(tuiRig.events)[0]!;

  const tuiReconcile = vi.spyOn(tuiRig.session.live, "reconcile");
  tuiRig.agent.agent_status = "idle";
  await tuiRig.session.approvals.respond(card.id, { behavior: "allow", selectedActionId: "allow" });
  expect(tuiRig.sentKeys).toEqual([]);
  expect(tuiReconcile).not.toHaveBeenCalled();
  expect(notices(tuiRig.events)).toContainEqual({
    id: "approval-no-longer-pending",
    severity: "info",
    title: "No longer waiting for approval",
    description: "The agent is no longer waiting for approval.",
  });
  expect(notices(tuiRig.events).some((n) => n.id === "approval-agent-changed")).toBe(false);
  expect(describeDecision(rows(tuiRig.events)[0]!.data)).toBe(
    "Card withdrawn: this request is no longer waiting for approval",
  );

  // 3. Real identity/session changes still emit approval-agent-changed and call reconcile().
  for (const code of ["identity_mismatch", "ref_mismatch", "no_session", "unknown_request"] as const) {
    const rig = await setup();
    rig.approvals.add(tool("t1", { allowScope: "once" }));
    await block(rig);
    await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(1));

    const reconcile = vi.spyOn(rig.session.live, "reconcile");
    rig.approvals.resolveOverride = { type: "rejected", code, message: "process changed" };
    await rig.session.approvals.respond("t1", { behavior: "allow", selectedActionId: "allow" });

    expect(reconcile, code).toHaveBeenCalledTimes(1);
    expect(notices(rig.events).some((n) => n.id === "approval-agent-changed" && n.severity === "warning"), code).toBe(true);
    expect(describeDecision(rows(rig.events)[0]!.data), code).toBe(
      "Card withdrawn: the agent changed; decide in the terminal",
    );
  }
});

it("hides Allow via allowScope='none', shows backend-aware incomplete guidance on cut-off/truncated TUI cards, refuses forced Allow with zero keys, and lets Deny send Esc", async () => {
  const cutOffClaude = loadStaticTuiFixture("claude", "approval-bash-cutoff").screen;

  for (const [label, caps, expectedPreface, expectedNotice] of [
    [
      "terminalAttach=true",
      () => CAPS_ATTACH,
      "Incomplete dialog: part of this request is cut off in the terminal. Inspect and decide in the terminal (use Terminal from the chat input), or tap Deny below.",
      "Part of this approval dialog is cut off in the terminal. Inspect and decide in the terminal (use Terminal from the chat input) or tap Deny.",
    ],
    [
      "terminalAttach=false",
      () => CAPS_NO_ATTACH,
      "Incomplete dialog: part of this request is cut off in the terminal. Inspect and decide in the terminal, or tap Deny below.",
      "Part of this approval dialog is cut off in the terminal. Inspect and decide in the terminal or tap Deny.",
    ],
  ] as const) {
    const rig = await setupTuiController({
      harness: "claude",
      label: "Claude Code",
      initialScreen: cutOffClaude,
      capabilities: caps,
    });

    rig.agent.agent_status = "blocked";
    await rig.session.live.reconcile();
    await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(1));

    const card = permissions(rig.events)[0]!;
    expect(card.actions, label).toEqual([{ id: "deny", label: "Deny", behavior: "deny", variant: "danger" }]);
    expect(card.metadata, label).toMatchObject({
      mux: {
        kind: "tool",
        allowScope: "none",
        truncated: true,
        truncationReason: "screen_cutoff",
      },
    });
    expect(card.description!.startsWith(expectedPreface), label).toBe(true);
    expect(card.description!.length, label).toBeLessThanOrEqual(2048);
    expect(card.description, label).not.toContain("Answer this prompt in the terminal");
    expect(card.description, label).not.toContain("Select non-once options in the terminal");

    // Forced Allow is refused server-side before any key is written, re-emitting the card and showing a clean warning notice.
    await rig.session.approvals.respond(card.id, { behavior: "allow", selectedActionId: "allow" });
    expect(rig.sentKeys, label).toEqual([]);
    expect(permissions(rig.events), label).toHaveLength(2);
    expect(notices(rig.events), label).toContainEqual({
      id: "approval-not-sent",
      severity: "warning",
      title: "Your decision was not sent",
      description: expectedNotice,
    });

    // Deny (Esc) succeeds on the re-emitted card.
    await rig.session.approvals.respond(card.id, { behavior: "deny", selectedActionId: "deny" });
    expect(rig.sentKeys, label).toEqual([["esc"]]);
    expect(rows(rig.events).find((row) => row.id === card.id)?.data.outcome, label).toBe("denied");
  }

  // Defense-in-depth: even if an adapter sets `truncated: true` with `allowScope: "once"`, ApprovalController
  // forces Deny-only actions, card-truncated preface, and server-side refusal without invoking resolveApproval.
  const rigCardTrunc = await setup({ capabilities: () => CAPS_ATTACH });
  rigCardTrunc.approvals.add(
    tool("t-card-trunc", {
      allowScope: "once",
      truncated: true,
      truncationReason: "card_truncated",
      reason: "Bash command\n  echo huge…",
    }),
  );
  await block(rigCardTrunc);
  await vi.waitFor(() => expect(permissions(rigCardTrunc.events)).toHaveLength(1));
  const truncCard = permissions(rigCardTrunc.events)[0]!;
  expect(truncCard.actions).toEqual([{ id: "deny", label: "Deny", behavior: "deny", variant: "danger" }]);
  expect(truncCard.metadata).toMatchObject({
    mux: { kind: "tool", allowScope: "none", truncated: true, truncationReason: "card_truncated" },
  });
  expect(truncCard.description!.startsWith(
    "Truncated preview: part of this request was shortened to fit this card. Inspect and decide in the terminal (use Terminal from the chat input), or tap Deny below.",
  )).toBe(true);
  await rigCardTrunc.session.approvals.respond("t-card-trunc", { behavior: "allow", selectedActionId: "allow" });
  expect(rigCardTrunc.approvals.resolveCalls).toEqual([]);
  expect(notices(rigCardTrunc.events)).toContainEqual({
    id: "approval-not-sent",
    severity: "warning",
    title: "Your decision was not sent",
    description:
      "This approval request was truncated on the card. Inspect and decide in the terminal (use Terminal from the chat input) or tap Deny.",
  });
});

it("adds a clear truncation note in ApprovalController when buildToolDescription truncates reason or args", async () => {
  const rig = await setup();
  rig.approvals.add(tool("t-args-trunc", { reason: "Run bash", args: { truncated: true } }));
  rig.approvals.add(tool("t-reason-trunc", { reason: "z".repeat(2500), args: undefined }));
  await block(rig);
  await vi.waitFor(() => expect(permissions(rig.events)).toHaveLength(2));

  const argsCard = permissions(rig.events).find((p) => p.id === "t-args-trunc")!;
  expect(argsCard.input).toBeUndefined();
  expect(argsCard.description).toMatch(/Preview truncated/i);

  const reasonCard = permissions(rig.events).find((p) => p.id === "t-reason-trunc")!;
  expect(reasonCard.description).toMatch(/Preview truncated/i);

  // When optionsBlock is present and rawArgs is truncated or dropped for budget, still append TRUNCATED_DESCRIPTION_NOTE within 2048 chars.
  const opts: ApprovalOptionDescriptor[] = [
    { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: true, readOnly: false },
    { index: 2, scope: "deny", label: "No", keySequence: ["2"], highlighted: false, readOnly: false },
  ];
  const rigOpts = await setup();
  rigOpts.approvals.add(tool("t-opts-args-trunc", { reason: "Short reason", args: { payload: "a".repeat(2200) }, options: opts }));
  rigOpts.approvals.add(tool("t-opts-args-drop", { reason: "r".repeat(1976), args: { command: "echo hi" }, options: opts }));
  await block(rigOpts);
  await vi.waitFor(() => expect(permissions(rigOpts.events)).toHaveLength(2));

  const optsArgsTrunc = permissions(rigOpts.events).find((p) => p.id === "t-opts-args-trunc")!;
  expect(optsArgsTrunc.description!.length).toBeLessThanOrEqual(2048);
  expect(optsArgsTrunc.description).toMatch(/Preview truncated/i);

  const optsArgsDrop = permissions(rigOpts.events).find((p) => p.id === "t-opts-args-drop")!;
  expect(optsArgsDrop.description!.length).toBeLessThanOrEqual(2048);
  expect(optsArgsDrop.description).toMatch(/Preview truncated/i);
});

it("summarizePendingDecision strips generic Approval details (incomplete|truncated) and surfaces truncation clearly on overview summaries", () => {
  // 1. Cut-off Claude Bash approval with generic `Approval details (incomplete)` keeps the agent name + `(incomplete)`.
  const cutOffSummary = summarizePendingDecision({
    id: "tui-1",
    kind: "tool",
    toolName: "Claude Code",
    title: "Claude Code: Do you want to proceed?",
    detail: { type: "plain_text", label: "Approval details (incomplete)", text: "│ echo line-050 >> out.txt\n│ rm -rf build-tail" },
    truncated: true,
    truncationReason: "screen_cutoff",
    createdAt: AT,
  });
  expect(cutOffSummary).toEqual({
    kind: "approval",
    summary: "Claude Code (incomplete): │ echo line-050 >> out.txt",
    observedAt: AT,
  });

  // 2. Card-truncated shell detail surfaces `(truncated)` alongside the agent name.
  const shellTruncSummary = summarizePendingDecision({
    id: "tui-2",
    kind: "tool",
    toolName: "Claude Code",
    title: "Claude Code: Do you want to proceed?",
    detail: { type: "shell", command: "rm -rf /important && echo xxx…" },
    truncated: true,
    truncationReason: "card_truncated",
    createdAt: AT,
  });
  expect(shellTruncSummary).toEqual({
    kind: "approval",
    summary: "Claude Code (truncated): rm -rf /important && echo xxx…",
    observedAt: AT,
  });

  // 3. Named plain_text label already carrying `(truncated)` does not double the suffix.
  const namedTruncSummary = summarizePendingDecision({
    id: "tui-3",
    kind: "tool",
    toolName: "Claude Code",
    title: "Claude Code: Do you want to create fixture.txt?",
    detail: { type: "plain_text", label: "Create file (truncated)", text: "fixture.txt\n1 hi" },
    truncated: true,
    truncationReason: "card_truncated",
    createdAt: AT,
  });
  expect(namedTruncSummary).toEqual({
    kind: "approval",
    summary: "Create file (truncated): fixture.txt",
    observedAt: AT,
  });
});

it("adds agent-neutral transport prefaces for hook and screen cards without clobbering safety prefaces or legacy cards", () => {
  // 1. Hook main thread: 30s default, custom waitMs, sub-second waitMs rounded up to 1s, and omitted waitMs
  const hookMain30 = buildPermissionRequest(
    tool("hook-main-30", {
      transport: "hook",
      allowScope: "once",
      waitMs: 30_000,
      reason: "Run test suite",
      args: undefined,
    }),
    { canAttachTerminal: true },
  ).request;
  expect((hookMain30.metadata as { mux?: { transport?: string } }).mux?.transport).toBe("hook");
  expect(hookMain30.description).toBe(
    "Via hook · one-time allow only · falls back to terminal in 30s (or decide in the terminal).\n\nRun test suite",
  );
  expect(hookMain30.actions).toEqual([
    { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
    { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
  ]);

  const hookMainCustom = buildPermissionRequest(
    tool("hook-main-45", {
      transport: "hook",
      allowScope: "once",
      waitMs: 45_000,
      reason: undefined,
      args: undefined,
    }),
    { canAttachTerminal: false },
  ).request;
  expect(hookMainCustom.description).toBe(
    "Via hook · one-time allow only · falls back to terminal in 45s (or decide in the terminal).",
  );

  const hookMainSubSecond = buildPermissionRequest(
    tool("hook-main-fast", {
      transport: "hook",
      allowScope: "once",
      waitMs: 250,
      reason: undefined,
      args: undefined,
    }),
    { canAttachTerminal: false },
  ).request;
  expect(hookMainSubSecond.description).toBe(
    "Via hook · one-time allow only · falls back to terminal in 1s (or decide in the terminal).",
  );

  const hookMainNoWait = buildPermissionRequest(
    tool("hook-main-nowait", {
      transport: "hook",
      allowScope: "once",
      waitMs: undefined,
      reason: undefined,
      args: undefined,
    }),
    { canAttachTerminal: true },
  ).request;
  expect(hookMainNoWait.description).toBe(
    "Via hook · one-time allow only · falls back to terminal (or decide in the terminal).",
  );

  // 2. Hook subagent: 10s cap and omitted waitMs
  const hookSub10 = buildPermissionRequest(
    tool("hook-sub-10", {
      transport: "hook",
      subagent: true,
      allowScope: "once",
      waitMs: 10_000,
      reason: "Explore files",
      args: undefined,
    }),
    { canAttachTerminal: true },
  ).request;
  expect(hookSub10.description).toBe(
    "Via hook (subagent) · one-time allow only · falls back to terminal in 10s.\n\nExplore files",
  );

  const hookSubNoWait = buildPermissionRequest(
    tool("hook-sub-nowait", {
      transport: "hook",
      subagent: true,
      allowScope: "once",
      reason: undefined,
      args: undefined,
    }),
    { canAttachTerminal: true },
  ).request;
  expect(hookSubNoWait.description).toBe(
    "Via hook (subagent) · one-time allow only · falls back to terminal.",
  );

  // 3. Hook truncated / Deny-only: safety guidance leads verbatim, hook line follows on \n WITHOUT "one-time allow only", Allow omitted, <= 2048 chars
  const hookTruncMain = buildPermissionRequest(
    tool("hook-trunc-main", {
      transport: "hook",
      allowScope: "once",
      truncated: true,
      truncationReason: "card_truncated",
      waitMs: 30_000,
      reason: "x".repeat(2500),
      args: undefined,
    }),
    { canAttachTerminal: true },
  ).request;
  expect(hookTruncMain.actions).toEqual([{ id: "deny", label: "Deny", behavior: "deny", variant: "danger" }]);
  expect(hookTruncMain.description!.length).toBeLessThanOrEqual(2048);
  expect(
    hookTruncMain.description!.startsWith(
      "Truncated preview: part of this request was shortened to fit this card. Inspect and decide in the terminal (use Terminal from the chat input), or tap Deny below.\nVia hook · falls back to terminal in 30s (or decide in the terminal).",
    ),
  ).toBe(true);
  expect(hookTruncMain.description).not.toContain("one-time allow only");

  const hookTruncSub = buildPermissionRequest(
    tool("hook-trunc-sub", {
      transport: "hook",
      subagent: true,
      allowScope: "none",
      truncated: true,
      truncationReason: "card_truncated",
      waitMs: 10_000,
      reason: undefined,
      args: undefined,
    }),
    { canAttachTerminal: false },
  ).request;
  expect(hookTruncSub.actions).toEqual([{ id: "deny", label: "Deny", behavior: "deny", variant: "danger" }]);
  expect(hookTruncSub.description).toBe(
    "Truncated preview: part of this request was shortened to fit this card. Inspect and decide in the terminal, or tap Deny below.\nVia hook (subagent) · falls back to terminal in 10s.",
  );
  expect(hookTruncSub.description).not.toContain("one-time allow only");

  const hookDenyOnly = buildPermissionRequest(
    tool("hook-deny-only", {
      transport: "hook",
      allowScope: "none",
      waitMs: undefined,
      reason: undefined,
      args: undefined,
    }),
    { canAttachTerminal: false },
  ).request;
  expect(hookDenyOnly.actions).toEqual([{ id: "deny", label: "Deny", behavior: "deny", variant: "danger" }]);
  expect(hookDenyOnly.description).toBe(
    "Answer this prompt in the terminal, or tap Deny below.\nVia hook · falls back to terminal (or decide in the terminal).",
  );
  expect(hookDenyOnly.description).not.toContain("one-time allow only");

  // 4. Screen transport: once, trust (trust warning leads + screen line), none/truncated (screen line omitted)
  const screenOnce = buildPermissionRequest(
    tool("screen-once", {
      transport: "screen",
      allowScope: "once",
      reason: "Run command",
      args: undefined,
    }),
    { canAttachTerminal: true },
  ).request;
  expect((screenOnce.metadata as { mux?: { transport?: string } }).mux?.transport).toBe("screen");
  expect(screenOnce.description).toBe("Via screen · sends a guarded terminal keystroke.\n\nRun command");

  const screenTrust = buildPermissionRequest(
    tool("screen-trust", {
      transport: "screen",
      allowScope: "trust",
      reason: "Trust workspace",
      args: undefined,
    }),
    { canAttachTerminal: true },
  ).request;
  expect(screenTrust.description).toBe(
    "This choice is saved for this folder and is not a one-time approval.\nVia screen · sends a guarded terminal keystroke.\n\nTrust workspace",
  );
  expect(
    screenTrust.description!.startsWith("This choice is saved for this folder and is not a one-time approval."),
  ).toBe(true);

  const screenNone = buildPermissionRequest(
    tool("screen-none", {
      transport: "screen",
      allowScope: "none",
      reason: undefined,
      args: undefined,
    }),
    { canAttachTerminal: true },
  ).request;
  expect(screenNone.description).toBe(
    "Answer this prompt in the terminal (use Terminal from the chat input), or tap Deny below.",
  );
  expect(screenNone.description).not.toContain("Via screen");

  const screenTrunc = buildPermissionRequest(
    tool("screen-trunc", {
      transport: "screen",
      allowScope: "once",
      truncated: true,
      truncationReason: "screen_cutoff",
      reason: undefined,
      args: undefined,
    }),
    { canAttachTerminal: false },
  ).request;
  expect(screenTrunc.description).toBe(
    "Incomplete dialog: part of this request is cut off in the terminal. Inspect and decide in the terminal, or tap Deny below.",
  );
  expect(screenTrunc.description).not.toContain("Via screen");

  // 5. Legacy / undefined transport: 100% unchanged
  const legacyOnce = buildPermissionRequest(
    tool("legacy-once", {
      transport: undefined,
      allowScope: "once",
      reason: "Run legacy",
      args: undefined,
    }),
    { canAttachTerminal: true },
  ).request;
  expect(legacyOnce.description).toBe("Run legacy");
  expect((legacyOnce.metadata as { mux: Record<string, unknown> }).mux).not.toHaveProperty("transport");

  const legacyTrust = buildPermissionRequest(
    tool("legacy-trust", {
      transport: undefined,
      allowScope: "trust",
      reason: "Trust legacy",
      args: undefined,
    }),
    { canAttachTerminal: true },
  ).request;
  expect(legacyTrust.description).toBe(
    "This choice is saved for this folder and is not a one-time approval.\n\nTrust legacy",
  );
});
