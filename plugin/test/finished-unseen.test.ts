import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderEvent, ProviderPrompt } from "@getpaseo/plugin/server/provider";
import { FinishedUnseenStore } from "../server/finished-unseen.js";
import {
  DEFAULT_VIEWER_LEASE_TTL_MS,
  livePaneIdentities,
  PLAIN_PANE_VIEWER_GRACE_MS,
  paneSessionKey,
  VIEWER_SEQ_RETENTION_MS,
} from "../server/finished-unseen-identity.js";
import { AgentInfoSchema, PaneInfoSchema, type AgentInfo, type AgentSessionRef, type AgentStatus, type PaneInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { MuxHarnessSession } from "../server/session.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { mockBackendRequest } from "./fake-backend.js";

const dirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "finished-unseen-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

const ref1: AgentSessionRef = { kind: "path", value: "/sessions/s1.jsonl" };
const ref2: AgentSessionRef = { kind: "path", value: "/sessions/s2.jsonl" };

const paneInfo = (terminalId: string): PaneInfo =>
  PaneInfoSchema.parse({ pane_id: terminalId, terminal_id: terminalId, workspace_id: "w", tab_id: "t", focused: false, agent_status: "unknown", revision: 1 });
const agentInfo = (terminalId: string, extra: Partial<AgentInfo> = {}): AgentInfo =>
  AgentInfoSchema.parse({ terminal_id: terminalId, agent_status: "idle", workspace_id: "w", tab_id: "t", pane_id: terminalId, focused: false, revision: 1, ...extra });
const sessionInfo = (ref: AgentSessionRef) => ({ source: "test", agent: "claude", kind: ref.kind, value: ref.value });

describe("paneSessionKey", () => {
  it("formats keys with and without sessionRef", () => {
    expect(paneSessionKey("hc:t1", null)).toBe("hc:t1");
    expect(paneSessionKey("hc:t1", ref1)).toBe("hc:t1\0path:/sessions/s1.jsonl");
    expect(paneSessionKey("tmux:%1", { kind: "id", value: "abc" })).toBe("tmux:%1\0id:abc");
  });
});

describe("FinishedUnseenStore transitions", () => {
  it("never marks unseen on first sight and ignores plain panes", () => {
    const store = new FinishedUnseenStore();
    expect(store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle" })).toBe(false);
    expect(store.observePane({ terminalId: "hc:t2", sessionRef: ref1, status: "done" })).toBe(false);
    expect(store.observePane({ terminalId: "hc:t3", sessionRef: null, status: "working", plain: true })).toBe(false);
    expect(store.observePane({ terminalId: "hc:t3", sessionRef: null, status: "idle", plain: true })).toBe(false);
    expect(store.isUnseen("hc:t1", ref1)).toBe(false);
    expect(store.isUnseen("hc:t2", ref1)).toBe(false);
    expect(store.isUnseen("hc:t3", null)).toBe(false);
  });

  it("marks unseen on working -> idle and working -> done, and clears when active work resumes", () => {
    const store = new FinishedUnseenStore();
    store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "working" });
    expect(store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle" })).toBe(true);
    expect(store.isUnseen("hc:t1", ref1)).toBe(true);

    // Resuming active work clears unseen.
    expect(store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "working" })).toBe(false);
    expect(store.isUnseen("hc:t1", ref1)).toBe(false);

    // working -> done marks unseen again.
    expect(store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "done" })).toBe(true);
    expect(store.isUnseen("hc:t1", ref1)).toBe(true);

    // blocked also clears unseen.
    expect(store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "blocked" })).toBe(false);
    expect(store.isUnseen("hc:t1", ref1)).toBe(false);
  });

  it("triggers on blocked -> done, but NOT on blocked -> idle alone without completionSeq or lastAssistantAt advance", () => {
    const store = new FinishedUnseenStore();
    // Dismissing a trust/login prompt: blocked -> idle with no completion evidence -> NO trigger.
    store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "blocked", completionSeq: 2, lastAssistantAt: "2026-11-12T10:00:00.000Z" });
    expect(
      store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle", completionSeq: 2, lastAssistantAt: "2026-11-12T10:00:00.000Z" }),
    ).toBe(false);
    expect(store.isUnseen("hc:t1", ref1)).toBe(false);

    // blocked -> done DOES trigger.
    store.observePane({ terminalId: "hc:t2", sessionRef: ref1, status: "blocked" });
    expect(store.observePane({ terminalId: "hc:t2", sessionRef: ref1, status: "done" })).toBe(true);
    expect(store.isUnseen("hc:t2", ref1)).toBe(true);

    // blocked -> idle WITH completionSeq advance DOES trigger.
    store.observePane({ terminalId: "hc:t3", sessionRef: ref1, status: "blocked", completionSeq: 2 });
    expect(store.observePane({ terminalId: "hc:t3", sessionRef: ref1, status: "idle", completionSeq: 3 })).toBe(true);
    expect(store.isUnseen("hc:t3", ref1)).toBe(true);

    // blocked -> idle WITH lastAssistantAt advance DOES trigger.
    store.observePane({ terminalId: "hc:t4", sessionRef: ref1, status: "blocked", lastAssistantAt: "2026-11-12T10:00:00.000Z" });
    expect(
      store.observePane({ terminalId: "hc:t4", sessionRef: ref1, status: "idle", lastAssistantAt: "2026-11-12T10:01:00.000Z" }),
    ).toBe(true);
    expect(store.isUnseen("hc:t4", ref1)).toBe(true);
  });

  it("triggers on completionSeq advance across idle polls (fast turns)", () => {
    const store = new FinishedUnseenStore();
    store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle", completionSeq: 0 });
    expect(store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle", completionSeq: 0 })).toBe(false);
    expect(store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle", completionSeq: 1 })).toBe(true);
    expect(store.isUnseen("hc:t1", ref1)).toBe(true);

    // null -> 0 does not trigger; null -> 1 does.
    store.observePane({ terminalId: "hc:t2", sessionRef: ref1, status: "idle", completionSeq: null });
    expect(store.observePane({ terminalId: "hc:t2", sessionRef: ref1, status: "idle", completionSeq: 0 })).toBe(false);
    store.observePane({ terminalId: "hc:t3", sessionRef: ref1, status: "idle", completionSeq: null });
    expect(store.observePane({ terminalId: "hc:t3", sessionRef: ref1, status: "idle", completionSeq: 1 })).toBe(true);
  });

  it("triggers on lastAssistantAt advance without false-triggering when transcript is first read", () => {
    const store = new FinishedUnseenStore();
    // Poll 1 without transcript (`lastAssistantAt: undefined`).
    store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle" });
    // First overview reads transcript: `undefined -> ISO` must NOT trigger.
    expect(
      store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle", lastAssistantAt: "2026-11-12T10:00:00.000Z" }),
    ).toBe(false);
    expect(store.isUnseen("hc:t1", ref1)).toBe(false);

    // State poll without transcript preserves prior `lastAssistantAt`.
    expect(store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle" })).toBe(false);

    // Next overview sees newer assistant timestamp -> triggers.
    expect(
      store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle", lastAssistantAt: "2026-11-12T10:05:00.000Z" }),
    ).toBe(true);
    expect(store.isUnseen("hc:t1", ref1)).toBe(true);

    // Empty transcript (`null`) -> first assistant message (`ISO`) triggers.
    store.observePane({ terminalId: "hc:t2", sessionRef: ref1, status: "idle", lastAssistantAt: null });
    expect(
      store.observePane({ terminalId: "hc:t2", sessionRef: ref1, status: "idle", lastAssistantAt: "2026-11-12T10:05:00.000Z" }),
    ).toBe(true);
  });

  it("handles lazy sessionRef adoption vs session switch", () => {
    const store = new FinishedUnseenStore();

    // Case 1: turn 1 completes at the same time lazy ref arrives (`null -> ref1`).
    store.observePane({ terminalId: "hc:t1", sessionRef: null, status: "working" });
    expect(store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle" })).toBe(true);
    expect(store.isUnseen("hc:t1", ref1)).toBe(true);
    expect(store.isUnseen("hc:t1", null)).toBe(false);

    // Case 2: turn 1 completed BEFORE lazy ref arrived; ref arrives later -> migrates unseen entry.
    store.observePane({ terminalId: "hc:t2", sessionRef: null, status: "working" });
    expect(store.observePane({ terminalId: "hc:t2", sessionRef: null, status: "idle" })).toBe(true);
    expect(store.isUnseen("hc:t2", null)).toBe(true);
    expect(store.observePane({ terminalId: "hc:t2", sessionRef: ref1, status: "idle" })).toBe(false);
    expect(store.isUnseen("hc:t2", null)).toBe(false);
    expect(store.isUnseen("hc:t2", ref1)).toBe(true);

    // Case 3: session switch (`ref1 -> ref2`) resets baseline and old session stops matching.
    store.observePane({ terminalId: "hc:t3", sessionRef: ref1, status: "working" });
    expect(store.observePane({ terminalId: "hc:t3", sessionRef: ref2, status: "idle" })).toBe(false);
    expect(store.isUnseen("hc:t3", ref2)).toBe(false);

    // Existing unseen entry on ref1 stops matching after switch to ref2 and gets pruned.
    expect(store.observePane({ terminalId: "hc:t1", sessionRef: ref2, status: "idle" })).toBe(false);
    expect(store.isUnseen("hc:t1", ref2)).toBe(false);
    expect(store.isUnseen("hc:t1", ref1)).toBe(true);
    expect(store.prune([{ terminalId: "hc:t1", sessionRef: ref2 }], "all")).toBeGreaterThanOrEqual(1);
    expect(store.isUnseen("hc:t1", ref1)).toBe(false);
  });

  it("markTurnCompleted marks unseen, respects active viewing, and avoids double-trigger on later idle poll", () => {
    const store = new FinishedUnseenStore();
    store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "working" });
    expect(store.markTurnCompleted("hc:t1", ref1, "agent-1")).toBe(true);
    expect(store.isUnseen("hc:t1", ref1)).toBe(true);

    // User sees the pane before the next state poll arrives.
    expect(store.clearTerminal("hc:t1")).toBe(true);
    expect(store.isUnseen("hc:t1", ref1)).toBe(false);

    // Next state poll sees `idle`: must NOT re-trigger because baseline advanced to `done`.
    expect(store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle" })).toBe(false);
    expect(store.isUnseen("hc:t1", ref1)).toBe(false);
  });

  it("Repro A: leaving an actively viewed chat after turn completes does not falsely mark finishedUnseen on next overview", () => {
    const store = new FinishedUnseenStore();
    const T0 = "2026-11-12T10:00:00.000Z";
    const T1 = "2026-11-12T10:05:00.000Z";
    const T2 = "2026-11-12T10:10:00.000Z";

    // Overview establishes baseline (T0, seq 5).
    store.observePane({
      terminalId: "hc:t1",
      sessionRef: ref1,
      status: "idle",
      completionSeq: 5,
      lastAssistantAt: T0,
      paseoAgentId: "chat-1",
    });

    // User opens chat and watches a turn finish via markTurnCompleted.
    store.setViewing({ agentId: "chat-1", terminalId: "hc:t1", viewerId: "desktop", viewing: true });
    expect(store.markTurnCompleted("hc:t1", ref1, "chat-1")).toBe(false);
    expect(store.isUnseen("hc:t1", ref1)).toBe(false);

    // User leaves chat and returns to Mux overview seeing T1 / seq 6 -> MUST remain unseen=false.
    store.setViewing({ agentId: "chat-1", viewerId: "desktop", viewing: false });
    expect(
      store.observePane({
        terminalId: "hc:t1",
        sessionRef: ref1,
        status: "idle",
        completionSeq: 6,
        lastAssistantAt: T1,
        paseoAgentId: "chat-1",
      }),
    ).toBe(false);
    expect(store.isUnseen("hc:t1", ref1)).toBe(false);

    // A later background turn (T2 / seq 7) MUST still mark unseen=true.
    expect(
      store.observePane({
        terminalId: "hc:t1",
        sessionRef: ref1,
        status: "idle",
        completionSeq: 7,
        lastAssistantAt: T2,
        paseoAgentId: "chat-1",
      }),
    ).toBe(true);
    expect(store.isUnseen("hc:t1", ref1)).toBe(true);
  });

  it("Repro A (sampleStates while viewing): suppressing completion without transcript does not trigger on later overview", () => {
    const store = new FinishedUnseenStore();
    const T0 = "2026-11-12T10:00:00.000Z";
    const T1 = "2026-11-12T10:05:00.000Z";

    store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle", completionSeq: 5, lastAssistantAt: T0, paseoAgentId: "chat-1" });
    store.setViewing({ agentId: "chat-1", terminalId: "hc:t1", viewerId: "desktop", viewing: true });

    // State poll sees working -> idle without transcript (`lastAssistantAt: undefined`) while viewing.
    store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "working", completionSeq: 5, paseoAgentId: "chat-1" });
    expect(
      store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle", completionSeq: 6, paseoAgentId: "chat-1" }),
    ).toBe(false);

    // User leaves and returns to overview with T1 -> MUST stay false.
    store.setViewing({ agentId: "chat-1", viewerId: "desktop", viewing: false });
    expect(
      store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle", completionSeq: 6, lastAssistantAt: T1, paseoAgentId: "chat-1" }),
    ).toBe(false);
    expect(store.isUnseen("hc:t1", ref1)).toBe(false);
  });

  it("Repro A variant: leaving a chat while it is still working still marks finishedUnseen when it finishes", () => {
    const store = new FinishedUnseenStore();
    const T0 = "2026-11-12T10:00:00.000Z";
    const T1 = "2026-11-12T10:05:00.000Z";

    store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle", completionSeq: 5, lastAssistantAt: T0, paseoAgentId: "chat-1" });
    store.setViewing({ agentId: "chat-1", terminalId: "hc:t1", viewerId: "desktop", viewing: true });

    // Agent starts working while user is viewing, then user leaves before it finishes.
    store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "working", completionSeq: 5, paseoAgentId: "chat-1" });
    store.setViewing({ agentId: "chat-1", viewerId: "desktop", viewing: false });

    // Agent finishes in the background -> MUST become finishedUnseen: true.
    expect(
      store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle", completionSeq: 6, lastAssistantAt: T1, paseoAgentId: "chat-1" }),
    ).toBe(true);
    expect(store.isUnseen("hc:t1", ref1)).toBe(true);
  });

  it("Repro B: clearing a finished pane does not resurrect the dot when overview later observes that turn's timestamp/seq", () => {
    const store = new FinishedUnseenStore();
    const T0 = "2026-11-12T10:00:00.000Z";
    const T1 = "2026-11-12T10:05:00.000Z";

    // Case 1: background turn finished via sampleStates (no transcript read) -> user clears -> overview sees T1.
    store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "working", completionSeq: 5, lastAssistantAt: T0 });
    expect(store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle", completionSeq: 6 })).toBe(true);
    expect(store.clearTerminal("hc:t1")).toBe(true);
    expect(
      store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle", completionSeq: 6, lastAssistantAt: T1 }),
    ).toBe(false);
    expect(store.isUnseen("hc:t1", ref1)).toBe(false);

    // Case 2: background turn finished via markTurnCompleted -> user clears -> overview sees seq 6 & T1.
    store.observePane({ terminalId: "hc:t2", sessionRef: ref1, status: "idle", completionSeq: 5, lastAssistantAt: T0 });
    expect(store.markTurnCompleted("hc:t2", ref1)).toBe(true);
    expect(store.clearTerminal("hc:t2")).toBe(true);
    expect(
      store.observePane({ terminalId: "hc:t2", sessionRef: ref1, status: "idle", completionSeq: 6, lastAssistantAt: T1 }),
    ).toBe(false);
    expect(store.isUnseen("hc:t2", ref1)).toBe(false);
  });
});

