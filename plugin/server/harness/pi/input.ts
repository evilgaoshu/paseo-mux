// One connection and one fresh nonce per operation; a prompt, change or Stop is never resent. Once bytes are written,
// only an authenticated, well-formed companion reply can establish success or a definite refusal.
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { SessionRefUnreadableError } from "../../backend/agent-probes.js";
import type { AgentSessionRef } from "../../backend/protocol.js";
import { processInstanceId, type ProcessIdentityReadOptions } from "../process-identity.js";
import { monotonicNow } from "../../backend/ps-table-cache.js";
import { createLogger, extractErrorCode } from "../../log.js";
import { observability } from "../../observability.js";
import { InputValidationFreezeError, type ConfigureResult, type HarnessConfig, type HarnessModel, type InterruptResult, type PromptDelivery } from "../types.js";
import { COMPANION_INSTALL_STEP, COMPANION_UPDATE_STEP } from "../../../shared/companion.js";
import { piCompanionInstallStatus } from "./companion-install.js";
import { COMPANION_SHA256 } from "./companion-hash.js";
import { normalizePiSessionPath } from "./session-path.js";

const sessionRefLog = createLogger("session-ref");
const PI_SESSION_REF_LOG_RATE_LIMIT = { windowMs: 60_000, maxInWindow: 3 } as const;

const log = createLogger("prompt");

const PROTOCOL = 1;
const MAX_REPLY_CHARS = 4 * 1024 * 1024;
// The companion drops a longer request without a reply, which would read as an uncertain delivery.
const MAX_REQUEST_CHARS = 1024 * 1024;
// Each is longer than the companion's own wait for that operation.
const TIMEOUT_MS = { inspect: 3000, submit: 9000, steer: 5000, configure: 10_000, abort: 12_000 } as const;
type Op = keyof typeof TIMEOUT_MS;

