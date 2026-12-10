import type { BackendRequestFn } from "./backend/pane-backend.js";
import { access, constants, stat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, isAbsolute, join } from "node:path";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";

// Derived from the SDK: Paseo's compiler can't resolve @getpaseo/client in an install without node_modules.
type PaseoApi = PluginHandlerContext["paseo"];
import { muxPaneCreateRpc, muxPaneSeenRpc, muxAgentRestartRpc, muxChatReadyRpc, muxChatReconnectRpc, muxDiagnosticsRpc, muxDuplicatesArchiveRpc, muxFoldersSuggestRpc, muxOverviewRpc, muxCompanionRpc, muxQuotaRefreshRpc, legacyQuotaRefreshRpcs, muxTargetRpc, muxWorkspaceCreateRpc, type BackendKind, type BackendsHealth, type CliVersions, type CompanionStatus, type FolderSuggestion, type InputMode, type OverviewAgent, type OverviewTab, type OverviewWorkspace, type PaseoUsageGuard } from "../shared/rpc.js";
import type { BackendMode } from "../shared/settings.js";
import { parseBinding, sameRef, sessionRefOf, type Binding } from "./binding.js";
import { expandHome, suggestFolders } from "./folders.js";
import { remoteHostOf } from "../shared/remote.js";
import { RestartError, restartAgent } from "./restart.js";
import { buildDiagnostics, type DiagnosticsInput } from "./diagnostics.js";
import { probeCliVersions } from "./cli-versions.js";
import { PLUGIN_VERSION } from "./plugin-version.js";
import type { BoundSessions, OpenSessions } from "./bound-sessions.js";
import { isShellProcess } from "./shell.js";
import { listPaneTargets, mergePlainPanes } from "./backend/targets.js";
import { BackendError } from "./backend/types.js";
import { type AgentInfo, type AgentSessionRef, type PaneProcessIdentityResult, type PaneProcessInfo, IntegrationListResultSchema, PaneProcessIdentityResultSchema, PaneProcessInfoResultSchema, PaneListResultSchema, PingResultSchema, TabListResultSchema, TabCreatedResultSchema, WorkspaceCreatedResultSchema, WorkspaceListResultSchema } from "./backend/protocol.js";
import type { HarnessAdapter, HarnessHostContext, QuotaSnapshot } from "./harness/types.js";
import { adapterAcceptsKind, createResolver, type AdapterResolver } from "./harness/resolve.js";
import { createCompositeBackend, isHerdrCoreBackendId, isRexBackendId, isTmuxBackendId, type CompositeBackendClient, type PaneBackendClient } from "./backend/composite.js";
import { StateStamper, TranscriptSummaryCache, EMPTY_SUMMARY, cacheInfo, laterIso, pickLastActivity, type TranscriptSummary } from "./activity.js";
import { FinishedUnseenStore } from "./finished-unseen.js";
import { checkPaseoUsageGuard } from "./paseo-usage-guard.js";

export interface ManagementDeps {
  /**
   * `enabled` gates each adapter's overview presence (defaults to true). `piEnabled` is preserved for
   * backward-compatible clients. `backendMode` selects `"auto"` (herdr-core + Rex + tmux) or one of `"herdr-core"`, `"rex"`, `"tmux"`.
   */
  readSettings(): Promise<{ piEnabled: boolean; backendMode?: BackendMode; rexBin?: string; enabled?(adapterId: string): boolean }>;
  /**
   * One backend used as-is instead of composing the configured ones (tests). `connect` resolves its version, or
   * throws when it is unreachable. Production leaves it out and supplies the clients below.
   */
  backend?: { connect(): Promise<{ version: string }>; request: BackendRequestFn };
  /** Optional `herdr-core` (`hc`) backend client or lazy factory; when supplied, `auto`/`herdr-core` modes include it. */
  herdrCoreClient?: PaneBackendClient | (() => Promise<PaneBackendClient | null> | PaneBackendClient | null);
  /** Absolute path of the `herdr-core` CLI, or null. Defaults to a PATH lookup when `herdrCoreClient` is configured. */
  findHerdrCore?(): Promise<string | null>;
  /** Safe argv builder for attaching to a `herdr-core` terminal (`herdr-core <args...>`). */
  hcAttachArgs?(terminalId: string): string[];
  /** Optional `rex` backend client or lazy factory; when supplied, `auto`/`rex` modes include it. */
  rexClient?: PaneBackendClient | (() => Promise<PaneBackendClient | null> | PaneBackendClient | null);
  /** Safe argv builder for focusing a Rex block (`rex <args...>`). */
  rexFocusArgs?(terminalId: string, sessionId?: string): string[];
  /** Optional tmux backend client; when supplied, `auto`/`tmux` modes run herdr-core + Rex + tmux simultaneously. */
  tmuxClient?: PaneBackendClient;
  /** Absolute path of the `tmux` CLI, or null. Defaults to a PATH lookup when `tmuxClient` is configured. */
  findTmux?(): Promise<string | null>;
  /** Safe argv builder for attaching to a tmux pane (`tmux <args...>`). */
  tmuxAttachArgs?(terminalId: string, pane?: { workspaceId?: string; tabId?: string }): string[];
  harnesses: readonly HarnessAdapter[];
  /** Adapter routing for new work (overview rows without a chat, restart); defaults to a resolver over `harnesses`. */
  resolver?: AdapterResolver;
  /** Tests: replaces the stat/realpath check; resolves the canonical directory or throws a user-facing Error. */
  checkDirectory?(path: string): Promise<string>;
  /** Tests: the daemon user's home directory for `~` expansion; defaults to `os.homedir()`. */
  homedir?(): string;
  /** Tests: replaces the in-place restart. */
  restart?: typeof restartAgent;
  /** Bound chats awaiting `mux.chat.ready`. */
  boundSessions?: BoundSessions;
  /** Open conversations by Paseo agent id. */
  openSessions?: OpenSessions;
  /** Shared finished-unseen state store; defaults to a fresh in-memory store. */
  finishedUnseen?: FinishedUnseenStore;
  /** Environment the CLI would resolve its socket with; defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * Optional legacy override for the primary companion status check (used by tests). When absent, status is
   * collected directly from registered adapters implementing `HarnessAdapter.companionStatus`.
   */
  companionStatus?(): Promise<CompanionStatus>;
  /** Optional override for the Paseo ToS safety check (`daemon.usage.enabled`); defaults to reading `$PASEO_HOME/config.json`. */
  paseoUsageGuard?(): Promise<PaseoUsageGuard>;
  /** Optional override for probing installed backend & agent CLI versions in `mux.diagnostics`. */
  cliVersions?(): Promise<CliVersions>;
  /**
   * How often a server-side loop samples the backend to stamp status changes (ms). Absent = no loop, so no agent has a
   * state-change time. The loop starts lazily on overview calls, stops after `statePollLeaseMs` without overview traffic,
   * and never starts the backend.
   */
  statePollMs?: number;
  /**
   * How long (ms) the state-change polling loop stays active after the last `mux.overview` request before stopping.
   * Defaults to `DEFAULT_STATE_POLL_LEASE_MS` (60s).
   */
  statePollLeaseMs?: number;
  /** TTL (ms) for caching `CompositeBackendClient.checkHealth()` results. Defaults to `DEFAULT_HEALTH_CACHE_TTL_MS` (10s). */
  healthCacheTtlMs?: number;
  /**
   * Directories a harness's session files may be read from (the overview reads a session file's times and model).
   * Defaults to calling `adapter.sessionRoots({ home, env })` for each registered adapter.
   */
  sessionRoots?(adapterId: string): string[];
  /** Tests: a transcript summary cache to inspect; defaults to a fresh one. */
  transcripts?: TranscriptSummaryCache;
  /** Tests: the clock, in ms. */
  now?: () => number;
  /** Per-agent cooldown between automatic/RPC reconnect attempts, in ms. Defaults to 20s. */
  reconnectCooldownMs?: number;
  /** Minimum cooldown between manual quota refreshes per adapter, in ms. Overrides adapter default (60s). */
  quotaRefreshCooldownMs?: number;
  /** Tests: a reconnect cooldown map to inspect; defaults to a fresh one. */
  reconnectLastAttempt?: Map<string, number>;
}

/** Default TTL (ms) for caching `findOnPath` executable lookups. */
export const DEFAULT_FIND_ON_PATH_TTL_MS = 30_000;
const FIND_ON_PATH_CACHE_MAX_ENTRIES = 128;

interface PathLookupCacheEntry {
  value: string | null;
  fetchedAt: number;
}

const findOnPathCache = new Map<string, PathLookupCacheEntry>();

/** Clear the process-wide `findOnPath` TTL cache (for test isolation). */
export function clearFindOnPathCache(): void {
  findOnPathCache.clear();
}

/** First executable `name` on PATH. Paseo terminals run commands without a shell, so pass an absolute path. */
export async function findOnPath(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: { ttlMs?: number; now?: () => number } = {},
): Promise<string | null> {
  const ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_FIND_ON_PATH_TTL_MS);
  const clock = options.now ?? Date.now;
  const pathEnv = env.PATH ?? "";
  const cacheKey = `${name}\0${pathEnv}`;
  if (ttlMs > 0) {
    const cached = findOnPathCache.get(cacheKey);
    if (cached) {
      const age = clock() - cached.fetchedAt;
      if (age >= 0 && age < ttlMs) return cached.value;
      findOnPathCache.delete(cacheKey);
    }
  }
  let found: string | null = null;
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, name);
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) {
      found = candidate;
      break;
    }
  }
  if (ttlMs > 0) {
    if (findOnPathCache.size >= FIND_ON_PATH_CACHE_MAX_ENTRIES) {
      const currentNow = clock();
      for (const [key, entry] of findOnPathCache) {
        const age = currentNow - entry.fetchedAt;
        if (age < 0 || age >= ttlMs) findOnPathCache.delete(key);
      }
      if (findOnPathCache.size >= FIND_ON_PATH_CACHE_MAX_ENTRIES) {
        const oldest = findOnPathCache.keys().next().value;
        if (oldest !== undefined) findOnPathCache.delete(oldest);
      }
    }
    findOnPathCache.set(cacheKey, { value: found, fetchedAt: clock() });
  }
  return found;
}