describe("FinishedUnseenStore viewing leases and clearing", () => {
  it("suppresses completion while viewing, isolates multiple viewers, and expires leases by TTL", () => {
    let clock = 1_000_000;
    const store = new FinishedUnseenStore({ now: () => clock, viewerLeaseTtlMs: DEFAULT_VIEWER_LEASE_TTL_MS });

    // Start with an unseen pane.
    store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "working" });
    store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle" });
    expect(store.isUnseen("hc:t1", ref1)).toBe(true);

    // Desktop viewer opens the chat -> clears unseen and acquires lease.
    expect(store.setViewing({ terminalId: "hc:t1", agentId: "agent-1", viewerId: "desktop", viewing: true })).toBe(true);
    expect(store.isUnseen("hc:t1", ref1)).toBe(false);
    expect(store.isViewing("hc:t1", "agent-1")).toBe(true);

    // Phone viewer also opens the same chat.
    clock += 10_000;
    expect(store.setViewing({ terminalId: "hc:t1", agentId: "agent-1", viewerId: "phone", viewing: true })).toBe(false);

    // Turn finishes while both are viewing -> suppressed.
    store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "working", paseoAgentId: "agent-1" });
    expect(store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle", paseoAgentId: "agent-1" })).toBe(false);
    expect(store.isUnseen("hc:t1", ref1)).toBe(false);

    // Desktop leaves -> phone lease still active, so completion is STILL suppressed.
    store.setViewing({ agentId: "agent-1", viewerId: "desktop", viewing: false });
    expect(store.isViewing("hc:t1", "agent-1")).toBe(true);
    expect(store.markTurnCompleted("hc:t1", ref1, "agent-1")).toBe(false);
    expect(store.isUnseen("hc:t1", ref1)).toBe(false);

    // Phone lease expires after TTL -> completion now marks unseen.
    clock += DEFAULT_VIEWER_LEASE_TTL_MS + 1;
    expect(store.isViewing("hc:t1", "agent-1")).toBe(false);
    expect(store.markTurnCompleted("hc:t1", ref1, "agent-1")).toBe(true);
    expect(store.isUnseen("hc:t1", ref1)).toBe(true);
  });

  it("clearAgent resolves terminalId and clears all entries for that terminal", () => {
    const store = new FinishedUnseenStore();
    store.markTurnCompleted("tmux:%4", ref1);
    expect(store.clearAgent("chat-4", () => null)).toBe(false);
    expect(store.clearAgent("chat-4", (id) => (id === "chat-4" ? "tmux:%4" : null))).toBe(true);
    expect(store.isUnseen("tmux:%4", ref1)).toBe(false);
    expect(store.clearAgent("chat-4", () => "tmux:%4")).toBe(false);
  });
});