/** Injectable seams so tests never depend on the real temp directories or `ps`. */
export interface PiInputDeps {
  socketBases: readonly string[];
  /**
   * Extra bases derived from the Pi process's own environment, searched first. The companion picks its base from
   * Pi's `$XDG_RUNTIME_DIR`/`$TMPDIR`, which can differ from (or be missing in) this daemon's environment.
   */
  processSocketBases?(pid: number): Promise<readonly string[]>;
  processIdentity(pid: number, options?: ProcessIdentityReadOptions): Promise<string>;
  /** Clock for `startedAfter`; must be the table cache's monotonic clock (default `monotonicNow`). */
  now?: () => number;
  timeoutMs?: number;
}
/** Candidate base directories for `pi-input-<pid>/sock`, synchronized with `harness-extension/pi.ts`. */
export function defaultSocketBases(
  env: Readonly<Record<string, string | undefined>> = process.env,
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

/**
 * The companion's own candidate bases, read from `/proc/<pid>/environ` (Linux; same-user processes only). Mirrors
 * Node's POSIX `os.tmpdir()` (`TMPDIR`, `TMP`, `TEMP`, else `/tmp`). Any failure yields no extra bases.
 */
export async function procEnvironSocketBases(pid: number, read?: (file: string) => Promise<Buffer>): Promise<string[]> {
  const env = await readProcEnviron(pid, read);
  return env ? defaultSocketBases(env, env.TMPDIR?.trim() || env.TMP?.trim() || env.TEMP?.trim() || "/tmp") : [];
}

/** A process's environment from `/proc/<pid>/environ`, or null when it cannot be read. */
export async function readProcEnviron(pid: number, read: (file: string) => Promise<Buffer> = (file) => fs.readFile(file)): Promise<Record<string, string> | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  let raw: Buffer;
  try { raw = await read(`/proc/${pid}/environ`); } catch { return null; }
  const env: Record<string, string> = {};
  for (const entry of raw.toString("utf8").split("\0")) {
    const eq = entry.indexOf("=");
    if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

const defaultDeps = (): PiInputDeps => ({
  socketBases: defaultSocketBases(),
  ...(process.platform === "linux" ? { processSocketBases: (pid: number) => procEnvironSocketBases(pid) } : {}),
  processIdentity: processInstanceId,
});

/** Pi's own bases first (the companion's order), then this daemon's; deduplicated. */
async function socketBasesFor(pid: number, deps: PiInputDeps): Promise<string[]> {
  const own = deps.processSocketBases ? await deps.processSocketBases(pid).catch((): readonly string[] => []) : [];
  return [...new Set([...own, ...deps.socketBases])];
}

export interface PiLiveState {
  pid: number;
  /** Process start identity plus the companion's generation token. */
  instanceId: string;
  paneId: string | null;
  leafId: string | null;
  idle: boolean;
  hasDraft?: boolean | null;
  dialogActive?: boolean;
  hasPendingMessages?: boolean;
  model?: string | null;
  thinkingLevel?: string | null;
}

/** The companion directory and socket must be this user's own, private, and not links. */
async function secureSocket(base: string, pid: number): Promise<string | null> {
  const directory = path.join(base, `pi-input-${pid}`);
  const socket = path.join(directory, "sock");
  const uid = process.getuid?.();
  try {
    const [dirStat, socketStat] = [await fs.lstat(directory), await fs.lstat(socket)];
    const owned = (stat: { uid: number; mode: number }) => (uid === undefined || stat.uid === uid) && (stat.mode & 0o077) === 0;
    return dirStat.isDirectory() && owned(dirStat) && socketStat.isSocket() && owned(socketStat) ? socket : null;
  } catch { return null; }
}

/** Cheap check, no round trip: some candidate location holds a private endpoint for `pid`. */
export async function piInputReachable(pid: number, deps: PiInputDeps = defaultDeps()): Promise<boolean> {
  for (const base of await socketBasesFor(pid, deps)) if (await secureSocket(base, pid)) return true;
  return false;
}

export interface PiCompanionProbe {
  reachable: boolean;
  current: boolean;
  transientFailure?: boolean;
  errorMessage?: string;
  idle?: boolean;
  hasDraft?: boolean | null;
  dialogActive?: boolean;
  hasPendingMessages?: boolean;
}

/**
 * Read-only PID-bound session discovery through the local Pi input companion.
 * Verifies process identity before and after the handshake so a reused PID or another Pi in the same cwd
 * can never cross-bind. Returns `{ kind: "path", value }` even before Turn 1 creates the JSONL file on disk,
 * or `null` whenever the companion is absent, outdated, non-TUI, or running without a persistent file. Throws
 * {@link SessionRefUnreadableError} when the companion is there but did not answer.
 */
export async function discoverPiSessionRef(
  pid: number,
  signal?: AbortSignal,
  deps: PiInputDeps = defaultDeps(),
): Promise<AgentSessionRef | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (!(await piInputReachable(pid, deps))) return null;
  let started: string;
  try {
    started = await deps.processIdentity(pid);
  } catch (err) {
    const errno = extractErrorCode(err);
    observability.recordSessionRefMiss("process_identity_error");
    sessionRefLog.debug(
      "pi_session_ref_miss",
      { pid, reason: "process_identity_error", errno },
      { key: `pi_miss:${pid}:process_identity_error:${errno}`, ...PI_SESSION_REF_LOG_RATE_LIMIT },
    );
    throw new SessionRefUnreadableError("companion");
  }
  const handshakeStartedAt = (deps.now ?? monotonicNow)();
  const outcome = await call(pid, "inspect", { models: false }, signal, deps);
  if (outcome.type !== "reply") {
    if (outcome.kind !== "no_socket") {
      observability.recordSessionRefMiss("socket_unavailable");
      sessionRefLog.debug(
        "pi_session_ref_miss",
        { pid, reason: "socket_unavailable", failureKind: outcome.kind },
        { key: `pi_miss:${pid}:socket_unavailable:${outcome.kind}`, ...PI_SESSION_REF_LOG_RATE_LIMIT },
      );
    }
    if (isTransientCallFailure(outcome.kind)) throw new SessionRefUnreadableError("companion");
    return null;
  }
  const { reply } = outcome;
  if (reply.companionSha256 !== COMPANION_SHA256) {
    observability.recordSessionRefMiss("companion_sha_mismatch");
    sessionRefLog.warn(
      "pi_session_ref_miss",
      { pid, reason: "companion_sha_mismatch" },
      { key: `pi_miss:${pid}:companion_sha_mismatch`, ...PI_SESSION_REF_LOG_RATE_LIMIT },
    );
    return null;
  }
  if (reply.type !== "inspected" || reply.mode !== "tui") {
    observability.recordSessionRefMiss("non_tui_mode");
    sessionRefLog.debug(
      "pi_session_ref_miss",
      { pid, reason: "non_tui_mode" },
      { key: `pi_miss:${pid}:non_tui_mode`, ...PI_SESSION_REF_LOG_RATE_LIMIT },
    );
    return null;
  }
  if (typeof reply.sessionFile !== "string") return null;
  const sessionFile = normalizePiSessionPath(reply.sessionFile);
  if (!sessionFile) return null;
  try {
    if ((await deps.processIdentity(pid, { fresh: true, startedAfter: handshakeStartedAt })) !== started) {
      observability.recordSessionRefMiss("pid_mismatch");
      sessionRefLog.warn(
        "pi_session_ref_miss",
        { pid, reason: "pid_mismatch" },
        { key: `pi_miss:${pid}:pid_mismatch`, ...PI_SESSION_REF_LOG_RATE_LIMIT },
      );
      return null;
    }
  } catch (err) {
    const errno = extractErrorCode(err);
    observability.recordSessionRefMiss("process_identity_error");
    sessionRefLog.debug(
      "pi_session_ref_miss",
      { pid, reason: "process_identity_error", errno },
      { key: `pi_miss:${pid}:process_identity_error:${errno}`, ...PI_SESSION_REF_LOG_RATE_LIMIT },
    );
    throw new SessionRefUnreadableError("companion");
  }
  return { kind: "path", value: sessionFile };
}

/**
 * Lightweight companion probe for `pid`: reports whether a companion socket responds, whether its running code hash
 * matches this plugin's bundled version, and (when `ref` matches) live idle/draft/dialog flags. Never throws.
 */
export async function probePiCompanion(
  pid: number,
  ref: AgentSessionRef | null,
  signal?: AbortSignal,
  deps: PiInputDeps = defaultDeps(),
): Promise<PiCompanionProbe> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { reachable: false, current: false };
  const outcome = await call(pid, "inspect", { ...(ref ? { ref } : {}), models: false }, signal, deps);
  if (outcome.type !== "reply") {
    const transientFailure = isTransientCallFailure(outcome.kind);
    return {
      reachable: false,
      current: false,
      ...(transientFailure ? { transientFailure: true, errorMessage: outcome.message } : {}),
    };
  }
  const { reply } = outcome;
  const current = reply.companionSha256 === COMPANION_SHA256;
  if (reply.type === "inspected") {
    return {
      reachable: true,
      current,
      idle: typeof reply.idle === "boolean" ? reply.idle : undefined,
      hasDraft: reply.hasDraft === null || typeof reply.hasDraft === "boolean" ? reply.hasDraft : undefined,
      dialogActive: typeof reply.dialogActive === "boolean" ? reply.dialogActive : undefined,
      hasPendingMessages: typeof reply.hasPendingMessages === "boolean" ? reply.hasPendingMessages : undefined,
    };
  }
  return { reachable: true, current };
}

