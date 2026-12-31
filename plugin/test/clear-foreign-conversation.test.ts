/**
 * `/clear` reuses the origin chat's pane only while that pane still runs the chat's own conversation. Real provider,
 * freeze, `resetAgentInPane` and `launchAgent`; the terminal, the transcript, the local process table and Paseo's
 * record of each chat are faked. Paseo copies persistence into that record only on a few events, modelled here by the
 * first open and `session.config`.
 */
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderConnection, ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentInfoSchema, type AgentInfo } from "../server/backend/protocol.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { isOriginsConversation, originOwnerOf } from "../server/origin-owner.js";
import { MUX_BIND_OPTION } from "../shared/model.js";
import { FakeBackend, type FakeRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { savedChat } from "./support/origin-owner.js";
import { createSocketProvider } from "./support/socket-backend.js";

vi.mock("../server/backend/process-instance.js", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  processInstanceId: async (pid: number) => `${pid}@start`,
  readLiveLocalProcess: async (pid: number) => ({ pid, name: "bash", argv: ["bash"], cmdline: "bash", instanceId: `${pid}@start` }),
}));

const PANE = "tmux:%1";
const OWN = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const THIRD = "33333333-3333-4333-8333-333333333333";
const NEW_PANE_SESSION = "99999999-9999-4999-8999-999999999999";
const SHELL_PID = 10;
const WAIT = { timeout: 12_000, interval: 20 } as const;

const cleanups: Array<() => Promise<void>> = [];
let world: World;
beforeEach(() => {
  // Nothing may signal a real process.
  vi.spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number) => {
    if (signal !== 0 && signal !== undefined) world.onSignal(pid);
    return true;
  });
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

/** The terminal side. `originWrites` holds everything sent to the origin pane that could change what runs in it. */
class World {
  session = OWN;
  pid = 42;
  alive = true;
  argv = ["claude"];
  readonly originWrites: string[] = [];
  newPanes = 0;
  paneLists = 0;
  /** Runs at the writability check, the last backend call before SIGTERM. */
  beforeSignal: () => void = () => {};
  /** Runs at the draft check's screen read, after the reset's first look at the session. */
  beforeTyping: (() => void) | null = null;
  private extra: Array<{ pane: string; name: string; pid: number }> = [];
  private sessions = 0;
  constructor(readonly cwd: string) {}

  onSignal(pid: number): void {
    this.originWrites.push("SIGTERM");
    if (pid === this.pid) this.alive = false;
  }

  private nextSession(): string {
    return `44444444-4444-4444-8444-${String(++this.sessions).padStart(12, "0")}`;
  }

  private agent(pane: string, pid: number, session: string, name: string) {
    return {
      terminal_id: pane, pane_id: pane, workspace_id: "tmux:ws:$0", tab_id: `tmux:tab:@${pane.slice(-1)}`, name,
      agent: "claude", agent_status: "idle", focused: true, interactive_ready: true, cwd: this.cwd, revision: pid,
      ...(session ? { agent_session: { source: "tmux:claude", agent: "claude", kind: "id", value: session } } : {}),
    };
  }

  private agents() {
    return [
      ...(this.alive ? [this.agent(PANE, this.pid, this.session, "agent-one")] : []),
      ...this.extra.filter((e) => e.pid).map((e) => this.agent(e.pane, e.pid, NEW_PANE_SESSION, e.name)),
    ];
  }

  private pane(id: string) {
    return { pane_id: id, terminal_id: id, workspace_id: "tmux:ws:$0", tab_id: `tmux:tab:@${id.slice(-1)}`, focused: false,
      cwd: this.cwd, foreground_cwd: this.cwd, agent_status: "unknown", revision: 1 };
  }

