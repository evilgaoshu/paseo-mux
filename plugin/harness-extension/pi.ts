// paseo-mux Pi input companion. Installed into Pi's extensions directory by paseo-mux/plugin (scripts/install-pi-companion.mjs); do not edit the installed copy.
// Identity, readiness and draft checks run inside the TUI process; draft bytes never leave it. Extension dialogs stay
// terminal-only: this only observes that one is open. Node built-ins only: no runtime package imports.
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

// The slice of Pi 1.7.0's extension API used here. A development-only check (see the S2 report) proves that Pi's own
// `ExtensionAPI`/`ExtensionContext` satisfy these shapes, so no Pi package is needed to build or run the plugin.
export type PiThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export interface PiModel {
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
  thinkingLevelMap?: Partial<Record<PiThinkingLevel, string | null>>;
  contextWindow: number;
}
export interface PiContext {
  mode: "tui" | "rpc" | "json" | "print";
  ui: { getEditorText(): string; notify(message: string, type?: "info" | "warning" | "error"): void };
  sessionManager: { getSessionFile(): string | undefined; getSessionId(): string; getLeafId(): string | null };
  modelRegistry: { getAvailable(): PiModel[]; find(provider: string, modelId: string): PiModel | undefined; hasConfiguredAuth(model: PiModel): boolean };
  model: PiModel | undefined;
  isIdle(): boolean;
  hasPendingMessages(): boolean;
  abort(): void;
}
type Handler<E> = (event: E, ctx: PiContext) => void;
export interface PiApi {
  on(event: "session_start", handler: Handler<{ reason: "startup" | "reload" | "new" | "resume" | "fork" }>): unknown;
  on(event: "session_shutdown", handler: Handler<{ reason: "quit" | "reload" | "new" | "resume" | "fork" }>): unknown;
  on(event: "agent_start", handler: Handler<{ type: "agent_start" }>): unknown;
  on(event: "agent_settled", handler: Handler<{ type: "agent_settled" }>): unknown;
  on(event: "message_start", handler: Handler<{ message: object }>): unknown;
  on(event: "ui_prompt_start", handler: Handler<{ type: "ui_prompt_start" }>): unknown;
  on(event: "ui_prompt_end", handler: Handler<{ type: "ui_prompt_end" }>): unknown;
  sendUserMessage(content: string, options?: { expandPromptTemplates?: boolean; deliverAs?: "steer" | "followUp" }): void;
  setModel(model: PiModel): Promise<boolean>;
  getThinkingLevel(): PiThinkingLevel;
  setThinkingLevel(level: PiThinkingLevel): void;
}

export const PI_INPUT_PROTOCOL = 1;
const MAX_REQUEST_CHARS = 1024 * 1024;
const MAX_CONNECTIONS = 8;
const MAX_MODELS = 4096;
const REQUEST_READ_MS = 3000;
const STALE_PROBE_MS = 200;
const LEVELS: readonly PiThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/** One endpoint per process: a newer instance (reload, double load) closes the older one first. */
const ENDPOINT_KEY = Symbol.for("paseo-mux.pi-input.endpoint");

export interface PiCompanionOptions {
  /** Where `pi-input-<pid>/sock` may be created, in order. Defaults to `$XDG_RUNTIME_DIR`, `os.tmpdir()`, then `/tmp`. */
  socketBases?: readonly string[];
  env?: Record<string, string | undefined>;
  /** How long a submit waits for Pi to record the user message before answering "uncertain". */
  evidenceMs?: number;
  /** How long an unconfirmed submit keeps blocking further submits and configuration. */
  holdMs?: number;
  /** How long Stop waits for Pi to settle. */
  settleMs?: number;
  /** How long a model switch waits before answering "uncertain" (submits stay refused until `setModel` settles). */
  configureMs?: number;
}

/** Pi's `getSupportedThinkingLevels` (pi-ai 1.7.0 models.js), restated to keep this file free of runtime imports. */
export function supportedThinkingLevels(model: PiModel): PiThinkingLevel[] {
  if (!model.reasoning) return ["off"];
  return LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    return level === "xhigh" || level === "max" ? mapped !== undefined : true;
  });
}

