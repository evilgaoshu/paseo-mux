// The permission mode `mux-agy` shows for a running session (#754). Screens are the real captures under
// `fixtures/tui/agy/`; variants of them are cut or joined here, never written into a fixture.
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProviderEventSchema, type ProviderEvent, type ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { AgentInfo, PaneProcessInfo, PaneProcessInfoProcess } from "../server/backend/protocol.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { bindingOf } from "../server/binding.js";
import { screenStandIns } from "../server/config-capabilities.js";
import { processModeOf } from "../server/config-mode.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { parseAgyScreenMode } from "../server/harness/agy/mode-display.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { MuxHarnessSession } from "../server/session.js";
import { pendingBinding } from "../server/session-types.js";
import { mockBackendRequest } from "./fake-backend.js";

const screen = (name: string): string =>
  stripAnsi(readFileSync(fileURLToPath(new URL(`./fixtures/tui/agy/${name}.screen.txt`, import.meta.url)), "utf8"));

const PLAN = screen("mode-idle-plan");
const ACCEPT_EDITS = screen("mode-idle-accept-edits");
const UNLABELLED = screen("mode-idle-skip-permissions");
const NARROW = screen("mode-idle-accept-edits-narrow50");
const AUTO = screen("idle-ansi");
const USAGE_PANEL = screen("slash-usage-1.5s");

const NOTHING = { kind: "unknown" };
const NO_LABEL = { kind: "unknown", unlabelled: true };
const mode = (id: string) => ({ kind: "mode", mode: id });

/** The last non-blank row of `base` replaced, as a variant of a real screen. */
function withFooter(base: string, footer: string): string {
  const lines = base.trimEnd().split("\n");
  return [...lines.slice(0, -1), footer].join("\n");
}
const footerOf = (base: string): string => base.trimEnd().split("\n").at(-1)!;

describe("agy footer mode", () => {
  it("reads the label of a real idle footer, and no label where agy shows none", () => {
    expect(parseAgyScreenMode(PLAN)).toEqual(mode("plan"));
    expect(parseAgyScreenMode(ACCEPT_EDITS)).toEqual(mode("accept-edits"));
    expect(parseAgyScreenMode(screen("mode-idle-plan-skip-permissions"))).toEqual(mode("plan"));
    expect(parseAgyScreenMode(UNLABELLED)).toEqual(NO_LABEL);
    for (const name of ["idle-ansi", "idle-empty-ansi", "draft-ansi", "paste-badge-ansi", "slash-swarm-board-1.5s"]) {
      expect(parseAgyScreenMode(screen(name)), name).toEqual(mode("auto"));
    }
    const cycle = ["00-initial", "01-after-shift-tab-1", "02-after-shift-tab-2", "03-after-shift-tab-3"].map((step) =>
      parseAgyScreenMode(screen(`mode-cycle-skip-permissions.${step}`)),
    );
    expect(cycle).toEqual([NO_LABEL, mode("accept-edits"), mode("plan"), NO_LABEL]);
  });

  it("reads nothing from panels, dialogs, questions, popups, working or narrow screens", () => {
    for (const name of [
      "mode-idle-accept-edits-narrow50", "working", "working-draft", "working-hc", "working-draft-hc",
      "approval-command", "question-single-select", "question-narrow", "question-multi-select", "trust-prompt",
      "login-prompt", "slash-model-1.5s", "slash-effort-1.5s", "slash-usage-1.5s", "slash-popup-ansi",
      "slash-cmd-args-popup-ansi", "mention-popup-ansi", "bash-mode-ansi", "slash-keybindings-1.5s",
    ]) {
      expect(parseAgyScreenMode(screen(name)), name).toEqual(NOTHING);
    }
    expect(parseAgyScreenMode("")).toEqual(NOTHING);
    expect(parseAgyScreenMode(footerOf(PLAN))).toEqual(NOTHING);
  });

  it("ignores footer-like text above the input box, in a draft, and on a cut-off row", () => {
    // Footer-like text in the conversation, above a real unlabelled footer.
    expect(parseAgyScreenMode(`${PLAN.trimEnd()}\n${UNLABELLED}`)).toEqual(NO_LABEL);
    // ...and in a draft, which sits inside the box.
    const draft = UNLABELLED.replace(/^>\s*$/m, `> ${footerOf(PLAN)}`);
    expect(draft).not.toBe(UNLABELLED);
    expect(parseAgyScreenMode(draft)).toEqual(NO_LABEL);
    // The last row of a screen that ends inside the box is not a footer.
    expect(parseAgyScreenMode(draft.trimEnd().split("\n").slice(0, -2).join("\n"))).toEqual(NOTHING);
    for (const cut of [
      "? for shortcuts            cept-edits · Gemini Helium · low",
      "? for shortcuts                              Gemini Helium · lo",
      "? for shortcuts                                        low",
      "? for shortcuts                       request-review · Gemini Helium · low",
      "? for shortcuts · plan · Gemini Helium · low",
    ]) {
      expect(parseAgyScreenMode(withFooter(PLAN, cut)), cut).toEqual(NOTHING);
    }
  });

  it("reads past the agents hint agy appends to the footer", () => {
    const hint = /\s·\s⚑.*$/.exec(footerOf(screen("question-single-select")))![0];
    expect(parseAgyScreenMode(withFooter(PLAN, footerOf(PLAN) + hint))).toEqual(mode("plan"));
    expect(parseAgyScreenMode(withFooter(UNLABELLED, footerOf(UNLABELLED) + hint))).toEqual(NO_LABEL);
  });
});

