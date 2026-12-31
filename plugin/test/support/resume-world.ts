import { randomUUID } from "node:crypto";
import type { ProviderEvent, ProviderPrompt, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { LocalProcess } from "../../server/backend/local-processes.js";
import type { AgentInfo } from "../../server/backend/protocol.js";
import type { BackendCapabilities } from "../../server/backend/pane-backend.js";
import { BackendError } from "../../server/backend/types.js";
import type { Binding } from "../../server/binding.js";
import { isUuidSessionId } from "../../server/harness/kit/past-session-scan.js";
import type { HarnessAdapter } from "../../server/harness/types.js";
import { launchAgent } from "../../server/launch.js";
import { MuxHarnessSession } from "../../server/session.js";
import type { SessionDeps } from "../../server/session-types.js";
import { mockBackendRequest } from "../fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "../fake-harness.js";

/** A reopened or newly resumed chat over a fake terminal side. Callers close the sessions with `closeResumeSessions`. */
export const CWD = "/work";
export const OLD = "old-term";
const MODES = {
  defaultMode: "default",
  modes: [
    { id: "default", label: "Default", description: "ask" },
    { id: "acceptEdits", label: "Accept edits", description: "edits" },
    { id: "bypass", label: "Bypass", description: "no questions", isUnattended: true },
  ],
};

export const paneOf = (terminalId: string, paneId: string) => ({
  pane_id: paneId, terminal_id: terminalId, workspace_id: "w1", tab_id: "t1", focused: false, cwd: CWD, foreground_cwd: CWD,
  agent_status: "unknown", revision: 1,
});

/** The terminal side of one resumed chat: what runs, what the process table shows and what a launch does. */
export class World {
  readonly ref = randomUUID();
  readonly store = new FakeTranscript();
  agents: AgentInfo[] = [];
  panes: ReturnType<typeof paneOf>[] = [];
  processes: LocalProcess[] = [];
  /** Session ids each pid of `processes` has open; null = it can't be told. */
  open: Record<number, string[] | null> = {};
  processesDown = false;
  /** The backend reports the bound pane's process as running on another host. */
  remoteProcess = false;
  finishedUnseen: SessionDeps["finishedUnseen"];
  /** Terminals a session took ownership of. */
  readonly claimed: string[] = [];
  down: Error | null = null;
  disabledBackend = false;
  /** "ok" starts the agent; "lost" never answers and nothing appears; "silent" starts one that names no session; "asks" one that opens with a question. */
  start: "ok" | "lost" | "silent" | "asks" = "ok";
  startGate: Promise<void> | null = null;
  enabled = true;
  directoryMissing = false;
  /** A backend that can identify processes on a remote host. */
  remoteCapable = false;
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  subscriptions = 0;
  private made = 0;
  adapter: HarnessAdapter;
  /** The start-time identity a live process has; unset reads the real one. */
  processId: ((pid: number) => Promise<string>) | null = null;
  readonly events: ProviderEvent[] = [];

  constructor(permissionModes = true) {
    this.store.set([{ id: "u1", kind: "user", text: "Earlier question" }, { id: "a1", kind: "assistant", text: "Earlier answer" }]);
    this.adapter = {
      ...makeFakeAdapter(this.store, permissionModes ? { permissionModes: MODES } : {}),
      launch: { kind: "fake", args: (config) => [...(config.model ? ["--model", config.model] : []), ...(config.mode ? ["--mode", config.mode] : [])] },
      resumeArgs: (ref) => ["--resume", ref.value],
      pastSessions: {
        processNames: ["fake"],
        isSessionId: isUuidSessionId,
        list: async () => ({ sessions: [{ id: this.ref, ref: { kind: "id", value: this.ref }, title: "t", updatedAtMs: 1 }], truncated: false }),
        openSessions: async ({ pid }) => (pid in this.open ? this.open[pid]! : []),
      },
      inspectInput: async ({ pid }) => ({ pid, instanceId: `instance-${pid}` }),
    };
  }

  agent(terminalId: string, paneId: string, session: string | null, name = "paseo-a"): AgentInfo {
    return {
      terminal_id: terminalId, pane_id: paneId, name, agent: "fake", agent_status: "idle", interactive_ready: true,
      workspace_id: "w1", tab_id: "t1", focused: false, revision: 1,
      ...(session ? { agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: session } } : {}),
    } as AgentInfo;
  }

  /** Backend calls the launch or a delivery made (the list a resume check reads is not one). */
  writes(): number { return this.count("workspace.create") + this.count("tab.create") + this.count("agent.start") + this.count("agent.prompt"); }
  count(method: string): number { return this.calls.filter((call) => call.method === method).length; }
  paramsOf(method: string): Record<string, unknown>[] { return this.calls.filter((call) => call.method === method).map((call) => call.params); }

  private request = mockBackendRequest(async (method, params = {}) => {
    this.calls.push({ method, params });
    if (this.down) throw this.down;
    switch (method) {
      case "agent.list":
        return { type: "agent_list", agents: this.agents };
      case "pane.list":
        if (params.backend !== undefined && this.disabledBackend) throw new BackendError("unavailable", "that backend is disabled");
        return { type: "pane_list", panes: this.panes };
      case "workspace.create":
      case "tab.create": {
        this.made += 1;
        const root = paneOf(`new-term-${this.made}`, `new-pane-${this.made}`);
        this.panes.push(root);
        return method === "tab.create"
          ? { type: "tab_created", tab: { tab_id: "t1", workspace_id: "w1" }, root_pane: root }
          : { type: "workspace_created", workspace: { workspace_id: "w1" }, tab: { tab_id: "t1" }, root_pane: root };
      }
      case "agent.start": {
        await this.startGate;
        const pane = this.panes.find((candidate) => candidate.pane_id === params.pane_id)!;
        if (this.start === "lost") throw new BackendError("timeout", "no reply");
        this.agents.push(this.agent(pane.terminal_id, pane.pane_id, this.start === "silent" ? null : this.ref, String(params.name)));
        if (this.start === "asks") this.agents.at(-1)!.agent_status = "blocked";
        return { type: "agent_started", agent: this.agents.at(-1), argv: [] };
      }
      case "agent.get": {
        const found = this.agents.find((candidate) => candidate.name === params.target || candidate.pane_id === params.target);
        if (!found) throw new BackendError("agent_not_found", "no such agent");
        return { type: "agent_info", agent: found };
      }
      case "pane.process_info": {
        const pid = String(params.pane_id).startsWith("new-") ? 200 : 100;
        return { type: "pane_process_info", process_info: {
          pane_id: params.pane_id, shell_pid: 1, foreground_process_group_id: pid, tty: pid === 200 ? "/dev/pts/9" : "/dev/pts/1", foreground_processes: [{ pid, name: "fake" }] } };
      }
      case "pane.process_identity":
        return { type: "pane_process_identity", supported: true, remote: this.remoteProcess, host: this.remoteProcess ? "box" : null, pid: 100, instanceId: "instance-100", tty: "/dev/pts/1" };
      case "agent.prompt":
        return { type: "agent_prompted", agent: this.agents.find((candidate) => candidate.pane_id === params.target) };
      case "workspace.close":
        return { type: "ok" };
      case "pane.read":
        return { type: "pane_read", read: { pane_id: params.pane_id, text: "" } };
      default:
        throw new BackendError("unknown_method", method);
    }
  });

  private listProcesses = async () => {
    if (this.processesDown) throw new Error("ps timed out");
    return this.processes;
  };

  deps(): SessionDeps {
    let t = 0;
    return {
      adapter: this.adapter,
      listAgents: async () => { if (this.down) throw this.down; return structuredClone(this.agents); },
      request: this.request,
      subscribe: async (_descriptors, options) => {
        this.subscriptions += 1;
        return {
          close() {},
          [Symbol.asyncIterator]: async function* () {
            await new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve(), { once: true }));
          },
        };
      },
      emit: (event) => this.events.push(event),
      isEnabled: async () => this.enabled,
      claimPane: (terminalId) => this.claimed.push(terminalId) > 0,
      resumeCheck: { host: { home: "/h", env: {} }, listProcesses: this.listProcesses, processAlive: () => true },
      ...(this.finishedUnseen ? { finishedUnseen: this.finishedUnseen } : {}),
      ...(this.processId ? { readProcessInstanceId: this.processId } : {}),
      ...(this.remoteCapable ? { capabilities: () => ({ processIdentity: { remote: true } }) as BackendCapabilities } : {}),
      bindHistoryDelayMs: 60_000,
      transcriptIdleSettleMs: 20,
      launch: (config, signal) => launchAgent({
        request: this.request,
        now: () => (t += 10),
        sleep: async (ms) => { t += ms; },
        makeName: () => "paseo-a",
        checkDirectory: async () => { if (this.directoryMissing) throw new Error("ENOENT"); },
        realpath: async (path) => path,
        resume: { host: { home: "/h", env: {} }, listProcesses: this.listProcesses, processAlive: () => true },
      }, this.adapter, config, signal),
    };
  }

  binding(over: Partial<Binding> = {}): Binding {
    return {
      harness: this.adapter.id, terminalId: OLD, agentName: "demo", sessionRef: { kind: "id", value: this.ref }, cwd: CWD,
      submittedMessages: {}, occupant: { pid: 100, tty: "/dev/pts/1", instanceId: "instance-100" }, importTitled: true, ...over,
    };
  }

  /** Reopen the chat from persistence, as `handleReopenSession` does. `saved` replaces the whole binding. */
  async reopen(options: { config?: Partial<ProviderSessionConfig>; binding?: Partial<Binding>; saved?: Binding } = {}): Promise<MuxHarnessSession> {
    const session = new MuxHarnessSession("s", options.saved ?? this.binding(options.binding), this.deps());
    sessions.push(session);
    const config: ProviderSessionConfig = { cwd: CWD, env: { PASEO_AGENT_ID: "agent-1" }, mcpServers: {}, settings: {}, persist: true, ...options.config };
    session.resume.allow(config);
    await session.open(config, "replay", "open");
    return session;
  }

  refused() {
    return this.events.flatMap((event) => event.type === "session.prompt_result" && event.result.type === "failed"
      ? [{ id: event.clientMessageId, ...event.result.error }]
      : []);
  }
  notices() { return this.events.flatMap((event) => (event.type === "session.notice" ? [event.notice] : [])); }
  rows() { return this.events.flatMap((event) => (event.type === "timeline.item" && "text" in event.item ? [event.item.text] : [])); }
  persisted() {
    const last = this.events.filter((event) => event.type === "session.persistence").at(-1);
    return last?.type === "session.persistence" ? (last.persistence.data as unknown as Binding) : null;
  }
}

export const sessions: MuxHarnessSession[] = [];
export function closeResumeSessions(): void {
  for (const session of sessions.splice(0)) session.close();
}

export const prompt = (id: string, text = "hello", delivery: ProviderPrompt["delivery"] = "auto"): ProviderPrompt =>
  ({ clientMessageId: id, delivery, input: { type: "message", content: [{ type: "text", text }] } });
export const gate = () => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
};
