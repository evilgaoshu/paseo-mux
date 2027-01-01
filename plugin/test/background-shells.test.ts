import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { WAITING_FOOTER_READ_MS } from "../server/background-shells.js";
import { STALE_WORKING_EXPIRE_MS } from "../server/busy-verdict.js";
import { RECONCILE_FALLBACK_INTERVAL_MS } from "../server/reconnect-backoff.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { parseClaudeBackgroundShellCount, parseClaudeBackgroundTaskCount } from "../server/harness/claude/background-shells.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { classifyHcStatusState, type HcStatus, mapHcStatusState } from "../server/herdr-core/parse.js";
import type { AgentMetadataPatch, PaseoSessionApi } from "../server/host.js";
import { classifyRexProgramStatus, mapRexProgramStatus, parseProgramStatusPayload } from "../server/rex/parse-inspect.js";
import { buildMuxAgentMetadata } from "../server/session-types.js";
import { MuxHarnessSession } from "../server/session.js";
import { classifyTmuxScreenStatus } from "../server/tmux/detect.js";
import { MUX_METADATA_KEY, muxAgentMetadataSchema, type MuxAgentMetadata } from "../shared/contracts.js";
import { backgroundText, parseBackgroundCount, withBackgroundWork } from "../client/background-shells.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const FIXTURES_ROOT = fileURLToPath(new URL("./fixtures/tui", import.meta.url));
const fixture = (name: string): string => readFileSync(join(FIXTURES_ROOT, "claude", `${name}.screen.txt`), "utf8");

describe("parseClaudeBackgroundShellCount on real Claude Code 2.1.353 screens", () => {
  it("reads the count from the composer footer, in every permission mode", () => {
    expect(parseClaudeBackgroundShellCount(fixture("background-shell-one"))).toBe(1);
    expect(parseClaudeBackgroundShellCount(fixture("background-shell-two"))).toBe(2);
    expect(parseClaudeBackgroundShellCount(fixture("background-shell-accept-edits"))).toBe(1);
  });

  it("reads the count when an unsent draft shortens the footer to `mode · N shell`", () => {
    expect(parseClaudeBackgroundShellCount(fixture("background-shell-draft"))).toBe(1);
  });

  it("reads the count when the footer is cut off with an ellipsis after the shell segment", () => {
    expect(parseClaudeBackgroundShellCount(fixture("background-shell-two-narrow"))).toBe(2);
  });

  it("reads the count below a custom status line of one or several rows", () => {
    expect(parseClaudeBackgroundShellCount(fixture("background-shell-statusline"))).toBe(1);
    expect(parseClaudeBackgroundShellCount(fixture("background-shell-statusline-rows"))).toBe(2);
    // Status line text is never taken for the count, and without the mode line the count is unknown.
    const lookalike = fixture("background-shell-statusline").replace("project main", "x · 7 shells");
    expect(lookalike).toContain("x · 7 shells");
    expect(parseClaudeBackgroundShellCount(lookalike)).toBe(1);
    expect(parseClaudeBackgroundShellCount(lookalike.replace(/^.*manual mode on.*$/m, ""))).toBeNull();
  });

  it("tmux keeps a composer with a multi-row status line idle when only the status line redraws", () => {
    for (const name of ["background-shell-statusline", "background-shell-statusline-rows"]) {
      expect(classifyTmuxScreenStatus("claude", fixture(name), { changedSinceLastSample: true }), name)
        .toEqual({ status: "idle", rule: "idle_prompt" });
    }
  });

  it("reports 0 only for a recognised footer without a shell segment", () => {
    expect(parseClaudeBackgroundShellCount(fixture("background-shell-gone"))).toBe(0);
    expect(parseClaudeBackgroundShellCount(fixture("idle"))).toBe(0);
    expect(parseClaudeBackgroundShellCount(fixture("input-placeholder"))).toBe(0);
  });

  it("is null (unknown, not 0) when the composer footer is not recognised", () => {
    for (const name of [
      "trust-prompt",
      "approval-bash",
      "approval-write",
      "question-single-select",
      "question-multi-select",
      "slash-config-collapsed-80x24",
    ]) {
      expect(parseClaudeBackgroundShellCount(fixture(name)), name).toBeNull();
    }
    expect(parseClaudeBackgroundShellCount("")).toBeNull();
    expect(parseClaudeBackgroundShellCount("$ npm run dev\nlistening on :3000\n")).toBeNull();
  });

  it("is null for a composer whose footer names no mode or shortcuts hint (e.g. a working or dialog footer)", () => {
    const working = fixture("idle").replace(/⏸ manual mode on · \? for shortcuts · ← for agents/, "esc to interrupt · 1 shell");
    expect(working).not.toBe(fixture("idle"));
    expect(parseClaudeBackgroundShellCount(working)).toBeNull();
  });

  it("is null when the footer was cut off before a shell segment could be seen", () => {
    const cut = fixture("background-shell-two").replace(/ · 2 shells · ← for agents · ↓ to manage/, " · ← for…");
    expect(cut).not.toBe(fixture("background-shell-two"));
    expect(parseClaudeBackgroundShellCount(cut)).toBeNull();
  });

  it("is null when the footer is ambiguous (two shell segments)", () => {
    const doubled = fixture("background-shell-one").replace("manual mode on · 1 shell", "manual mode on · 1 shell · 2 shells");
    expect(doubled).toContain("manual mode on · 1 shell · 2 shells");
    expect(parseClaudeBackgroundShellCount(doubled)).toBeNull();
  });

  it("ignores ANSI styling and trailing right-aligned indicators on the footer line", () => {
    const styled = fixture("background-shell-two").replace(
      /(⏸ manual mode on · 2 shells · ← for agents · ↓ to manage)/,
      "\u001b[38;5;246m$1\u001b[39m                          ◐ medium · /effort",
    );
    expect(parseClaudeBackgroundShellCount(styled)).toBe(2);
  });

  it("does not take text outside the footer for a shell segment", () => {
    const transcriptMention = `● 3 shells · 2 shells\n${fixture("idle")}`;
    expect(parseClaudeBackgroundShellCount(transcriptMention)).toBe(0);
  });
});