const AGY = "/home/alice/.local/bin/agy";
const leader = (...flags: string[]): PaneProcessInfoProcess => ({ pid: process.pid, name: "agy", argv0: AGY, argv: [AGY, ...flags] });
const info = (...processes: PaneProcessInfoProcess[]): PaneProcessInfo => ({
  pane_id: "pane",
  tty: "/dev/pts/1",
  foreground_process_group_id: process.pid,
  foreground_processes: processes,
});

describe("agy process mode", () => {
  const proven = (...processes: PaneProcessInfoProcess[]) => processModeOf(agyAdapter, info(...processes));
  const FULL = mode("full-access");
  const NONE = { kind: "none" };

  it("proves full access from the exact Go flag forms before `--`", () => {
    for (const flags of [
      ["--dangerously-skip-permissions"], ["-dangerously-skip-permissions"], ["--dangerously-skip-permissions=true"],
      ["-dangerously-skip-permissions=1"], ["--mode", "plan", "--dangerously-skip-permissions"],
      ["--dangerously-skip-permissions=false", "--dangerously-skip-permissions"],
    ]) {
      expect(proven(leader(...flags)), flags.join(" ")).toEqual(FULL);
    }
    for (const flags of [
      [], ["--mode", "plan"], ["--dangerously-skip-permissions=false"], ["-dangerously-skip-permissions=0"],
      ["--dangerously-skip-permissions", "--dangerously-skip-permissions=false"],
      ["--", "--dangerously-skip-permissions"], ["--prompt-interactive", "say --dangerously-skip-permissions"],
      ["--dangerously-skip-permissions-not"],
    ]) {
      expect(proven(leader(...flags)), flags.join(" ")).toEqual(NONE);
    }
  });

  it("counts only agy's own process, and is unknown without its arguments", () => {
    const wrapper = { pid: process.pid, name: "agy", argv0: "/bin/sh", argv: ["/bin/sh", AGY, "--dangerously-skip-permissions"] };
    expect(proven(wrapper)).toEqual({ kind: "unknown" });
    expect(proven(wrapper, { ...leader(), pid: process.pid + 1 })).toEqual(NONE);
    expect(proven(leader(), { pid: process.pid + 1, name: "node", argv: ["node", "x", "--dangerously-skip-permissions"] })).toEqual(NONE);
    expect(proven({ pid: process.pid, name: "agy" })).toEqual({ kind: "unknown" });
    expect(proven({ pid: process.pid, name: "agy", argv: [] })).toEqual({ kind: "unknown" });
    expect(proven()).toEqual({ kind: "unknown" });
    expect(processModeOf(agyAdapter, null)).toEqual({ kind: "unknown" });
  });

  it("leaves Claude Code and Codex to their transcript and empty-chat screen read", () => {
    const history = { items: [{ id: "u", type: "user_message", text: "hi" }] } as never;
    const empty = { items: [] } as never;
    for (const adapter of [claudeAdapter, codexAdapter]) {
      expect(processModeOf(adapter, info(leader("--dangerously-skip-permissions"))), adapter.id).toEqual(NONE);
      expect(processModeOf(adapter, null), adapter.id).toEqual(NONE);
      expect(screenStandIns(history, adapter, null), adapter.id).toEqual({ mode: false, model: false });
      expect(screenStandIns(empty, adapter, null), adapter.id).toEqual({ mode: true, model: true });
    }
    expect(screenStandIns(history, agyAdapter, info(leader()))).toEqual({ mode: true, model: false });
    expect(screenStandIns(history, agyAdapter, info(leader("--dangerously-skip-permissions")))).toEqual({ mode: false, model: false });
    expect(screenStandIns(history, agyAdapter, null)).toEqual({ mode: false, model: false });
  });
});