/** Longest the overview waits for one agent's session-file facts; past it the row simply has none (the read carries on in the background). */
export const FACTS_DEADLINE_MS = 1500;
/** How long the background state-polling loop stays active after the last `mux.overview` request. */
export const DEFAULT_STATE_POLL_LEASE_MS = 60_000;
/**
 * TTL (ms) for negatively caching a missed `mux.pane.seen` agent ID during its first
 * {@link PANE_SEEN_NEGATIVE_CACHE_FAST_MISSES} consecutive misses. Kept below the 20s viewer renew cadence so a chat
 * that is merely new (not yet listed by `muxChats()`) is looked up again on every renew in that window.
 */
export const PANE_SEEN_NEGATIVE_CACHE_INITIAL_TTL_MS = 15_000;
/** Consecutive misses that keep the short {@link PANE_SEEN_NEGATIVE_CACHE_INITIAL_TTL_MS} before backoff starts doubling it. */
export const PANE_SEEN_NEGATIVE_CACHE_FAST_MISSES = 3;
/** Maximum (capped) TTL (ms) for negatively caching `mux.pane.seen` agent IDs after exponential backoff. */
export const PANE_SEEN_NEGATIVE_CACHE_TTL_MS = 90_000;
/**
 * How long after an entry expires a further miss still counts as consecutive (continues the backoff). A viewer renews
 * every 20s, so a longer gap means the earlier misses came from an unrelated, older view and the streak starts over.
 */
export const PANE_SEEN_NEGATIVE_CACHE_STREAK_GRACE_MS = 30_000;

/** Negative-cache TTL for the `misses`-th consecutive miss (1-based): short for the first few, then doubling up to the cap. */
export function paneSeenNegativeCacheTtlMs(misses: number): number {
  const doublings = misses - PANE_SEEN_NEGATIVE_CACHE_FAST_MISSES;
  if (doublings <= 0) return PANE_SEEN_NEGATIVE_CACHE_INITIAL_TTL_MS;
  return Math.min(PANE_SEEN_NEGATIVE_CACHE_TTL_MS, PANE_SEEN_NEGATIVE_CACHE_INITIAL_TTL_MS * 2 ** Math.min(doublings, 16));
}
/** Maximum number of negatively cached `mux.pane.seen` agent IDs retained in memory. */
export const PANE_SEEN_NEGATIVE_CACHE_MAX_ENTRIES = 256;

/** `promise`'s value, or null when it hasn't settled within `ms`: a hung mount can't stall the overview. */
export async function withDeadline<T>(promise: Promise<T | null>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export async function checkDirectory(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error("Enter an absolute folder path");
  let real: string;
  try {
    real = await realpath(path);
    if (!(await stat(real)).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new Error(`${path} is not an existing folder`);
  }
  return real;
}

/** Decode the `{version, data}` plugin persistence from a Paseo agent's persistence handle, or null. */
export function decodePluginPersistence(handle: { sessionId: string; metadata?: Record<string, unknown> } | null | undefined): { version: number; data: unknown } | null {
  if (!handle) return null;
  try {
    const raw = handle.metadata?.pluginProviderPersistence ?? (handle.sessionId.startsWith("plugin:") ? JSON.parse(handle.sessionId.slice(7)) : null);
    if (typeof raw !== "object" || raw === null || typeof (raw as { version?: unknown }).version !== "number" || !("data" in raw)) return null;
    return raw as { version: number; data: unknown };
  } catch {
    return null;
  }
}

/** A Paseo chat owned by a mux-* provider, with the binding decoded from its persistence. */
export interface MuxChat {
  agentId: string;
  terminalId: string;
  harness: string;
  harnessId: string;
  sessionRef: Binding["sessionRef"];
  title: string | null;
  cwd: string;
  /** Latest user message or chat update; the newest chat wins when several are bound to one agent. */
  lastActivityAt: string;
  /** The foreground process the chat was bound to, when the session had validated one (pane-mode liveness). */
  occupant?: { pid: number; tty: string | null };
  /** Whether Paseo marks this chat as requiring attention (used to detect `true -> false` seen transitions). */
  requiresAttention?: boolean;
}

/** Every unarchived Paseo chat owned by one of the registered harness providers. */
export async function muxChats(paseo: PaseoApi, harnesses: readonly HarnessAdapter[]): Promise<MuxChat[]> {
  // Keyed by agent id: a list whose order shifts between pages can return one chat twice; the newest copy wins.
  const chats = new Map<string, MuxChat>();
  const byProvider = new Map(harnesses.map((adapter) => [`mux-${adapter.id}`, adapter]));
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const result = await paseo.agents.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    for (const { agent } of result.entries) {
      const adapter = byProvider.get(agent.provider);
      const persistence = adapter && !agent.archivedAt ? decodePluginPersistence(agent.persistence) : null;
      if (!adapter || !persistence) continue;
      try {
        const binding = parseBinding({ version: persistence.version, data: persistence.data as never }, adapter);
        const chat: MuxChat = {
          agentId: agent.id, terminalId: binding.terminalId, harness: adapter.label,
          harnessId: adapter.id, sessionRef: binding.sessionRef,
          title: agent.title ?? null, cwd: agent.cwd,
          lastActivityAt: activityTime(agent.lastUserMessageAt, agent.updatedAt),
          ...(binding.occupant ? { occupant: { pid: binding.occupant.pid, tty: binding.occupant.tty } } : {}),
          ...(typeof agent.requiresAttention === "boolean" ? { requiresAttention: agent.requiresAttention } : {}),
        };
        const seen = chats.get(chat.agentId);
        if (!seen || timestamp(chat.lastActivityAt) > timestamp(seen.lastActivityAt)) chats.set(chat.agentId, chat);
      } catch {
        // Foreign or corrupt persistence: ignore.
      }
    }
    if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor) break;
    cursor = result.pageInfo.nextCursor;
  }
  return [...chats.values()];
}

const timestamp = (iso: string) => Date.parse(iso) || 0;
const newestFirst = (a: MuxChat, b: MuxChat) => timestamp(b.lastActivityAt) - timestamp(a.lastActivityAt) || a.agentId.localeCompare(b.agentId);

/** Activity includes a reply arriving after the user's last message. */
function activityTime(userMessageAt: string | null | undefined, updatedAt: string): string {
  return userMessageAt && timestamp(userMessageAt) > timestamp(updatedAt) ? userMessageAt : updatedAt;
}

/** The foreground process of terminals hosting a pane-mode chat that bound a process; `null` when the backend could not say. */
type PaneProcesses = ReadonlyMap<string, PaneProcessInfo | null>;


/**
 * Pane-mode bindings carry no native session ref, so the persisted occupant is the only evidence that the
 * agent in the terminal is still the one the chat was bound to. Reads one `pane.process_info` per such
 * terminal; a terminal nobody bound a process to costs nothing.
 */
async function paneProcesses(
  chats: readonly MuxChat[],
  agents: ReadonlyMap<string, AgentInfo>,
  resolver: AdapterResolver,
  read: BackendRequestFn,
): Promise<PaneProcesses> {
  const panes = new Map<string, AgentInfo>();
  for (const chat of chats) {
    const agent = agents.get(chat.terminalId);
    const adapter = resolver.byId(chat.harnessId);
    const needsOccupantCheck =
      adapter?.binding === "pane" ||
      (adapter?.binding === "native-ref" && adapter.sessionRefTiming === "lazy" && chat.sessionRef === null);
    if (agent && chat.occupant && needsOccupantCheck) {
      panes.set(chat.terminalId, agent);
    }
  }
  return new Map(await Promise.all([...panes].map(async ([terminalId, agent]): Promise<[string, PaneProcessInfo | null]> => {
    try {
      const { process_info: info } = PaneProcessInfoResultSchema.parse(await read("pane.process_info", { pane_id: agent.pane_id, cached: true }));
      // An alias answer (the backend resolved a moved pane id) is not evidence about this terminal.
      return [terminalId, info.pane_id === agent.pane_id ? info : null];
    } catch {
      return [terminalId, null];
    }
  })));
}

/** The same replacement test the session applies on validation: not the harness, another pid, or another known tty. */
function occupantReplaced(adapter: HarnessAdapter, occupant: NonNullable<MuxChat["occupant"]>, info: PaneProcessInfo): boolean {
  const pid = info.foreground_process_group_id;
  const nextTty = info.tty?.trim() || null;
  const ttyChanged = occupant.tty !== null && nextTty !== null && occupant.tty !== nextTty;
  return !pid || !adapter.isOccupant(info) || pid !== occupant.pid || ttyChanged;
}

/** A terminal can host a new native conversation after /new; keep its older chats separate. */
function liveChat(chat: MuxChat, agents: ReadonlyMap<string, AgentInfo>, resolver: AdapterResolver, processes?: PaneProcesses): AgentInfo | undefined {
  const agent = agents.get(chat.terminalId);
  if (!agent) return undefined;
  // An existing binding keeps its adapter even after the pane is later detected as another
  // kind; a pane-mode binding additionally does not pin a native session ref.
  const adapter = resolver.byId(chat.harnessId);
  if (!adapter || !adapterAcceptsKind(adapter, agent.agent)) return undefined;
  const awaitingLazyRef =
    adapter.binding === "native-ref" && adapter.sessionRefTiming === "lazy" && chat.sessionRef === null;
  if (adapter.binding === "native-ref" && !awaitingLazyRef && !sameRef(chat.sessionRef, sessionRefOf(agent))) return undefined;
  // A pane-mode or lazy-null-ref chat whose agent was replaced in the terminal is frozen history, not the pane's live chat.
  // An unreadable pane (no entry, or null) keeps the chat live rather than guessing.
  const info = (adapter.binding === "pane" || awaitingLazyRef) && chat.occupant ? processes?.get(chat.terminalId) : null;
  if (info && chat.occupant && occupantReplaced(adapter, chat.occupant, info)) return undefined;
  return agent;
}

