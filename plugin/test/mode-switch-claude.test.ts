import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderEventSchema, type ProviderEvent } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { hashGuardedScreen } from "../server/backend/guarded-write.js";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { bindingOf } from "../server/binding.js";
import { ScreenModeEvidence } from "../server/config-mode.js";
import { claudeAdapter, isClaudeProcess } from "../server/harness/claude/adapter.js";
import { parseClaudeScreenMode, refuseClaudeModeCycle } from "../server/harness/claude/mode-switch.js";
import { processInstanceId } from "../server/harness/process-identity.js";
import { createTuiModeCycleSupport, MAX_MODE_CYCLE_KEYS } from "../server/harness/tui-mode-cycle.js";
import type { PermissionModesSpec, TranscriptSnapshot } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { loadRecordedTuiSequence } from "./support/tui-replay.js";

const FIXTURES = new URL("./fixtures/tui/claude/", import.meta.url);
const fixture = (name: string) => readFile(new URL(`${name}.screen.txt`, FIXTURES), "utf8");
const frames = (scenario: string) => loadRecordedTuiSequence("claude", scenario).steps.map((step) => step.screen);

/** Real frames of the idle cycle, in the order the CLI draws them. */
const CYCLE = frames("mode-cycle").slice(0, 4);
const NO_AUTO = frames("mode-cycle-no-auto").slice(0, 3);
const WITH_BYPASS = frames("mode-cycle-bypass").slice(0, 5);

const PID = process.pid;
const OTHER_PID = 1;
let instanceId = "";
beforeAll(async () => { instanceId = await processInstanceId(PID); });

const CAPS: BackendCapabilities = {
  closePane: true, processIdentity: { local: true, remote: false }, guardedWrite: "best-effort", terminalAttach: true,
  ansiScreenRead: true, requireRecognisedInputBox: false, nativeInterrupt: false,
};