const CONVERSATION = "75475475-0754-4754-8754-754754754754";
const CONFIG: ProviderSessionConfig = {
  cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true,
  // What Paseo has on record for the chat; `mode` is what it was started with and must not be believed on reopen.
  model: "gemini-4-neon", thinkingOption: "high", mode: "plan",
};

let dataDir: string;
let savedDataDir: string | undefined;
const sessions: MuxHarnessSession[] = [];

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "agy-mode-"));
  savedDataDir = process.env.AGY_DATA_DIR;
  process.env.AGY_DATA_DIR = dataDir;
  const logs = join(dataDir, "brain", CONVERSATION, ".system_generated", "logs");
  await mkdir(logs, { recursive: true });
  const line = (step: number, source: string, type: string, content: string) =>
    JSON.stringify({ step_index: step, source, type, status: "DONE", created_at: `2026-12-14T06:01:2${step}Z`, content });
  await writeFile(
    join(logs, "transcript_full.jsonl"),
    `${line(0, "USER_EXPLICIT", "USER_INPUT", "<USER_REQUEST>\nhi\n</USER_REQUEST>")}\n${line(1, "MODEL", "PLANNER_RESPONSE", "hello")}\n`,
  );
});

afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  if (savedDataDir === undefined) delete process.env.AGY_DATA_DIR;
  else process.env.AGY_DATA_DIR = savedDataDir;
  await rm(dataDir, { recursive: true, force: true });
});

function makeSession(options: { flags?: readonly string[]; argv?: null; shows?: string; status?: AgentInfo["agent_status"]; launch?: boolean } = {}) {
  const terminal = { screen: options.shows ?? UNLABELLED, now: 1_000_000, reads: 0, writes: [] as string[] };
  const agent: AgentInfo = {
    terminal_id: "term", pane_id: "pane", tab_id: "t", workspace_id: "w", agent: "agy", name: "demo",
    agent_status: options.status ?? "idle",
    agent_session: { source: "tmux:agy", agent: "agy", kind: "id", value: CONVERSATION },
    focused: true, screen_detection_skipped: false, state_labels: {}, tokens: {}, launch_pending: false,
    interactive_ready: true, state_change_seq: 1, completion_seq: 0, cwd: "/work", revision: 0,
  };
  const live: PaneProcessInfoProcess =
    options.argv === null ? { pid: process.pid, name: "agy" } : leader(...(options.flags ?? []));
  const events: ProviderEvent[] = [];
  const binding = options.launch ? pendingBinding(agyAdapter, "/work") : bindingOf(agent, agyAdapter);
  const session = new MuxHarnessSession("s-agy-mode", binding, {
    adapter: agyAdapter,
    now: () => terminal.now,
    listAgents: async () => [agent],
    launch: async () => ({
      terminalId: "term", paneId: "pane", tabId: "t", workspaceId: "w", createdWorkspace: false, agentName: "demo",
      sessionRef: agent.agent_session ?? null, cwd: "/work",
    }),
    request: mockBackendRequest(async (method) => {
      if (method === "pane.process_info") return { type: "pane_process_info", process_info: { ...info(live), pane_id: "pane" } };
      if (method === "pane.read") {
        terminal.reads++;
        return { type: "pane_read", read: { pane_id: "pane", text: terminal.screen } };
      }
      if (method.includes("send") || method.includes("prompt")) terminal.writes.push(method);
      return {};
    }),
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => events.push(ProviderEventSchema.parse(event)),
  });
  sessions.push(session);
  const configs = () => events.flatMap((event) => (event.type === "session.config" ? [event.config] : []));
  /** The user changes something in the terminal; the next look is past the read throttle. */
  const show = async (next: string) => {
    terminal.screen = next;
    terminal.now += 11_000;
    await session.live.reconcile();
  };
  const shown = () => configs().at(-1)?.mode;
  return { session, agent, terminal, events, configs, show, shown };
}