/** Hash of the code that is actually running, read once at load: a later file update is only picked up by a reload. */
function ownHash(): string | null {
  try { return createHash("sha256").update(fs.readFileSync(fileURLToPath(import.meta.url))).digest("hex"); }
  catch { return null; }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function userText(message: object): string | null {
  const { role, content } = message as { role?: unknown; content?: unknown };
  if (role !== "user") return null;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((part) => isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n");
}

type Reply = (result: Record<string, unknown>) => void;
interface Admission {
  text: string;
  /** Only an `agent_settled` after this admission's own `agent_start` may release it. */
  started: boolean;
  /** Answers the waiting submit once; later calls do nothing. */
  answer(result: Record<string, unknown>): void;
  release(): void;
}

/** Derive the managed pane id from active backend env vars (or legacy HERDR env), or null outside a managed pane. */
function managedPaneId(env: Record<string, string | undefined>): string | null {
  const hc = env.HC_TERMINAL_ID?.trim();
  if (hc) return hc;
  const rex = env.REX_BLOCK?.trim();
  if (rex) return rex;
  const tmux = env.TMUX_PANE?.trim() || env.PASEO_MUX_TMUX_PANE?.trim();
  if (tmux) return tmux;
  if (env.HERDR_ENV === "1") {
    const herdr = env.HERDR_PANE_ID?.trim();
    if (herdr) return herdr;
  }
  return null;
}

/** Candidate base directories for `pi-input-<pid>/sock`, preferring `$XDG_RUNTIME_DIR`, then `os.tmpdir()`, then `/tmp`. */
function defaultSocketBases(
  env: Record<string, string | undefined>,
  tmpdir: string = env.TMPDIR?.trim() || env.TMP?.trim() || env.TEMP?.trim() || os.tmpdir(),
): string[] {
  const xdg = env.XDG_RUNTIME_DIR?.trim();
  const tmp = tmpdir.trim();
  return [...new Set([
    ...(xdg && path.isAbsolute(xdg) ? [path.resolve(xdg)] : []),
    ...(tmp && path.isAbsolute(tmp) ? [path.resolve(tmp)] : []),
    "/tmp",
  ])];
}

function isPrivateOwned(stat: fs.Stats): boolean {
  const uid = process.getuid?.();
  return (uid === undefined || stat.uid === uid) && (stat.mode & 0o077) === 0;
}

type StaleCheck =
  | { kind: "empty"; dirStat: fs.Stats }
  | { kind: "socket"; dirStat: fs.Stats; sockStat: fs.Stats }
  | { kind: "busy" };

/**
 * Inspect an existing `<base>/pi-input-<pid>` after `mkdir` returned `EEXIST`.
 * Only a real (non-symlink), private (`0700`), current-user-owned directory that is either empty
 * or holds solely a private, current-user-owned `sock` Unix socket is eligible for recovery.
 */
function inspectExistingDirectory(directory: string, socketPath: string): StaleCheck {
  try {
    const dirStat = fs.lstatSync(directory);
    if (!dirStat.isDirectory() || !isPrivateOwned(dirStat)) return { kind: "busy" };
    const entries = fs.readdirSync(directory);
    if (entries.length === 0) return { kind: "empty", dirStat };
    if (entries.length !== 1 || entries[0] !== "sock") return { kind: "busy" };
    const sockStat = fs.lstatSync(socketPath);
    if (!sockStat.isSocket() || !isPrivateOwned(sockStat)) return { kind: "busy" };
    return { kind: "socket", dirStat, sockStat };
  } catch {
    return { kind: "busy" };
  }
}

function removeStaleDirectory(directory: string, dirStat: fs.Stats, socketPath?: string, sockStat?: fs.Stats): boolean {
  try {
    const currentDir = fs.lstatSync(directory);
    if (!currentDir.isDirectory() || currentDir.dev !== dirStat.dev || currentDir.ino !== dirStat.ino) return false;
    if (socketPath && sockStat) {
      try {
        const currentSock = fs.lstatSync(socketPath);
        if (!currentSock.isSocket() || currentSock.dev !== sockStat.dev || currentSock.ino !== sockStat.ino) return false;
        fs.unlinkSync(socketPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
      }
    }
    // Never recursive: unexpected files stay.
    fs.rmdirSync(directory);
    return true;
  } catch {
    return false;
  }
}

/**
 * Probe whether a Unix socket has an active listener.
 * Calls `onResult(true)` only when connecting fails with `ECONNREFUSED` or `ENOENT` (definitely stale);
 * any live connection, timeout, or other error calls `onResult(false)` (fail-closed).
 */
function probeStaleSocket(socketPath: string, onResult: (stale: boolean) => void): () => void {
  let settled = false;
  let probe: net.Socket | undefined;
  const finish = (stale: boolean) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    probe?.destroy();
    onResult(stale);
  };
  const timer = setTimeout(() => finish(false), STALE_PROBE_MS);
  timer.unref();
  try {
    probe = net.createConnection({ path: socketPath });
  } catch {
    finish(false);
    return () => {};
  }
  probe.unref();
  probe.on("connect", () => {
    probe?.end();
    finish(false);
  });
  probe.on("error", (error: NodeJS.ErrnoException) => {
    finish(error.code === "ECONNREFUSED" || error.code === "ENOENT");
  });
  return () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    probe?.destroy();
  };
}

export function createPiInputCompanion(options: PiCompanionOptions = {}): (pi: PiApi) => void {
  const sha256 = ownHash();
  return (pi: PiApi): void => {
    const env = options.env ?? process.env;
    const bases = [...new Set(options.socketBases ?? defaultSocketBases(env))];
    const evidenceMs = options.evidenceMs ?? 6000;
    const holdMs = options.holdMs ?? 60_000;
    const settleMs = options.settleMs ?? 5000;
    const configureMs = options.configureMs ?? 8000;
    const instance = randomUUID();
    let generation = 0;
    let ctx: PiContext | null = null;
    let dialogDepth = 0;
    let admission: Admission | null = null;
    let configuring = false;
    let closeEndpoint: (() => void) | null = null;
    /** Woken on every agent event and on invalidation. */
    const waiters = new Set<() => void>();
    const wake = () => { for (const waiter of [...waiters]) waiter(); };

    /** Resolves true once `done()` holds, false after `ms` or once the generation changes. */
    function until(done: () => boolean, ms: number): Promise<boolean> {
      const started = generation;
      return new Promise((resolve) => {
        const check = () => {
          let result: boolean | undefined;
          try { result = generation !== started ? false : done() ? true : undefined; }
          catch { result = false; }
          if (result !== undefined) finish(result);
        };
        const finish = (result: boolean) => {
          clearTimeout(timer);
          clearInterval(poll);
          waiters.delete(check);
          resolve(result);
        };
        const timer = setTimeout(() => finish(false), ms);
        const poll = setInterval(check, 50);
        waiters.add(check);
        check();
      });
    }

    function sessionOf(context: PiContext): { sessionFile: string | null; sessionId: string | null } {
      let sessionFile: string | null = null;
      let sessionId: string | null = null;
      try {
        const file = context.sessionManager.getSessionFile();
        if (typeof file === "string" && path.isAbsolute(file)) sessionFile = file;
        const id = context.sessionManager.getSessionId();
        if (typeof id === "string" && id) sessionId = id;
      } catch { /* Unknown native identity never admits input. */ }
      return { sessionFile, sessionId };
    }

    /** Exact match only: a full path, or the full session id. */
    function refMatches(ref: unknown, session: { sessionFile: string | null; sessionId: string | null }): boolean {
      if (!isRecord(ref) || typeof ref.value !== "string" || !ref.value) return false;
      if (ref.kind === "id") return ref.value === session.sessionId;
      return ref.kind === "path" && session.sessionFile !== null && path.isAbsolute(ref.value) &&
        path.resolve(ref.value) === path.resolve(session.sessionFile);
    }

    function draftOf(context: PiContext): boolean | null {
      try {
        const text = context.ui.getEditorText();
        return typeof text === "string" ? Boolean(text.trim()) : null;
      } catch { return null; }
    }

    const modelId = (model: PiModel | undefined): string | null => model ? `${model.provider}/${model.id}` : null;

    function state(context: PiContext, withModels: boolean): Record<string, unknown> {
      const base = {
        ...sessionOf(context),
        paneId: managedPaneId(env),
        leafId: context.sessionManager.getLeafId(),
        idle: context.isIdle(),
        hasPendingMessages: context.hasPendingMessages(),
        hasDraft: draftOf(context),
        dialogActive: dialogDepth > 0,
        admissionPending: admission !== null,
        model: modelId(context.model),
        thinkingLevel: pi.getThinkingLevel(),
      };
      if (!withModels) return base;
      return { ...base, models: context.modelRegistry.getAvailable().slice(0, MAX_MODELS).map((model) => ({
        id: `${model.provider}/${model.id}`, provider: model.provider, name: model.name || model.id,
        reasoning: model.reasoning === true, thinkingLevels: supportedThinkingLevels(model),
        contextWindow: Number.isFinite(model.contextWindow) ? model.contextWindow : null,
      })) };
    }

    /** Why input must not be handed to Pi right now, or null. */
    function busy(context: PiContext): [string, string] | null {
      if (admission) return ["admission_pending", "An earlier prompt has not been confirmed by Pi yet; check the terminal before sending another."];
      if (configuring) return ["not_idle", "Pi is applying a model change; try again when it finishes."];
      if (context.isIdle() !== true) return ["not_idle", "Pi is working; wait until it is idle."];
      if (context.hasPendingMessages() !== false) return ["pending_messages", "Pi has queued messages; wait for them to finish."];
      if (dialogDepth > 0) return ["dialog_active", "Pi is showing a dialog; answer it in the terminal first."];
      return null;
    }

    function submit(context: PiContext, request: Record<string, unknown>, reply: Reply, refuse: (code: string, message: string) => void): void {
      const text = request.text;
      if (typeof text !== "string" || !text.trim()) return refuse("empty_text", "Prompt text must not be empty.");
      const blocked = busy(context);
      if (blocked) return refuse(...blocked);
      const draft = draftOf(context);
      if (draft === null) return refuse("editor_unknown", "Pi's editor state is unavailable; the terminal draft has not been changed.");
      if (draft) return refuse("editor_not_empty", "Pi has a terminal draft. Send or remove it in the terminal first; it has not been changed.");
      const model = context.model;
      if (!model) return refuse("no_model", "Pi has no model selected.");
      if (!context.modelRegistry.hasConfiguredAuth(model)) return refuse("model_unavailable", `Pi has no credentials for ${model.provider}.`);

      let answered = false;
      let evidence: NodeJS.Timeout | undefined;
      let hold: NodeJS.Timeout | undefined;
      const current: Admission = {
        text,
        started: false,
        answer(result) {
          if (answered) return;
          answered = true;
          clearTimeout(evidence);
          reply(result);
        },
        release() {
          current.answer({ type: "uncertain", message: "Pi did not record the prompt; delivery is uncertain. Check the terminal. It was not resent." });
          clearTimeout(hold);
          if (admission === current) admission = null;
          wake();
        },
      };
      admission = current;
      evidence = setTimeout(() => current.answer({ type: "uncertain",
        message: "Pi has not recorded the prompt yet (an input extension may have consumed it); delivery is uncertain. It was not resent." }), evidenceMs);
      hold = setTimeout(() => current.release(), holdMs);
      hold.unref();
      // No await, editor mutation or template expansion between the checks above and this handoff.
      try { pi.sendUserMessage(text, { expandPromptTemplates: false }); }
      catch { current.answer({ type: "uncertain", message: "Pi failed during the prompt handoff; delivery is uncertain. It was not resent." }); }
    }

    function steer(context: PiContext, request: Record<string, unknown>, reply: Reply, refuse: (code: string, message: string) => void): void {
      const text = request.text;
      if (typeof text !== "string" || !text.trim()) return refuse("empty_text", "Prompt text must not be empty.");
      if (admission) return refuse("admission_pending", "An earlier prompt has not been confirmed by Pi yet; check the terminal before steering.");
      if (configuring) return refuse("not_idle", "Pi is applying a model change; try again when it finishes.");
      if (dialogDepth > 0) return refuse("dialog_active", "Pi is showing a dialog; answer it in the terminal first.");
      if (context.isIdle() === true) return refuse("not_working", "Pi is idle; send a normal prompt instead of steering.");
      const draft = draftOf(context);
      if (draft === null) return refuse("editor_unknown", "Pi's editor state is unavailable; the terminal draft has not been changed.");
      if (draft) return refuse("editor_not_empty", "Pi has a terminal draft. Send or remove it in the terminal first; it has not been changed.");
      const model = context.model;
      if (!model) return refuse("no_model", "Pi has no model selected.");
      if (!context.modelRegistry.hasConfiguredAuth(model)) return refuse("model_unavailable", `Pi has no credentials for ${model.provider}.`);
      try {
        pi.sendUserMessage(text, { expandPromptTemplates: false, deliverAs: "steer" });
        reply({ type: "accepted" });
      } catch {
        reply({ type: "uncertain", message: "Pi failed during mid-turn steer handoff; delivery is uncertain. It was not resent." });
      }
    }

    function configure(context: PiContext, request: Record<string, unknown>, reply: Reply, refuse: (code: string, message: string) => void): void {
      const { model: wantedModel, thinkingLevel: wantedLevel } = request;
      if ((wantedModel === undefined && wantedLevel === undefined) ||
          (wantedModel !== undefined && (typeof wantedModel !== "string" || !wantedModel)) ||
          (wantedLevel !== undefined && (typeof wantedLevel !== "string" || !wantedLevel))) {
        return refuse("bad_request", "Specify a model and/or a thinking level.");
      }
      const blocked = busy(context);
      if (blocked) return refuse(...blocked);
      let target = context.model;
      if (wantedModel !== undefined) {
        // Match the whole `provider/id`, so ids that contain slashes survive.
        const listed = context.modelRegistry.getAvailable().find((model) => `${model.provider}/${model.id}` === wantedModel);
        target = listed && context.modelRegistry.find(listed.provider, listed.id);
        if (!target) return refuse("unknown_model", `Pi has no available model ${wantedModel}.`);
      }
      if (wantedLevel !== undefined) {
        if (!target) return refuse("no_model", "Pi has no model selected.");
        if (!supportedThinkingLevels(target).includes(wantedLevel as PiThinkingLevel)) {
          return refuse("invalid_thinking", `${modelId(target)} does not support thinking level ${wantedLevel}.`);
        }
      }
      const chosen = target;
      const started = generation;
      configuring = true;
      const configureTimer = setTimeout(() => {
        reply({ type: "uncertain", message: "Pi did not finish switching models in time; delivery is uncertain. Check the terminal." });
      }, configureMs);
      configureTimer.unref();
      void (async () => {
        try {
          if (wantedModel !== undefined) {
            if (await pi.setModel(chosen!) !== true) return refuse("model_unavailable", `Pi could not switch to ${wantedModel}: no configured credentials.`);
          }
          const partial = wantedModel !== undefined ? "The model changed, but " : "";
          if (generation !== started) return reply({ type: "uncertain", message: "The Pi session changed while the model was being switched." });
          if (wantedLevel !== undefined) {
            if (context.isIdle() !== true) return reply({ type: "uncertain", message: `${partial}Pi started working before the thinking level was applied.` });
            pi.setThinkingLevel(wantedLevel as PiThinkingLevel);
          }
          if (wantedModel !== undefined && modelId(context.model) !== wantedModel) {
            return reply({ type: "uncertain", message: "Pi did not report the requested model after switching." });
          }
          if (wantedLevel !== undefined && pi.getThinkingLevel() !== wantedLevel) {
            return reply({ type: "uncertain", message: `${partial}Pi reports thinking level ${pi.getThinkingLevel()} instead of ${wantedLevel}.` });
          }
          reply({ type: "configured", ...state(context, true) });
        } catch {
          reply({ type: "uncertain", message: "Pi failed while changing the configuration; it may be partly applied." });
        } finally {
          clearTimeout(configureTimer);
          if (generation === started) configuring = false;
        }
      })();
    }

    async function abort(context: PiContext, reply: Reply): Promise<void> {
      const started = generation;
      const changed = () => reply({ type: "uncertain", message: "The Pi session changed while stopping." });
      try {
        // A prompt still in preflight reads as idle, and an abort now would not stop it: wait for its run to start.
        const preflight = admission !== null && context.isIdle();
        if (preflight) {
          const running = await until(() => !context.isIdle(), settleMs);
          if (generation !== started) return changed();
          if (!running) return reply({ type: "uncertain", message: "The prompt had not started yet, so there was nothing to stop. Check the terminal." });
        } else if (context.isIdle() && !context.hasPendingMessages()) {
          return reply({ type: "idle" });
        }
        context.abort();
        const settled = await until(() => context.isIdle(), settleMs);
        if (generation !== started) return changed();
        reply({ type: settled ? "stopped" : "requested" });
      } catch {
        reply({ type: "uncertain", message: "Pi failed while stopping; check the terminal." });
      }
    }

    function handle(value: unknown, socket: net.Socket): void {
      const request = isRecord(value) ? value : {};
      const started = generation;
      const context = ctx;
      const token = `${instance}.${started}`;
      const reply: Reply = (result) => {
        if (socket.destroyed || socket.writableEnded) return;
        socket.end(`${JSON.stringify({ v: PI_INPUT_PROTOCOL, nonce: request.nonce, pid: process.pid, instanceId: token,
          generation: started, companionSha256: sha256, ...result })}\n`);
      };
      const refuse = (code: string, message: string) => reply({ type: "rejected", code, message });
      const op = request.op;
      if (request.v !== PI_INPUT_PROTOCOL || typeof request.nonce !== "string" || !request.nonce ||
          (op !== "inspect" && op !== "submit" && op !== "steer" && op !== "configure" && op !== "abort")) {
        return refuse("bad_request", "Invalid Pi input companion request.");
      }
      if (request.pid !== process.pid || (op !== "inspect" && request.instanceId !== token)) {
        return refuse("identity_mismatch", "The Pi input instance changed; reconnect before continuing.");
      }
      if (!context) return refuse("no_session", "Pi has no active session.");
      try {
        // Read-only discovery inspect (no ref supplied): the Unix socket is already bound exclusively to `process.pid`
        // (0700/0600, same UID), and the daemon verifies `processInstanceId(pid)` before and after the handshake.
        // Every inspect carrying a ref and every mutating operation still require an exact `refMatches`.
        if (op === "inspect" && request.ref === undefined) {
          reply({ type: "inspected", mode: context.mode, ...state(context, request.models !== false) });
        } else {
          if (!refMatches(request.ref, sessionOf(context))) return refuse("ref_mismatch", "The Pi session changed; reconnect before continuing.");
          if (op === "inspect") reply({ type: "inspected", mode: context.mode, ...state(context, request.models !== false) });
          else if (op === "submit") submit(context, request, reply, refuse);
          else if (op === "steer") steer(context, request, reply, refuse);
          else if (op === "configure") configure(context, request, reply, refuse);
          else void abort(context, reply);
        }
      } catch {
        // `submit` and `configure` catch their own post-handoff failures, so a throw here happened before any change.
        refuse("state_unavailable", "Pi's session state is unavailable.");
      }
    }

    /**
     * Create `<base>/pi-input-<pid>/sock`. Recovers a stale directory from a reused PID only when it is
     * a real, private (`0700`), current-user-owned directory that is empty or contains solely an unlistening `sock`.
     */
    function openEndpoint(context: PiContext): void {
      const holder = globalThis as { [ENDPOINT_KEY]?: () => void };
      holder[ENDPOINT_KEY]?.();
      const started = generation;
      let stopped = false;
      let activeClose: (() => void) | null = null;
      const onExit = () => stopAll();
      const makeSignalHandler = (signal: "SIGTERM" | "SIGINT") => {
        const handler = () => {
          // If the host/Pi has its own handler for this signal, do not swallow, re-raise, or tear down prematurely;
          // if the host chooses to exit, `onExit` / `session_shutdown` will clean up the endpoint.
          if (process.listeners(signal).some((listener) => listener !== handler)) return;
          stopAll();
          try { process.kill(process.pid, signal); } catch { /* Best effort re-raise. */ }
        };
        return handler;
      };
      const onSigterm = makeSignalHandler("SIGTERM");
      const onSigint = makeSignalHandler("SIGINT");
      const detachProcessHandlers = () => {
        process.off("exit", onExit);
        process.off("SIGTERM", onSigterm);
        process.off("SIGINT", onSigint);
      };
      const stopAll = () => {
        if (stopped) return;
        stopped = true;
        detachProcessHandlers();
        activeClose?.();
        activeClose = null;
        if (holder[ENDPOINT_KEY] === stopAll) delete holder[ENDPOINT_KEY];
      };
      process.on("exit", onExit);
      process.on("SIGTERM", onSigterm);
      process.on("SIGINT", onSigint);
      closeEndpoint = stopAll;
      holder[ENDPOINT_KEY] = stopAll;
      const warn = () => {
        detachProcessHandlers();
        if (stopped || generation !== started) return;
        try { context.ui.notify("Paseo Pi input companion could not create its private socket; this session is read-only in Paseo.", "warning"); }
        catch { /* The session may already be gone. */ }
      };
      const tryNext = (startIndex: number, allowRecovery = true): void => {
        if (stopped || generation !== started) return;
        for (let i = startIndex; i < bases.length; i++) {
          const base = bases[i]!;
          const directory = path.join(base, `pi-input-${process.pid}`);
          const socketPath = path.join(directory, "sock");
          const createDir = (): fs.Stats | "eexist" | null => {
            try {
              fs.mkdirSync(directory, { mode: 0o700 });
              fs.chmodSync(directory, 0o700);
              const stat = fs.lstatSync(directory);
              if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) return null;
              return stat;
            } catch (error) {
              return (error as NodeJS.ErrnoException).code === "EEXIST" ? "eexist" : null;
            }
          };
          let result = createDir();
          if (result === "eexist" && allowRecovery) {
            const staleCheck = inspectExistingDirectory(directory, socketPath);
            if (staleCheck.kind === "empty") {
              if (removeStaleDirectory(directory, staleCheck.dirStat)) {
                result = createDir();
              }
            } else if (staleCheck.kind === "socket") {
              let probeDone = false;
              const cancelProbe = probeStaleSocket(socketPath, (stale) => {
                probeDone = true;
                if (activeClose === cancelProbe) activeClose = null;
                if (stopped || generation !== started) return;
                if (stale && removeStaleDirectory(directory, staleCheck.dirStat, socketPath, staleCheck.sockStat)) {
                  tryNext(i, false);
                } else {
                  tryNext(i + 1, true);
                }
              });
              if (!probeDone && !stopped && generation === started) activeClose = cancelProbe;
              return;
            }
          }
          if (!result || result === "eexist") {
            allowRecovery = true;
            continue;
          }
          allowRecovery = true;
          const created = result;
          let socketIdentity: fs.Stats | null = null;
          let ready = false;
          let closed = false;
          const connections = new Set<net.Socket>();
          const server = net.createServer((socket) => {
            socket.on("error", () => socket.destroy());
            if (!ready || connections.size >= MAX_CONNECTIONS) { socket.destroy(); return; }
            connections.add(socket);
            socket.once("close", () => connections.delete(socket));
            socket.setEncoding("utf8");
            socket.setTimeout(REQUEST_READ_MS, () => socket.destroy());
            let buffer = "";
            let handled = false;
            socket.on("data", (chunk: string) => {
              if (handled) return;
              buffer += chunk;
              if (buffer.length > MAX_REQUEST_CHARS) { handled = true; socket.destroy(); return; }
              const newline = buffer.indexOf("\n");
              if (newline < 0) return;
              handled = true;
              // The handlers bound their own waits.
              socket.setTimeout(holdMs, () => socket.destroy());
              let request: unknown;
              try { request = JSON.parse(buffer.slice(0, newline)); }
              catch { socket.end('{"type":"rejected","code":"bad_request","message":"Invalid JSON request."}\n'); return; }
              handle(request, socket);
            });
          });
          const close = () => {
            if (closed) return;
            closed = true;
            ready = false;
            for (const socket of connections) if (!socket.writableEnded) socket.destroy();
            // Synchronous removal, so a replacement instance can bind the same path right away.
            try { server.close(); } catch { /* Not listening. */ }
            try {
              const current = fs.lstatSync(directory);
              if (current.dev !== created.dev || current.ino !== created.ino) return;
              try {
                const socket = fs.lstatSync(socketPath);
                if (
                  (socketIdentity && socket.dev === socketIdentity.dev && socket.ino === socketIdentity.ino) ||
                  (!socketIdentity && socket.isSocket() && (!process.getuid || socket.uid === process.getuid()))
                ) {
                  fs.unlinkSync(socketPath);
                }
              } catch { /* Already removed by close(). */ }
              // Never recursive: unexpected files stay.
              fs.rmdirSync(directory);
            } catch { /* Leave anything that is not ours. */ }
          };
          activeClose = close;
          const onFailure = () => {
            const wasReady = ready;
            close();
            if (activeClose === close) activeClose = null;
            if (stopped || generation !== started) return;
            if (!wasReady) tryNext(i + 1, true);
            else warn();
          };
          server.on("error", onFailure);
          try {
            server.listen(socketPath, () => {
              if (closed || stopped || generation !== started) { close(); return; }
              try {
                socketIdentity = fs.lstatSync(socketPath);
                fs.chmodSync(socketPath, 0o600);
                ready = true;
              } catch { onFailure(); }
            });
            server.unref();
            return;
          } catch {
            close();
            if (activeClose === close) activeClose = null;
            continue;
          }
        }
        warn();
      };
      tryNext(0);
    }

    /** End the current generation: pending work is answered, and every earlier identity becomes invalid. */
    function invalidate(): void {
      admission?.release();
      generation += 1;
      ctx = null;
      dialogDepth = 0;
      configuring = false;
      wake();
      closeEndpoint?.();
      closeEndpoint = null;
    }

    pi.on("session_start", (_event, context) => {
      invalidate();
      if (!managedPaneId(env) || context.mode !== "tui") return;
      ctx = context;
      openEndpoint(context);
    });
    pi.on("session_shutdown", () => invalidate());
    pi.on("agent_start", () => { if (admission) admission.started = true; wake(); });
    pi.on("agent_settled", () => { if (admission?.started) admission.release(); wake(); });
    pi.on("message_start", (event) => {
      const text = userText(event.message);
      if (text === null || !admission) return;
      const current = admission;
      current.answer(text === current.text
        ? { type: "accepted" }
        : { type: "uncertain", message: "Pi recorded different prompt text (an input extension or terminal input intervened). It was not resent." });
      current.release();
    });
    pi.on("ui_prompt_start", () => { dialogDepth += 1; });
    pi.on("ui_prompt_end", () => { dialogDepth = Math.max(0, dialogDepth - 1); });
  };
}

const piInputCompanion: (pi: PiApi) => void = createPiInputCompanion();
export default piInputCompanion;