  install(backend: FakeBackend): void {
    const on = (method: string, answer: (req: FakeRequest) => unknown) =>
      backend.handle(method, (req, stream) => void stream.end(`${JSON.stringify({ id: req.id, result: answer(req) })}\n`));
    on("agent.list", () => ({ type: "agent_list", agents: this.agents() }));
    on("agent.get", (req) => ({ type: "agent_info", agent: this.agents().find((a) => a.name === req.params.target || a.pane_id === req.params.target) }));
    on("agent.rename", () => ({ type: "ok" }));
    on("pane.list", () => {
      this.paneLists++;
      return { type: "pane_list", panes: [this.pane(PANE), ...this.extra.map((e) => this.pane(e.pane))] };
    });
    on("pane.read", (req) => {
      if (this.paneLists > 0) this.beforeTyping?.();
      return { type: "pane_read", read: { pane_id: req.params.pane_id, text: "❯ \n" } };
    });
    on("pane.process_info", (req) => {
      const id = String(req.params.pane_id);
      const pid = id === PANE ? (this.alive ? this.pid : SHELL_PID) : this.extra.find((e) => e.pane === id)?.pid || SHELL_PID;
      const proc = pid === SHELL_PID
        ? { pid, name: "bash", argv: ["bash"] }
        : { pid, name: "claude", argv0: "claude", argv: id === PANE ? this.argv : ["claude"] };
      return { type: "pane_process_info", process_info: { pane_id: id, shell_pid: SHELL_PID, foreground_process_group_id: pid, foreground_processes: [proc] } };
    });
    on("pane.send_keys", (req) => {
      const keys = (req.params.keys ?? []) as string[];
      if (keys.length && req.params.pane_id === PANE) this.originWrites.push(`keys ${keys.join(" ")}`);
      if (!keys.length) this.beforeSignal();
      return { type: "ok" };
    });
    on("agent.prompt", (req) => {
      const pane = String(req.params.target);
      if (pane === PANE) this.originWrites.push(String(req.params.text));
      if (pane === PANE && req.params.text === "/clear") this.session = this.nextSession();
      return { type: "agent_prompted", agent: this.agents().find((a) => a.pane_id === pane) };
    });
    on("agent.start", (req) => {
      const pane = String(req.params.pane_id);
      if (pane === PANE) {
        this.originWrites.push("agent.start");
        Object.assign(this, { alive: true, pid: this.pid + 100, argv: ["claude", ...((req.params.args ?? []) as string[])], session: this.nextSession() });
      } else {
        Object.assign(this.extra.find((e) => e.pane === pane)!, { pid: 600, name: String(req.params.name) });
      }
      return { type: "agent_started", agent: this.agents().find((a) => a.pane_id === pane), argv: [] };
    });
    const create = (kind: "workspace" | "tab") => () => {
      const pane = `tmux:%${++this.newPanes + 1}`;
      this.extra.push({ pane, name: "", pid: 0 });
      const tab = { tab_id: `tmux:tab:@${pane.slice(-1)}`, workspace_id: "tmux:ws:$0" };
      return kind === "tab"
        ? { type: "tab_created", tab, root_pane: this.pane(pane) }
        : { type: "workspace_created", workspace: { workspace_id: "tmux:ws:$0" }, tab, root_pane: this.pane(pane) };
    };
    on("workspace.create", create("workspace"));
    on("tab.create", create("tab"));
    on("workspace.list", () => ({ type: "workspace_list", workspaces: [] }));
  }
}

function makeAdapter(transcript: FakeTranscript): HarnessAdapter {
  const fake = makeFakeAdapter(transcript, { id: "claude" });
  // The real Claude Code adapter (launch args, `/clear`, draft guard, delivery) over a fake transcript and process.
  return {
    ...claudeAdapter,
    resolveTranscript: fake.resolveTranscript,
    openTranscript: fake.openTranscript,
    nativeSessionKey: fake.nativeSessionKey,
    turnEvidence: fake.turnEvidence,
    inspectInput: async ({ pid }) => ({ pid, instanceId: `${pid}@start` }),
    isOccupant: (p) => p.foreground_processes.some((q) => q.name === "claude"),
    snapshotApprovals: undefined,
    resolveApproval: undefined,
    readConfig: undefined,
    configure: undefined,
    readCatalog: undefined,
    awaitLaunchedInput: undefined,
    pastSessions: {
      processNames: ["claude-none"],
      isSessionId: () => true,
      list: async () => ({ sessions: [{ id: OWN, ref: { kind: "id", value: OWN }, title: "t", updatedAtMs: 1 }], truncated: false }),
      openSessions: async () => [],
    },
  } as HarnessAdapter;
}

