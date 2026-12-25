import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { ProviderEventSchema, type ProviderEvent } from "@getpaseo/plugin/server/provider";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import { hashGuardedScreen, isGuardedScreenHashMode } from "../server/backend/guarded-write.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { ModelCache, configureCapabilitiesOf } from "../server/config.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { createClaudeConfigureSupport } from "../server/harness/claude/configure.js";
import { buildClaudeCatalog } from "../server/harness/claude/models.js";
import { planInPaneResetConfig } from "../server/reset-config.js";
import { resolveStage1TuiSlashConfigure, syncAfterStage1Reset } from "../server/reset-post-configure.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/tui/claude/${name}.screen.txt`, import.meta.url), "utf8");
const PICKER = fixture("model-picker-session");
const SWITCHED = fixture("model-switched-session");
const CONFIRM = fixture("model-switch-confirm");
const IDLE = SWITCHED.replace(/^❯\s\/model\s*\n.*Set model to .*$/m, "\n");
const PID = 4242;

const CAPS: BackendCapabilities = {
  closePane: true, processIdentity: { local: true, remote: false }, guardedWrite: "best-effort", terminalAttach: true,
  ansiScreenRead: true, requireRecognisedInputBox: false, nativeInterrupt: false,
};

/** The captured picker with its cursor on another row. */
const pickerAt = (row: number): string =>
  PICKER.replace("  ❯ 4.", "    4.").replace(new RegExp(`^ {4}${row + 1}\\.`, "m"), `  ❯ ${row + 1}.`);

const sessions: MuxHarnessSession[] = [];
afterEach(() => { for (const session of sessions.splice(0)) session.close(); });

interface RigOptions {
  /** What `s` leads to. */
  onSelect?: (row: number) => string;
  /** Replace the picker as Claude draws it. */
  picker?: (row: number) => string;
  /** Called with each key before it is applied; may change the pane. */
  onKey?: (key: string, rig: { setPid(pid: number): void; setScreen(screen: string): void }) => void;
  caps?: BackendCapabilities;
  /** Start time of the live process; the session was bound at 100. */
  liveStart?: number;
  /** How many reads the startup logo keeps moving for. */
  movingReads?: number;
}