describe("FinishedUnseenStore safe pruning", () => {
  it("prunes gone panes only for healthy backends and preserves entries during partial outages", () => {
    const store = new FinishedUnseenStore();
    store.markTurnCompleted("hc:t1", ref1);
    store.markTurnCompleted("hc:t2", ref1);
    store.markTurnCompleted("tmux:%1", ref1);
    store.markTurnCompleted("rex:b1", ref1);

    // Only herdr-core is healthy (tmux and rex are down/disabled).
    // hc:t1 is live, hc:t2 is gone -> ONLY hc:t2 is pruned; tmux:%1 and rex:b1 survive!
    const pruned = store.prune(
      [{ terminalId: "hc:t1", sessionRef: ref1 }],
      new Set(["herdr-core"]),
    );
    expect(pruned).toBe(1);
    expect(store.isUnseen("hc:t1", ref1)).toBe(true);
    expect(store.isUnseen("hc:t2", ref1)).toBe(false);
    expect(store.isUnseen("tmux:%1", ref1)).toBe(true);
    expect(store.isUnseen("rex:b1", ref1)).toBe(true);

    // When all backends are healthy, vanished tmux/rex panes are pruned; a pane still listed without an agent is not
    // (its agent may only have gone undetected).
    const prunedAll = store.prune(
      [
        { terminalId: "hc:t1", sessionRef: ref1 },
        { terminalId: "tmux:%1", sessionRef: null, plain: true },
      ],
      "all",
    );
    expect(prunedAll).toBe(1);
    expect(store.isUnseen("hc:t1", ref1)).toBe(true);
    expect(store.isUnseen("tmux:%1", ref1)).toBe(true);
    expect(store.isUnseen("rex:b1", ref1)).toBe(false);

    // Once the tmux pane leaves the listing, it is pruned too.
    expect(store.prune([{ terminalId: "hc:t1", sessionRef: ref1 }], "all")).toBe(1);
    expect(store.isUnseen("tmux:%1", ref1)).toBe(false);
  });

  it("prunes dead agentTerminalHint and terminal viewerLeases on healthy backends, expires viewer leases, and preserves unhealthy-backend state and active agent leases", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "prune-leases.json");
    let clock = 1_000_000;
    const store = new FinishedUnseenStore({ filePath, now: () => clock, viewerLeaseTtlMs: 30_000 });
    await store.load();
    const internals = store as unknown as {
      viewerLeases: Map<string, Map<string, number>>;
      agentTerminalHint: Map<string, string>;
    };

    // Seed live herdr-core terminal, dead herdr-core terminal, unhealthy tmux terminal, and agent-only leases.
    store.setViewing({ agentId: "chat-live", terminalId: "hc:live", viewerId: "v-expiring", viewing: true });
    store.setViewing({ agentId: "chat-agent-expiring", viewerId: "v-old", viewing: true });

    clock += 20_000;
    // Add fresh (unexpired) leases on `hc:live`, `hc:dead`, unhealthy `tmux:%1`, and an agent-only target.
    store.setViewing({ terminalId: "hc:live", viewerId: "v-fresh", viewing: true });
    store.setViewing({ agentId: "chat-dead", terminalId: "hc:dead", viewerId: "v-fresh", viewing: true });
    store.setViewing({ agentId: "chat-tmux", terminalId: "tmux:%1", viewerId: "v-fresh", viewing: true });
    store.setViewing({ agentId: "chat-agent-active", viewerId: "v-fresh", viewing: true });

    // Advance so the t=1_000_000 leases (expire 1_030_000) are expired, while t=1_020_000 leases (expire 1_050_000) are active.
    clock += 15_000; // now = 1_035_000

    // Only herdr-core is healthy; tmux is unhealthy; zero unseen entries exist.
    const removed = store.prune(
      [{ terminalId: "hc:live", sessionRef: ref1 }],
      new Set(["herdr-core"]),
    );
    // Return count reflects ONLY deleted unseen entries, not pruned hints/leases.
    expect(removed).toBe(0);
    // No unseen entries changed -> no disk write scheduled.
    await store.flush();
    await expect(lstat(filePath)).rejects.toThrow();

    // Dead healthy-backend hint and UNEXPIRED `terminal:<id>` lease are removed immediately.
    expect(internals.agentTerminalHint.has("chat-dead")).toBe(false);
    expect(internals.viewerLeases.has("terminal:hc:dead")).toBe(false);
    expect(store.isViewing("hc:dead")).toBe(false);

    // Live terminal hint survives; expired viewer on `terminal:hc:live` is purged while fresh viewer survives.
    expect(internals.agentTerminalHint.get("chat-live")).toBe("hc:live");
    expect([...(internals.viewerLeases.get("terminal:hc:live")?.keys() ?? [])]).toEqual(["v-fresh"]);
    expect(store.isViewing("hc:live")).toBe(true);

    // Unhealthy backend hint and unexpired `terminal:tmux:%1` lease are preserved.
    expect(internals.agentTerminalHint.get("chat-tmux")).toBe("tmux:%1");
    expect(internals.viewerLeases.has("terminal:tmux:%1")).toBe(true);
    expect(store.isViewing("tmux:%1")).toBe(true);

    // Expired `agent:<id>` leases are pruned (including empty key removal), while unexpired `agent:<id>` leases survive.
    expect(internals.viewerLeases.has("agent:chat-agent-expiring")).toBe(false);
    expect(internals.viewerLeases.has("agent:chat-live")).toBe(false);
    expect(internals.viewerLeases.has("agent:chat-dead")).toBe(true);
    expect(internals.viewerLeases.has("agent:chat-agent-active")).toBe(true);
    expect(store.isViewing("hc:other", "chat-agent-active")).toBe(true);

    // Confirm observable behavior of `agentTerminalHint` pruning via `clearAgent`.
    store.markTurnCompleted("hc:dead", ref1);
    expect(store.clearAgent("chat-dead", () => null)).toBe(false);
    // Unhealthy backend hint still works after releasing tmux viewer lease.
    store.setViewing({ agentId: "chat-tmux", terminalId: "tmux:%1", viewerId: "v-fresh", viewing: false });
    store.markTurnCompleted("tmux:%1", ref1);
    expect(store.clearAgent("chat-tmux", () => null)).toBe(true);

    // When all backends are healthy and liveAgents is empty:
    // - non-expired `agent:<id>` leases STILL survive (pruned only by viewer expiration),
    // - dead `hc:dead` unseen entry (1) IS counted in return value,
    // - dead `tmux:%1` hint and `hc:live` lease are pruned.
    store.setViewing({ terminalId: "hc:live", viewerId: "v-fresh", viewing: true });
    const removedAll = store.prune([], "all");
    expect(removedAll).toBe(1);
    expect(internals.agentTerminalHint.size).toBe(0);
    expect(internals.viewerLeases.has("terminal:hc:live")).toBe(false);
    expect(internals.viewerLeases.has("agent:chat-dead")).toBe(true);
    expect(internals.viewerLeases.has("agent:chat-agent-active")).toBe(true);

    // Once the remaining `agent:<id>` leases expire, `prune()` removes them completely.
    clock += 30_000;
    expect(store.prune([], "all")).toBe(0);
    expect(internals.viewerLeases.size).toBe(0);
  });

  it("preserves terminal viewerLeases, agentTerminalHint, unseen entries and baselines for live panes temporarily marked plain", () => {
    const clock = 2_000_000;
    const store = new FinishedUnseenStore({ now: () => clock, viewerLeaseTtlMs: 30_000 });
    const internals = store as unknown as {
      baselines: Map<string, unknown>;
      viewerLeases: Map<string, Map<string, number>>;
      agentTerminalHint: Map<string, string>;
    };

    // Pane 1: actively viewed pane whose agent is briefly undetected (`plain: true`).
    store.observePane({
      terminalId: "hc:plain-viewed",
      sessionRef: ref1,
      status: "working",
      paseoAgentId: "chat-plain",
    });
    store.setViewing({
      agentId: "chat-plain",
      terminalId: "hc:plain-viewed",
      viewerId: "desktop",
      viewing: true,
    });

    // Pane 2: unseen pane whose agent is briefly undetected (`plain: true`).
    store.observePane({ terminalId: "hc:plain-unseen", sessionRef: ref1, status: "working" });
    expect(store.observePane({ terminalId: "hc:plain-unseen", sessionRef: ref1, status: "idle" })).toBe(true);
    expect(store.isUnseen("hc:plain-unseen", ref1)).toBe(true);

    // Pane 3: unhealthy backend pane (tmux) to verify unhealthy-backend invariant remains intact.
    store.setViewing({
      agentId: "chat-tmux-unhealthy",
      terminalId: "tmux:%9",
      viewerId: "desktop",
      viewing: true,
    });

    // Prune while herdr-core is healthy (tmux unhealthy) and both hc panes appear as `plain: true`.
    const removed = store.prune(
      [
        { terminalId: "hc:plain-viewed", sessionRef: null, plain: true },
        { terminalId: "hc:plain-unseen", sessionRef: ref1, plain: true },
      ],
      new Set(["herdr-core"]),
    );

    // A pane still listed (even without a detected agent) keeps its unseen entry and baseline.
    expect(removed).toBe(0);
    expect(store.isUnseen("hc:plain-unseen", ref1)).toBe(true);
    expect(internals.baselines.has("hc:plain-viewed")).toBe(true);
    expect(internals.baselines.has("hc:plain-unseen")).toBe(true);

    // `terminal:<id>` viewer lease and `agentTerminalHint` survive while the pane is live as `plain: true`.
    expect(internals.agentTerminalHint.get("chat-plain")).toBe("hc:plain-viewed");
    expect(internals.viewerLeases.has("terminal:hc:plain-viewed")).toBe(true);
    expect(store.isViewing("hc:plain-viewed")).toBe(true);

    // Unhealthy backend state is preserved.
    expect(internals.agentTerminalHint.get("chat-tmux-unhealthy")).toBe("tmux:%9");
    expect(internals.viewerLeases.has("terminal:tmux:%9")).toBe(true);
    expect(store.isViewing("tmux:%9")).toBe(true);

    // When `hc:plain-viewed` truly disappears from the live list on a healthy backend, hint and lease ARE deleted,
    // while unhealthy tmux state still survives. The gone pane's unseen entry goes with it.
    expect(store.prune([], new Set(["herdr-core"]))).toBe(1);
    expect(store.isUnseen("hc:plain-unseen", ref1)).toBe(false);
    expect(internals.agentTerminalHint.has("chat-plain")).toBe(false);
    expect(internals.viewerLeases.has("terminal:hc:plain-viewed")).toBe(false);
    expect(store.isViewing("hc:plain-viewed")).toBe(false);
    expect(internals.agentTerminalHint.get("chat-tmux-unhealthy")).toBe("tmux:%9");
    expect(internals.viewerLeases.has("terminal:tmux:%9")).toBe(true);

    // Once all backends are healthy and tmux pane is gone, its hint and lease ARE deleted too.
    expect(store.prune([], "all")).toBe(0);
    expect(internals.agentTerminalHint.has("chat-tmux-unhealthy")).toBe(false);
    expect(internals.viewerLeases.has("terminal:tmux:%9")).toBe(false);
    expect(store.isViewing("tmux:%9")).toBe(false);
  });
});