interface Chat {
  archivedAt: string | null;
  persistence?: unknown;
  metadata: Record<string, unknown>;
  /** The providerOptions Paseo stored: patches merged, `null` deletes. Copied into the `/clear` draft. */
  options: Record<string, unknown>;
}

async function setup(prepare: (w: World) => void = () => {}) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pmx-foreign-clear-")));
  cleanups.push(() => rm(cwd, { recursive: true, force: true }));
  const w = new World(cwd);
  world = w;
  prepare(w);
  const backend = await FakeBackend.create();
  w.install(backend);
  cleanups.push(() => backend.close());
  const transcript = new FakeTranscript();
  const adapter = makeAdapter(transcript);
  const chats = new Map<string, Chat>();
  const agentOf = new Map<string, string>();
  const reported = new Map<string, unknown>();
  const events: ProviderEvent[] = [];
  const chat = (agentId: string): Chat => {
    const found = chats.get(agentId) ?? { archivedAt: null, metadata: {}, options: {} };
    chats.set(agentId, found);
    return found;
  };
  const stored = (persistence: unknown) => ({ sessionId: "plugin:chat", metadata: { pluginProviderPersistence: persistence } });
  const record = (event: ProviderEvent) => {
    events.push(event);
    if (event.type !== "session.opened" && event.type !== "session.persistence" && event.type !== "session.config") return;
    const agentId = agentOf.get(event.sessionId);
    if (event.type !== "session.config") reported.set(event.sessionId, event.persistence);
    if (!agentId) return;
    const saved = chat(agentId);
    if (event.type === "session.opened") saved.persistence = event.persistence;
    if (event.type !== "session.config") return;
    saved.persistence = reported.get(event.sessionId);
    for (const [key, value] of Object.entries(event.config.providerOptions ?? {})) {
      if (value === null) delete saved.options[key];
      else saved.options[key] = value;
    }
  };

  const connect = async () => {
    const provider = createSocketProvider(adapter, async () => backend.socketPath, {
      ignoreDraftControlsProbe: true,
      openSessions: new OpenSessions(),
      isAgentArchived: (id) => Boolean(chats.get(id)?.archivedAt),
      getPaseo: () => ({
        agents: {
          ref: (id: string) => ({
            respondToPermission: async () => {},
            setMetadata: async (patch) => void Object.assign(chat(id).metadata, patch),
            refresh: async () => {
              const saved = chat(id);
              return { agent: { id, archivedAt: saved.archivedAt, persistence: stored(saved.persistence), metadata: saved.metadata } };
            },
          }),
          list: (async () => ({
            entries: [...chats].filter(([, saved]) => !saved.archivedAt && saved.persistence).map(([id, saved]) => ({
              agent: { id, provider: "mux-claude", cwd, title: id, archivedAt: null, updatedAt: "2026-12-29T00:00:00Z",
                lastUserMessageAt: null, persistence: stored(saved.persistence) },
            })),
            pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
          })) as never,
        },
      }),
    });
    const connection = await provider.connect({ versions: [1], capabilities: ["session.list", "session.persistence", "prompt.message"] });
    cleanups.push(async () => void (await connection.close()));
    connection.onEvent(record);
    return connection;
  };
  let connection: ProviderConnection = await connect();

  const open = async (sessionId: string, agentId: string | null, options: Record<string, unknown>, persistence?: unknown) => {
    if (agentId) agentOf.set(sessionId, agentId);
    await connection.send({
      type: "session.open", requestId: `open-${sessionId}`, sessionId, history: persistence ? "replay" : "skip",
      config: { cwd, env: agentId ? { PASEO_AGENT_ID: agentId } : {}, mcpServers: {}, settings: {}, persist: true,
        providerOptions: options as ProviderSessionConfig["providerOptions"] },
      ...(persistence ? { persistence: persistence as never } : {}),
    });
    await vi.waitFor(() => expect(events.some((e) =>
      (e.type === "session.ready" || e.type === "request.failed") && e.requestId === `open-${sessionId}`)).toBe(true), WAIT);
  };
  const close = async (sessionId: string) => {
    await connection.send({ type: "session.close", requestId: `close-${sessionId}`, sessionId });
    await vi.waitFor(() => expect(events.some((e) => e.type === "request.completed" && e.requestId === `close-${sessionId}`)).toBe(true), WAIT);
  };
  const bind = (sessionId: string, agentId: string) => open(sessionId, agentId, { [MUX_BIND_OPTION]: { terminalId: PANE, paneId: PANE } });
  /** `notify` stands in for the live loop's periodic reconcile (30 s fallback). */
  const until = (check: () => void) => vi.waitFor(() => { transcript.notify(); check(); }, WAIT);
  const frozen = (sessionId: string) => until(() => expect(events.some((e) =>
    e.type === "session.notice" && e.sessionId === sessionId && e.notice.id === "history-or-agent-unavailable")).toBe(true));
  /** Daemon restart: a new provider reopens the chat from what it last reported. */
  const restart = async (sessionId: string, agentId: string, next: string) => {
    await connection.close();
    connection = await connect();
    await open(next, agentId, { ...chat(agentId).options }, reported.get(sessionId));
  };
  /**
   * Paseo's `/clear`: archive and close the chat, then create the replacement with the copied options. `eager` also
   * opens the draft first, whose probe resets the pane before there is a message.
   */
  const clear = async (sessionId: string, agentId: string, how: How, next = "new") => {
    const copied = { ...chat(agentId).options };
    await close(sessionId);
    chat(agentId).archivedAt = how === "eager" ? new Date().toISOString() : "2026-01-01T00:00:00Z";
    if (how === "eager") {
      const before = w.paneLists;
      await open(`probe-${next}`, null, copied);
      // The reset has started once it looks for the pane; the create below waits for it to finish.
      await vi.waitFor(() => expect(w.paneLists).toBeGreaterThan(before), WAIT);
    }
    await open(`s-${next}`, `paseo-${next}`, copied);
    expect(events.some((e) => e.type === "session.ready" && e.requestId === `open-s-${next}`)).toBe(true);
  };
  const say = async (sessionId: string, text: string) => connection.send({
    type: "session.prompt", sessionId, prompt: { clientMessageId: `m-${text}`, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } },
  });
  return { w, chat, bind, open, close, frozen, until, restart, clear, say };
}