describe("a footer that names only a total of mixed tasks (#709), on real Claude Code 2.1.358 screens", () => {
  it("reads the total, and leaves the number of shells unknown", () => {
    expect(parseClaudeBackgroundTaskCount(fixture("background-tasks-mixed"))).toBe(2);
    expect(parseClaudeBackgroundShellCount(fixture("background-tasks-mixed"))).toBeNull();
  });

  it("has nothing to count for an agent that runs alone: Claude's footer does not name it", () => {
    expect(parseClaudeBackgroundTaskCount(fixture("background-agent-only"))).toBe(0);
    expect(parseClaudeBackgroundShellCount(fixture("background-agent-only"))).toBe(0);
  });

  it("counts monitors, alone or beside shells", () => {
    expect(parseClaudeBackgroundTaskCount(fixture("background-monitor-one"))).toBe(1);
    expect(parseClaudeBackgroundTaskCount(fixture("background-shell-monitor"))).toBe(2);
    for (const name of ["background-monitor-one", "background-shell-monitor"]) {
      expect(parseClaudeBackgroundShellCount(fixture(name)), name).toBeNull();
      expect(classifyTmuxScreenStatus("claude", fixture(name), { changedSinceLastSample: true }).status, name).toBe("idle");
    }
  });

  it("is 0 beside a plain shell count and unknown on an unrecognised or cut-off footer", () => {
    expect(parseClaudeBackgroundTaskCount(fixture("background-shell-two"))).toBe(0);
    expect(parseClaudeBackgroundTaskCount(fixture("approval-bash"))).toBeNull();
    const cut = fixture("background-tasks-mixed").replace("2 background tasks", "2 background ta…");
    expect(parseClaudeBackgroundTaskCount(cut)).toBeNull();
    expect(parseClaudeBackgroundShellCount(cut)).toBeNull();
  });
});