describe("FinishedUnseenStore viewer state across agent exit and pane reuse", () => {
  const view = (store: FinishedUnseenStore, agentId: string, terminalId: string) =>
    store.setViewing({ agentId, terminalId, viewerId: "desktop", viewing: true });

  it("drops a plain pane's viewer state after the grace, so a later agent in that pane is not treated as viewed", () => {
    let clock = 3_000_000;
    const store = new FinishedUnseenStore({ now: () => clock });
    const T = "hc:reused";

    store.observePane({ terminalId: T, sessionRef: ref1, status: "working", paseoAgentId: "chat-a" });
    view(store, "chat-a", T);
    expect(store.isViewing(T)).toBe(true);

    // Chat A's agent exits; the pane stays live as a plain shell. Within the grace its viewer state survives.
    const exitedAt = clock;
    store.prune([{ terminalId: T, sessionRef: null, plain: true }], "all");
    clock = exitedAt + PLAIN_PANE_VIEWER_GRACE_MS - 1;
    view(store, "chat-a", T);
    store.prune([{ terminalId: T, sessionRef: null, plain: true }], "all");
    expect(store.isViewing(T)).toBe(true);

    // Past the grace: the hint and terminal lease go, and chat A (still viewed, still bound to T) can't re-lease it.
    clock = exitedAt + PLAIN_PANE_VIEWER_GRACE_MS;
    store.prune([{ terminalId: T, sessionRef: null, plain: true }], "all");
    expect(store.isViewing(T)).toBe(false);
    view(store, "chat-a", T);
    expect(store.isViewing(T)).toBe(false);

    // A new agent B starts in the pane (no chat reconciled to it yet) and finishes a turn while A is still viewed.
    clock += 5_000;
    store.observePane({ terminalId: T, sessionRef: ref2, status: "working", paseoAgentId: null });
    store.prune([{ terminalId: T, sessionRef: ref2 }], "all");
    view(store, "chat-a", T);
    expect(store.isViewing(T)).toBe(false);
    expect(store.observePane({ terminalId: T, sessionRef: ref2, status: "idle", paseoAgentId: null })).toBe(true);
    expect(store.isUnseen(T, ref2)).toBe(true);
    // Chat A's renewals neither lease nor clear B's pane.
    expect(view(store, "chat-a", T)).toBe(false);
    expect(store.isUnseen(T, ref2)).toBe(true);
  });

  it("drops the old chat's viewer state when a different session appears in the pane within the grace", () => {
    let clock = 4_000_000;
    const store = new FinishedUnseenStore({ now: () => clock });
    const T = "hc:quick-reuse";

    store.observePane({ terminalId: T, sessionRef: ref1, status: "working", paseoAgentId: "chat-a" });
    view(store, "chat-a", T);
    store.prune([{ terminalId: T, sessionRef: null, plain: true }], "all");

    // 10s later a different session shows up: well inside the grace, but it is not chat A's agent.
    clock += 10_000;
    store.observePane({ terminalId: T, sessionRef: ref2, status: "working", paseoAgentId: "chat-b" });
    store.prune([{ terminalId: T, sessionRef: ref2 }], "all");
    expect(store.isViewing(T)).toBe(false);
    view(store, "chat-a", T);
    expect(store.isViewing(T)).toBe(false);
    expect(store.observePane({ terminalId: T, sessionRef: ref2, status: "idle", paseoAgentId: "chat-b" })).toBe(true);

    // Chat B's own viewer still leases its pane.
    view(store, "chat-b", T);
    expect(store.isViewing(T)).toBe(true);
  });

  it("drops the old chat's viewer state on an in-place session switch", () => {
    const clock = 5_000_000;
    const store = new FinishedUnseenStore({ now: () => clock });
    const T = "hc:switch";

    store.observePane({ terminalId: T, sessionRef: ref1, status: "idle", paseoAgentId: "chat-a" });
    view(store, "chat-a", T);
    expect(store.isViewing(T)).toBe(true);

    store.observePane({ terminalId: T, sessionRef: ref2, status: "working", paseoAgentId: null });
    expect(store.isViewing(T)).toBe(false);
    view(store, "chat-a", T);
    expect(store.isViewing(T)).toBe(false);
    expect(store.observePane({ terminalId: T, sessionRef: ref2, status: "idle", paseoAgentId: null })).toBe(true);
  });

  it("keeps viewer state through a brief detection gap of the same session, and re-attaches a chat that owns the pane again", () => {
    let clock = 6_000_000;
    const store = new FinishedUnseenStore({ now: () => clock });
    const T = "hc:blip";

    store.observePane({ terminalId: T, sessionRef: ref1, status: "working", paseoAgentId: "chat-a" });
    view(store, "chat-a", T);

    // One plain sample, then the same session is detected again and finishes while still viewed.
    store.prune([{ terminalId: T, sessionRef: null, plain: true }], "all");
    clock += 5_000;
    store.observePane({ terminalId: T, sessionRef: ref1, status: "working", paseoAgentId: "chat-a" });
    store.prune([{ terminalId: T, sessionRef: ref1 }], "all");
    expect(store.isViewing(T)).toBe(true);
    expect(store.observePane({ terminalId: T, sessionRef: ref1, status: "idle", paseoAgentId: "chat-a" })).toBe(false);

    // A long gap detaches chat A; once its session is reconciled to it again, its viewer leases the pane again.
    store.prune([{ terminalId: T, sessionRef: null, plain: true }], "all");
    clock += PLAIN_PANE_VIEWER_GRACE_MS;
    store.prune([{ terminalId: T, sessionRef: null, plain: true }], "all");
    view(store, "chat-a", T);
    expect(store.isViewing(T)).toBe(false);
    store.observePane({ terminalId: T, sessionRef: ref1, status: "working", paseoAgentId: "chat-a" });
    store.prune([{ terminalId: T, sessionRef: ref1 }], "all");
    view(store, "chat-a", T);
    expect(store.isViewing(T)).toBe(true);
  });
});