/** One terminal's live chats: the newest owns the row, the others are duplicates the client may archive. */
export interface ReconciledTerminal {
  owner: MuxChat;
  duplicates: MuxChat[];
}

/**
 * F4: reconcile the chats bound to each live backend agent. The owner is the newest live chat
 * (deterministic; ties by agent id); the other live chats on the same terminal are reported as
 * `duplicates` so the client can archive them — the server never archives from a read RPC.
 * Chats that are no longer live (an older native conversation after /new) stay separate.
 */
export function reconcileChats(
  chats: MuxChat[],
  live: ReadonlyMap<string, AgentInfo>,
  resolver: AdapterResolver,
  processes?: PaneProcesses,
): Map<string, ReconciledTerminal> {
  const out = new Map<string, ReconciledTerminal>();
  for (const chat of chats.filter((chat) => liveChat(chat, live, resolver, processes)).sort(newestFirst)) {
    const key = chat.terminalId;
    const entry = out.get(key);
    if (entry) entry.duplicates.push(chat);
    else out.set(key, { owner: chat, duplicates: [] });
  }
  return out;
}

/**
 * The adapter a backend pane's overview row belongs to: the terminal's owner chat keeps the
 * adapter it was bound with (a saved fallback chat survives the pane being detected as a
 * specific kind); a chat-less pane routes to the adapter for new work.
 */
function ownerAdapter(
  reconciled: Map<string, ReconciledTerminal>,
  agent: AgentInfo,
  resolver: AdapterResolver,
): HarnessAdapter | undefined {
  const owner = reconciled.get(agent.terminal_id)?.owner;
  return ((owner && resolver.byId(owner.harnessId)) ?? resolver.select(agent.agent)) ?? undefined;
}

const SHELL_SAFE = /^[A-Za-z0-9_.@%+=:,/-]+$/;
const shellQuoteArg = (value: string): string => (SHELL_SAFE.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);

/** Fallback safe `tmux` attach argv when `deps.tmuxAttachArgs` is not explicitly injected. */
function defaultTmuxAttachArgs(terminalId: string, pane?: { workspaceId?: string; tabId?: string }): string[] {
  const rawPane = terminalId.startsWith("tmux:") ? terminalId.slice(5) : terminalId;
  const rawWs = pane?.workspaceId?.startsWith("tmux:ws:")
    ? pane.workspaceId.slice(8)
    : pane?.workspaceId?.startsWith("tmux:")
      ? pane.workspaceId.slice(5)
      : null;
  const args = rawWs ? ["attach-session", "-t", rawWs] : ["attach-session"];
  if (rawPane) args.push(";", "select-pane", "-t", rawPane);
  return args;
}

const SAFE_HC_ADDR_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

/** Fallback safe `herdr-core attach <addr>` argv when `deps.hcAttachArgs` is not explicitly injected. */
function defaultHcAttachArgs(terminalId: string): string[] | null {
  const raw = terminalId.startsWith("hc:") ? terminalId.slice(3) : terminalId;
  if (!raw || raw.includes("..") || !SAFE_HC_ADDR_RE.test(raw)) return null;
  return ["attach", raw];
}

const SAFE_REX_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

/** Fallback safe `rex --autostart=false block focus <block>` argv when `deps.rexFocusArgs` is not injected. */
function defaultRexFocusArgs(terminalId: string): string[] | null {
  const raw = terminalId.startsWith("rex:") ? terminalId.slice(4) : terminalId;
  if (!raw || raw.includes("..") || !SAFE_REX_ID_RE.test(raw)) return null;
  return ["--autostart=false", "block", "focus", raw];
}

function backendKindOfId(id: string): BackendKind | undefined {
  if (isHerdrCoreBackendId(id)) return "herdr-core";
  if (isRexBackendId(id)) return "rex";
  if (isTmuxBackendId(id)) return "tmux";
  return undefined;
}