type CallFailureKind =
  | "no_socket"
  | "connect_refused"
  | "timeout"
  | "io_error"
  | "aborted"
  | "protocol_mismatch"
  | "malformed_reply"
  | "too_large";

/** The companion is there but this call got no usable answer; another try may succeed. */
function isTransientCallFailure(kind: CallFailureKind): boolean {
  return kind === "timeout" || kind === "io_error" || kind === "aborted" || kind === "malformed_reply";
}

interface RoundTrip {
  wrote: boolean;
  line?: string;
  kind?: Exclude<CallFailureKind, "no_socket" | "protocol_mismatch" | "malformed_reply" | "too_large">;
  message?: string;
}

function exchange(socketPath: string, payload: string, timeoutMs: number, signal?: AbortSignal): Promise<RoundTrip> {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve({ wrote: false, kind: "aborted", message: "Pi input was aborted before sending." }); return; }
    let socket: net.Socket;
    try { socket = net.createConnection({ path: socketPath }); }
    catch (error) { resolve({ wrote: false, kind: "io_error", message: `Pi input socket could not connect: ${String(error)}` }); return; }
    let wrote = false;
    let settled = false;
    let buffer = "";
    const finish = (result: Omit<RoundTrip, "wrote">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      socket.destroy();
      resolve({ ...result, wrote });
    };
    const abort = () => finish({ kind: "aborted", message: "Pi input was aborted." });
    const timer = setTimeout(() => finish({ kind: "timeout", message: "Pi input companion reply timed out." }), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    socket.setEncoding("utf8");
    socket.on("error", (error: NodeJS.ErrnoException) => {
      const kind = !wrote && (error.code === "ECONNREFUSED" || error.code === "ENOENT") ? "connect_refused" : "io_error";
      finish({ kind, message: `Pi input socket failed: ${error.message}` });
    });
    socket.on("connect", () => {
      if (settled) return;
      // Set before the write: even a failing write may have delivered bytes.
      wrote = true;
      socket.write(payload);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_REPLY_CHARS) { finish({ kind: "io_error", message: "Pi input companion reply was too large." }); return; }
      const newline = buffer.indexOf("\n");
      if (newline >= 0) finish({ line: buffer.slice(0, newline) });
    });
    socket.on("close", () => finish({ kind: "io_error", message: "Pi input companion closed without a complete reply." }));
  });
}