const sessions: MuxHarnessSession[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

interface RigOptions {
  readonly cycle?: readonly string[];
  readonly at?: number;
  readonly argv?: readonly string[];
  readonly ansi?: boolean;
  readonly guardedWrite?: "none";
  readonly paneId?: string;
  readonly boundInstanceId?: string;
  /** Runs before each screen read; `reads` counts the reads since the last key. */
  readonly beforeRead?: (reads: number, rig: Rig) => void;
  /** Runs once a key reached the terminal; `keys` counts from 1. */
  readonly onKey?: (keys: number, rig: Rig) => void;
  /** Runs right before the guard compares the screen, i.e. after the last look of the plugin. */
  readonly beforeGuard?: (attempt: number, rig: Rig) => void;
  readonly transcript?: readonly object[];
  /** Paseo config of a chat whose agent Mux launched itself (`+ New`). */
  readonly launched?: { readonly model?: string; readonly thinkingOption?: string; readonly mode?: string };
}

/** The terminal side: one screen, one foreground process, and a guard that behaves like the real backends'. */
class Rig {
  screen: string;
  status: AgentInfo["agent_status"] = "idle";
  pid = PID;
  readFails = false;
  sendThrows = false;
  position: number;
  keys = 0;
  attempts = 0;
  reads = 0;
  readonly sent: string[][] = [];
  readonly events: ProviderEvent[] = [];
  readonly otherWrites: string[] = [];
  session!: MuxHarnessSession;
  transcriptPath = "";

  constructor(readonly options: RigOptions) {
    this.position = options.at ?? 0;
    this.screen = this.cycle[this.position]!;
  }
  get cycle(): readonly string[] { return this.options.cycle ?? CYCLE; }
  get visible(): string { return this.options.ansi === false ? stripAnsi(this.screen) : this.screen; }
  configs() { return this.events.flatMap((event) => (event.type === "session.config" ? [event.config] : [])); }
  answer(id: string) {
    const all = this.events.filter((event) => (event.type === "request.completed" || event.type === "request.failed") && event.requestId === id);
    expect(all).toHaveLength(1);
    const answer = all[0]!;
    return answer.type === "request.failed" ? { code: answer.error.code, message: answer.error.message } : "completed";
  }
  async switch(mode: string, extra: Record<string, unknown> = {}) {
    const id = `r${this.events.length}`;
    await this.session.configure(id, { mode, ...extra });
    return this.answer(id);
  }
}

function agentInfo(paneId: string, status: AgentInfo["agent_status"], sessionId: string | null = null): AgentInfo {
  return {
    terminal_id: paneId, pane_id: paneId, agent: "claude", name: "demo", agent_status: status,
    agent_session: sessionId ? { source: "claude", agent: "claude", kind: "id", value: sessionId } : null,
    workspace_id: "w", tab_id: "t", focused: true, screen_detection_skipped: false, state_labels: {}, tokens: {},
    launch_pending: false, interactive_ready: true, state_change_seq: 0, completion_seq: null, cwd: "/work", revision: 0,
  };
}

async function openRig(options: RigOptions = {}): Promise<Rig> {
  const rig = new Rig(options);
  const paneId = options.paneId ?? "tmux:%1";
  const home = await mkdtemp(join(tmpdir(), "mode-switch-"));
  dirs.push(home);
  const host = { home, env: { CLAUDE_CONFIG_DIR: join(home, ".claude") } };
  const sessionId = "0f0e0d0c-0b0a-4908-8706-050403020100";
  if (options.transcript) {
    await mkdir(join(home, ".claude", "projects", "-work"), { recursive: true });
    rig.transcriptPath = join(home, ".claude", "projects", "-work", `${sessionId}.jsonl`);
    await writeFile(rig.transcriptPath, options.transcript.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  }
  const agent = () => agentInfo(paneId, rig.status, options.transcript ? sessionId : null);
  const processInfo = (): PaneProcessInfo => ({
    pane_id: paneId, foreground_process_group_id: rig.pid, tty: "/dev/pts/9",
    foreground_processes: [{ pid: rig.pid, name: "claude", argv: [...(options.argv ?? ["claude", "--permission-mode", "default"])] }],
  });
  const adapter = {
    ...claudeAdapter,
    readCatalog: async () => null,
    inspectInput: async () => ({ pid: rig.pid, instanceId: options.boundInstanceId ?? instanceId }),
    resolveTranscript: (ref: Parameters<typeof claudeAdapter.resolveTranscript>[0], ctx: Parameters<typeof claudeAdapter.resolveTranscript>[1]) =>
      claudeAdapter.resolveTranscript(ref, { ...ctx, ...host }),
  };
  rig.session = new MuxHarnessSession("mode-test", bindingOf(agent(), adapter), {
    adapter, host, promptSettleMs: 1, configureTimeoutMs: 80, configurePollMs: 10,
    capabilities: () => ({ ...CAPS, processIdentity: { local: true, remote: paneId.startsWith("hc:") }, ansiScreenRead: options.ansi !== false, ...(options.guardedWrite ? { guardedWrite: options.guardedWrite } : {}) }),
    listAgents: async () => [agent()],
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => rig.events.push(ProviderEventSchema.parse(event)),
    request: mockBackendRequest(async (method, params = {}) => {
      if (method === "agent.get") return { type: "agent_info", agent: agent() };
      if (method === "pane.process_info") return { type: "pane_process_info", process_info: processInfo() };
      if (method === "pane.process_identity") {
        return { type: "pane_process_identity", supported: true, remote: true, host: "box", tty: "/dev/pts/9", pid: rig.pid, instanceId: options.boundInstanceId };
      }
      if (method === "pane.read") {
        rig.reads += 1;
        options.beforeRead?.(rig.reads, rig);
        if (rig.readFails) throw new Error("read failed");
        return { type: "pane_read", read: { pane_id: paneId, text: params.strip_ansi === false ? rig.visible : stripAnsi(rig.visible) } };
      }
      if (method !== "pane.guarded_send_keys") {
        if (/send|prompt|interrupt/.test(method)) rig.otherWrites.push(method);
        return { type: "ok" };
      }
      rig.attempts += 1;
      options.beforeGuard?.(rig.attempts, rig);
      if (rig.sendThrows) throw new Error("connection lost");
      const guard = params as { keys: string[]; expected_pid: number; expected_screen_hash: string; screen: { strip_ansi: boolean } };
      const reject = (code: string) => ({ type: "rejected", mode: "best-effort", code, message: code });
      if (guard.expected_pid !== rig.pid) return reject("process_changed");
      if (hashGuardedScreen(guard.screen.strip_ansi === false ? rig.visible : stripAnsi(rig.visible)) !== guard.expected_screen_hash) return reject("screen_changed");
      rig.sent.push(guard.keys);
      rig.keys += 1;
      rig.reads = 0;
      rig.position = (rig.position + 1) % rig.cycle.length;
      rig.screen = rig.cycle[rig.position]!;
      options.onKey?.(rig.keys, rig);
      return { type: "ok", mode: "best-effort" };
    }),
  });
  sessions.push(rig.session);
  await rig.session.open({ cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true, ...options.launched }, "skip");
  await rig.session.live.reconcile();
  expect(rig.session.state.outcome).toBe("active");
  return rig;
}

const KEY = ["shift+tab"];

describe("Claude Code mode line", () => {
  it("names every mode of the recorded cycles", () => {
    const modes = (screens: readonly string[]) => screens.map((screen) => parseClaudeScreenMode(stripAnsi(screen)));
    const of = (...ids: string[]) => ids.map((mode) => ({ kind: "mode", mode }));
    expect(modes(CYCLE)).toEqual(of("default", "acceptEdits", "plan", "auto"));
    expect(modes(NO_AUTO)).toEqual(of("default", "acceptEdits", "plan"));
    expect(modes(WITH_BYPASS)).toEqual(of("bypassPermissions", "auto", "default", "acceptEdits", "plan"));
  });

  it("does not name a mode on dialogs, panels, a running turn, or a doubled mode line", async () => {
    for (const name of ["approval-write", "approval-bash", "question-single-select", "trust-prompt", "slash-model"]) {
      expect(parseClaudeScreenMode(stripAnsi(await fixture(name))).kind, name).not.toBe("mode");
    }
    expect(parseClaudeScreenMode(stripAnsi(await fixture("working")))).toEqual({ kind: "working" });
    const idle = stripAnsi(CYCLE[0]!).trimEnd();
    expect(parseClaudeScreenMode(`${idle}\n  ⏸ plan mode on`)).toEqual({ kind: "unknown" });
    expect(parseClaudeScreenMode(idle.replace("manual mode", "careful mode"))).toEqual({ kind: "unknown" });
  });
});

describe("proof that the cycle has no Bypass", () => {
  const refuse = (argv: readonly string[] | null, extra: PaneProcessInfo["foreground_processes"] = [], leader = 7) =>
    refuseClaudeModeCycle(
      { pane_id: "p", foreground_process_group_id: leader, tty: null, foreground_processes: [{ pid: 7, name: "claude", argv: argv ? [...argv] : null }, ...extra] },
      isClaudeProcess,
    ) !== null;

  it("accepts only an explicit safe --permission-mode", () => {
    expect(refuse(["claude", "--permission-mode", "default"])).toBe(false);
    expect(refuse(["claude", "--permission-mode=plan", "--resume", "x"])).toBe(false);
    expect(refuse(["node", "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js", "--permission-mode", "auto"])).toBe(false);
  });

  it.each([
    ["no flag", ["claude"]],
    ["no argv", null],
    ["flag without a value", ["claude", "--permission-mode"]],
    ["unknown mode", ["claude", "--permission-mode", "yolo"]],
    ["bypass start", ["claude", "--permission-mode", "bypassPermissions"]],
    ["bypass among two", ["claude", "--permission-mode", "bypassPermissions", "--permission-mode", "plan"]],
    ["skip flag", ["claude", "--dangerously-skip-permissions", "--permission-mode", "plan"]],
    ["allow flag", ["claude", "--permission-mode", "plan", "--allow-dangerously-skip-permissions"]],
    ["bypass in inline settings", ["claude", "--permission-mode", "plan", "--settings", '{"permissions":{"defaultMode":"bypassPermissions"}}']],
    ["flag only in the prompt", ["claude", "--", "--permission-mode", "plan"]],
  ] as const)("refuses: %s", (_name, argv) => {
    expect(refuse(argv)).toBe(true);
  });

  it("does not trust the flags of a wrapper script", () => {
    const child = (argv: string[]) => [{ pid: 8, name: "claude", argv }];
    const wrapper = ["/bin/bash", "/usr/local/bin/claude", "--permission-mode", "plan"];
    expect(refuse(wrapper)).toBe(true);
    expect(refuse(wrapper, child(["claude", "--permission-mode", "plan"]))).toBe(false);
    expect(refuse(wrapper, child(["claude", "--permission-mode", "plan", "--dangerously-skip-permissions"]))).toBe(true);
    expect(refuse(["claude", "--permission-mode", "plan"], [], 99)).toBe(true);
  });
});

describe("switching an idle Claude Code session", () => {
  it.each([true, false])("walks the cycle one confirmed key at a time and reports the mode shown (ansi: %s)", async (ansi) => {
    const rig = await openRig({ ansi });
    expect(await rig.switch("plan")).toBe("completed");
    expect(rig.sent).toEqual([KEY, KEY]);
    expect(rig.otherWrites).toEqual([]);
    expect(rig.configs().at(-1)).toMatchObject({ mode: "plan" });
    expect(await rig.switch("default")).toBe("completed");
    expect(rig.sent).toHaveLength(4);
    expect(rig.configs().at(-1)).toMatchObject({ mode: "default" });
  });

  it("sends nothing when the terminal already shows the mode", async () => {
    const rig = await openRig({ at: 2 });
    expect(await rig.switch("plan")).toBe("completed");
    expect(rig.attempts).toBe(0);
    expect(rig.configs().at(-1)).toMatchObject({ mode: "plan" });
  });

  it("stops when the mode is not in the cycle and shows where the session is", async () => {
    const rig = await openRig({ cycle: NO_AUTO, at: 1 });
    expect(await rig.switch("auto")).toMatchObject({ code: "unsupported", message: expect.stringContaining("does not offer Auto mode") });
    expect(rig.sent).toHaveLength(3);
    expect(rig.configs().at(-1)).toMatchObject({ mode: "acceptEdits" });
  });

  it("never sends more than the key limit, even if every key shows yet another mode", async () => {
    expect(MAX_MODE_CYCLE_KEYS).toBeGreaterThanOrEqual(WITH_BYPASS.length);
    const ids = Array.from({ length: 20 }, (_, index) => `m${index}`);
    let sent = 0;
    const support = createTuiModeCycleSupport({
      harness: "claude", label: "Agent", modes: { modes: ids.map((id) => ({ id, label: id })), defaultMode: "m0" } as unknown as PermissionModesSpec,
      cycleKey: "shift+tab", readScreenMode: () => ({ kind: "mode", mode: ids[sent]! }), detectPanelMarker: () => false, drawnCursor: true,
      refuseCycle: () => null,
    });
    const result = await support.switchMode({ pid: PID, ref: null, instanceId }, "m19", new AbortController().signal, {
      paneId: "tmux:%1", terminalId: "tmux:%1", configurePollMs: 10, configureTimeoutMs: 50, capabilities: () => CAPS,
      request: mockBackendRequest((method) => {
        if (method === "agent.get") return { type: "agent_info", agent: agentInfo("tmux:%1", "idle") };
        if (method === "pane.process_info") {
          return { type: "pane_process_info", process_info: { pane_id: "tmux:%1", foreground_process_group_id: PID, tty: null, foreground_processes: [] } };
        }
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: CYCLE[0]! } };
        if (method === "pane.guarded_send_keys") sent += 1;
        return { type: "ok", mode: "best-effort" };
      }),
    } as unknown as Parameters<typeof support.switchMode>[3]);
    expect(result).toMatchObject({ type: "uncertain", mode: `m${MAX_MODE_CYCLE_KEYS}` });
    expect(sent).toBe(MAX_MODE_CYCLE_KEYS);
  });

  describe("refuses with zero keys", () => {
    const zero = async (rig: Rig, mode: string, expected: { code: string; message?: unknown }, extra?: Record<string, unknown>) => {
      const before = rig.configs().length;
      expect(await rig.switch(mode, extra)).toMatchObject(expected);
      expect(rig.attempts).toBe(0);
      expect(rig.otherWrites).toEqual([]);
      expect(rig.configs()).toHaveLength(before);
    };

    it("Bypass as the target", async () => {
      await zero(await openRig(), "bypassPermissions", { code: "unsupported", message: expect.stringContaining("skips approvals") });
    });
    it("the adapter itself refuses Bypass too", async () => {
      const result = await claudeAdapter.switchMode!({ pid: PID, ref: null, instanceId }, "bypassPermissions", new AbortController().signal, {} as never);
      expect(result).toMatchObject({ type: "rejected", code: "unsupported" });
    });
    it("a cycle that contains Bypass or may contain it", async () => {
      await zero(await openRig({ argv: ["claude"] }), "plan", { code: "unsupported", message: expect.stringContaining("may include Bypass") });
      await zero(await openRig({ cycle: WITH_BYPASS, at: 4, argv: ["claude", "--allow-dangerously-skip-permissions"] }), "auto", { code: "unsupported" });
      // Bypass on screen contradicts the argv proof: still refused.
      await zero(await openRig({ cycle: WITH_BYPASS }), "auto", { code: "unsupported", message: expect.stringContaining("Bypass") });
    });
    it("mode together with a model, thinking level or setting", async () => {
      const message = expect.stringContaining("on its own");
      await zero(await openRig(), "plan", { code: "unsupported", message }, { model: "opus" });
      await zero(await openRig(), "plan", { code: "unsupported", message }, { thinkingOption: "high" });
      await zero(await openRig(), "plan", { code: "unsupported", message }, { settings: { a: true } });
    });
    it("an unknown or empty mode", async () => {
      await zero(await openRig(), "nope", { code: "unsupported" });
      const rig = await openRig();
      await rig.session.configure("null", { mode: null });
      expect(rig.answer("null")).toMatchObject({ code: "unsupported" });
      expect(rig.attempts).toBe(0);
    });
    it.each(["working", "blocked", "unknown"] as const)("an agent that is %s", async (status) => {
      const rig = await openRig();
      rig.status = status;
      await zero(rig, "plan", { code: "busy" });
    });
    // The live status can lag behind the screen, so each of these must be refused by what the screen shows.
    it.each([
      ["approval-write", "busy", "waiting for an answer"],
      ["approval-bash", "busy", "waiting for an answer"],
      ["trust-prompt", "busy", "waiting for an answer"],
      ["question-single-select", "not_written", ""],
      ["slash-model", "not_written", "A panel is open"],
      ["slash-config-collapsed-80x24", "not_written", "A panel is open"],
      ["input-draft", "not_written", "input is not empty"],
      ["input-bash-empty", "not_written", "input is not empty"],
      ["input-slash-popup", "not_written", "input is not empty"],
      ["input-mention-popup", "not_written", "input is not empty"],
      ["working", "busy", "is working"],
    ])("a screen showing %s while the status still says idle", async (name, code, message) => {
      const rig = await openRig();
      rig.screen = await fixture(name);
      await zero(rig, "plan", { code, message: expect.stringContaining(message) });
    });
    it.each([true, false])("a draft, which stays in the terminal (ansi: %s)", async (ansi) => {
      const rig = await openRig({ ansi });
      rig.screen = CYCLE[0]!.replace(/❯[^\n]*/, "❯ rm the old build");
      await zero(rig, "plan", { code: "not_written", message: expect.stringContaining("input is not empty") });
      expect(rig.screen).toContain("rm the old build");
    });
    it("an unreadable screen", async () => {
      const rig = await openRig();
      rig.readFails = true;
      await zero(rig, "plan", { code: "not_written" });
    });
    it("another process instance under the same PID", async () => {
      await zero(await openRig({ boundInstanceId: `${PID}@1` }), "plan", { code: "disconnected" });
    });
    it("a remote pane, also when only the adapter would notice", async () => {
      const message = expect.stringContaining("only supported for local terminal panes");
      await zero(await openRig({ paneId: "hc:box/1", boundInstanceId: `remote:box:${PID}@100` }), "plan", { code: "unsupported", message });
      const requests: string[] = [];
      const result = await claudeAdapter.switchMode!({ pid: PID, ref: null, instanceId: `remote:box:${instanceId}` }, "plan", new AbortController().signal, {
        paneId: "hc:box/1", terminalId: "hc:box/1", capabilities: () => CAPS,
        request: mockBackendRequest((method) => {
          requests.push(method);
          if (method === "agent.get") return { type: "agent_info", agent: agentInfo("hc:box/1", "idle") };
          if (method === "pane.process_identity") {
            return { type: "pane_process_identity", supported: true, remote: true, host: "box", tty: null, pid: PID, instanceId: `remote:box:${instanceId}` };
          }
          return { type: "pane_process_info", process_info: { pane_id: "hc:box/1", foreground_process_group_id: PID, tty: null, foreground_processes: [] } };
        }),
      } as unknown as Parameters<NonNullable<typeof claudeAdapter.switchMode>>[3]);
      expect(result).toMatchObject({ type: "rejected", code: "unsupported", message });
      expect(requests).not.toContain("pane.guarded_send_keys");
    });
    it("a backend without guarded writes", async () => {
      await zero(await openRig({ guardedWrite: "none" }), "plan", { code: "unsupported" });
    });
  });

  it("does not press the key when the edit approval appears right before it, where Shift+Tab would approve the edit", async () => {
    const approval = await fixture("approval-write");
    expect(stripAnsi(approval)).toMatch(/switch to accept edits .*\(shift\+tab\)/);
    const rig = await openRig({ beforeGuard: (_attempt, terminal) => { terminal.screen = approval; } });
    expect(await rig.switch("plan")).toMatchObject({ code: "not_written", message: expect.stringContaining("nothing was changed") });
    expect(rig.sent).toEqual([]);
    expect(rig.attempts).toBe(1);
  });

  describe("stops as uncertain after the first key, without another key", () => {
    const stops = async (rig: Rig, shown: string | undefined, attempts = 1) => {
      expect(await rig.switch("auto")).toMatchObject({ code: "uncertain", message: expect.stringContaining("check the terminal") });
      expect(rig.sent).toEqual([KEY]);
      expect(rig.attempts).toBe(attempts);
      expect(rig.configs().at(-1)?.mode).toBe(shown);
    };

    it("the screen cannot be read", async () => {
      await stops(await openRig({ onKey: (_keys, rig) => { rig.readFails = true; } }), undefined);
    });
    it("the process changed", async () => {
      await stops(await openRig({ onKey: (_keys, rig) => { rig.pid = OTHER_PID; } }), undefined);
    });
    it("the process changed while the screen already shows the wanted mode", async () => {
      const rig = await openRig({ at: 2, onKey: (_keys, terminal) => { terminal.pid = OTHER_PID; } });
      expect(await rig.switch("auto")).toMatchObject({ code: "uncertain" });
      expect(rig.sent).toEqual([KEY]);
    });
    it("the process changed while the screen shows a mode already seen", async () => {
      const rig = await openRig({ cycle: NO_AUTO, onKey: (keys, terminal) => { if (keys === 3) terminal.pid = OTHER_PID; } });
      expect(await rig.switch("auto")).toMatchObject({ code: "uncertain" });
      expect(rig.sent).toHaveLength(3);
    });
    it("the edit approval appeared", async () => {
      const approval = await fixture("approval-write");
      await stops(await openRig({ onKey: (_keys, rig) => { rig.screen = approval; } }), undefined);
    });
    it("the edit approval appeared between the last look and the second key", async () => {
      const approval = await fixture("approval-write");
      await stops(await openRig({ beforeGuard: (attempt, rig) => { if (attempt === 2) rig.screen = approval; } }), undefined, 2);
    });
    it("a turn started", async () => {
      await stops(await openRig({ onKey: (_keys, rig) => { rig.status = "working"; } }), "acceptEdits");
    });
    it("a draft appeared", async () => {
      await stops(await openRig({ onKey: (_keys, rig) => { rig.screen = rig.screen.replace(/❯[^\n]*/, "❯ wait"); } }), undefined);
    });
    it("someone changed the mode in the terminal at the same time", async () => {
      await stops(await openRig({ beforeRead: (reads, rig) => { if (rig.keys === 1 && reads === 2) rig.screen = CYCLE[2]!; } }), "plan");
    });
    it("the guard rejected the second key because someone else had just pressed it", async () => {
      await stops(await openRig({ beforeGuard: (attempt, rig) => { if (attempt === 2) rig.screen = CYCLE[2]!; } }), "plan", 2);
    });
    it("the conversation was closed", async () => {
      const rig = await openRig({ onKey: (_keys, terminal) => { terminal.session.close(); } });
      await rig.session.configure("closing", { mode: "auto" });
      expect(rig.sent).toEqual([KEY]);
    });
    it("the mode did not change", async () => {
      await stops(await openRig({ onKey: (_keys, rig) => { rig.screen = CYCLE[0]!; } }), "default");
    });
    it("Bypass came up although the launch flags ruled it out", async () => {
      await stops(await openRig({ onKey: (_keys, rig) => { rig.screen = WITH_BYPASS[0]!; } }), "bypassPermissions");
    });
    it("the write itself failed, so the key may have arrived", async () => {
      const rig = await openRig({ beforeGuard: (_attempt, terminal) => { terminal.sendThrows = true; } });
      expect(await rig.switch("auto")).toMatchObject({ code: "uncertain" });
      expect(rig.attempts).toBe(1);
    });
  });
});