export function registerManagementRpcs(server: Pick<PluginServerContext, "handle">, deps: ManagementDeps): () => void {
  const check = deps.checkDirectory ?? checkDirectory;
  const home = () => (deps.homedir ?? homedir)();
  const resolver = deps.resolver ?? createResolver(deps.harnesses);
  const now = deps.now ?? Date.now;
  const reconnectCooldownMs = deps.reconnectCooldownMs ?? 20_000;
  const reconnectInFlight = new Set<string>();
  const restartInFlight = new Map<string, Promise<{ pid: number }>>();
  const reconnectLastAttempt = deps.reconnectLastAttempt ?? new Map<string, number>();
  const pruneReconnectAttempts = (liveChatIds?: ReadonlySet<string>): void => {
    const currentNow = now();
    for (const [id, attemptedAt] of reconnectLastAttempt) {
      if (reconnectInFlight.has(id)) continue;
      if (currentNow - attemptedAt >= reconnectCooldownMs || (liveChatIds !== undefined && !liveChatIds.has(id))) {
        reconnectLastAttempt.delete(id);
      }
    }
  };
  const transcripts = deps.transcripts ?? new TranscriptSummaryCache();
  const stamper = new StateStamper();
  const finishedUnseen = deps.finishedUnseen ?? new FinishedUnseenStore({ now });
  const lastRequiresAttention = new Map<string, boolean>();
  const agentIdToTerminalId = new Map<string, string>();
  const terminalIdToAgentId = new Map<string, string>();
  interface PaneSeenNegativeCacheEntry {
    recordedAt: number;
    expiresAt: number;
    /** Consecutive misses so far (drives {@link paneSeenNegativeCacheTtlMs}). */
    misses: number;
  }
  const paneSeenNegativeCache = new Map<string, PaneSeenNegativeCacheEntry>();
  let paneSeenMuxChatsInFlight: Promise<MuxChat[]> | null = null;

  const purgeStalePaneSeenNegativeCache = (currentNow: number): void => {
    for (const [id, entry] of paneSeenNegativeCache) {
      // Expired entries linger for the streak grace so a consecutive miss continues the backoff; past it (or after a
      // clock step backwards) they are dropped and the next miss starts a fresh streak.
      if (currentNow < entry.recordedAt || currentNow - entry.expiresAt > PANE_SEEN_NEGATIVE_CACHE_STREAK_GRACE_MS) {
        paneSeenNegativeCache.delete(id);
      }
    }
  };

  const isPaneSeenNegativelyCached = (agentId: string): boolean => {
    const currentNow = now();
    purgeStalePaneSeenNegativeCache(currentNow);
    const entry = paneSeenNegativeCache.get(agentId);
    return entry !== undefined && entry.expiresAt > currentNow;
  };

  /** At capacity, evict an already-expired entry first (it blocks nothing); only then the oldest-inserted one. */
  const evictOnePaneSeenNegativeEntry = (currentNow: number): void => {
    for (const [id, entry] of paneSeenNegativeCache) {
      if (entry.expiresAt <= currentNow) {
        paneSeenNegativeCache.delete(id);
        return;
      }
    }
    const oldest = paneSeenNegativeCache.keys().next().value;
    if (oldest !== undefined) paneSeenNegativeCache.delete(oldest);
  };

  const recordPaneSeenNegativeMiss = (agentId: string): void => {
    const currentNow = now();
    purgeStalePaneSeenNegativeCache(currentNow);
    const misses = (paneSeenNegativeCache.get(agentId)?.misses ?? 0) + 1;
    const ttlMs = paneSeenNegativeCacheTtlMs(misses);
    paneSeenNegativeCache.delete(agentId);
    while (paneSeenNegativeCache.size >= PANE_SEEN_NEGATIVE_CACHE_MAX_ENTRIES) {
      const before = paneSeenNegativeCache.size;
      evictOnePaneSeenNegativeEntry(currentNow);
      if (paneSeenNegativeCache.size === before) break;
    }
    paneSeenNegativeCache.set(agentId, { recordedAt: currentNow, expiresAt: currentNow + ttlMs, misses });
  };

  const loadPaneSeenMuxChats = async (paseo: PaseoApi): Promise<{ chats: MuxChat[]; joined: boolean }> => {
    if (paneSeenMuxChatsInFlight) {
      return { chats: await paneSeenMuxChatsInFlight, joined: true };
    }
    const request = muxChats(paseo, deps.harnesses).finally(() => {
      if (paneSeenMuxChatsInFlight === request) {
        paneSeenMuxChatsInFlight = null;
      }
    });
    paneSeenMuxChatsInFlight = request;
    return { chats: await request, joined: false };
  };
  const hostContext = (): HarnessHostContext => ({ home: home(), env: deps.env ?? process.env });
  const sessionRootsFor = (adapter: HarnessAdapter): string[] =>
    deps.sessionRoots ? deps.sessionRoots(adapter.id) : (adapter.sessionRoots?.(hostContext()) ?? []);
  const enabledMap = (enabled: (adapterId: string) => boolean): Record<string, boolean> =>
    Object.fromEntries(deps.harnesses.map((adapter) => [adapter.id, enabled(adapter.id)]));

  const resolveHerdrCoreClient = async (): Promise<PaneBackendClient | null> => {
    if (!deps.herdrCoreClient) return null;
    return typeof deps.herdrCoreClient === "function" ? await deps.herdrCoreClient() : deps.herdrCoreClient;
  };
  const resolveRexClient = async (): Promise<PaneBackendClient | null> => {
    if (!deps.rexClient) return null;
    return typeof deps.rexClient === "function" ? await deps.rexClient() : deps.rexClient;
  };

  let cachedComposite: {
    mode: BackendMode;
    herdrCore: PaneBackendClient | null;
    rex: PaneBackendClient | null;
    tmux: PaneBackendClient | null;
    client: CompositeBackendClient;
  } | null = null;

  /**
   * Resolve the active request runner + per-backend health: `deps.backend` as-is when injected (tests), otherwise
   * every configured backend (`herdr-core`, `rex`, `tmux`) composed under `backendMode`. Reuses the composite client
   * instance until backend mode or underlying client instances change. Never starts a backend.
   * `recheckUnavailable`: a user action re-probes once instead of failing on a cached "nothing is available" (the
   * user may have just started a backend); polling keeps the cached backoff.
   */
  const resolveActiveBackend = async (
    mode: BackendMode | undefined,
    { recheckUnavailable = false }: { recheckUnavailable?: boolean } = {},
  ): Promise<{
    req: BackendRequestFn;
    listAgents: () => Promise<{ agents: AgentInfo[]; succeededBackends: ReadonlySet<BackendKind> | "all" }>;
    version: string;
    backends?: BackendsHealth;
  }> => {
    const effectiveMode: BackendMode = mode ?? "auto";
    if (deps.backend) {
      const { version } = await deps.backend.connect();
      const req = deps.backend.request;
      return {
        req,
        listAgents: async () => ({ agents: await listPaneTargets(req), succeededBackends: "all" as const }),
        version,
      };
    }
    const useHerdrCore = effectiveMode === "auto" || effectiveMode === "herdr-core";
    const useRex = effectiveMode === "auto" || effectiveMode === "rex";
    const useTmux = effectiveMode === "auto" || effectiveMode === "tmux";
    const [herdrCoreClient, rexClient] = await Promise.all([
      useHerdrCore ? resolveHerdrCoreClient() : Promise.resolve(null),
      useRex ? resolveRexClient() : Promise.resolve(null),
    ]);
    const tmuxClient = useTmux ? (deps.tmuxClient ?? null) : null;
    let composite: CompositeBackendClient;
    if (
      cachedComposite &&
      cachedComposite.mode === effectiveMode &&
      cachedComposite.herdrCore === herdrCoreClient &&
      cachedComposite.rex === rexClient &&
      cachedComposite.tmux === tmuxClient
    ) {
      composite = cachedComposite.client;
    } else {
      composite = createCompositeBackend({
        mode: effectiveMode,
        ...(deps.herdrCoreClient !== undefined ? { herdrCore: herdrCoreClient } : {}),
        ...(deps.rexClient !== undefined ? { rex: rexClient } : {}),
        tmux: tmuxClient,
        now,
        ...(deps.healthCacheTtlMs !== undefined ? { healthCacheTtlMs: deps.healthCacheTtlMs } : {}),
      });
      cachedComposite = {
        mode: effectiveMode,
        herdrCore: herdrCoreClient,
        rex: rexClient,
        tmux: tmuxClient,
        client: composite,
      };
    }
    const anyAvailableIn = (health: BackendsHealth): boolean =>
      Boolean(health.herdrCore?.available) || Boolean(health.rex?.available) || health.tmux.available;
    let backends = await composite.checkHealth();
    if (!anyAvailableIn(backends) && recheckUnavailable) backends = await composite.checkHealth({ force: true });
    if (!anyAvailableIn(backends)) {
      const parts = [
        backends.herdrCore?.enabled ? `herdr-core: ${backends.herdrCore.error ?? "unavailable"}` : null,
        backends.rex?.enabled ? `Rex: ${backends.rex.error ?? "unavailable"}` : null,
        backends.tmux.enabled ? `tmux: ${backends.tmux.error ?? "unavailable"}` : null,
      ].filter(Boolean);
      const err = new Error(parts.join("; ") || "No terminal backend is available") as Error & { backends?: BackendsHealth };
      err.backends = backends;
      throw err;
    }
    const versionParts = [
      backends.herdrCore?.available ? `herdr-core ${backends.herdrCore.version ?? "available"}` : null,
      backends.rex?.available ? `Rex ${backends.rex.version ?? "available"}` : null,
      backends.tmux.available ? `tmux ${backends.tmux.version ?? "available"}` : null,
    ].filter(Boolean);
    return {
      req: (method, params) => composite.request(method, params),
      listAgents: () => composite.listAgentsWithSources({}),
      version: versionParts.join(" · ") || "available",
      backends,
    };
  };

  /** One sample of the backend/tmux agent list for the state-change stamps. Never starts the backend; a failed sample changes nothing. */
  const sampleStates = async (): Promise<void> => {
    try {
      await finishedUnseen.load();
      const { backendMode } = await deps.readSettings();
      const { listAgents } = await resolveActiveBackend(backendMode);
      const { agents, succeededBackends } = await listAgents();
      const at = now();
      for (const agent of agents) {
        stamper.observe(agent.terminal_id, agent.agent_status, agent.state_change_seq, at);
        if (agent.agent) {
          finishedUnseen.observePane({
            terminalId: agent.terminal_id,
            sessionRef: sessionRefOf(agent),
            status: agent.agent_status,
            completionSeq: agent.completion_seq ?? null,
            paseoAgentId: terminalIdToAgentId.get(agent.terminal_id) ?? null,
            plain: false,
          });
        }
      }
      stamper.retain(new Set(agents.map((agent) => agent.terminal_id)));
      finishedUnseen.prune(
        agents.map((agent) => ({
          terminalId: agent.terminal_id,
          sessionRef: sessionRefOf(agent),
          plain: !agent.agent,
        })),
        succeededBackends,
      );
    } catch {
      // Backend is down or busy: keep the stamps and unseen state; a restart shows up on the next good sample.
    }
  };
  const statePollLeaseMs = Math.max(0, deps.statePollLeaseMs ?? DEFAULT_STATE_POLL_LEASE_MS);
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let lastOverviewAt: number | null = null;
  let stopped = false;
  let sampling = false;
  const stopStatePoll = (): void => {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = undefined;
  };
  const isPollLeaseExpired = (): boolean =>
    lastOverviewAt !== null && now() - lastOverviewAt >= statePollLeaseMs;
  const sampleOnce = async (): Promise<void> => {
    if (sampling) return;
    sampling = true;
    try { await sampleStates(); } finally { sampling = false; }
  };
  /**
   * Refreshes the overview polling lease; starts the loop lazily when inactive and waits for its first sample
   * so the overview already has first-sight stamps. Stops automatically once no overview arrives for `statePollLeaseMs`.
   */
  const ensureStatePoll = async (): Promise<void> => {
    if (!deps.statePollMs || stopped) return;
    lastOverviewAt = now();
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      if (stopped || isPollLeaseExpired()) {
        stopStatePoll();
        // Nothing samples until the next overview: a change seen then can't be timed exactly.
        stamper.markGap();
        return;
      }
      void sampleOnce();
    }, deps.statePollMs);
    pollTimer.unref?.();
    await sampleOnce();
  };

  interface AgentFacts {
    summary: TranscriptSummary;
    /** True only when a transcript read actually succeeded (distinguishes "read with no assistant replies" from timeout/error/disabled/remote). */
    transcriptRead: boolean;
    lastActivity: ReturnType<typeof pickLastActivity>;
  }
  /** Session-file facts for one agent; a missing or unreadable file is just "no facts". */
  const readFacts = async (agent: AgentInfo, chatAt: string | null, adapter: HarnessAdapter | undefined): Promise<AgentFacts> => {
    const session = agent.agent_session;
    const isRemote = (remoteHostOf(agent.terminal_id) ?? remoteHostOf(agent.pane_id)) !== null;
    let read = null;
    if (adapter && session && !isRemote) {
      const ref: AgentSessionRef = { kind: session.kind, value: session.value };
      const ctx = hostContext();
      const cwd = agent.cwd ?? agent.foreground_cwd ?? "";
      if (adapter.summarizeTranscript) {
        read = await withDeadline(
          adapter.summarizeTranscript(ref, { ...ctx, cwd, deadlineMs: FACTS_DEADLINE_MS }).catch(() => null),
          FACTS_DEADLINE_MS + 500,
        );
      } else {
        const roots = sessionRootsFor(adapter);
        if (roots.length > 0) {
          const filePath = adapter.resolveSessionFile
            ? await withDeadline(Promise.resolve(adapter.resolveSessionFile(ref, { ...ctx, cwd })).catch(() => null), FACTS_DEADLINE_MS)
            : (ref.kind === "path" ? ref.value : null);
          // The path was reported by whatever runs in the pane: confine it to the owning harness's own session directory.
          if (filePath) {
            read = await withDeadline(
              transcripts.readWithin(filePath, roots, FACTS_DEADLINE_MS, adapter.foldTranscriptLines).catch(() => null),
              FACTS_DEADLINE_MS + 500,
            );
          }
        }
      }
    }
    const summary = read?.summary ?? EMPTY_SUMMARY;
    const transcriptAt = laterIso(summary.lastAssistantAt, summary.lastUserAt);
    return { summary, transcriptRead: read !== null, lastActivity: pickLastActivity({ transcriptAt, fileMtime: read?.mtime ?? null, chatAt }) };
  };

  /** Folders the configured backends' workspaces and agents are in; empty when unavailable. */
  const muxFolders = async (): Promise<string[]> => {
    try {
      const { backendMode } = await deps.readSettings();
      const { req } = await resolveActiveBackend(backendMode);
      const [agents, panes] = await Promise.all([
        listPaneTargets(req).then((listed) => listed.map((a) => a.cwd ?? a.foreground_cwd)),
        req("pane.list", {}).then((r) => PaneListResultSchema.parse(r).panes.map((p) => p.cwd ?? p.foreground_cwd)),
      ]);
      return [...agents, ...panes].filter((cwd): cwd is string => typeof cwd === "string" && isAbsolute(cwd));
    } catch {
      return [];
    }
  };
  const findTmuxBinary = (): Promise<string | null> =>
    deps.findTmux ? deps.findTmux() : findOnPath("tmux", deps.env, { now });
  const findHerdrCoreBinary = (): Promise<string | null> =>
    deps.findHerdrCore ? deps.findHerdrCore() : findOnPath("herdr-core", deps.env, { now });
  const safeHcArgsFor = (terminalId: string): string[] | null => {
    try {
      return deps.hcAttachArgs ? deps.hcAttachArgs(terminalId) : defaultHcAttachArgs(terminalId);
    } catch {
      return null;
    }
  };
  const safeRexArgsFor = (terminalId: string, sessionId?: string): string[] | null => {
    try {
      return deps.rexFocusArgs ? deps.rexFocusArgs(terminalId, sessionId) : defaultRexFocusArgs(terminalId);
    } catch {
      return null;
    }
  };
  const hcAttachSpec = async (terminalId: string): Promise<{ command: string; args: string[] } | null> => {
    const hcPath = await findHerdrCoreBinary();
    const args = safeHcArgsFor(terminalId);
    if (!hcPath || !args) return null;
    return { command: hcPath, args };
  };
  const tmuxAttachSpec = async (
    terminalId: string,
    pane?: { workspaceId?: string; tabId?: string },
  ): Promise<{ command: string; args: string[] } | null> => {
    const tmuxPath = await findTmuxBinary();
    if (!tmuxPath) return null;
    const args = (deps.tmuxAttachArgs ?? defaultTmuxAttachArgs)(terminalId, pane);
    return { command: tmuxPath, args };
  };
  /**
   * Runs `herdr-core attach <addr>` or `tmux attach-session ...` without a shell, for a Paseo terminal. Rex blocks
   * have no attach command.
   */
  const terminalAttachFor = async (
    terminalId: string,
    pane?: { workspaceId?: string; tabId?: string },
  ): Promise<{ command: string; args: string[] } | null> => {
    if (isHerdrCoreBackendId(terminalId)) return hcAttachSpec(terminalId);
    if (isRexBackendId(terminalId)) return null;
    if (isTmuxBackendId(terminalId)) return tmuxAttachSpec(terminalId, pane);
    return null;
  };

  const normalizeInputMode = (value: InputMode | boolean | null | undefined): InputMode | null => {
    if (value === true) return "companion";
    if (value === false) return "readonly";
    if (value === "companion" || value === "degraded" || value === "readonly") return value;
    return null;
  };

  /** Read-only detection: does each harness process have its input endpoint or degraded fallback? (one process_info per agent) */
  const readInputReady = async (
    req: BackendRequestFn,
    agents: readonly AgentInfo[],
    reconciled: Map<string, ReconciledTerminal>,
    enabled: (adapterId: string) => boolean,
  ): Promise<Map<string, InputMode | null>> =>
    new Map(await Promise.all(agents.map(async (agent): Promise<[string, InputMode | null]> => {
      const adapter = ownerAdapter(reconciled, agent, resolver);
      if (!agent.agent || !adapter?.inputReachable || !enabled(adapter.id)) return [agent.terminal_id, null];
      if ((remoteHostOf(agent.terminal_id) ?? remoteHostOf(agent.pane_id)) !== null) return [agent.terminal_id, null];
      try {
        const process = PaneProcessInfoResultSchema.parse(await req("pane.process_info", { pane_id: agent.pane_id, cached: true })).process_info;
        const pid = process.foreground_process_group_id;
        return [agent.terminal_id, pid && adapter.isOccupant(process) ? normalizeInputMode(await adapter.inputReachable(pid, { paneId: agent.pane_id, terminalId: agent.terminal_id })) : null];
      } catch {
        return [agent.terminal_id, null];
      }
    })));

  /**
   * The foreground program of each pane with no agent (one `pane.process_info` each, bounded). A pane the backend can't read, or one
   * that answers too slowly, has no entry: the row then says "Terminal" instead of a program name.
   */
  const readPrograms = async (
    req: BackendRequestFn,
    plain: readonly AgentInfo[],
  ): Promise<Map<string, { name: string; isShell: boolean }>> => {
    const entries = await Promise.all(plain.map(async (agent): Promise<[string, { name: string; isShell: boolean }] | null> => {
      const info = await withDeadline(
        req("pane.process_info", { pane_id: agent.pane_id, cached: true }).then((reply) => PaneProcessInfoResultSchema.parse(reply).process_info, () => null),
        FACTS_DEADLINE_MS,
      );
      if (!info) return null;
      const leader = info.foreground_processes.find((candidate) => candidate.pid === info.foreground_process_group_id) ?? info.foreground_processes[0];
      const name = leader?.name?.replace(/^-/, "").trim();
      return name ? [agent.terminal_id, { name: name.slice(0, 80), isShell: isShellProcess({ name: leader!.name }) }] : null;
    }));
    return new Map(entries.filter((entry): entry is NonNullable<typeof entry> => entry !== null));
  };

  /** Collect companion install status from every adapter that exposes one (failing checks become `unknown`). */
  const readCompanions = async (): Promise<{ companion: CompanionStatus; companions: Record<string, CompanionStatus> }> => {
    const ctx = hostContext();
    const companions: Record<string, CompanionStatus> = {};
    const withCompanion = deps.harnesses.filter((adapter) => typeof adapter.companionStatus === "function");
    if (deps.companionStatus) {
      const legacy = await deps.companionStatus().then(
        (status): CompanionStatus => (status.path === undefined ? { state: status.state } : { state: status.state, path: status.path }),
        (): CompanionStatus => ({ state: "unknown" }),
      );
      if (withCompanion[0]) companions[withCompanion[0].id] = legacy;
      return { companion: legacy, companions };
    }
    await Promise.all(withCompanion.map(async (adapter) => {
      companions[adapter.id] = await adapter.companionStatus!(ctx).then(
        (status): CompanionStatus => (status.path === undefined ? { state: status.state } : { state: status.state, path: status.path }),
        (): CompanionStatus => ({ state: "unknown" }),
      );
    }));
    const primary = withCompanion[0] ? companions[withCompanion[0].id]! : { state: "current" as const };
    return { companion: primary, companions };
  };

  const readUsageGuard = (): Promise<PaseoUsageGuard> =>
    deps.paseoUsageGuard ? deps.paseoUsageGuard() : checkPaseoUsageGuard(hostContext());

  const readCliVersions = async (
    rexBin: string | undefined,
    enabled: (adapterId: string) => boolean,
  ): Promise<CliVersions | undefined> => {
    try {
      if (deps.cliVersions) return await deps.cliVersions();
      // Disabled adapters are left out entirely: turning one off in Settings means we never spawn its binary.
      const agents = deps.harnesses
        .filter((adapter): adapter is HarnessAdapter & { cliVersion: NonNullable<HarnessAdapter["cliVersion"]> } =>
          Boolean(adapter.cliVersion) && enabled(adapter.id))
        .map((adapter) => ({
          id: adapter.id,
          command: adapter.cliVersion.command,
          args: adapter.cliVersion.args,
          ...(adapter.cliVersion.fallbackArgs ? { fallbackArgs: adapter.cliVersion.fallbackArgs } : {}),
        }));
      return await probeCliVersions({
        env: deps.env,
        home: home(),
        rexBin,
        agents,
        now,
      });
    } catch {
      return undefined;
    }
  };

  server.handle(muxTargetRpc, async () => {
    const { piEnabled, backendMode, enabled: enabledFor } = await deps.readSettings();
    const enabled = (adapterId: string) => enabledFor?.(adapterId) ?? true;
    return { piEnabled, enabledHarnesses: enabledMap(enabled), ...(backendMode ? { backendMode } : {}) };
  });

  // Only folders the backend/tmux already uses are offered as known: Paseo's own workspaces are not the backend's and never leak in here.
  server.handle(muxFoldersSuggestRpc, async ({ query }) => {
    const known: FolderSuggestion[] = (await muxFolders()).map((path) => ({ path, source: "backend" as const }));
    return suggestFolders(query, home(), known);
  });

  server.handle(muxOverviewRpc, async ({ noAutoStart }, { paseo }) => {
    await finishedUnseen.load();
    const { piEnabled, backendMode, enabled: enabledFor } = await deps.readSettings();
    if (!noAutoStart) await ensureStatePoll();
    const enabled = (adapterId: string) => enabledFor?.(adapterId) ?? true;
    const [chatResult, backendResult] = await Promise.allSettled([
      muxChats(paseo, deps.harnesses),
      resolveActiveBackend(backendMode),
    ]);
    const chats = chatResult.status === "fulfilled" ? chatResult.value : [];
    if (chatResult.status === "fulfilled") {
      pruneReconnectAttempts(new Set(chats.map((chat) => chat.agentId)));
    } else {
      pruneReconnectAttempts();
    }
    const chatError = chatResult.status === "rejected" ? errorMessage(chatResult.reason) : null;
    const [{ companion, companions }, paseoUsageGuard] = await Promise.all([readCompanions(), readUsageGuard()]);
    const enabledHarnesses = enabledMap(enabled);
    const unavailable = (error: unknown, backends?: BackendsHealth) => ({
      piEnabled, enabledHarnesses, connection: { status: "unavailable" as const, error: errorMessage(error) },
      companion, companions, paseoUsageGuard, ...(backends ? { backends } : {}), workspaces: [], chatError,
    });
    if (backendResult.status === "rejected") {
      const err = backendResult.reason as Error & { backends?: BackendsHealth };
      return unavailable(err, err?.backends);
    }
    const active = backendResult.value;
    try {
      const [hcPath, tmuxPath] = await Promise.all([
        deps.herdrCoreClient ? findHerdrCoreBinary() : Promise.resolve(null),
        deps.tmuxClient ? findTmuxBinary() : Promise.resolve(null),
      ]);
      const [workspaces, tabs, panes, agentListing] = await Promise.all([
        active.req("workspace.list", {}).then((r) => WorkspaceListResultSchema.parse(r).workspaces),
        active.req("tab.list", {}).then((r) => TabListResultSchema.parse(r).tabs),
        active.req("pane.list", {}).then((r) => PaneListResultSchema.parse(r).panes),
        active.listAgents(),
      ]);
      const rawAgents = agentListing.agents;
      // Plain shells and other programs are listed too (`agent: null`); they carry no agent facts.
      const agents = mergePlainPanes(rawAgents, panes);
      const isPlain = (agent: AgentInfo) => !agent.agent;
      const programs = await readPrograms(active.req, agents.filter(isPlain));
      const live = new Map(agents.map((agent) => [agent.terminal_id, agent]));
      const reconciled = reconcileChats(chats, live, resolver, await paneProcesses(chats, live, resolver, active.req));
      if (!noAutoStart && deps.openSessions && reconciled.size > 0) {
        const ownerIds = [...reconciled.values()].map((entry) => entry.owner.agentId);
        void reconnectCandidates(paseo, ownerIds).catch(() => undefined);
      }
      const inputReady = await readInputReady(active.req, agents, reconciled, enabled);
      const facts = new Map(await Promise.all(agents.map(async (agent): Promise<[string, AgentFacts]> => {
        const owner = ownerAdapter(reconciled, agent, resolver);
        // A pane with no agent has no session file: nothing is read for it.
        const activeOwner = owner && enabled(owner.id) && !isPlain(agent) ? owner : undefined;
        return [agent.terminal_id, await readFacts(agent, reconciled.get(agent.terminal_id)?.owner.lastActivityAt ?? null, activeOwner)];
      })));
      // Keep each stamp current with what the backend says now (idempotent with the loop), so a change never leaves a gap before the next sample.
      if (deps.statePollMs) {
        const seen = now();
        for (const agent of agents) if (!isPlain(agent)) stamper.observe(agent.terminal_id, agent.agent_status, agent.state_change_seq, seen);
        // A one-off sight (noAutoStart while the loop is idle) doesn't make sampling continuous again.
        if (!pollTimer) stamper.markGap();
      }
      if (chatResult.status === "fulfilled") {
        agentIdToTerminalId.clear();
        for (const chat of chats) {
          agentIdToTerminalId.set(chat.agentId, chat.terminalId);
          paneSeenNegativeCache.delete(chat.agentId);
        }
        terminalIdToAgentId.clear();
        for (const [terminalId, entry] of reconciled) {
          terminalIdToAgentId.set(terminalId, entry.owner.agentId);
        }
      }
      if (!noAutoStart) {
        for (const agent of agents) {
          if (isPlain(agent)) continue;
          const bound = reconciled.get(agent.terminal_id);
          const fact = facts.get(agent.terminal_id)!;
          finishedUnseen.observePane({
            terminalId: agent.terminal_id,
            sessionRef: sessionRefOf(agent),
            status: agent.agent_status,
            completionSeq: agent.completion_seq ?? null,
            lastAssistantAt: fact.transcriptRead ? fact.summary.lastAssistantAt : undefined,
            paseoAgentId: bound?.owner.agentId ?? null,
            plain: false,
          });
        }
        if (chatResult.status === "fulfilled") {
          const activeChatIds = new Set(chats.map((chat) => chat.agentId));
          for (const [terminalId, entry] of reconciled) {
            const owner = entry.owner;
            if (typeof owner.requiresAttention === "boolean") {
              const prevAttention = lastRequiresAttention.get(owner.agentId);
              if (prevAttention === true && owner.requiresAttention === false) {
                finishedUnseen.clearTerminal(terminalId);
              }
              lastRequiresAttention.set(owner.agentId, owner.requiresAttention);
            }
          }
          for (const id of lastRequiresAttention.keys()) {
            if (!activeChatIds.has(id)) lastRequiresAttention.delete(id);
          }
        }
        finishedUnseen.prune(
          agents.map((agent) => ({
            terminalId: agent.terminal_id,
            sessionRef: sessionRefOf(agent),
            plain: isPlain(agent),
          })),
          agentListing.succeededBackends,
        );
      }
      const paneLabel = new Map(panes.map((pane) => [pane.pane_id, pane.label?.trim() || null]));
      // Pane numbers: the backend's own when it sends one, else the 1-based position among the tab's panes in list order.
      const paneNumber = new Map<string, number>();
      const perTab = new Map<string, number>();
      for (const pane of panes) {
        const position = (perTab.get(pane.tab_id) ?? 0) + 1;
        perTab.set(pane.tab_id, position);
        paneNumber.set(pane.pane_id, pane.number ?? position);
      }
      const tabNumber = new Map(tabs.map((tab) => [tab.tab_id, tab.number]));
      const out: OverviewWorkspace[] = [...workspaces].sort((a, b) => a.number - b.number).map((workspace) => {
        const firstPane = panes
          .filter((pane) => pane.workspace_id === workspace.workspace_id)
          .sort((a, b) => (tabNumber.get(a.tab_id) ?? 0) - (tabNumber.get(b.tab_id) ?? 0))[0];
        const overviewTabs: OverviewTab[] = tabs
          .filter((tab) => tab.workspace_id === workspace.workspace_id)
          .sort((a, b) => a.number - b.number)
          .map((tab) => ({
            tabId: tab.tab_id,
            number: tab.number,
            label: tab.label,
            focused: tab.focused,
            status: tab.agent_status,
            agents: agents.filter((agent) => agent.tab_id === tab.tab_id).map((agent): OverviewAgent => {
              // A disabled adapter is hidden (no provider link, no restart); its bound chats stay openable.
              const resolved = ownerAdapter(reconciled, agent, resolver);
              const adapter = resolved && enabled(resolved.id) ? resolved : undefined;
              const plain = isPlain(agent);
              const program = plain ? programs.get(agent.terminal_id) ?? null : null;
              const bound = reconciled.get(agent.terminal_id);
              const fact = facts.get(agent.terminal_id)!;
              // A stamp counts only while it still matches the status and sequence the backend reports now.
              const stamp = stamper.get(agent.terminal_id);
              const stampCurrent = stamp !== null && stamp.status === agent.agent_status && stamp.seq === agent.state_change_seq;
              const model = fact.summary.model;
              const backendKind = backendKindOfId(agent.terminal_id);
              const isHc = backendKind === "herdr-core";
              const isRex = backendKind === "rex";
              const isTmux = backendKind === "tmux";
              const hcArgs = isHc ? safeHcArgsFor(agent.terminal_id) : null;
              const rexArgs = isRex ? safeRexArgsFor(agent.terminal_id, agent.workspace_id) : null;
              const tmuxArgs = isTmux
                ? (deps.tmuxAttachArgs ?? defaultTmuxAttachArgs)(agent.terminal_id, { workspaceId: agent.workspace_id, tabId: agent.tab_id })
                : null;
              return {
                ...(backendKind ? { backend: backendKind } : {}),
                terminalId: agent.terminal_id,
                paneId: agent.pane_id,
                name: agent.name ?? null,
                title: agent.terminal_title_stripped ?? agent.title ?? agent.terminal_title ?? null,
                kind: agent.agent ?? null,
                // A plain pane has no harness and no chat; it can only be opened as a terminal.
                harness: plain ? null : adapter?.label ?? null,
                provider: adapter && !plain ? `mux-${adapter.id}` : null,
                status: plain ? "unknown" : agent.agent_status,
                cwd: agent.cwd ?? agent.foreground_cwd ?? null,
                paseoAgentId: bound?.owner.agentId ?? null,
                duplicateChatIds: bound?.duplicates.map((chat) => chat.agentId) ?? [],
                // Empty when the pane's backend has no command to reach it from another terminal.
                attachCommand: isHc && hcArgs
                  ? ["herdr-core", ...hcArgs.map(shellQuoteArg)].join(" ")
                  : isRex && rexArgs
                    ? ["rex", ...rexArgs.map(shellQuoteArg)].join(" ")
                    : isTmux && tmuxArgs
                      ? ["tmux", ...tmuxArgs.map(shellQuoteArg)].join(" ")
                      : "",
                attach: isHc
                  ? (hcPath && hcArgs ? { command: hcPath, args: hcArgs } : null)
                  : isTmux
                    ? (tmuxPath && tmuxArgs ? { command: tmuxPath, args: tmuxArgs } : null)
                    : null,
                inputReady: (() => {
                  const mode = inputReady.get(agent.terminal_id) ?? null;
                  return mode === null ? null : mode === "companion";
                })(),
                inputMode: inputReady.get(agent.terminal_id) ?? null,
                canRestart: !plain && (remoteHostOf(agent.terminal_id) ?? remoteHostOf(agent.pane_id)) === null && Boolean(adapter?.launch && adapter.resumeArgs && agent.agent_session),
                sessionRef: !plain && (remoteHostOf(agent.terminal_id) ?? remoteHostOf(agent.pane_id)) !== null ? sessionRefOf(agent) : null,
                paneNumber: paneNumber.get(agent.pane_id) ?? null,
                paneLabel: paneLabel.get(agent.pane_id) ?? null,
                plain,
                program: program?.name ?? null,
                isShell: program?.isShell ?? false,
                lastActivityAt: fact.lastActivity?.at ?? null,
                lastActivitySource: fact.lastActivity?.source ?? null,
                stateChangedAt: stampCurrent ? stamp.at : null,
                stateChangedExact: stampCurrent ? stamp.exact : false,
                stateChangeSeq: agent.state_change_seq,
                sessionStartedAt: fact.summary.sessionStartedAt,
                lastAssistantAt: fact.summary.lastAssistantAt,
                model,
                cache: cacheInfo(model, fact.summary),
                finishedUnseen: plain || (agent.agent_status !== "idle" && agent.agent_status !== "done")
                  ? false
                  : finishedUnseen.isUnseen(agent.terminal_id, sessionRefOf(agent)),
              };
            }),
          }));
        return {
          ...(backendKindOfId(workspace.workspace_id) ? { backend: backendKindOfId(workspace.workspace_id) } : {}),
          workspaceId: workspace.workspace_id,
          number: workspace.number,
          label: workspace.label,
          focused: workspace.focused,
          cwd: firstPane?.cwd ?? firstPane?.foreground_cwd ?? null,
          status: workspace.agent_status,
          tabs: overviewTabs,
        };
      });
      return { piEnabled, enabledHarnesses, connection: { status: "connected" as const, version: active.version }, companion, companions, paseoUsageGuard, ...(active.backends ? { backends: active.backends } : {}), workspaces: out, chatError, serverNow: new Date(now()).toISOString(), ...(deps.statePollMs ? { statePollMs: deps.statePollMs } : {}) };
    } catch (error) {
      return unavailable(error, active.backends);
    }
  });

  server.handle(muxDiagnosticsRpc, async (_input, { paseo }) => {
    const { piEnabled, backendMode, rexBin, enabled: enabledFor } = await deps.readSettings();
    const enabled = (adapterId: string) => enabledFor?.(adapterId) ?? true;
    const cliVersionsPromise = readCliVersions(rexBin, enabled);
    const [{ companion, companions }, paseoUsageGuard] = await Promise.all([readCompanions(), readUsageGuard()]);
    let backend: DiagnosticsInput["backend"] = { connected: false, version: null, error: null };
    let backends: BackendsHealth | undefined;
    let agents: DiagnosticsInput["agents"] = [];
    try {
      const active = await resolveActiveBackend(backendMode, { recheckUnavailable: true });
      backends = active.backends;
      backend = { connected: true, version: active.version, error: null };
      const listed = await listPaneTargets(active.req);
      const chats = await muxChats(paseo, deps.harnesses).catch((): MuxChat[] => []);
      const live = new Map(listed.map((agent): [string, AgentInfo] => [agent.terminal_id, agent]));
      const reconciled = reconcileChats(chats, live, resolver, await paneProcesses(chats, live, resolver, active.req));
      const inputReady = await readInputReady(active.req, listed, reconciled, enabled);
      agents = listed.map((agent) => {
        const mode = inputReady.get(agent.terminal_id) ?? null;
        return {
          paneId: agent.pane_id,
          inputReady: mode === null ? null : mode === "companion",
          inputMode: mode,
        };
      });
    } catch (error) {
      const err = error as Error & { backends?: BackendsHealth };
      if (err?.backends) backends = err.backends;
      backend = { ...backend, error: errorMessage(error) };
    }
    const cliVersions = await cliVersionsPromise;
    return buildDiagnostics({
      pluginVersion: PLUGIN_VERSION,
      piEnabled,
      enabledHarnesses: enabledMap(enabled),
      backend,
      companion,
      companions,
      paseoUsageGuard,
      ...(backends ? { backends } : {}),
      ...(cliVersions ? { cliVersions } : {}),
      agents,
      home: home(),
    });
  });

  server.handle(muxDuplicatesArchiveRpc, async ({ terminalId, paneId, ownerId, ids }, { paseo }) => {
    const { backendMode } = await deps.readSettings();
    // A button tap must not spawn the backend: an unreachable backend fails the call with its real reason.
    const active = await resolveActiveBackend(backendMode, { recheckUnavailable: true });
    const agents = await listPaneTargets(active.req);
    let chats: MuxChat[];
    try { chats = await muxChats(paseo, deps.harnesses); }
    catch (error) { throw new Error(`Paseo's chat list is unavailable (${errorMessage(error)}), so the chats can't be checked.`); }
    const live = new Map(agents.map((candidate): [string, AgentInfo] => [candidate.terminal_id, candidate]));
    const reconciled = reconcileChats(chats, live, resolver, await paneProcesses(chats, live, resolver, active.req));
    if (live.get(terminalId)?.pane_id !== paneId) return { skip: "agent-gone" as const, archived: [], failures: [] };
    const bound = reconciled.get(terminalId);
    if (bound?.owner.agentId !== ownerId) return { skip: "owner-changed" as const, archived: [], failures: [] };
    const stillDuplicates = new Set(bound.duplicates.map((chat) => chat.agentId));
    // Defence in depth: the owner is never a duplicate, whatever the chat list looked like.
    const wanted = [...new Set(ids)].filter((id) => id !== ownerId && stillDuplicates.has(id));
    if (wanted.length === 0) return { skip: "none-left" as const, archived: [], failures: [] };
    // `async` turns a synchronous throw from ref()/archive() into that id's failure instead of rejecting the whole call.
    const results = await Promise.allSettled(wanted.map(async (id) => paseo.agents.ref(id).archive()));
    return {
      skip: null,
      archived: wanted.filter((_id, index) => results[index]!.status === "fulfilled"),
      failures: results.flatMap((result, index) => (result.status === "rejected" ? [{ id: wanted[index]!, error: errorMessage(result.reason) }] : [])),
    };
  });

  server.handle(muxAgentRestartRpc, async ({ terminalId, paneId }, { paseo }) => {
    const remoteHost = remoteHostOf(terminalId) ?? remoteHostOf(paneId);
    if (remoteHost) {
      throw new RestartError(`Agents on remote host ${remoteHost} can't be restarted from this Paseo daemon.`);
    }
    if (restartInFlight.has(terminalId)) {
      throw new RestartError("A restart is already in progress for this agent.");
    }
    const run = Promise.resolve().then(async (): Promise<{ pid: number }> => {
      const { backendMode, enabled: enabledFor } = await deps.readSettings();
      const active = await resolveActiveBackend(backendMode, { recheckUnavailable: true });
      const agents = await listPaneTargets(active.req);
      const agent = agents.find((candidate) => candidate.terminal_id === terminalId);
      if (!agent) throw new Error("The agent is no longer running in its terminal.");
      const liveRemoteHost = remoteHostOf(agent.terminal_id) ?? remoteHostOf(agent.pane_id);
      if (liveRemoteHost) {
        throw new RestartError(`Agents on remote host ${liveRemoteHost} can't be restarted from this Paseo daemon.`);
      }
      let restartIdentity: PaneProcessIdentityResult | null = null;
      try {
        const raw = await active.req("pane.process_identity", { pane_id: agent.pane_id });
        const parsed = PaneProcessIdentityResultSchema.safeParse(raw);
        if (parsed.success) restartIdentity = parsed.data;
      } catch (error) {
        // A backend without the identity contract falls back to the prefix check above; anything else aborts the restart.
        if (!(error instanceof BackendError && error.code === "unknown_method")) throw error;
      }
      if (restartIdentity && (restartIdentity.remote || restartIdentity.host !== null)) {
        throw new RestartError(`Agents on remote host ${restartIdentity.host ?? "unknown"} can't be restarted from this Paseo daemon.`);
      }
      // Same routing as the overview row: the owner chat's adapter if one exists, else new-work routing.
      // Without the chat list the owner is unknown and `select` could pick a different adapter than the
      // overview offered, so a failed listing refuses the restart instead of guessing.
      let chats: MuxChat[];
      try { chats = await muxChats(paseo, deps.harnesses); }
      catch (error) { throw new Error(`Can't restart this agent: Paseo's chat list is unavailable (${errorMessage(error)}), so the adapter that owns it is unknown. Try again.`); }
      const live = new Map(agents.map((candidate): [string, AgentInfo] => [candidate.terminal_id, candidate]));
      const reconciled = reconcileChats(chats, live, resolver, await paneProcesses(chats, live, resolver, active.req));
      const adapter = ownerAdapter(reconciled, agent, resolver);
      if (!adapter) throw new Error("The agent is no longer running in its terminal.");
      // The overview hides a disabled adapter's restart; a stale row or a direct call must not bypass that.
      if (!(enabledFor?.(adapter.id) ?? true)) throw new Error(`${adapter.label} is turned off in the Mux plugin settings`);
      // An open chat on this agent stays read-only; the client binds a fresh chat and archives the old one.
      return (deps.restart ?? restartAgent)({ request: active.req }, adapter, { terminalId, paneId });
    });
    restartInFlight.set(terminalId, run);
    try {
      return await run;
    } finally {
      if (restartInFlight.get(terminalId) === run) restartInFlight.delete(terminalId);
    }
  });

  const reloadPaseoAgent = async (paseo: PaseoApi, agentId: string): Promise<boolean> => {
    if (typeof paseo.agents?.ref !== "function") return false;
    const ref = paseo.agents.ref(agentId) as unknown as { reload?: () => Promise<unknown> };
    if (typeof ref?.reload !== "function") return false;
    await ref.reload();
    return true;
  };

  const shouldSkipReconnect = (id: string, options: { force?: boolean } = {}): boolean => {
    // Frozen (`outcome === "readonly"`) sessions remain in `openSessions` until closed/reloaded;
    // only skip when an active session is already open for this chat.
    const hasActiveSession = (deps.openSessions?.byAgentId(id) ?? []).some(
      (session) => session.state?.outcome !== "readonly",
    );
    if (stopped || hasActiveSession || reconnectInFlight.has(id)) return true;
    const last = reconnectLastAttempt.get(id);
    return !options.force && last !== undefined && now() - last < reconnectCooldownMs;
  };

  const reconnectCandidates = async (
    paseo: PaseoApi,
    candidateIds: readonly string[],
    initialSkipped: readonly string[] = [],
    options: { force?: boolean } = {},
  ): Promise<{ reconnected: string[]; skipped: string[] }> => {
    pruneReconnectAttempts();
    const reconnected: string[] = [];
    const skipped: string[] = [...initialSkipped];
    for (const id of candidateIds) {
      if (shouldSkipReconnect(id, options)) {
        skipped.push(id);
        continue;
      }
      reconnectInFlight.add(id);
      reconnectLastAttempt.set(id, now());
      try {
        const ok = await reloadPaseoAgent(paseo, id);
        if (ok) reconnected.push(id);
        else skipped.push(id);
      } catch {
        skipped.push(id);
      } finally {
        reconnectInFlight.delete(id);
      }
    }
    return { reconnected, skipped };
  };

  server.handle(muxChatReadyRpc, async ({ terminalId }) => {
    return { flushed: deps.boundSessions?.flushHistory(terminalId) ?? 0 };
  });

  server.handle(muxPaneSeenRpc, async ({ terminalId, agentId, viewing, viewerId }, { paseo }) => {
    await finishedUnseen.load();
    let resolvedTerminalId = terminalId;
    if (!resolvedTerminalId && agentId) {
      const open = deps.openSessions?.byAgentId(agentId).find((session) => session.state.binding.terminalId);
      if (open) {
        resolvedTerminalId = open.state.binding.terminalId;
      }
      if (!resolvedTerminalId) {
        resolvedTerminalId = agentIdToTerminalId.get(agentId);
      }
      if (resolvedTerminalId) {
        paneSeenNegativeCache.delete(agentId);
      } else if (!isPaneSeenNegativelyCached(agentId)) {
        try {
          const { chats, joined } = await loadPaneSeenMuxChats(paseo);
          for (const chat of chats) {
            agentIdToTerminalId.set(chat.agentId, chat.terminalId);
            paneSeenNegativeCache.delete(chat.agentId);
          }
          resolvedTerminalId = chats.find((chat) => chat.agentId === agentId)?.terminalId;
          if (!resolvedTerminalId && !joined) {
            recordPaneSeenNegativeMiss(agentId);
          }
        } catch {
          // Best-effort lookup; viewer leases still attach to `agent:${agentId}` when `viewing` is set.
        }
      }
      // A chat keeps its old binding after its agent exits, so the lookup can name a pane that the last overview
      // reconciled to a different chat. Viewing this chat must not lease (or clear) that other chat's pane.
      const owner = resolvedTerminalId ? terminalIdToAgentId.get(resolvedTerminalId) : undefined;
      if (owner !== undefined && owner !== agentId) resolvedTerminalId = undefined;
    } else if (resolvedTerminalId && agentId) {
      paneSeenNegativeCache.delete(agentId);
    }
    if (viewing !== undefined) {
      const cleared = finishedUnseen.setViewing({
        ...(resolvedTerminalId ? { terminalId: resolvedTerminalId } : {}),
        ...(agentId ? { agentId } : {}),
        ...(viewerId ? { viewerId } : {}),
        viewing,
      });
      return { cleared };
    }
    const cleared = resolvedTerminalId ? finishedUnseen.clearTerminal(resolvedTerminalId) : false;
    return { cleared };
  });

  server.handle(muxChatReconnectRpc, async ({ agentId, force }, { paseo }) => {
    if (agentId) {
      pruneReconnectAttempts();
      if (shouldSkipReconnect(agentId, { force })) {
        return { reconnected: [], skipped: [agentId] };
      }
    }
    const { backendMode } = await deps.readSettings();
    let active: Awaited<ReturnType<typeof resolveActiveBackend>>;
    try {
      // Reconnect must never spawn the backend on its own.
      active = await resolveActiveBackend(backendMode);
    } catch {
      return { reconnected: [], skipped: agentId ? [agentId] : [] };
    }
    const [agents, chats] = await Promise.all([
      listPaneTargets(active.req, { includePlain: true }),
      muxChats(paseo, deps.harnesses),
    ]);
    pruneReconnectAttempts(new Set(chats.map((chat) => chat.agentId)));
    const live = new Map(agents.map((candidate): [string, AgentInfo] => [candidate.terminal_id, candidate]));
    const processes = await paneProcesses(chats, live, resolver, active.req);
    const reconciled = reconcileChats(chats, live, resolver, processes);
    if (agentId) {
      // `muxChats` excludes archived (`archivedAt`) and non-`mux-*` chats; never unarchive.
      const chat = chats.find((candidate) => candidate.agentId === agentId);
      if (!chat || !liveChat(chat, live, resolver, processes)) {
        return { reconnected: [], skipped: [agentId] };
      }
      return reconnectCandidates(paseo, [agentId], [], { force });
    }
    const liveOwners = new Set<string>();
    for (const entry of reconciled.values()) liveOwners.add(entry.owner.agentId);
    const candidateIds: string[] = [];
    const nonLiveSkipped: string[] = [];
    for (const chat of chats) {
      if (liveOwners.has(chat.agentId)) candidateIds.push(chat.agentId);
      else nonLiveSkipped.push(chat.agentId);
    }
    return reconnectCandidates(paseo, candidateIds, nonLiveSkipped, { force });
  });

  server.handle(muxWorkspaceCreateRpc, async ({ cwd, label }) => {
    const real = await check(expandHome(cwd.trim(), home()));
    const { backendMode } = await deps.readSettings();
    const active = await resolveActiveBackend(backendMode, { recheckUnavailable: true });
    const name = label || basename(real) || real;
    const created = WorkspaceCreatedResultSchema.parse(await active.req("workspace.create", { cwd: real, label: name, focus: false }));
    return {
      workspaceId: created.workspace.workspace_id, label: name, cwd: real,
      paneId: created.root_pane.pane_id, terminalId: created.root_pane.terminal_id,
      attach: await terminalAttachFor(created.root_pane.terminal_id, { workspaceId: created.workspace.workspace_id, tabId: created.tab.tab_id }),
    };
  });

  server.handle(muxPaneCreateRpc, async ({ workspaceId }) => {
    const { backendMode } = await deps.readSettings();
    const active = await resolveActiveBackend(backendMode, { recheckUnavailable: true });
    // One new tab with one shell pane; no program is started in it. Without `cwd` the backend roots it in the workspace.
    const created = TabCreatedResultSchema.parse(await active.req("tab.create", { workspace_id: workspaceId, focus: false }));
    return {
      workspaceId: created.tab.workspace_id,
      tabId: created.tab.tab_id,
      paneId: created.root_pane.pane_id,
      terminalId: created.root_pane.terminal_id,
      cwd: created.root_pane.cwd ?? created.root_pane.foreground_cwd ?? null,
      attach: await terminalAttachFor(created.root_pane.terminal_id, { workspaceId: created.tab.workspace_id, tabId: created.tab.tab_id }),
    };
  });

  // Manual-only per-adapter quota refresh — strictly triggered by explicit user click, never polled.
  const DEFAULT_QUOTA_REFRESH_COOLDOWN_MS = 60_000;
  const quotaRefreshInFlight = new Map<string, Promise<QuotaSnapshot>>();
  const lastQuotaRefreshAttemptAt = new Map<string, number>();

  const conciseQuotaError = (error: unknown): string => {
    const firstLine = errorMessage(error).split(/\r?\n/)[0]?.trim() || "Unknown error";
    const clipped = firstLine.length > 88 ? `${firstLine.slice(0, 87)}…` : firstLine;
    return `Refresh failed: ${clipped}`;
  };

  const runQuotaRefresh = (adapter: HarnessAdapter, rpcName: string): Promise<QuotaSnapshot> => {
    const refresh = adapter.refreshQuota;
    if (!refresh) {
      throw new Error(`Harness "${adapter.label}" does not support manual quota refresh.`);
    }
    console.log(`[mux-harness] ${rpcName} invoked (${adapter.id})`);
    const inFlight = quotaRefreshInFlight.get(adapter.id);
    if (inFlight) return inFlight;

    const cooldownMs =
      deps.quotaRefreshCooldownMs ?? adapter.quotaRefreshCooldownMs ?? DEFAULT_QUOTA_REFRESH_COOLDOWN_MS;
    const lastAttempt = lastQuotaRefreshAttemptAt.get(adapter.id);
    const elapsed = lastAttempt === undefined ? Infinity : now() - lastAttempt;
    if (elapsed < cooldownMs) {
      const waitSec = Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000));
      throw new Error(`Quota was refreshed recently; wait ${waitSec}s before refreshing again.`);
    }

    lastQuotaRefreshAttemptAt.set(adapter.id, now());
    const run = (async (): Promise<QuotaSnapshot> => {
      try {
        const snapshot = await refresh({
          host: hostContext(),
          nowMs: now(),
        });
        for (const session of deps.openSessions?.all() ?? []) {
          if (session.adapter.id === adapter.id) {
            session.refreshQuotaMetrics(snapshot, { error: null });
          }
        }
        return snapshot;
      } catch (error) {
        const detail = errorMessage(error);
        console.error(`[mux-harness] ${rpcName} (${adapter.id}) failed: ${detail}`);
        const concise = conciseQuotaError(error);
        for (const session of deps.openSessions?.all() ?? []) {
          if (session.adapter.id === adapter.id) {
            session.refreshQuotaMetrics(null, { error: concise });
          }
        }
        throw error;
      } finally {
        quotaRefreshInFlight.delete(adapter.id);
      }
    })();
    quotaRefreshInFlight.set(adapter.id, run);
    return run;
  };

  server.handle(muxCompanionRpc, async ({ action }) => {
    const adapter = deps.harnesses.find((candidate) => candidate.companionStatus && candidate.installCompanion);
    if (!adapter) throw new Error("No enabled agent uses an input companion.");
    const ctx = hostContext();
    const status = action === "status"
      ? await adapter.companionStatus!(ctx).catch((): CompanionStatus => ({ state: "unknown" }))
      : await adapter.installCompanion!(ctx, { replace: action === "replace" });
    return status.path === undefined ? { state: status.state } : { state: status.state, path: status.path };
  });

  server.handle(muxQuotaRefreshRpc, async ({ adapterId }) => {
    if (adapterId !== undefined) {
      const adapter = resolver.byId(adapterId);
      if (!adapter) throw new Error(`Unknown harness adapter "${adapterId}".`);
      if (!adapter.refreshQuota) {
        throw new Error(`Harness "${adapter.label}" does not support manual quota refresh.`);
      }
      return runQuotaRefresh(adapter, muxQuotaRefreshRpc.name);
    }
    const refreshable = deps.harnesses.filter((candidate) => typeof candidate.refreshQuota === "function");
    if (refreshable.length === 0) {
      throw new Error("No registered harness supports manual quota refresh.");
    }
    if (refreshable.length > 1) {
      throw new Error(
        `Multiple harnesses support manual quota refresh (${refreshable.map((a) => a.id).join(", ")}); specify adapterId.`,
      );
    }
    return runQuotaRefresh(refreshable[0]!, muxQuotaRefreshRpc.name);
  });

  for (const legacyRpc of legacyQuotaRefreshRpcs) {
    server.handle(legacyRpc, async () => {
      const adapter = deps.harnesses.find((candidate) => candidate.legacyQuotaRefreshRpc === legacyRpc.name);
      if (!adapter || !adapter.refreshQuota) {
        throw new Error(`No harness supporting manual quota refresh is registered for "${legacyRpc.name}".`);
      }
      return runQuotaRefresh(adapter, legacyRpc.name);
    });
  }

  /** Stops the state-change loop (plugin shutdown). */
  return () => {
    stopped = true;
    stopStatePoll();
    cachedComposite = null;
    reconnectLastAttempt.clear();
  };
}