describe("FinishedUnseenStore pruning only on proof the pane is gone or changed (#86)", () => {
  it("keeps a dot and its baseline while agent.list omits the pane but pane.list still lists it", () => {
    const store = new FinishedUnseenStore();
    const T = "tmux:%3";
    store.observePane({ terminalId: T, sessionRef: ref1, status: "working", agentKind: "claude" });
    expect(store.observePane({ terminalId: T, sessionRef: ref1, status: "idle", agentKind: "claude" })).toBe(true);

    // A failed process scan: `agent.list` leaves the pane out, `pane.list` still has it.
    const omitted = livePaneIdentities([], [paneInfo(T)]);
    expect(omitted).toEqual([{ terminalId: T, sessionRef: null, plain: true }]);
    expect(store.prune(omitted, "all")).toBe(0);
    expect(store.isUnseen(T, ref1, "claude")).toBe(true);

    // Detection recovers with the same session: the dot is still there and the baseline carried on.
    expect(store.observePane({ terminalId: T, sessionRef: ref1, status: "idle", agentKind: "claude" })).toBe(false);
    expect(store.prune(livePaneIdentities([agentInfo(T, { agent: "claude", agent_session: sessionInfo(ref1) })], [paneInfo(T)]), "all")).toBe(0);
    expect(store.isUnseen(T, ref1, "claude")).toBe(true);

    // A working -> (undetected) -> idle turn still completes across the gap.
    const U = "tmux:%4";
    store.observePane({ terminalId: U, sessionRef: ref2, status: "working", agentKind: "codex" });
    store.prune(livePaneIdentities([], [paneInfo(T), paneInfo(U)]), "all");
    expect(store.observePane({ terminalId: U, sessionRef: ref2, status: "idle", agentKind: "codex" })).toBe(true);
  });

  it("prunes a dot once its pane shows a different session, but not while the pane reports no session", () => {
    const store = new FinishedUnseenStore();
    const T = "hc:t9";
    store.observePane({ terminalId: T, sessionRef: ref1, status: "working" });
    store.observePane({ terminalId: T, sessionRef: ref1, status: "idle" });
    expect(store.prune([{ terminalId: T, sessionRef: null, agentKind: "claude" }], "all")).toBe(0);
    expect(store.isUnseen(T, ref1)).toBe(true);
    expect(store.prune([{ terminalId: T, sessionRef: ref2, agentKind: "claude" }], "all")).toBe(1);
    expect(store.isUnseen(T, ref1)).toBe(false);
  });

  it("keeps the state of a remote machine with no pane in the listing (offline), and prunes once the machine answers", () => {
    const store = new FinishedUnseenStore();
    store.markTurnCompleted("hc:box/t1", ref1);
    store.markTurnCompleted("rex:me@host/block:1", ref1);
    store.markTurnCompleted("hc:t1", ref1);

    // Both remotes are unreachable: herdr-core and Rex answer, but list nothing from them.
    expect(store.prune([], "all")).toBe(1);
    expect(store.isUnseen("hc:box/t1", ref1)).toBe(true);
    expect(store.isUnseen("rex:me@host/block:1", ref1)).toBe(true);
    expect(store.isUnseen("hc:t1", ref1)).toBe(false);

    // The machine is back and its pane is gone: now it is pruned.
    expect(store.prune([{ terminalId: "hc:box/t2", sessionRef: ref2 }], "all")).toBe(1);
    expect(store.isUnseen("hc:box/t1", ref1)).toBe(false);
    expect(store.isUnseen("rex:me@host/block:1", ref1)).toBe(true);
  });

  it("drops a session-less dot when its pane returns from a plain period past the grace", () => {
    let clock = 7_000_000;
    const store = new FinishedUnseenStore({ now: () => clock });
    const T = "hc:nul";
    store.observePane({ terminalId: T, sessionRef: null, status: "working", agentKind: "claude" });
    expect(store.observePane({ terminalId: T, sessionRef: null, status: "idle", agentKind: "claude" })).toBe(true);
    store.prune([{ terminalId: T, sessionRef: null, plain: true }], "all");
    expect(store.isUnseen(T, null, "claude")).toBe(true);
    clock += PLAIN_PANE_VIEWER_GRACE_MS;
    // Possibly another agent of the same kind: nothing ties the dot to it.
    expect(store.observePane({ terminalId: T, sessionRef: null, status: "idle", agentKind: "claude" })).toBe(false);
    expect(store.isUnseen(T, null, "claude")).toBe(false);
  });
});