async function createRig(options: RigOptions = {}) {
  const agent = {
    terminal_id: "tmux:%1", pane_id: "tmux:%1", agent: "claude", name: "claude-demo", agent_status: "idle", agent_session: null,
    workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0", focused: true, screen_detection_skipped: false, state_labels: {}, tokens: {},
    launch_pending: false, interactive_ready: true, state_change_seq: 0, completion_seq: null, cwd: "/work", revision: 0,
  } as unknown as AgentInfo;
  let pid = PID;
  let screen = IDLE;
  let cursor = 3;
  const draw = options.picker ?? pickerAt;
  const keys: string[] = [];
  const typed: string[] = [];
  let reads = 0;
  let readsBeforeTyping = 0;
  const events: ProviderEvent[] = [];
  const control = { setPid: (next: number) => { pid = next; }, setScreen: (next: string) => { screen = next; } };
  const press = (key: string) => {
    if (key === "enter") { cursor = 3; screen = draw(cursor); }
    else if (key === "up" || key === "down") { cursor += key === "up" ? -1 : 1; screen = draw(cursor); }
    else if (key === "s") screen = (options.onSelect ?? (() => SWITCHED))(cursor);
    else if (key === "esc") screen = IDLE;
  };
  const adapter = {
    ...claudeAdapter,
    ...createClaudeConfigureSupport(claudeAdapter.submitPrompt, { readProcessInstanceId: async () => `${pid}@${options.liveStart ?? 100}` }),
    resolveTranscript: async () => null,
    inspectInput: async () => ({ pid: PID, instanceId: `${PID}@100` }),
  };
  const cache = new ModelCache({ canLaunch: true });
  cache.update(buildClaudeCatalog({ configuredModel: "sonnet" }));
  const session = new MuxHarnessSession("claude-test", bindingOf(agent, adapter), {
    adapter, modelCache: cache, capabilities: () => options.caps ?? CAPS,
    promptSettleMs: 0, configureTimeoutMs: 150, configurePollMs: 10,
    listAgents: async () => [agent],
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => events.push(ProviderEventSchema.parse(event)),
    request: mockBackendRequest(async (method, params) => {
      const p = (params ?? {}) as Record<string, unknown>;
      if (method === "pane.process_info") {
        return { type: "pane_process_info", process_info: { pane_id: "tmux:%1", foreground_process_group_id: pid, tty: "/dev/pts/9", foreground_processes: [{ pid, name: "claude", argv: ["claude"] }] } };
      }
      if (method === "agent.get") return { type: "agent_info", agent };
      if (method === "pane.read") {
        const logo = ++reads <= (options.movingReads ?? 0) ? `logo frame ${reads}\n` : "";
        return { type: "pane_read", read: { pane_id: "tmux:%1", text: logo + screen } };
      }
      if (method === "pane.send_text") {
        typed.push(String(p.text));
        readsBeforeTyping = reads;
        screen = screen.replace(/❯\s*\n(─{8,})/, `❯ ${String(p.text)}\n$1`);
        return { type: "ok" };
      }
      if (method === "pane.guarded_send_keys") {
        const [key] = p.keys as string[];
        options.onKey?.(key!, control);
        const mode = isGuardedScreenHashMode(p.screen_hash_mode) ? p.screen_hash_mode : "raw";
        if (p.expected_pid !== pid) return { type: "rejected", mode: "best-effort", code: "process_changed", message: "changed" };
        if (hashGuardedScreen(screen, mode) !== p.expected_screen_hash) return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "changed" };
        for (const each of p.keys as string[]) { keys.push(each); press(each); }
        return { type: "ok", mode: "best-effort" };
      }
      return { type: "ok" };
    }),
  });
  sessions.push(session);
  await session.open({ cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
  await session.live.reconcile();
  const configure = async (model: string, extra: object = {}) => {
    await session.configure(`r-${model}`, { model, ...extra });
    return events.findLast((e) => (e.type === "request.completed" || e.type === "request.failed") && e.requestId === `r-${model}`);
  };
  return {
    session, agent, keys, typed, configure, ...control,
    readsBeforeTyping: () => readsBeforeTyping,
    publishedModel: () => events.flatMap((e) => (e.type === "session.config" ? [e.config] : [])).at(-1),
  };
}

describe("Claude Code runtime model switching", () => {
  it("opens /model, moves one row at a time and presses only `s`, then shows the observed model", async () => {
    const rig = await createRig();
    expect(await rig.configure("haiku")).toMatchObject({ type: "request.completed" });
    // Enter only submits `/model`: Enter in the list, or `/model <name>`, would rewrite the user's default model.
    expect(rig.typed).toEqual(["/model"]);
    expect(rig.keys).toEqual(["enter", "down", "s"]);
    expect(rig.publishedModel()).toMatchObject({ model: "claude-haiku-5-5", thinkingOption: "medium" });
    expect(rig.session.state.tracker.activeTurn).toBeNull();
  });

  it("does not claim a switch the terminal never reported", async () => {
    const rig = await createRig({ onSelect: () => IDLE });
    expect(await rig.configure("haiku")).toMatchObject({ type: "request.failed", error: { code: "uncertain" } });
    expect(rig.keys).toEqual(["enter", "down", "s"]);
    expect(rig.publishedModel()?.model).not.toBe("claude-haiku-5-5");
  });

  it("types nothing until the startup logo stops moving", async () => {
    const rig = await createRig({ movingReads: 12 });
    expect(await rig.configure("haiku")).toMatchObject({ type: "request.completed" });
    expect(rig.readsBeforeTyping()).toBeGreaterThan(12);
  });

  it("does not take an older notice still on screen for this switch", async () => {
    const rig = await createRig({ onSelect: () => SWITCHED });
    rig.setScreen(SWITCHED);
    expect(await rig.configure("haiku")).toMatchObject({ type: "request.failed", error: { code: "uncertain" } });
  });

  it("presses nothing in the list when the PID now belongs to another process", async () => {
    const rig = await createRig({ liveStart: 200 });
    expect(await rig.configure("haiku")).toMatchObject({ type: "request.failed" });
    expect(rig.keys).toEqual(["enter"]);
  });

  it("never answers the cached-conversation confirmation", async () => {
    const rig = await createRig({ onSelect: () => CONFIRM });
    expect(await rig.configure("opus")).toMatchObject({
      type: "request.failed", error: { code: "rejected_by_agent", message: expect.stringContaining("Nothing is changed until you answer there") },
    });
    expect(rig.keys).toEqual(["enter", "up", "up", "s"]);
    // A second request meets the open question and writes nothing.
    expect(await rig.configure("haiku")).toMatchObject({ type: "request.failed" });
    expect([rig.typed, rig.keys]).toEqual([["/model"], ["enter", "up", "up", "s"]]);
  });

  it("closes the untouched list when the model is not offered or already in use", async () => {
    const rig = await createRig({ picker: (row) => pickerAt(row).replace(/Haiku 5\.5/, "Haiku 4.5").replace("5. Haiku ", "5. Other ") });
    expect(await rig.configure("haiku")).toMatchObject({ error: { code: "rejected_by_agent", message: expect.stringContaining("does not offer") } });
    expect(rig.keys).toEqual(["enter", "esc"]);
    expect(rig.session.state.terminalOverlay).toBe("closed");

    const same = await createRig();
    expect(await same.configure("sonnet")).toMatchObject({ type: "request.completed" });
    expect(same.keys).toEqual(["enter", "esc"]);
    expect(same.publishedModel()?.model).toBe("claude-sonnet-5-5");
  });

  it("sends no key into a list it does not fully recognise", async () => {
    for (const picker of [
      () => fixture("model-picker-scrolled"),
      (row: number) => pickerAt(row).replace("s to use this session only", "x to use this session only"),
    ]) {
      const rig = await createRig({ picker });
      expect(await rig.configure("haiku")).toMatchObject({ error: { code: "rejected_by_agent", message: expect.stringContaining("nothing was changed") } });
      expect(rig.keys).toEqual(["enter"]);
      expect(rig.session.state.terminalOverlay).toBe("open");
    }
  });

  it("stops when the process or the list changes after the cursor moved", async () => {
    const replaced = await createRig({ onKey: (key, rig) => { if (key === "s") rig.setPid(777); } });
    expect(await replaced.configure("haiku")).toMatchObject({ type: "request.failed", error: { code: "uncertain" } });
    expect(replaced.keys).toEqual(["enter", "down"]);

    const changed = await createRig({ onKey: (key, rig) => { if (key === "s") rig.setScreen(pickerAt(1)); } });
    expect(await changed.configure("haiku")).toMatchObject({ type: "request.failed", error: { code: "uncertain" } });
    expect(changed.keys).toEqual(["enter", "down"]);

    const reordered = await createRig({ picker: (row) => (row === 4 ? pickerAt(row).replace("2. Opus ", "2. Apus ") : pickerAt(row)) });
    expect(await reordered.configure("haiku")).toMatchObject({ error: { code: "rejected_by_agent", message: expect.stringContaining("The model was not changed") } });
    expect(reordered.keys).toEqual(["enter", "down"]);
  });

  it("writes nothing while working, blocked, in a panel, over a draft, without guarded writes, or for a model it cannot name", async () => {
    const rig = await createRig();
    for (const status of ["working", "blocked", "unknown"] as const) {
      rig.agent.agent_status = status;
      expect(await rig.configure("haiku"), status).toMatchObject({ error: { code: "busy" } });
    }
    rig.agent.agent_status = "idle";
    for (const screen of [PICKER, CONFIRM, fixture("approval-bash"), fixture("question-single-select"), IDLE.replace(/❯\s*\n(─{8,})/, "❯ my draft\n$1")]) {
      rig.setScreen(screen);
      expect(await rig.configure("haiku")).toMatchObject({ type: "request.failed" });
      rig.session.state.terminalOverlay = "closed";
    }
    rig.setScreen(IDLE);
    expect(await rig.configure("opusplan")).toMatchObject({ error: { code: "unsupported" } });
    expect(await rig.configure("claude-unknown-9")).toMatchObject({ error: { code: "unknown_model" } });
    expect(await rig.configure("haiku", { thinkingOption: "high" })).toMatchObject({ error: { code: "unsupported" } });
    expect([rig.typed, rig.keys]).toEqual([[], []]);

    const unguarded = await createRig({ caps: { ...CAPS, guardedWrite: "none" } });
    expect(await unguarded.configure("haiku")).toMatchObject({ error: { code: "unsupported" } });
    expect([unguarded.typed, unguarded.keys]).toEqual([[], []]);
  });

  it("types nothing after /clear, which keeps the session's model (#438)", async () => {
    const caps = configureCapabilitiesOf(claudeAdapter);
    expect(caps).toEqual({ model: true, thinking: false, transport: "tui-slash", syncAfterReset: false });
    const origin = { model: "claude-haiku-5-5", thinkingOption: "medium" };
    const plan = planInPaneResetConfig(
      claudeAdapter.launch!.args!, { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true, model: "opus" },
      { terminalId: "tmux:%1", ...origin } as never, ["claude"],
    );
    const fail = async (): Promise<never> => { throw new Error("must not touch the pane"); };
    const signal = new AbortController().signal;
    const models = buildClaudeCatalog({}).models;
    // A changed model still restarts Claude Code with `--model`, as before.
    expect(await resolveStage1TuiSlashConfigure({ adapter: claudeAdapter, plan, caps, paneCaps: CAPS, catalogModels: models, cwd: "/work", signal })).toEqual({ allowed: false });
    expect(await syncAfterStage1Reset({
      adapter: claudeAdapter, caps, plan, kind: "claude", pid: PID, initialInstanceId: "4242@100", ref: { kind: "id", value: "new" } as never,
      inspectedInstanceId: "4242@100", paneId: "tmux:%1", terminalId: "tmux:%1", cwd: "/work", paneCaps: CAPS,
      deps: { request: fail as never, catalogModels: models }, listTargetedAgents: fail, foreground: fail, readProcessInstanceId: fail,
      now: Date.now, sleep: async () => {}, signal,
    })).toEqual({});
  });
});