type Outcome =
  | { type: "reply"; reply: Record<string, unknown> }
  /** `wrote` false = the request certainly did not reach Pi. */
  | { type: "failed"; wrote: boolean; kind: CallFailureKind; message: string };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

async function call(pid: number, op: Op, fields: Record<string, unknown>, signal: AbortSignal | undefined, deps: PiInputDeps): Promise<Outcome> {
  const nonce = randomUUID();
  const payload = `${JSON.stringify({ ...fields, v: PROTOCOL, op, nonce, pid })}\n`;
  if (payload.length > MAX_REQUEST_CHARS) {
    return { type: "failed", wrote: false, kind: "too_large", message: "The message is too large for the Pi input companion, so nothing was sent." };
  }
  let kind: CallFailureKind = "no_socket";
  let message = "No private Pi input socket was found for this process.";
  for (const base of await socketBasesFor(pid, deps)) {
    const socket = await secureSocket(base, pid);
    if (!socket) continue;
    const result = await exchange(socket, payload, deps.timeoutMs ?? TIMEOUT_MS[op], signal);
    if (result.line !== undefined) {
      let reply: unknown;
      try { reply = JSON.parse(result.line); } catch { reply = undefined; }
      if (isRecord(reply) && reply.v !== PROTOCOL) {
        return { type: "failed", wrote: true, kind: "protocol_mismatch", message: "Pi input companion reply was malformed or did not match the request." };
      }
      if (!isRecord(reply) || reply.nonce !== nonce || reply.pid !== pid ||
          typeof reply.instanceId !== "string" || !reply.instanceId ||
          (fields.instanceId !== undefined && reply.instanceId !== fields.instanceId && !(reply.type === "rejected" && reply.code === "identity_mismatch"))) {
        return { type: "failed", wrote: true, kind: "malformed_reply", message: "Pi input companion reply was malformed or did not match the request." };
      }
      return { type: "reply", reply };
    }
    message = result.message ?? message;
    kind = result.kind ?? "io_error";
    // Only a socket that never accepted the request (a stale leftover) lets the next location be tried.
    if (result.wrote || signal?.aborted || kind === "timeout") return { type: "failed", wrote: result.wrote, kind, message };
  }
  return { type: "failed", wrote: false, kind, message };
}

const refusal = (reply: Record<string, unknown>): { code: string; message: string } | null =>
  reply.type === "rejected" && typeof reply.code === "string" && typeof reply.message === "string" && reply.message
    ? { code: reply.code, message: reply.message } : null;