describe("FinishedUnseenStore session-less panes and agent kind (#86)", () => {
  it("does not pass a session-less dot to a different kind of agent started in the same pane", () => {
    const store = new FinishedUnseenStore();
    const T = "tmux:%7";
    store.observePane({ terminalId: T, sessionRef: null, status: "working", agentKind: "claude" });
    expect(store.observePane({ terminalId: T, sessionRef: null, status: "idle", agentKind: "claude" })).toBe(true);
    expect(store.listEntries()).toEqual([expect.objectContaining({ terminalId: T, sessionRef: null, agentKind: "claude" })]);
    expect(store.isUnseen(T, null, "claude")).toBe(true);

    // Claude exits and Codex starts in the pane (no session ref yet): no dot, and no completion from the stale baseline.
    expect(store.isUnseen(T, null, "codex")).toBe(false);
    expect(store.observePane({ terminalId: T, sessionRef: null, status: "idle", agentKind: "codex" })).toBe(false);
    expect(store.prune([{ terminalId: T, sessionRef: null, agentKind: "codex" }], "all")).toBe(1);
    expect(store.listEntries()).toEqual([]);

    // Codex's own turn is tracked normally.
    store.observePane({ terminalId: T, sessionRef: null, status: "working", agentKind: "codex" });
    expect(store.observePane({ terminalId: T, sessionRef: null, status: "idle", agentKind: "codex" })).toBe(true);
    expect(store.isUnseen(T, null, "codex")).toBe(true);
  });

  it("persists the agent kind of session-less entries", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "finished-unseen.json");
    const store1 = new FinishedUnseenStore({ filePath });
    await store1.load();
    store1.observePane({ terminalId: "tmux:%8", sessionRef: null, status: "working", agentKind: "claude" });
    store1.observePane({ terminalId: "tmux:%8", sessionRef: null, status: "idle", agentKind: "claude" });
    await store1.flush();
    const store2 = new FinishedUnseenStore({ filePath });
    await store2.load();
    expect(store2.isUnseen("tmux:%8", null, "claude")).toBe(true);
    expect(store2.isUnseen("tmux:%8", null, "codex")).toBe(false);
  });
});