describe("herdr-core and Rex `working` reports that only mean background shells or monitors", () => {
  it.each([
    ["herdr-core", classifyHcStatusState],
    ["rex", classifyRexProgramStatus],
  ])("%s: idle only for the exact message", (_name, classify) => {
    for (const msg of [
      "1 shell still running", "2 shells still running", " 12 shells still running\n",
      "1 monitor still running", "2 monitors still running", "1 shell, 1 monitor still running",
    ]) {
      expect(classify({ state: "working", msg }), msg).toEqual({ status: "idle", rule: "osc_working_background_only" });
    }
    for (const msg of [
      undefined, "", "Running sleep 300", "Running echo 1 shell still running", "1 shell still running tests",
      "0 shells still running", "1 shells still running", "shell still running", "1 shell", "1 agent still running",
      "1 monitors still running", "1 shell, 1 agent still running", "testing monitor",
      "1 shell still running\nThinking",
    ]) {
      expect(classify({ state: "working", msg }), String(msg)).toEqual({ status: "working", rule: "osc_working" });
    }
    expect(classify({ state: "blocked", msg: "1 shell still running" }).status).toBe("blocked");
    expect(classify({ state: "done", msg: "1 shell still running" }).status).toBe("done");
  });

  it("rex: reads the agent's own record, not the one per background command", () => {
    // `block call … program_status` of Rex 1.0.1 with Claude Code 2.1.353 (owner and timestamps left out).
    const command = { id: "bumjge93t", state: "working", app: "claude-code", effective_app: "claude-code", title: "test command" };
    const status = (own: object, other: object = command) => mapRexProgramStatus(parseProgramStatusPayload([other, own]));
    expect(status({ state: "working", app: "claude-code", msg: "1 shell still running" })).toBe("idle");
    // After the next turn Claude reports a plain `done` while the command goes on.
    expect(status({ state: "done", app: "claude-code" })).toBe("done");
    expect(status({ state: "working", app: "claude-code" })).toBe("working");
    expect(status({ state: "done", app: "claude-code" }, { ...command, state: "blocked" })).toBe("blocked");
  });
});

describe("client helpers", () => {
  it("appends the count to the Terminal label only when at least one shell runs", () => {
    expect(withBackgroundWork("Terminal", { backgroundShellCount: 1 })).toBe("Terminal · 1 shell");
    expect(withBackgroundWork("Terminal", { backgroundShellCount: 2 })).toBe("Terminal · 2 shells");
    expect(withBackgroundWork("Terminal", { backgroundShellCount: 0 })).toBe("Terminal");
    expect(withBackgroundWork("Terminal", { backgroundShellCount: null })).toBe("Terminal");
    expect(withBackgroundWork("Terminal", { backgroundShellCount: null, backgroundTaskCount: 4 })).toBe("Terminal · 4 background tasks");
    expect(backgroundText({ backgroundTaskCount: 1 })).toBe("1 background task");
    expect(backgroundText({})).toBeNull();
  });

  it("parses the mirrored metadata value as a non-negative integer, otherwise null", () => {
    expect(parseBackgroundCount(2)).toBe(2);
    expect(parseBackgroundCount(0)).toBe(0);
    for (const bad of [undefined, null, -1, 1.5, "2", Number.NaN, {}]) expect(parseBackgroundCount(bad)).toBeNull();
  });
});

