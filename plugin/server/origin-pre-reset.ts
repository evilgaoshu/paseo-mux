import { createHash } from "node:crypto";
import type { BackendRequestFn } from "./backend/pane-backend.js";
import { PaneReadResultSchema, type AgentInfo, type AgentSessionRef } from "./backend/protocol.js";
import { sameSession, sessionRefOf } from "./binding.js";
import type { PaseoSessionApi } from "./host.js";
import type { FreshProcessIdentity, ResetResolvedConfig } from "./launch.js";

/**
 * Eager `/clear` / `/new`: Paseo archives the chat and opens a client-only draft that carries `muxOrigin`; the plugin
 * first hears of it when the draft composer probes its controls. Resetting the pane then, instead of on the first
 * message, means closing the draft without sending still leaves a fresh conversation in the terminal.
 *
 * A probe alone is not proof of a `/clear`: a restored draft probes again long after. The reset only starts when
 * Paseo reports the origin chat archived within {@link PRE_RESET_ARCHIVE_WINDOW_MS}; anything unreadable is unknown and
 * never resets. The first message hands the fresh session to `resetAgentInPane` (`ResetOrigin.freshSessionRef`), which
 * binds it without writing while the pane still runs it and the draft's config needs no restart.
 */

const MAX_ENTRIES = 128;
/** How recent the origin chat's archive must be for a draft probe to count as the `/clear` that archived it. */
export const PRE_RESET_ARCHIVE_WINDOW_MS = 60_000;
/** Paseo opens the draft before it archives the chat, so the probe may arrive first. */
const ARCHIVE_WAIT_MS = 5_000;
const ARCHIVE_POLL_MS = 250;
/** A Stage 2 restart can return before the backend reports the new session; wait this long for it. */
const FRESH_REF_WAIT_MS = 10_000;
/** Pane history covered by the activity fingerprint of a restarted agent that reports no session ref yet. */
const ACTIVITY_LINES = 200;
/** A launch may still be painting when it turns ready: sample until two reads in a row match. */
const SETTLE_POLL_MS = 500;
const SETTLE_SAMPLES = 10;
/** Upper bound for the whole background reset (Stage 2 restarts wait up to 30 s for the agent to start). */
export const PRE_RESET_TIMEOUT_MS = 45_000;

export interface PreResetOutcome {
  readonly ref: AgentSessionRef | null;
  readonly freshProcess?: EagerFreshProcess;
  readonly resolvedConfig?: ResetResolvedConfig;
  readonly configureAttempted?: boolean;
  readonly omittedModel?: string;
}

/** The restarted process an eager reset left without a session ref, and what its pane showed then. */
export interface EagerFreshProcess extends FreshProcessIdentity {
  readonly activity: string;
  /** The conversation the reset left behind; a late report of it is never taken for the new one. */
  readonly previousRef: AgentSessionRef | null;
}

/**
 * Fingerprint of a pane's status counters and recent output. The counters alone can miss a whole turn (tmux and Rex
 * derive them from polls), but a conversation held in the terminal does not leave the output as it was. `null` when it
 * cannot be read (unknown, never "unchanged").
 */
export async function readPaneActivity(
  request: BackendRequestFn,
  agent: AgentInfo,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    const params = { pane_id: agent.pane_id, source: "recent" as const, lines: ACTIVITY_LINES, strip_ansi: true };
    const { read } = PaneReadResultSchema.parse(await request("pane.read", params, { signal }));
    const output = read.text.split("\n").map((line) => line.trimEnd()).join("\n").trim();
    if (!output) return null;
    const digest = createHash("sha256").update(output).digest("hex");
    return JSON.stringify([agent.state_change_seq, agent.completion_seq ?? null, digest]);
  } catch {
    return null;
  }
}

/**
 * Baseline of a restarted pane once it holds still, with the session ref it reports by then. `null` when it never does
 * or cannot be read.
 */
export async function settleFreshPane(
  deps: {
    listAgents: (signal?: AbortSignal, terminalId?: string) => Promise<AgentInfo[]>;
    request: BackendRequestFn;
  },
  pane: { terminalId: string; paneId: string },
  signal: AbortSignal,
): Promise<{ ref: AgentSessionRef | null; activity: string } | null> {
  let previous: string | null = null;
  for (let sample = 0; sample < SETTLE_SAMPLES; sample++) {
    if (sample > 0) await sleep(SETTLE_POLL_MS, signal);
    if (signal.aborted) return null;
    const agent = (await deps.listAgents(signal, pane.terminalId).catch(() => [])).find(
      (candidate) => candidate.terminal_id === pane.terminalId && candidate.pane_id === pane.paneId,
    );
    const activity = agent ? await readPaneActivity(deps.request, agent, signal) : null;
    if (agent && activity !== null && activity === previous) return { ref: sessionRefOf(agent), activity };
    previous = activity;
  }
  return null;
}

export interface PreReset {
  /** The session the eager reset left in the pane; `null` when nothing was reset or it is unknown. Never rejects. */
  readonly result: Promise<AgentSessionRef | null>;
  /** Optional extended outcome carrying authoritative post-reset config and configure-attempt state. */
  readonly outcome?: Promise<PreResetOutcome | null>;
}