describe("FinishedUnseenStore out-of-order observations (#86)", () => {
  it("ignores an older listing (lower state_change_seq, requested earlier) applied after a newer one", () => {
    const store = new FinishedUnseenStore();
    const T = "hc:ooo";
    store.observePane({ terminalId: T, sessionRef: ref1, status: "working", stateChangeSeq: 4, observedAt: 100 });
    // The poll loop sees the turn finish.
    expect(store.observePane({ terminalId: T, sessionRef: ref1, status: "idle", stateChangeSeq: 5, observedAt: 300 })).toBe(true);
    // An overview that listed at t=200 (still `working`) observes afterwards: it must not clear the dot.
    expect(store.observePane({ terminalId: T, sessionRef: ref1, status: "working", stateChangeSeq: 4, observedAt: 200 })).toBe(false);
    expect(store.isUnseen(T, ref1)).toBe(true);
    // The next real turn still works.
    store.observePane({ terminalId: T, sessionRef: ref1, status: "working", stateChangeSeq: 6, observedAt: 400 });
    expect(store.isUnseen(T, ref1)).toBe(false);
  });

  it("applies a lower state_change_seq from a newer listing (the backend's counter restarted)", () => {
    const store = new FinishedUnseenStore();
    const T = "hc:reset";
    store.observePane({ terminalId: T, sessionRef: ref1, status: "idle", stateChangeSeq: 9, observedAt: 100 });
    store.observePane({ terminalId: T, sessionRef: ref1, status: "working", stateChangeSeq: 1, observedAt: 200 });
    expect(store.observePane({ terminalId: T, sessionRef: ref1, status: "idle", stateChangeSeq: 2, observedAt: 300 })).toBe(true);
  });
});

describe("FinishedUnseenStore viewer lease ordering (#86)", () => {
  it("applies a viewer's lease messages in seq order, ignoring ones that arrive late", () => {
    let clock = 8_000_000;
    const store = new FinishedUnseenStore({ now: () => clock });
    const T = "hc:lease";
    store.observePane({ terminalId: T, sessionRef: ref1, status: "working", paseoAgentId: "chat-a" });

    // Release (seq 2) overtakes the acquire before it (seq 1): the late acquire must not revive the lease.
    store.setViewing({ agentId: "chat-a", terminalId: T, viewerId: "v1", viewing: false, seq: 2 });
    store.setViewing({ agentId: "chat-a", terminalId: T, viewerId: "v1", viewing: true, seq: 1 });
    expect(store.isViewing(T, "chat-a")).toBe(false);

    // Acquire (seq 4) overtakes the release before it (seq 3): the late release must not drop the lease.
    store.setViewing({ agentId: "chat-a", terminalId: T, viewerId: "v1", viewing: true, seq: 4 });
    store.setViewing({ agentId: "chat-a", terminalId: T, viewerId: "v1", viewing: false, seq: 3 });
    expect(store.isViewing(T, "chat-a")).toBe(true);
    expect(store.observePane({ terminalId: T, sessionRef: ref1, status: "idle", paseoAgentId: "chat-a" })).toBe(false);

    // Another viewer's counter is independent; messages without seq (older clients) still apply in arrival order.
    store.setViewing({ agentId: "chat-a", terminalId: T, viewerId: "v2", viewing: true, seq: 1 });
    store.setViewing({ agentId: "chat-a", terminalId: T, viewerId: "v1", viewing: false, seq: 5 });
    store.setViewing({ agentId: "chat-a", terminalId: T, viewerId: "v2", viewing: false });
    expect(store.isViewing(T, "chat-a")).toBe(false);

    // A viewer's counter is forgotten once it has been quiet for the retention.
    const internals = store as unknown as { viewerSeqs: Map<string, unknown> };
    expect(internals.viewerSeqs.has("v1")).toBe(true);
    clock += VIEWER_SEQ_RETENTION_MS;
    store.prune([{ terminalId: T, sessionRef: ref1 }], "all");
    expect(internals.viewerSeqs.size).toBe(0);
  });
});

describe("FinishedUnseenStore atomic persistence and safety", () => {
  it("persists entries atomically with 0600 permissions, reloads cleanly, and preserves persisted state on first sight", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "finished-unseen.json");
    const clock = Date.parse("2026-11-12T12:00:00.000Z");

    const store1 = new FinishedUnseenStore({ filePath, now: () => clock });
    await store1.load();
    store1.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "working" });
    store1.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle" });
    await store1.flush();

    const stat = await lstat(filePath);
    expect(stat.isFile()).toBe(true);
    expect(stat.mode & 0o777).toBe(0o600);
    const saved = JSON.parse(await readFile(filePath, "utf8")) as { version: number; entries: unknown[] };
    expect(saved.version).toBe(1);
    expect(saved.entries).toHaveLength(1);

    // Reload into a fresh store instance.
    const store2 = new FinishedUnseenStore({ filePath, now: () => clock });
    await store2.load();
    expect(store2.isUnseen("hc:t1", ref1)).toBe(true);
    // First sight while idle preserves persisted unseen entry.
    expect(store2.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle" })).toBe(false);
    expect(store2.isUnseen("hc:t1", ref1)).toBe(true);

    // First sight while working clears persisted unseen entry and persists the clear.
    store2.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "working" });
    await store2.flush();
    const afterClear = new FinishedUnseenStore({ filePath, now: () => clock });
    await afterClear.load();
    expect(afterClear.isUnseen("hc:t1", ref1)).toBe(false);
  });

  it("skips disk write when state did not change", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "finished-unseen.json");
    const store = new FinishedUnseenStore({ filePath });
    await store.load();
    // No-op observations and clears must not create the file.
    store.observePane({ terminalId: "hc:t1", sessionRef: ref1, status: "idle" });
    store.clearTerminal("hc:t1");
    store.prune([{ terminalId: "hc:t1", sessionRef: ref1 }], "all");
    await store.flush();
    await expect(lstat(filePath)).rejects.toThrow();
  });

  it("caps persisted entries at maxEntries and evicts the oldest", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "finished-unseen.json");
    let clock = Date.parse("2026-11-12T12:00:00.000Z");
    const store = new FinishedUnseenStore({ filePath, now: () => clock, maxEntries: 3 });
    await store.load();
    for (let i = 1; i <= 5; i++) {
      clock += 1000;
      store.markTurnCompleted(`hc:t${i}`, ref1);
    }
    await store.flush();
    expect(store.listEntries().map((e) => e.terminalId)).toEqual(["hc:t3", "hc:t4", "hc:t5"]);

    const reloaded = new FinishedUnseenStore({ filePath, maxEntries: 3 });
    await reloaded.load();
    expect(reloaded.listEntries().map((e) => e.terminalId)).toEqual(["hc:t3", "hc:t4", "hc:t5"]);
  });

  it("handles corrupt JSON and refuses to follow symlinks on read", async () => {
    const dir = await makeTempDir();

    const corruptPath = join(dir, "corrupt.json");
    await writeFile(corruptPath, "{not-valid-json");
    const corruptStore = new FinishedUnseenStore({ filePath: corruptPath });
    await corruptStore.load();
    expect(corruptStore.listEntries()).toEqual([]);

    const secretTarget = join(dir, "secret.json");
    await writeFile(
      secretTarget,
      JSON.stringify({
        version: 1,
        entries: [{ terminalId: "hc:secret", sessionRef: null, finishedAt: "2026-11-12T12:00:00.000Z" }],
      }),
    );
    const linkPath = join(dir, "link.json");
    await symlink(secretTarget, linkPath);
    const linkStore = new FinishedUnseenStore({ filePath: linkPath });
    await linkStore.load();
    expect(linkStore.isUnseen("hc:secret", null)).toBe(false);
    expect(linkStore.listEntries()).toEqual([]);
  });

  it("honors a pre-load clearTerminal() and persists the deletion via flush() even without an explicit load() call", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "finished-unseen.json");
    const writer = new FinishedUnseenStore({ filePath });
    await writer.load();
    writer.markTurnCompleted("hc:t1", ref1);
    writer.markTurnCompleted("hc:t2", ref1);
    await writer.flush();

    const reader = new FinishedUnseenStore({ filePath });
    // Clear before any RPC calls load(); clearTerminal kicks off load() and persists the deletion.
    reader.clearTerminal("hc:t1");
    await reader.flush();
    expect(reader.isUnseen("hc:t1", ref1)).toBe(false);
    expect(reader.isUnseen("hc:t2", ref1)).toBe(true);

    const verify = new FinishedUnseenStore({ filePath });
    await verify.load();
    expect(verify.isUnseen("hc:t1", ref1)).toBe(false);
    expect(verify.isUnseen("hc:t2", ref1)).toBe(true);
  });
});