describe("metadata contract", () => {
  const binding = { harness: "claude", terminalId: "tmux:%1", sessionRef: null };
  it("keeps null as null and omits the key when the adapter cannot tell", () => {
    expect(buildMuxAgentMetadata(binding, null, "active", { backgroundShellCount: null })).toMatchObject({ backgroundShellCount: null });
    expect(buildMuxAgentMetadata(binding, null, "active", { backgroundShellCount: 0 })).toMatchObject({ backgroundShellCount: 0 });
    expect(buildMuxAgentMetadata(binding, null, "active")).not.toHaveProperty("backgroundShellCount");
    const parsed = muxAgentMetadataSchema.safeParse(buildMuxAgentMetadata(binding, null, "active", { backgroundShellCount: 2 }));
    expect(parsed.success && parsed.data.backgroundShellCount).toBe(2);
    expect(muxAgentMetadataSchema.safeParse({ ...buildMuxAgentMetadata(binding, null, "active"), backgroundShellCount: -1 }).success).toBe(false);
  });
});

const caps = (over: Partial<BackendCapabilities> = {}): BackendCapabilities => ({
  closePane: true,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: true,
  ansiScreenRead: false,
  nativeInterrupt: true,
  liveSessionRef: true,
  requireRecognisedInputBox: false,
  ...over,
});

const sessions: MuxHarnessSession[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) s.close();
  vi.useRealTimers();
});

async function rig(opts: { adapter: HarnessAdapter; kind: string; screen: string; capabilities?: Partial<BackendCapabilities> }) {
  const transcript = new FakeTranscript();
  transcript.set([{ id: "u0", kind: "user", text: "init" }, { id: "a0", kind: "assistant", text: "ready" }]);
  const fake = makeFakeAdapter(transcript);
  let report: HcStatus = { state: "idle" };
  let clockSkew = 0;
  const events: ProviderEvent[] = [];
  const submitted: string[] = [];
  const adapter: HarnessAdapter = {
    ...opts.adapter,
    submitPrompt: async (_target, text) => {
      submitted.push(text);
      return { type: "accepted" };
    },
    resolveTranscript: async () => ({ path: "/tmp/bg-shells.jsonl", nativeSessionKey: transcript.nativeSessionKey }),
    openTranscript: fake.openTranscript,
    inspectInput: async ({ pid }) => ({ pid, instanceId: `${pid}@start-1` }),
    isOccupant: (proc) => proc.foreground_processes.some((p) => p.name === opts.kind),
  };
  let screen: string | Error = opts.screen;
  const reads: unknown[] = [];
  const makeAgent = (): AgentInfo => ({
    terminal_id: "hc:t1", pane_id: "hc:t1", agent: opts.kind, name: `${opts.kind}-1`, cwd: "/work", foreground_cwd: "/work",
    title: null, terminal_title: null, terminal_title_stripped: null, display_agent: opts.kind, agent_status: mapHcStatusState(report),
    screen_detection_skipped: false, state_labels: {}, tokens: {},
    agent_session: { source: `herdr:${opts.kind}`, agent: opts.kind, kind: "id", value: "sess-bg-1" },
    workspace_id: "hc:ws:1", tab_id: "hc:tab:1", focused: true, launch_pending: false, interactive_ready: true,
    state_change_seq: 1, completion_seq: 0, revision: 1,
  });
  const writes: MuxAgentMetadata[] = [];
  const paseo: PaseoSessionApi = {
    agents: {
      ref: () => ({
        respondToPermission: async () => {},
        setMetadata: async (patch: AgentMetadataPatch) => {
          const mux = patch[MUX_METADATA_KEY] as MuxAgentMetadata | undefined;
          if (mux) writes.push(mux);
        },
      }),
    },
  };
  const onOverlayChange = vi.fn();
  const request = mockBackendRequest(async (method) => {
    if (method === "pane.process_info") {
      return {
        type: "pane_process_info",
        process_info: {
          pane_id: "hc:t1", foreground_process_group_id: 4242, tty: "/dev/pts/1",
          foreground_processes: [{ pid: 4242, name: opts.kind, argv: [opts.kind] }],
        },
      };
    }
    if (method === "pane.process_identity") {
      return { type: "pane_process_identity", supported: true, remote: false, host: null, pid: 4242, instanceId: "4242@start-1", tty: "/dev/pts/1" };
    }
    if (method === "pane.read") {
      reads.push(method);
      if (screen instanceof Error) throw screen;
      return { type: "pane_read", read: { pane_id: "hc:t1", text: screen } };
    }
    if (method === "agent.get") return { type: "agent_info", agent: makeAgent() };
    throw new Error(`unexpected backend method: ${method}`);
  });
  const session = new MuxHarnessSession("s-bg-shells", bindingOf(makeAgent(), adapter), {
    adapter,
    capabilities: () => caps(opts.capabilities),
    listAgents: async () => [makeAgent()],
    request,
    subscribe: async (_subs, subOpts) => {
      let closed = Boolean(subOpts?.signal?.aborted);
      let wake: (() => void) | null = null;
      subOpts?.signal?.addEventListener("abort", () => { closed = true; wake?.(); }, { once: true });
      return {
        async *[Symbol.asyncIterator]() {
          while (!closed) await new Promise<void>((resolve) => { wake = resolve; });
        },
        close: () => { closed = true; wake?.(); },
      };
    },
    emit: (event) => events.push(event),
    now: () => Date.now() + clockSkew,
    getPaseo: () => paseo,
    onOverlayChange,
    readProcessInstanceId: async (pid) => `${pid}@start-1`,
  });
  sessions.push(session);
  const config: ProviderSessionConfig = { cwd: "/work", env: { PASEO_AGENT_ID: "agent-bg-1" }, mcpServers: {}, settings: {}, persist: true };
  await session.open(config, "skip");
  await session.live.reconcile();
  await vi.waitFor(() => expect(writes.length).toBeGreaterThanOrEqual(1));
  return {
    session, writes, reads, onOverlayChange, transcript, events, submitted,
    setReport: (next: HcStatus) => { report = next; },
    skipTime: (ms: number) => { clockSkew += ms; },
    setScreen: (next: string | Error) => { screen = next; },
    lastWrite: () => writes.at(-1),
  };
}