describe("mode of a chat without messages", () => {
  const NEW_CLAUDE = { argv: ["claude"] };

  it("shows the mode on the screen before the first message, without sending a key", async () => {
    const rig = await openRig({ ...NEW_CLAUDE, at: 3 });
    expect(rig.configs().at(-1)).toMatchObject({ mode: "auto" });
    expect([rig.sent, rig.otherWrites]).toEqual([[], []]);
  });

  // Paseo reads the mode once after `session.ready` and listens later, so an event in between is lost for good.
  it("announces the mode before session.ready", async () => {
    const rig = await openRig({ ...NEW_CLAUDE, at: 3 });
    const announced = rig.events.findIndex((event) => event.type === "session.config" && event.config.mode === "auto");
    expect(announced).toBeGreaterThanOrEqual(0);
    expect(announced).toBeLessThan(rig.events.findIndex((event) => event.type === "session.ready"));
  });

  it("reads again right after opening when the screen could not be read yet", async () => {
    const rig = await openRig({ ...NEW_CLAUDE, at: 3, beforeRead: (reads, rig) => { rig.readFails = reads === 1; } });
    expect(rig.configs().at(-1)).toMatchObject({ mode: "auto" });
  });

  it("keeps the model and thinking level chosen at launch", async () => {
    const rig = await openRig({ ...NEW_CLAUDE, at: 3, launched: { model: "opus", thinkingOption: "high" } });
    expect(rig.configs().at(-1)).toMatchObject({ model: "opus", thinkingOption: "high", mode: "auto" });
  });

  it("follows a mode change made in the terminal", async () => {
    const rig = await openRig({ ...NEW_CLAUDE, at: 3 });
    rig.screen = CYCLE[2]!;
    await rig.session.config.refreshScreenConfigIfIdle(agentInfo("tmux:%1", "idle"), rig.session.state.generation, { force: true });
    expect(rig.configs().at(-1)).toMatchObject({ mode: "plan" });
  });

  it("leaves the mode to the transcript once it has a record, even without a message", async () => {
    const rig = await openRig({ ...NEW_CLAUDE, at: 3, transcript: [] });
    expect(rig.configs().at(-1)).toMatchObject({ mode: "auto" });
    await writeFile(rig.transcriptPath, `${JSON.stringify({ type: "permission-mode", permissionMode: "plan" })}\n`);
    await rig.session.live.reconcile();
    expect(rig.configs().at(-1)).toMatchObject({ mode: "plan" });
    await rig.session.config.refreshScreenConfigIfIdle(agentInfo("tmux:%1", "idle"), rig.session.state.generation, { force: true });
    expect(rig.configs().at(-1)).toMatchObject({ mode: "plan" });
  });

  // What `/clear` leaves in the new transcript: chained records, but no message and no mode record.
  const CLEARED = [
    { type: "user", uuid: "c1", parentUuid: null, isMeta: true, message: { role: "user", content: "<local-command-caveat>x</local-command-caveat>" } },
    { type: "user", uuid: "c2", parentUuid: "c1", message: { role: "user", content: "<command-name>/clear</command-name>" } },
    { type: "system", subtype: "local_command", uuid: "c3", parentUuid: "c2", content: "<local-command-stdout></local-command-stdout>" },
  ];

  it("reads the mode after /clear and announces it with the launch model before session.ready", async () => {
    const rig = await openRig({ ...NEW_CLAUDE, at: 3, transcript: CLEARED, launched: { model: "opus" } });
    expect(rig.session.state.snapshot).toMatchObject({ chainIds: ["c1", "c2", "c3"], items: [] });
    const ready = rig.events.findIndex((event) => event.type === "session.ready");
    const opening = rig.events.slice(0, ready).flatMap((event) => (event.type === "session.config" ? [event.config] : []));
    expect(opening.at(-1)).toMatchObject({ model: "opus", mode: "auto" });
  });

  it("shows the mode a transcript records after /clear, not the one on the screen", async () => {
    const rig = await openRig({ ...NEW_CLAUDE, at: 3, transcript: [...CLEARED, { type: "permission-mode", permissionMode: "plan" }] });
    expect(rig.configs().flatMap((config) => (config.mode === undefined ? [] : [config.mode]))).not.toContain("auto");
    expect(rig.configs().at(-1)).toMatchObject({ mode: "plan" });
  });

  it("says nothing when the screen cannot be read or shows no known mode, and keeps the last mode seen", async () => {
    const blind = await openRig({ ...NEW_CLAUDE, at: 3, beforeRead: (_reads, rig) => { rig.readFails = true; } });
    expect(blind.configs().filter((config) => config.mode !== undefined)).toEqual([]);

    const rig = await openRig({ ...NEW_CLAUDE, at: 3 });
    rig.screen = await fixture("working");
    await rig.session.config.refreshScreenConfigIfIdle(agentInfo("tmux:%1", "idle"), rig.session.state.generation, { force: true });
    expect(rig.configs().at(-1)).toMatchObject({ mode: "auto" });
  });
});