describe("MuxHarnessSession finishedUnseen wiring", () => {
  const openSessions: MuxHarnessSession[] = [];
  afterEach(() => {
    for (const s of openSessions.splice(0)) s.close();
  });

  const makeAgent = (status: AgentStatus = "idle", overrides: Partial<AgentInfo> = {}): AgentInfo => ({
    terminal_id: "hc:term-1",
    pane_id: "hc:pane-1",
    agent: "fake",
    name: "demo",
    agent_status: status,
    agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: "sess-1" },
    workspace_id: "hc:w1",
    tab_id: "hc:tab1",
    focused: false,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 0,
    completion_seq: null,
    cwd: "/work",
    revision: 0,
    ...overrides,
  });

  const promptMsg = (id: string, text = "hello"): ProviderPrompt => ({
    clientMessageId: id,
    delivery: "auto",
    input: { type: "message", content: [{ type: "text", text }] },
  });

  const baseConfig = {
    cwd: "/work",
    env: { PASEO_AGENT_ID: "paseo-chat-1" },
    mcpServers: {},
    settings: {},
    persist: true,
  };

  function createSessionFixture(options: {
    agent?: AgentInfo;
    finishedUnseen: FinishedUnseenStore;
    launchTerminalId?: string;
  }) {
    const agent = options.agent ?? makeAgent("idle");
    const transcript = new FakeTranscript();
    transcript.set([
      { id: "u0", kind: "user", text: "old" },
      { id: "a0", kind: "assistant", text: "old reply" },
    ]);
    const adapter = makeFakeAdapter(transcript, { turnEvidence: "status" });
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("local-1", bindingOf(agent, adapter), {
      adapter,
      finishedUnseen: options.finishedUnseen,
      listAgents: async () => [structuredClone(agent)],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: agent.pane_id,
              foreground_process_group_id: 100,
              tty: "/dev/pts/fake",
              foreground_processes: [{ pid: 100, name: "fake" }],
            },
          };
        }
        return { type: "agent_prompted", agent };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
      ...(options.launchTerminalId
        ? {
            launch: async () => ({
              terminalId: options.launchTerminalId!,
              paneId: "hc:pane-1",
              tabId: "hc:tab1",
              workspaceId: "hc:w1",
              createdWorkspace: false,
              agentName: "demo",
              sessionRef: { kind: "id" as const, value: "sess-1" },
              cwd: "/work",
            }),
          }
        : {}),
    });
    openSessions.push(session);
    return { session, agent, transcript, events };
  }

  it("persisted open does NOT clear unseen, while bind, create, and prompt DO clear unseen", async () => {
    const store = new FinishedUnseenStore();
    const sessionRef: AgentSessionRef = { kind: "id", value: "sess-1" };

    // 1. Persisted open (reconnect/reload) must NOT clear an already-unseen pane.
    store.markTurnCompleted("hc:term-1", sessionRef);
    const reopened = createSessionFixture({ finishedUnseen: store });
    await reopened.session.open(baseConfig, "skip");
    expect(store.isUnseen("hc:term-1", sessionRef)).toBe(true);

    // 2. prompt() clears unseen for the bound terminal.
    await reopened.session.prompt(promptMsg("m1"));
    expect(store.isUnseen("hc:term-1", sessionRef)).toBe(false);

    // 3. bind() clears unseen for the bound terminal.
    store.markTurnCompleted("hc:term-1", sessionRef);
    const bound = createSessionFixture({ finishedUnseen: store });
    await bound.session.bind(baseConfig);
    expect(store.isUnseen("hc:term-1", sessionRef)).toBe(false);

    // 4. create() clears unseen for the launched terminal.
    store.markTurnCompleted("hc:term-1", sessionRef);
    const created = createSessionFixture({ finishedUnseen: store, launchTerminalId: "hc:term-1" });
    await created.session.create(baseConfig, "skip");
    expect(store.isUnseen("hc:term-1", sessionRef)).toBe(false);
  });

  it("marks unseen on live turn completed, clears on turn started, and suppresses while viewer lease is active for paseoAgentId", async () => {
    const store = new FinishedUnseenStore();
    const sessionRef: AgentSessionRef = { kind: "id", value: "sess-1" };
    const { session, agent, events } = createSessionFixture({ finishedUnseen: store });
    await session.open(baseConfig, "skip");
    await session.live.reconcile();

    // Background turn starts (external terminal activity) -> clears any prior unseen.
    store.markTurnCompleted("hc:term-1", sessionRef);
    agent.agent_status = "working";
    agent.state_change_seq = 1;
    await session.live.reconcile();
    expect(events.some((e) => e.type === "session.turn" && e.state === "started")).toBe(true);
    expect(store.isUnseen("hc:term-1", sessionRef)).toBe(false);

    // Background turn completes while nobody is viewing -> marks unseen.
    agent.agent_status = "idle";
    agent.state_change_seq = 2;
    agent.completion_seq = 1;
    await session.live.reconcile();
    expect(events.some((e) => e.type === "session.turn" && e.state === "completed")).toBe(true);
    expect(store.isUnseen("hc:term-1", sessionRef)).toBe(true);

    // Viewer opens the chat (keyed by paseoAgentId only) -> clears unseen and suppresses next completion.
    store.setViewing({ agentId: "paseo-chat-1", viewerId: "desktop", viewing: true });
    expect(store.isUnseen("hc:term-1", sessionRef)).toBe(false);

    agent.agent_status = "working";
    agent.state_change_seq = 3;
    await session.live.reconcile();
    agent.agent_status = "idle";
    agent.state_change_seq = 4;
    agent.completion_seq = 2;
    await session.live.reconcile();
    expect(store.isUnseen("hc:term-1", sessionRef)).toBe(false);
  });
});