type How = "first message" | "eager";
type Rig = Awaited<ReturnType<typeof setup>>;

/** Each leaves chat `paseo-1` on a pane that no longer runs its conversation, and returns that chat's session id. */
const MOVED: Array<[string, (t: Rig) => Promise<string>, ((w: World) => void)?]> = [
  ["the session changed in the same process", async (t) => {
    t.w.session = OTHER;
    await t.frozen("s1");
    return "s1";
  }],
  ["the other session was started by argv, so only a restart could clear it", async (t) => {
    t.w.session = OTHER;
    await t.frozen("s1");
    return "s1";
  }, (w) => { w.argv = ["claude", "--resume", OWN]; }],
  ["another process replaced the agent", async (t) => {
    Object.assign(t.w, { pid: 77, session: OTHER });
    await t.frozen("s1");
    return "s1";
  }],
  ["the replacement was started with --resume", async (t) => {
    Object.assign(t.w, { pid: 77, session: OTHER, argv: ["claude", "--dangerously-skip-permissions", "--resume", OTHER] });
    await t.frozen("s1");
    return "s1";
  }],
  ["the replacement reports no session", async (t) => {
    Object.assign(t.w, { pid: 77, session: "" });
    await t.frozen("s1");
    return "s1";
  }],
  // With no transcript to watch the chat has not noticed yet, so this is the reset's own check.
  ["a chat that never had a session finds another process", async (t) => {
    t.w.pid = 77;
    return "s1";
  }, (w) => { w.session = ""; }],
  ["a second chat on the pane is stale too", async (t) => {
    t.w.session = OTHER;
    await t.frozen("s1");
    await t.bind("s-other", "paseo-other");
    t.w.session = THIRD;
    await t.frozen("s-other");
    await t.close("s-other");
    return "s1";
  }],
  ["the session changed, then the daemon restarted", async (t) => {
    t.w.session = OTHER;
    await t.frozen("s1");
    await t.restart("s1", "paseo-1", "s1r");
    return "s1r";
  }],
  ["the process changed, then the daemon restarted", async (t) => {
    Object.assign(t.w, { pid: 77, session: OTHER });
    await t.frozen("s1");
    await t.restart("s1", "paseo-1", "s1r");
    return "s1r";
  }],
];