const uncertainText = (reply: Record<string, unknown>, fallback: string): string =>
  reply.type === "uncertain" && typeof reply.message === "string" && reply.message ? reply.message : fallback;

const SEPARATOR = "|";

/**
 * Re-check that `pid` is still the process `instanceId` was issued for; returns the companion's token.
 * On macOS the start time may come from the 500 ms shared `ps` table, but `processInstanceId` also checks that the pid
 * exists now, so an exited Pi is refused; only a pid reused within the TTL slips through, as with 1 s `lstart`.
 */
async function verifiedToken(
  pid: number,
  instanceId: string,
  deps: PiInputDeps,
): Promise<{ token: string } | { reason: "invalid_instance" | "process_replaced" | "identity_probe_failed"; message: string }> {
  const split = instanceId.lastIndexOf(SEPARATOR);
  if (!Number.isSafeInteger(pid) || pid <= 0 || split <= 0) {
    return { reason: "invalid_instance", message: "Pi input requires a verified process instance; reconnect first." };
  }
  try {
    if (await deps.processIdentity(pid) !== instanceId.slice(0, split)) {
      return { reason: "process_replaced", message: "The Pi process was replaced; reconnect first." };
    }
  } catch {
    return { reason: "identity_probe_failed", message: "The Pi process identity could not be verified; nothing was sent." };
  }
  return { token: instanceId.slice(split + 1) };
}

async function unavailableMessage(detail: string): Promise<string> {
  const installed = await piCompanionInstallStatus().then((status) => status.state === "current", () => false);
  return installed
    ? `This Pi process has no input companion running, so the session is read-only. Run /reload in Pi (or quit and resume it in the same pane), then reopen it from the Mux screen. (${detail})`
    : `The Pi input companion is unavailable; this session is read-only. To install it, ${COMPANION_INSTALL_STEP}, then run /reload in Pi and reopen it from the Mux screen. (${detail})`;
}

function sameSession(ref: AgentSessionRef, reply: Record<string, unknown>): boolean {
  if (ref.kind === "id") return reply.sessionId === ref.value;
  const expected = normalizePiSessionPath(ref.value);
  return expected !== undefined && typeof reply.sessionFile === "string" && normalizePiSessionPath(reply.sessionFile) === expected;
}

/**
 * The typed handshake that proves `pid` is a backend-managed Pi TUI holding `ref`, running this plugin's companion.
 * Throws on anything else. The pane id is reported, not compared: Pi keeps the id it started with across pane moves.
 */