describe.each([
  ["tmux/Rex-style backend (marker-only passive read)", false],
  ["herdr-core-style backend (recognised-input-box read)", true],
])("session background shell count on a %s", (_name, requireRecognisedInputBox) => {
  const options = (screen: string) => ({
    adapter: claudeAdapter, kind: "claude", screen, capabilities: { requireRecognisedInputBox },
  });

  it("follows the live footer from the screen read the idle reconcile already does", async () => {
    const r = await rig(options(fixture("idle")));
    expect(r.session.state.backgroundShellCount).toBe(0);
    expect(r.lastWrite()?.backgroundShellCount).toBe(0);

    r.onOverlayChange.mockClear();
    r.setScreen(fixture("background-shell-two"));
    const readsBefore = r.reads.length;
    await r.session.live.reconcile();
    // One screen read per idle reconcile, same as before: the count adds no backend request.
    expect(r.reads.length - readsBefore).toBe(1);
    expect(r.session.state.backgroundShellCount).toBe(2);
    await vi.waitFor(() => expect(r.lastWrite()?.backgroundShellCount).toBe(2));
    expect(r.onOverlayChange).toHaveBeenCalled();

    r.setScreen(fixture("background-shell-one"));
    await r.session.live.reconcile();
    expect(r.session.state.backgroundShellCount).toBe(1);

    r.setScreen(fixture("background-shell-gone"));
    await r.session.live.reconcile();
    expect(r.session.state.backgroundShellCount).toBe(0);
    await vi.waitFor(() => expect(r.lastWrite()?.backgroundShellCount).toBe(0));
  });

  it("goes unknown (null, never 0) when the screen cannot be read or its footer is not recognised", async () => {
    const r = await rig(options(fixture("background-shell-one")));
    expect(r.session.state.backgroundShellCount).toBe(1);

    r.setScreen(new Error("pane read failed"));
    await r.session.live.reconcile();
    expect(r.session.state.backgroundShellCount).toBeNull();
    await vi.waitFor(() => expect(r.lastWrite()).toHaveProperty("backgroundShellCount", null));

    r.setScreen(fixture("background-shell-two"));
    await r.session.live.reconcile();
    expect(r.session.state.backgroundShellCount).toBe(2);

    r.setScreen(fixture("approval-bash"));
    await r.session.live.reconcile();
    expect(r.session.state.backgroundShellCount).toBeNull();
  });
});