describe("mode evidence after a switch", () => {
  const user = (uuid: string, parentUuid: string | null, permissionMode: string) =>
    ({ type: "user", uuid, parentUuid, permissionMode, message: { role: "user", content: `question ${uuid}` } });
  const reply = (uuid: string, parentUuid: string) =>
    ({ type: "assistant", uuid, parentUuid, message: { id: `m-${uuid}`, role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] } });
  const add = async (rig: Rig, ...entries: object[]) => {
    const old = await readFile(rig.transcriptPath, "utf8");
    await writeFile(rig.transcriptPath, old + entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
    await rig.session.live.reconcile();
  };

  it("keeps the mode from the screen until the transcript records a newer one, even if that repeats the old value", async () => {
    // Real Claude Code writes no record for an idle switch; the next prompt carries the mode.
    const rig = await openRig({ transcript: [user("u1", null, "default"), reply("a1", "u1")] });
    expect(rig.configs().at(-1)).toMatchObject({ mode: "default" });
    expect(await rig.switch("plan")).toBe("completed");
    await rig.session.live.reconcile();
    expect(rig.configs().at(-1)).toMatchObject({ mode: "plan" });
    // An entry without a mode record says nothing about the mode.
    await add(rig, { type: "system", subtype: "local_command", uuid: "s1", parentUuid: "a1", content: "x" });
    expect(rig.configs().at(-1)).toMatchObject({ mode: "plan" });
    // The user went back to manual in the terminal and sent a prompt there.
    await add(rig, user("u2", "s1", "default"), reply("a2", "u2"));
    expect(rig.configs().at(-1)).toMatchObject({ mode: "default" });
  });

  it("follows a standalone mode record that repeats the old value", async () => {
    const rig = await openRig({ transcript: [user("u1", null, "default"), reply("a1", "u1")] });
    expect(await rig.switch("plan")).toBe("completed");
    await add(rig, { type: "permission-mode", permissionMode: "default" });
    expect(rig.configs().at(-1)).toMatchObject({ mode: "default" });
  });

  it("answers any later config read with the screen's mode until a newer record exists", () => {
    const evidence = new ScreenModeEvidence();
    const snapshot = (modeRecords: number) => ({ mode: "default", modeRecords }) as unknown as TranscriptSnapshot;
    evidence.record("plan", snapshot(1));
    expect(evidence.resolve(snapshot(1), "auto")).toBe("plan");
    expect(evidence.resolve(snapshot(2), "auto")).toBe("default");
    evidence.record(null, snapshot(2));
    expect(evidence.resolve(snapshot(2), "auto")).toBeNull();
  });
});