export async function inspectPiInput(pid: number, ref: AgentSessionRef, signal?: AbortSignal, deps: PiInputDeps = defaultDeps()): Promise<PiLiveState> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Pi input requires a valid foreground process PID.");
  const started = await deps.processIdentity(pid);
  const handshakeStartedAt = (deps.now ?? monotonicNow)();
  const outcome = await call(pid, "inspect", { ref, models: false }, signal, deps);
  if (outcome.type === "failed") {
    if (outcome.kind === "no_socket" || outcome.kind === "connect_refused") {
      throw new InputValidationFreezeError("companion_unavailable", "Input companion unavailable", await unavailableMessage(outcome.message));
    }
    if (outcome.kind === "protocol_mismatch") {
      throw new InputValidationFreezeError("companion_incompatible", "Input companion unavailable", await unavailableMessage(outcome.message));
    }
    throw new Error(outcome.message);
  }
  const { reply } = outcome;
  const refused = refusal(reply);
  if (refused) {
    if (refused.code === "state_unavailable") throw new Error(refused.message);
    if (refused.code === "ref_mismatch") {
      throw new InputValidationFreezeError("session_mismatch", "The native session changed", refused.message);
    }
    if (refused.code === "identity_mismatch") {
      throw new InputValidationFreezeError("process_replaced", "The bound agent was replaced", refused.message);
    }
    if (refused.code === "bad_request") {
      throw new InputValidationFreezeError("companion_incompatible", "Input companion unavailable", refused.message);
    }
    throw new InputValidationFreezeError("non_interactive", "Input companion unavailable", refused.message);
  }
  if (reply.companionSha256 !== COMPANION_SHA256) {
    throw new InputValidationFreezeError(
      "companion_incompatible",
      "Input companion unavailable",
      `The running Pi input companion differs from this plugin's version; this session is read-only. To update it, ${COMPANION_UPDATE_STEP}, then run /reload in Pi and reopen it from the Mux screen.`,
    );
  }
  if (reply.type !== "inspected" || reply.mode !== "tui" || !sameSession(ref, reply) || typeof reply.idle !== "boolean" ||
      (reply.leafId !== null && typeof reply.leafId !== "string")) {
    throw new InputValidationFreezeError(
      "non_interactive",
      "Input companion unavailable",
      "Pi input companion did not confirm this interactive session; this session is read-only.",
    );
  }
  // Post-handshake check MUST be fresh (never reuse the pre-handshake snapshot) and may only join an
  // in-flight ps scan that started strictly after this handshake began.
  if (await deps.processIdentity(pid, { fresh: true, startedAfter: handshakeStartedAt }) !== started) {
    throw new InputValidationFreezeError("process_replaced", "The bound agent was replaced", "The Pi process changed during the handshake.");
  }
  return {
    pid, instanceId: `${started}${SEPARATOR}${reply.instanceId as string}`,
    paneId: typeof reply.paneId === "string" ? reply.paneId : null, leafId: reply.leafId, idle: reply.idle,
    ...(reply.hasDraft === null || typeof reply.hasDraft === "boolean" ? { hasDraft: reply.hasDraft } : {}),
    ...(typeof reply.dialogActive === "boolean" ? { dialogActive: reply.dialogActive } : {}),
    ...(typeof reply.hasPendingMessages === "boolean" ? { hasPendingMessages: reply.hasPendingMessages } : {}),
    ...(reply.model === null || typeof reply.model === "string" ? { model: reply.model } : {}),
    ...(typeof reply.thinkingLevel === "string" ? { thinkingLevel: reply.thinkingLevel === "off" ? null : reply.thinkingLevel } : {}),
  };
}

/** A definite pre-write failure is rejected; any ambiguous post-write state is uncertain. */
export async function submitPiInput(pid: number, ref: AgentSessionRef, instanceId: string, text: string, signal?: AbortSignal, deps: PiInputDeps = defaultDeps()): Promise<PromptDelivery> {
  if (!text.trim()) {
    log.warn("pi_companion_rejected", { adapter: "pi", op: "submit", pid, reason: "empty_prompt", wrote: false, outcome: "rejected" });
    return { type: "rejected", message: "Prompt text must not be empty." };
  }
  const verified = await verifiedToken(pid, instanceId, deps);
  if ("message" in verified) {
    log.warn("pi_companion_rejected", { adapter: "pi", op: "submit", pid, reason: verified.reason, wrote: false, outcome: "rejected" });
    return { type: "rejected", message: verified.message };
  }
  const outcome = await call(pid, "submit", { ref, instanceId: verified.token, text }, signal, deps);
  if (outcome.type === "failed") {
    log.warn("pi_companion_call_failed", {
      adapter: "pi",
      op: "submit",
      pid,
      failureKind: outcome.kind,
      wrote: outcome.wrote,
      outcome: outcome.wrote ? "uncertain" : "rejected",
    });
    return { type: outcome.wrote ? "uncertain" : "rejected", message: outcome.message };
  }
  if (outcome.reply.type === "accepted") return { type: "accepted" };
  const refused = refusal(outcome.reply);
  if (refused) {
    log.warn("pi_companion_refused", {
      adapter: "pi",
      op: "submit",
      pid,
      refusalCode: refused.code,
      wrote: true,
      outcome: "rejected",
    });
    return {
      type: "rejected",
      message: refused.message,
      ...(refused.code === "dialog_active" ? { reason: "terminal_panel_open" as const } : {}),
    };
  }
  log.warn("pi_companion_uncertain", {
    adapter: "pi",
    op: "submit",
    pid,
    reason: outcome.reply.type === "uncertain" ? "companion_uncertain" : "unrecognized_reply",
    wrote: true,
    outcome: "uncertain",
  });
  return { type: "uncertain", message: uncertainText(outcome.reply, "Pi input companion returned an unrecognized reply; delivery is uncertain. Do not retry automatically.") };
}