describe("a turn that leaves a background shell running", () => {
  it("ends once, starts no new turn, mirrors the count, and the next message goes through", async () => {
    const r = await rig({
      adapter: claudeAdapter, kind: "claude", screen: fixture("idle"), capabilities: { requireRecognisedInputBox: true },
    });
    const turns = () => r.events.flatMap((e) => (e.type === "session.turn" ? [e.state] : []));

    r.setReport({ state: "working", msg: "Running sleep 900" });
    r.transcript.append({ id: "u1", kind: "user", text: "start it" });
    await r.session.live.reconcile();
    expect(turns()).toEqual(["started"]);

    r.transcript.append({ id: "a1", kind: "assistant", text: "started", end: "completed" });
    r.setReport({ state: "working", msg: "1 shell still running" });
    r.setScreen(fixture("background-shell-statusline"));
    await r.session.live.reconcile();
    expect(turns()).toEqual(["started", "completed"]);

    // Past the time for which a leftover `working` after a turn is ignored.
    for (let i = 0; i < 3; i++) {
      r.skipTime(STALE_WORKING_EXPIRE_MS + 1);
      await r.session.live.reconcile();
    }
    expect(turns()).toEqual(["started", "completed"]);
    expect(r.session.state.tracker.activeTurn).toBeNull();
    await vi.waitFor(() => expect(r.lastWrite()?.backgroundShellCount).toBe(1));

    await r.session.prompt({ clientMessageId: "m-1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "next" }] } });
    expect(r.submitted).toEqual(["next"]);
  });
});

/** A chat whose turn runs while the backend says `working`; append its turn end to start the waiting. */
const waiting = async () => {
  const r = await rig({
    adapter: claudeAdapter, kind: "claude", screen: fixture("idle"), capabilities: { requireRecognisedInputBox: true },
  });
  r.setReport({ state: "working" });
  r.transcript.append({ id: "u1", kind: "user", text: "start both" });
  await r.session.live.reconcile();
  return r;
};

describe("waiting for a background agent after the turn (#709)", () => {
  it("reads the footer though the backend still says working, at most every WAITING_FOOTER_READ_MS", async () => {
    const r = await waiting();
    r.setScreen(fixture("background-tasks-mixed"));
    const during = r.reads.length;
    r.skipTime(WAITING_FOOTER_READ_MS + 1);
    await r.session.live.reconcile();
    // The turn is still running: no read.
    expect(r.reads.length).toBe(during);

    r.transcript.append({ id: "a1", kind: "assistant", text: "started", end: "completed" });
    for (let i = 0; i < 3; i++) await r.session.live.reconcile();
    expect(r.reads.length).toBe(during + 1);
    expect(r.session.state).toMatchObject({ status: "working", backgroundShellCount: null, backgroundTaskCount: 2 });
    await vi.waitFor(() => expect(r.lastWrite()).toMatchObject({ backgroundShellCount: null, backgroundTaskCount: 2 }));

    r.setScreen(fixture("background-agent-only"));
    r.skipTime(WAITING_FOOTER_READ_MS + 1);
    await r.session.live.reconcile();
    expect(r.reads.length).toBe(during + 2);
    expect(r.session.state).toMatchObject({ backgroundShellCount: 0, backgroundTaskCount: 0 });
  });

  it("also reads it after a turn started from Paseo, but not before that turn has ended", async () => {
    const r = await rig({
      adapter: claudeAdapter, kind: "claude", screen: fixture("idle"), capabilities: { requireRecognisedInputBox: true },
    });
    await r.session.prompt({ clientMessageId: "m-1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "start both" }] } });
    // The delivery's own follow-up check still sees an idle agent.
    await r.session.live.reconcile();
    r.setReport({ state: "working" });
    r.setScreen(fixture("background-tasks-mixed"));
    const before = r.reads.length;
    await r.session.live.reconcile();
    expect(r.session.state.pending).not.toBeNull();
    expect(r.reads.length).toBe(before);

    r.transcript.append({ id: "u1", kind: "user", text: "start both" });
    r.transcript.append({ id: "a1", kind: "assistant", text: "started", end: "completed" });
    await r.session.live.reconcile();
    expect(r.session.state).toMatchObject({ status: "working", backgroundTaskCount: 2 });
  });

  it("goes unknown when that read fails, and does not disconnect the chat", async () => {
    const r = await waiting();
    r.transcript.append({ id: "a1", kind: "assistant", text: "started", end: "completed" });
    r.setScreen(fixture("background-tasks-mixed"));
    await r.session.live.reconcile();
    expect(r.session.state.backgroundTaskCount).toBe(2);
    r.setScreen(new Error("pane read failed"));
    r.skipTime(WAITING_FOOTER_READ_MS + 1);
    await r.session.live.reconcile();
    expect(r.session.state).toMatchObject({ connected: true, backgroundShellCount: null, backgroundTaskCount: null });
  });
});

describe("a footer read that came before Claude redrew it (#657)", () => {
  /** The turn has ended and the footer was read once, still showing what it did before. */
  const readTooEarly = async () => {
    vi.useFakeTimers();
    const r = await waiting();
    r.setScreen(fixture("background-agent-only"));
    r.transcript.append({ id: "a1", kind: "assistant", text: "started", end: "completed" });
    const before = r.reads.length;
    const timeouts = vi.spyOn(globalThis, "setTimeout");
    await r.session.live.reconcile();
    expect(r.reads.length - before).toBe(1);
    expect(r.session.state.backgroundTaskCount).toBe(0);
    const scheduled = timeouts.mock.results.filter((_result, i) => timeouts.mock.calls[i]?.[1] === WAITING_FOOTER_READ_MS);
    timeouts.mockRestore();
    return { ...r, scheduled: scheduled.map((result) => result.value) };
  };

  it("reads once more when the window expires, though no event follows the first read", async () => {
    const r = await readTooEarly();
    const before = r.reads.length;
    r.setScreen(fixture("background-tasks-mixed"));
    await vi.advanceTimersByTimeAsync(WAITING_FOOTER_READ_MS - 1);
    expect(r.reads.length).toBe(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.reads.length).toBe(before + 1);
    expect(r.session.state).toMatchObject({ status: "working", backgroundTaskCount: 2 });
  });

  it("reads once when the window expires instead of a reconcile it skipped, and piles no timers up", async () => {
    const r = await readTooEarly();
    // Past the read that follows every turn end and past its window: from here only a skipped read asks for another.
    await vi.advanceTimersByTimeAsync(2 * WAITING_FOOTER_READ_MS + 1_000);
    const before = r.reads.length;
    await r.session.live.reconcile();
    expect(r.reads.length).toBe(before + 1);
    expect(r.session.state.backgroundTaskCount).toBe(0);
    const timers = vi.getTimerCount();

    r.setScreen(fixture("background-tasks-mixed"));
    await vi.advanceTimersByTimeAsync(1_000);
    for (let i = 0; i < 5; i++) await r.session.live.reconcile();
    expect(r.reads.length).toBe(before + 1);
    expect(vi.getTimerCount()).toBe(timers + 1);

    await vi.advanceTimersByTimeAsync(WAITING_FOOTER_READ_MS - 1_000);
    expect(r.reads.length).toBe(before + 2);
    expect(r.session.state.backgroundTaskCount).toBe(2);
    expect(vi.getTimerCount()).toBe(timers);
  });

  it("does not turn into a poll: without events only the fallback reconcile reads on", async () => {
    const r = await readTooEarly();
    await vi.advanceTimersByTimeAsync(RECONCILE_FALLBACK_INTERVAL_MS);
    const before = r.reads.length;
    await vi.advanceTimersByTimeAsync(10 * RECONCILE_FALLBACK_INTERVAL_MS);
    expect(r.reads.length - before).toBe(10);
  });

  it("keeps the count when that extra read fails", async () => {
    const r = await readTooEarly();
    r.setScreen(new Error("pane read failed"));
    const before = r.reads.length;
    await vi.advanceTimersByTimeAsync(WAITING_FOOTER_READ_MS);
    expect(r.reads.length).toBe(before + 1);
    expect(r.session.state).toMatchObject({ connected: true, backgroundShellCount: 0, backgroundTaskCount: 0 });
  });

  it.each([
    ["the chat closes", (r: Awaited<ReturnType<typeof readTooEarly>>) => r.session.close()],
    ["the chat is frozen", (r: Awaited<ReturnType<typeof readTooEarly>>) => r.session.freeze("Gone", "gone")],
    ["the chat is rebound", (r: Awaited<ReturnType<typeof readTooEarly>>) => r.session.rebindSessionRef(null)],
    ["the turn ends", async (r: Awaited<ReturnType<typeof readTooEarly>>) => {
      r.setReport({ state: "idle" });
      await r.session.live.reconcile();
      expect(r.session.state.tracker.activeTurn).toBeNull();
    }],
  ])("drops the scheduled read when %s", async (_name, end) => {
    const r = await readTooEarly();
    expect(r.scheduled).toHaveLength(1);
    const reconcile = vi.spyOn(r.session.live, "reconcile");
    const cleared = vi.spyOn(globalThis, "clearTimeout");
    await end(r);
    expect(cleared).toHaveBeenCalledWith(r.scheduled[0]);
    reconcile.mockClear();
    const before = r.reads.length;
    await vi.advanceTimersByTimeAsync(WAITING_FOOTER_READ_MS);
    expect(reconcile).not.toHaveBeenCalled();
    expect(r.reads.length).toBe(before);
  });

  it("drops the scheduled read when the chat is no longer waiting as it comes due", async () => {
    const r = await readTooEarly();
    // The next turn has started, and nothing has read it yet.
    r.session.state.snapshot = { ...r.session.state.snapshot!, turnState: "working" };
    const reconcile = vi.spyOn(r.session.live, "reconcile");
    await vi.advanceTimersByTimeAsync(WAITING_FOOTER_READ_MS);
    expect(reconcile).not.toHaveBeenCalled();
  });
});

describe("session background shell count for adapters that cannot read it", () => {
  it("stays null and is not mirrored for an adapter without parseBackgroundShellCount", async () => {
    const r = await rig({ adapter: codexAdapter, kind: "codex", screen: fixture("background-shell-one") });
    await r.session.live.reconcile();
    expect(r.session.state.backgroundShellCount).toBeNull();
    for (const write of r.writes) expect(write).not.toHaveProperty("backgroundShellCount");
  });

  it("does not exist on the fake adapter either, so the core never invents a count", async () => {
    const r = await rig({ adapter: makeFakeAdapter(new FakeTranscript()), kind: FAKE_HARNESS_ID, screen: "plain screen" });
    expect(r.session.state.backgroundShellCount).toBeNull();
    expect(r.lastWrite()).not.toHaveProperty("backgroundShellCount");
  });
});