describe("agy mode in a session with history", () => {
  it.each([
    ["full access, from the arguments", { flags: ["--dangerously-skip-permissions"] }, "full-access"],
    ["full access, whatever the footer says", { flags: ["--mode", "plan", "--dangerously-skip-permissions"], shows: PLAN }, "full-access"],
    ["plan, from the footer", { flags: ["--mode", "plan"], shows: PLAN }, "plan"],
    ["accept-edits, from the footer", { shows: ACCEPT_EDITS }, "accept-edits"],
    ["auto, from the footer", { shows: AUTO }, "auto"],
  ] as const)("reopen shows %s", async (_name, options, expected) => {
    const { session, configs, shown, events, terminal } = makeSession(options);
    await session.open(CONFIG, "replay");
    expect(shown()).toBe(expected);
    // Published before `session.ready`, which is when Paseo reads it.
    const types = events.map((event) => event.type);
    expect(types.lastIndexOf("session.config")).toBeLessThan(types.indexOf("session.ready"));
    // The model and thinking level Paseo has stay: one left out of an update is cleared.
    for (const config of configs()) expect(config).toMatchObject({ model: "gemini-4-neon", thinkingOption: "high" });
    expect(terminal.writes).toEqual([]);
  });

  it("binds to a running pane with the mode it has", async () => {
    const skipping = makeSession({ flags: ["--dangerously-skip-permissions"] });
    await skipping.session.bind(CONFIG);
    expect(skipping.shown()).toBe("full-access");

    const planning = makeSession({ shows: PLAN });
    await planning.session.bind(CONFIG);
    expect(planning.shown()).toBe("plan");
  });

  it("shows full access while the agent is working at reopen, without reading the screen", async () => {
    const { session, shown, terminal } = makeSession({ flags: ["--dangerously-skip-permissions"], status: "working", shows: screen("working") });
    await session.open(CONFIG, "replay");
    expect(shown()).toBe("full-access");
    await session.live.reconcile();
    expect(shown()).toBe("full-access");
    expect(terminal.reads).toBe(0);
  });

  it("follows switches in the terminal and drops a label that is gone", async () => {
    const { session, show, shown, configs } = makeSession({ shows: ACCEPT_EDITS });
    await session.open(CONFIG, "replay");
    expect(shown()).toBe("accept-edits");
    await show(PLAN);
    expect(shown()).toBe("plan");
    // A panel, a narrow pane and a screen Mux does not know leave it as it was.
    const published = configs().length;
    for (const next of [USAGE_PANEL, NARROW, "unrelated output"]) await show(next);
    expect(configs()).toHaveLength(published);
    expect(shown()).toBe("plan");
    // The footer is there in full and names no mode.
    await show(UNLABELLED);
    expect(configs()).toHaveLength(published + 1);
    expect(shown()).toBeUndefined();
    expect(session.config.effectiveConfig()).toEqual({ model: "gemini-4-neon", thinkingOption: "high" });
    expect(configs().at(-1)).toMatchObject({ model: "gemini-4-neon", thinkingOption: "high" });
    await show(ACCEPT_EDITS);
    expect(shown()).toBe("accept-edits");
  });

  it("keeps a launch choice the screen never showed, and clears it once it was seen and is gone", async () => {
    const unseen = makeSession({ launch: true, flags: ["--mode", "auto"] });
    await unseen.session.create(CONFIG, "skip");
    await unseen.show(UNLABELLED);
    expect(unseen.session.config.effectiveConfig().mode).toBe("plan");

    const seen = makeSession({ launch: true, flags: ["--mode", "plan"], shows: PLAN });
    await seen.session.create(CONFIG, "skip");
    await seen.show(PLAN);
    await seen.show(UNLABELLED);
    expect(seen.session.config.effectiveConfig().mode).toBeUndefined();
  });

  it("believes neither the footer nor the saved mode without the process arguments", async () => {
    const { session, show, configs } = makeSession({ argv: null, shows: PLAN });
    await session.open(CONFIG, "replay");
    await show(PLAN);
    for (const config of configs()) expect(config).not.toHaveProperty("mode");
  });

  it("shows no mode for an unlabelled session without the flag", async () => {
    const { session, configs } = makeSession();
    await session.open(CONFIG, "replay");
    await session.live.reconcile();
    for (const config of configs()) expect(config).not.toHaveProperty("mode");
  });
});