/** Mid-turn steering via Pi's `sendUserMessage(..., { deliverAs: "steer" })` while streaming. */
export async function steerPiInput(pid: number, ref: AgentSessionRef, instanceId: string, text: string, signal?: AbortSignal, deps: PiInputDeps = defaultDeps()): Promise<PromptDelivery> {
  if (!text.trim()) {
    log.warn("pi_companion_rejected", { adapter: "pi", op: "steer", pid, reason: "empty_prompt", wrote: false, outcome: "rejected" });
    return { type: "rejected", message: "Prompt text must not be empty." };
  }
  const verified = await verifiedToken(pid, instanceId, deps);
  if ("message" in verified) {
    log.warn("pi_companion_rejected", { adapter: "pi", op: "steer", pid, reason: verified.reason, wrote: false, outcome: "rejected" });
    return { type: "rejected", message: verified.message };
  }
  const outcome = await call(pid, "steer", { ref, instanceId: verified.token, text }, signal, deps);
  if (outcome.type === "failed") {
    log.warn("pi_companion_call_failed", {
      adapter: "pi",
      op: "steer",
      pid,
      failureKind: outcome.kind,
      wrote: outcome.wrote,
      outcome: outcome.wrote ? "uncertain" : "rejected",
    });
    return { type: outcome.wrote ? "uncertain" : "rejected", message: outcome.message };
  }
  if (outcome.reply.type === "accepted") return { type: "accepted" };
  const refused = refusal(outcome.reply);
  if (refused) {
    log.warn("pi_companion_refused", {
      adapter: "pi",
      op: "steer",
      pid,
      refusalCode: refused.code,
      wrote: true,
      outcome: "rejected",
    });
    return {
      type: "rejected",
      message: refused.message,
      ...(refused.code === "dialog_active" ? { reason: "terminal_panel_open" as const } : {}),
    };
  }
  log.warn("pi_companion_uncertain", {
    adapter: "pi",
    op: "steer",
    pid,
    reason: outcome.reply.type === "uncertain" ? "companion_uncertain" : "unrecognized_reply",
    wrote: true,
    outcome: "uncertain",
  });
  return { type: "uncertain", message: uncertainText(outcome.reply, "Pi input companion returned an unrecognized steer reply; delivery is uncertain. Do not retry automatically.") };
}

/** Paseo implies "off" for reasoning models and shows no thinking options for the others. */
function parseConfig(reply: Record<string, unknown>): HarnessConfig {
  if ((reply.model !== null && typeof reply.model !== "string") || typeof reply.thinkingLevel !== "string" || !Array.isArray(reply.models)) {
    throw new Error("Pi input companion returned a malformed configuration.");
  }
  const parsed = reply.models.map((item) => {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id || typeof item.provider !== "string" || !item.provider ||
        typeof item.name !== "string" || typeof item.reasoning !== "boolean" || !Array.isArray(item.thinkingLevels) ||
        !item.thinkingLevels.every((level) => typeof level === "string" && level) ||
        (item.contextWindow !== null && typeof item.contextWindow !== "number")) {
      throw new Error("Pi input companion returned a malformed model.");
    }
    return {
      id: item.id, provider: item.provider, name: item.name || item.id,
      thinkingLevels: item.reasoning ? (item.thinkingLevels as string[]).filter((level) => level !== "off") : [],
      ...(typeof item.contextWindow === "number" ? { contextWindow: item.contextWindow } : {}),
    };
  });
  const names = new Map<string, number>();
  for (const model of parsed) names.set(model.name, (names.get(model.name) ?? 0) + 1);
  const models: HarnessModel[] = parsed.map(({ name, ...model }) => ({ ...model, label: names.get(name)! > 1 ? `${name} (${model.provider})` : name }));
  return { model: reply.model, thinkingLevel: reply.thinkingLevel === "off" ? null : reply.thinkingLevel, models };
}

