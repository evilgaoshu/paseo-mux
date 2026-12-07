// A fake Pi runtime that loads the real companion and talks to it over a real private socket.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createPiInputCompanion, type PiApi, type PiCompanionOptions, type PiContext, type PiModel, type PiThinkingLevel,
} from "../harness-extension/pi.js";
import { inspectPiInput, piInputReachable, type PiInputDeps } from "../server/harness/pi/input.js";

// Failure messages look up the installed companion; point that away from the real profile.
process.env.PI_CODING_AGENT_DIR = path.join(os.tmpdir(), "p4h-pi-no-profile");

export const SESSION_FILE = "/tmp/pi-fixture-sessions/session.jsonl";
export const REF = { kind: "path" as const, value: SESSION_FILE };

export const MODELS: PiModel[] = [
  { provider: "anthropic", id: "claude-x", name: "Claude X", reasoning: true, contextWindow: 200_000 },
  { provider: "openrouter", id: "meta-llama/llama-4", name: "Llama 4", reasoning: false, contextWindow: 128_000 },
  { provider: "openai", id: "gpt-x", name: "GPT X", reasoning: true, thinkingLevelMap: { off: null, minimal: null, xhigh: "xhigh" }, contextWindow: 400_000 },
];

export class FakePi {
  handlers = new Map<string, ((event: never, ctx: PiContext) => void)[]>();
  sent: { text: string; options: unknown }[] = [];
  aborts = 0;
  idle = true;
  pending = false;
  draft = "";
  mode: PiContext["mode"] = "tui";
  sessionFile = SESSION_FILE;
  sessionId = "0199-fixture-session";
  leafId: string | null = "leaf-1";
  model: PiModel | undefined = MODELS[0];
  thinking: PiThinkingLevel = "medium";
  authed = new Set(["anthropic", "openrouter", "openai"]);
  found: [string, string][] = [];
  setModelCalls = 0;
  notifications: { message: string; type?: "info" | "warning" | "error" }[] = [];
  /** What Pi does after the handoff; by default it records the user message on the next tick. */
  onSend: (text: string) => void = (text) => setImmediate(() => {
    this.emit("agent_start", { type: "agent_start" });
    this.emit("message_start", { message: { role: "user", content: [{ type: "text", text }] } });
  });
  onAbort: () => void = () => { this.idle = true; this.emit("agent_settled", { type: "agent_settled" }); };
  setModelImpl: (model: PiModel) => Promise<boolean> = async (model) => {
    if (!this.authed.has(model.provider)) return false;
    this.model = model;
    return true;
  };

  context: PiContext = (() => {
    const self = this;
    return {
      get mode() { return self.mode; },
      get model() { return self.model; },
      ui: { getEditorText: () => self.draft, notify: (message, type) => { self.notifications.push({ message, type }); } },
      sessionManager: { getSessionFile: () => self.sessionFile, getSessionId: () => self.sessionId, getLeafId: () => self.leafId },
      modelRegistry: {
        getAvailable: () => MODELS.filter((model) => self.authed.has(model.provider)),
        find: (provider: string, id: string) => { self.found.push([provider, id]); return MODELS.find((m) => m.provider === provider && m.id === id); },
        hasConfiguredAuth: (model: PiModel) => self.authed.has(model.provider),
      },
      isIdle: () => self.idle,
      hasPendingMessages: () => self.pending,
      abort: () => { self.aborts++; self.onAbort(); },
    };
  })();

  api: PiApi = {
    on: (event: string, handler: (event: never, ctx: PiContext) => void) => {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
    },
    sendUserMessage: (text, options) => { this.sent.push({ text, options }); this.onSend(text); },
    setModel: (model) => { this.setModelCalls++; return this.setModelImpl(model); },
    getThinkingLevel: () => this.thinking,
    setThinkingLevel: (level) => { this.thinking = level; },
  };

  emit(event: string, payload: object = {}): void {
    for (const handler of this.handlers.get(event) ?? []) handler(payload as never, this.context);
  }
}

const cleanups: (() => Promise<void> | void)[] = [];
export async function cleanupPi(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}

export async function tempBase(): Promise<string> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "p4h-pi-"));
  cleanups.push(() => fs.rm(base, { recursive: true, force: true }));
  return base;
}

export async function waitFor(done: () => Promise<boolean> | boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not reached");
}

export async function startPi(options: PiCompanionOptions = {}, prepare?: (pi: FakePi) => void) {
  const base = options.socketBases?.[0] ?? await tempBase();
  const pi = new FakePi();
  prepare?.(pi);
  createPiInputCompanion({
    socketBases: [base], env: { HC_TERMINAL_ID: "t1" }, evidenceMs: 120, holdMs: 500, settleMs: 200, ...options,
  })(pi.api);
  cleanups.push(() => pi.emit("session_shutdown", { reason: "quit" }));
  const deps: PiInputDeps = { socketBases: options.socketBases ?? [base], processIdentity: async (pid) => `${pid}@fixture` };
  pi.emit("session_start", { reason: "startup" });
  const directory = path.join(base, `pi-input-${process.pid}`);
  return {
    pi, base, deps, directory, socket: path.join(directory, "sock"),
    /** Wait for the endpoint, then run the real handshake. */
    async connect() {
      await waitFor(() => piInputReachable(process.pid, deps));
      return inspectPiInput(process.pid, REF, undefined, deps);
    },
  };
}