export interface PreResetStore {
  has(agentId: string): boolean;
  /** Reserve `agentId`; `false` when a reset for it already started. */
  start(agentId: string, entry: PreReset): boolean;
  take(agentId: string): PreReset | undefined;
  /** Drop `entry` if it is still the one stored for `agentId`, so a later probe can start again. */
  release(agentId: string, entry: PreReset): void;
}

export function createPreResetStore(): PreResetStore {
  const entries = new Map<string, PreReset>();
  return {
    has: (agentId) => entries.has(agentId),
    start(agentId, entry) {
      if (entries.has(agentId)) return false;
      if (entries.size >= MAX_ENTRIES) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      entries.set(agentId, entry);
      return true;
    },
    take(agentId) {
      const entry = entries.get(agentId);
      entries.delete(agentId);
      return entry;
    },
    release(agentId, entry) {
      if (entries.get(agentId) === entry) entries.delete(agentId);
    },
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Wait for Paseo to report `agentId` archived and say whether that archive is recent. `false` on anything unknown:
 * no Paseo handle, no `refresh`, a failed read, a chat that is still live, or an old archive.
 */
export async function archivedRecently(
  paseo: PaseoSessionApi | null,
  agentId: string,
  signal: AbortSignal,
  now: () => number = Date.now,
): Promise<boolean> {
  if (!paseo) return false;
  const deadline = now() + ARCHIVE_WAIT_MS;
  for (;;) {
    if (signal.aborted) return false;
    let archivedAt: string | null | undefined;
    try {
      const handle = paseo.agents.ref(agentId);
      if (typeof handle.refresh !== "function") return false;
      archivedAt = (await handle.refresh())?.agent?.archivedAt;
    } catch {
      return false;
    }
    if (archivedAt) {
      const at = Date.parse(archivedAt);
      return Number.isFinite(at) && now() - at <= PRE_RESET_ARCHIVE_WINDOW_MS;
    }
    if (now() >= deadline) return false;
    await sleep(ARCHIVE_POLL_MS, signal);
  }
}

/** The pane's live session ref (`null` when the pane or its ref is not reported, or the read failed). */
export async function liveSessionRef(
  listAgents: (signal?: AbortSignal, terminalId?: string) => Promise<AgentInfo[]>,
  pane: { terminalId: string; paneId?: string },
  signal: AbortSignal,
): Promise<AgentSessionRef | null> {
  try {
    const agent = (await listAgents(signal, pane.terminalId)).find(
      (candidate) => candidate.terminal_id === pane.terminalId && (!pane.paneId || candidate.pane_id === pane.paneId),
    );
    return agent ? sessionRefOf(agent) : null;
  } catch {
    return null;
  }
}

/**
 * The session a reset left in the pane. A Stage 2 restart can return before the backend reports it, so poll briefly
 * for a ref other than the one the pane had before the reset; `null` when none shows up.
 */
export async function waitForFreshRef(
  listAgents: (signal?: AbortSignal, terminalId?: string) => Promise<AgentInfo[]>,
  pane: { terminalId: string; paneId: string },
  previous: AgentSessionRef | null,
  signal: AbortSignal,
  now: () => number = Date.now,
  adapter?: Parameters<typeof sameSession>[0],
): Promise<AgentSessionRef | null> {
  const deadline = now() + FRESH_REF_WAIT_MS;
  for (;;) {
    if (signal.aborted) return null;
    const ref = await liveSessionRef(listAgents, pane, signal);
    if (ref && !sameSession(adapter, ref, previous)) return ref;
    if (now() >= deadline) return null;
    await sleep(ARCHIVE_POLL_MS, signal);
  }
}

function awaitWithAbort<T>(promise: Promise<T | null>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const onAbort = () => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(signal.aborted ? null : value);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve(null);
      },
    );
  });
}

/**
 * First message of the replacement chat: wait for the eager reset of `agentId` (if any) and return the fresh session
 * it left in the pane. `null` when there was none, it failed, or the message was cancelled meanwhile.
 */
export async function takePreReset(
  store: PreResetStore | undefined,
  agentId: string,
  signal: AbortSignal,
): Promise<AgentSessionRef | null> {
  const entry = store?.take(agentId);
  if (!entry || signal.aborted) return null;
  return awaitWithAbort(entry.result, signal);
}

/**
 * First message of the replacement chat: wait for the eager reset of `agentId` and return both the fresh session ref
 * and any authoritative post-reset config / configure-attempt state recorded by the eager reset.
 */
export async function takePreResetOutcome(
  store: PreResetStore | undefined,
  agentId: string,
  signal: AbortSignal,
): Promise<PreResetOutcome | null> {
  const entry = store?.take(agentId);
  if (!entry || signal.aborted) return null;
  if (entry.outcome) {
    return awaitWithAbort(entry.outcome, signal);
  }
  const ref = await awaitWithAbort(entry.result, signal);
  return ref ? { ref } : null;
}