/** Read the live model, thinking level and authenticated models; throws on any refusal or malformed reply. */
export async function readPiConfig(pid: number, ref: AgentSessionRef, instanceId: string, signal?: AbortSignal, deps: PiInputDeps = defaultDeps()): Promise<HarnessConfig> {
  const verified = await verifiedToken(pid, instanceId, deps);
  if ("message" in verified) throw new Error(verified.message);
  const outcome = await call(pid, "inspect", { ref, models: true }, signal, deps);
  if (outcome.type === "failed") throw new Error(outcome.message);
  const refused = refusal(outcome.reply);
  if (refused) throw new Error(refused.message);
  if (outcome.reply.type !== "inspected" || outcome.reply.instanceId !== verified.token || outcome.reply.companionSha256 !== COMPANION_SHA256) {
    throw new Error("Pi input companion identity changed; reconnect before reading the configuration.");
  }
  return parseConfig(outcome.reply);
}

export async function configurePi(pid: number, ref: AgentSessionRef, instanceId: string, changes: { model?: string; thinkingLevel?: string }, signal?: AbortSignal, deps: PiInputDeps = defaultDeps()): Promise<ConfigureResult> {
  if (changes.model === undefined && changes.thinkingLevel === undefined) {
    return { type: "rejected", code: "bad_request", message: "Specify a model and/or a thinking level to change." };
  }
  const verified = await verifiedToken(pid, instanceId, deps);
  if ("message" in verified) return { type: "rejected", code: "identity_mismatch", message: verified.message };
  const outcome = await call(pid, "configure", { ref, instanceId: verified.token, ...changes }, signal, deps);
  if (outcome.type === "failed") {
    return outcome.wrote ? { type: "uncertain", message: outcome.message } : { type: "rejected", code: "unavailable", message: outcome.message };
  }
  if (outcome.reply.type === "configured") {
    try { return { type: "configured", config: parseConfig(outcome.reply) }; }
    catch { return { type: "uncertain", message: "Pi configuration reply was malformed." }; }
  }
  const refused = refusal(outcome.reply);
  if (refused) return { type: "rejected", ...refused };
  return { type: "uncertain", message: uncertainText(outcome.reply, "Pi input companion returned an unrecognized reply.") };
}

/** Stop through Pi's own `abort()`, bound to the verified process, generation and session. No terminal key is sent. */
export async function abortPi(pid: number, ref: AgentSessionRef, instanceId: string, signal?: AbortSignal, deps: PiInputDeps = defaultDeps()): Promise<InterruptResult> {
  const verified = await verifiedToken(pid, instanceId, deps);
  if ("message" in verified) {
    log.warn("pi_companion_rejected", { adapter: "pi", op: "abort", pid, reason: verified.reason, wrote: false, outcome: "rejected" });
    return { type: "rejected", message: verified.message };
  }
  const outcome = await call(pid, "abort", { ref, instanceId: verified.token }, signal, deps);
  if (outcome.type === "failed") {
    log.warn("pi_companion_call_failed", {
      adapter: "pi",
      op: "abort",
      pid,
      failureKind: outcome.kind,
      wrote: outcome.wrote,
      outcome: outcome.wrote ? "uncertain" : "rejected",
    });
    return { type: outcome.wrote ? "uncertain" : "rejected", message: outcome.message };
  }
  const { type } = outcome.reply;
  if (type === "stopped" || type === "requested" || type === "idle") return { type };
  const refused = refusal(outcome.reply);
  if (refused) {
    log.warn("pi_companion_refused", {
      adapter: "pi",
      op: "abort",
      pid,
      refusalCode: refused.code,
      wrote: true,
      outcome: "rejected",
    });
    return { type: "rejected", message: refused.message };
  }
  log.warn("pi_companion_uncertain", {
    adapter: "pi",
    op: "abort",
    pid,
    reason: outcome.reply.type === "uncertain" ? "companion_uncertain" : "unrecognized_reply",
    wrote: true,
    outcome: "uncertain",
  });
  return { type: "uncertain", message: uncertainText(outcome.reply, "Pi did not confirm the Stop; check the terminal.") };
}