describe.each<How>(["first message", "eager"])("/clear after the pane moved on (%s)", (how) => {
  it.each(MOVED)("starts in a new pane and leaves the old one alone when %s", async (_name, move, prepare) => {
    const t = await setup(prepare);
    await t.bind("s1", "paseo-1");
    const sessionId = await move(t);
    await t.clear(sessionId, "paseo-1", how);
    expect(t.w.originWrites).toEqual([]);
    expect(t.w.newPanes).toBe(1);
  }, 30_000);
});

describe("/clear of a chat that still owns its pane", () => {
  it.each<How>(["first message", "eager"])("reuses it, again from the replacement chat (%s)", async (how) => {
    const t = await setup();
    await t.bind("s1", "paseo-1");
    await t.clear("s1", "paseo-1", how);
    expect(t.w.originWrites).toEqual(["/clear"]);
    await t.clear("s-new", "paseo-new", how, "third");
    expect(t.w.originWrites).toEqual(["/clear", "/clear"]);
    expect(t.w.newPanes).toBe(0);
  }, 30_000);

  it("reuses it right after the chat followed its own /clear, before any turn", async () => {
    const t = await setup();
    await t.bind("s1", "paseo-1");
    await t.say("s1", "/clear");
    await t.until(() => expect(JSON.stringify(t.chat("paseo-1").persistence)).toContain("44444444-4444-4444-8444-000000000001"));
    await t.clear("s1", "paseo-1", "first message");
    expect(t.w.originWrites).toEqual(["/clear", "/clear"]);
    expect(t.w.newPanes).toBe(0);
  }, 30_000);

  it("reuses it after a daemon restart", async () => {
    const t = await setup();
    await t.bind("s1", "paseo-1");
    await t.restart("s1", "paseo-1", "s1r");
    await t.clear("s1r", "paseo-1", "first message");
    expect(t.w.originWrites).toEqual(["/clear"]);
    expect(t.w.newPanes).toBe(0);
  }, 30_000);

  it("restarts the same process in it when the chat never had a session", async () => {
    const t = await setup((w) => { w.session = ""; });
    await t.bind("s1", "paseo-1");
    await t.clear("s1", "paseo-1", "first message");
    expect(t.w.originWrites).toEqual(["SIGTERM", "agent.start"]);
    expect(t.w.newPanes).toBe(0);
  }, 30_000);

  it("types nothing when the session changes while the input box is being checked", async () => {
    const t = await setup();
    await t.bind("s1", "paseo-1");
    t.w.paneLists = 0; // the reset starts by listing the panes
    const typing = vi.fn(() => { t.w.session = OTHER; });
    t.w.beforeTyping = typing;
    await t.clear("s1", "paseo-1", "first message");
    expect(typing).toHaveBeenCalled();
    expect(t.w.originWrites).toEqual([]);
    expect(t.w.newPanes).toBe(1);
  }, 30_000);

  it("sends no signal when the session changes while the restart is being checked", async () => {
    const t = await setup((w) => { w.argv = ["claude", "--resume", OWN]; });
    await t.bind("s1", "paseo-1");
    t.w.beforeSignal = () => { t.w.session = OTHER; };
    await t.clear("s1", "paseo-1", "first message");
    expect(t.w.originWrites).toEqual([]);
    expect(t.w.newPanes).toBe(1);
  }, 30_000);
});

describe("what a chat's saved record says it owns", () => {
  const ref = (value: string) => ({ kind: "id" as const, value });
  const bound = { pid: 42, instanceId: "42@start" };
  const agent = (session: string | null, unreadable = false): AgentInfo => AgentInfoSchema.parse({
    terminal_id: PANE, pane_id: PANE, agent: "claude", agent_status: "idle", workspace_id: "w", tab_id: "t", focused: true, revision: 1,
    ...(session ? { agent_session: { source: "s", agent: "claude", kind: "id", value: session } } : {}),
    ...(unreadable ? { agent_session_unreadable: true } : {}),
  });
  const owns = (record: Parameters<typeof originOwnerOf>[0], live: ReturnType<typeof agent>, instanceId = "42@start") =>
    isOriginsConversation(claudeAdapter, originOwnerOf(record, claudeAdapter, PANE), live, 42, instanceId);

  it("trusts neither copy of the ref over the other, since either may be behind", () => {
    const mirrored = (value: string) => ({ mux: { sessionRef: ref(value) } });
    const lazy = { persistence: savedChat("claude", PANE, null, bound) };
    expect(owns(lazy, agent(OTHER))).toBe(true); // never had a session: the same process is the conversation
    expect(owns({ ...lazy, metadata: mirrored(OWN) }, agent(OTHER))).toBe(false);
    expect(owns({ persistence: savedChat("claude", PANE, ref(OWN), bound), metadata: mirrored(OTHER) }, agent(OWN))).toBe(false);
    expect(owns({ persistence: savedChat("claude", PANE, ref(OWN), bound), metadata: mirrored(OWN) }, agent(OWN))).toBe(true);
  });

  it("owns nothing it cannot prove", () => {
    const saved = { persistence: savedChat("claude", PANE, ref(OWN), bound) };
    expect(owns(saved, agent(null))).toBe(false);
    expect(owns(saved, agent(OWN, true))).toBe(false);
    expect(owns({ persistence: savedChat("claude", "tmux:%9", ref(OWN), bound) }, agent(OWN))).toBe(false);
    expect(owns({ persistence: savedChat("codex", PANE, ref(OWN), bound) }, agent(OWN))).toBe(false);
    expect(owns({ persistence: null, metadata: { mux: { sessionRef: ref(OWN) } } }, agent(OWN))).toBe(false);
    expect(owns({ persistence: savedChat("claude", PANE, null) }, agent(null))).toBe(false);
    expect(owns({ persistence: savedChat("claude", PANE, null, bound) }, agent(null), "42@later")).toBe(false);
  });

  it("matches a session by the adapter's own rule", () => {
    const uuid = "019a0000-0000-7000-8000-000000000001";
    const path = { kind: "path" as const, value: `/h/.pi/agent/sessions/--w--/2026-12-30T00-00-00-000Z_${uuid}.jsonl` };
    const owner = originOwnerOf({ persistence: savedChat("pi", PANE, path) }, piAdapter, PANE);
    expect(isOriginsConversation(piAdapter, owner, agent(uuid), 42, null)).toBe(true);
  });
});
